/**
 * TAN-11175：项目 / 里程碑 / 评论 / 团队映射的服务端写入原语。
 *
 * 这些函数被「首次导入 apply」与「离线 push」共用，保证两条入口的字段白名单、
 * ID 映射、版本递增和 sync_changes 事件完全一致。所有函数都假定调用方已经
 * 开好事务；失败会抛出，由调用方事务整体回滚。
 */
import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { findIdMap, upsertIdMap } from './id-map.ts';
import { appendSyncEventForTeams, projectTeamIds } from './events.ts';
import { recordTombstone } from './tombstones.ts';
import {
  MILESTONE_FIELD_COLUMNS,
  PROJECT_FIELD_COLUMNS,
  normalizeCommentFields,
  normalizeMilestoneFields,
  normalizeProjectFields,
  teamMappingTarget,
  type NormalizedCommentFields,
} from './fields.ts';

type Sqlite = DbHandle['sqlite'];

export interface EntityWriteContext {
  clientId: string;
  deviceId?: string;
  now?: string;
}

interface ProjectRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  state: string;
  priority: string;
  health: string;
  lead_id: string | null;
  team_id: string | null;
  archived_at: string | null;
  start_at: string | null;
  target_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

interface MilestoneRow {
  id: string;
  project_id: string;
  name: string;
  description: string | null;
  target_at: string | null;
  state: string;
  position: number;
  created_at: string;
  updated_at: string;
  version: number;
}

interface CommentRow {
  id: string;
  issue_id: string;
  author_type: string;
  author_id: string;
  body: string;
  parent_id: string | null;
  edited_at: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

function nowIso(now?: string): string {
  return now ?? new Date().toISOString();
}

export function getProjectRow(sqlite: Sqlite, id: string): ProjectRow | undefined {
  return sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
}

export function getMilestoneRow(sqlite: Sqlite, id: string): MilestoneRow | undefined {
  return sqlite.prepare('SELECT * FROM milestones WHERE id = ?').get(id) as
    | MilestoneRow
    | undefined;
}

export function getCommentRow(sqlite: Sqlite, id: string): CommentRow | undefined {
  return sqlite.prepare('SELECT * FROM comments WHERE id = ?').get(id) as CommentRow | undefined;
}

/** 项目是否归属指定团队（含 project_teams 多团队归属）。 */
export function projectVisibleToTeam(
  sqlite: Sqlite,
  projectId: string,
  teamId: string,
): boolean {
  const row = getProjectRow(sqlite, projectId);
  if (!row) return false;
  return row.team_id === teamId || projectTeamIds(sqlite, projectId).includes(teamId);
}

/** 里程碑通过父项目判定团队归属。 */
export function milestoneVisibleToTeam(
  sqlite: Sqlite,
  milestoneId: string,
  teamId: string,
): boolean {
  const row = getMilestoneRow(sqlite, milestoneId);
  return !!row && projectVisibleToTeam(sqlite, row.project_id, teamId);
}

/** 评论通过父事项判定团队归属。 */
export function commentVisibleToTeam(
  sqlite: Sqlite,
  commentId: string,
  teamId: string,
): boolean {
  const row = getCommentRow(sqlite, commentId);
  if (!row) return false;
  const issue = sqlite
    .prepare('SELECT team_id AS teamId FROM issues WHERE id = ?')
    .get(row.issue_id) as { teamId: string } | undefined;
  return issue?.teamId === teamId;
}

/** 本地 projectId → 云端 projectId；映射缺失时允许同 ID 直连。 */
export function resolveProjectRef(
  sqlite: Sqlite,
  teamId: string,
  localProjectId: string | null | undefined,
): string | null {
  if (!localProjectId) return null;
  const mapped = findIdMap(sqlite, teamId, 'project', localProjectId);
  if (mapped && getProjectRow(sqlite, mapped.cloudId)) return mapped.cloudId;
  const direct = getProjectRow(sqlite, localProjectId);
  if (direct) {
    const teams = projectTeamIds(sqlite, direct.id);
    if (teams.length === 0 || teams.includes(teamId) || direct.team_id === teamId) return direct.id;
  }
  return null;
}

/** 本地 milestoneId → 云端 milestoneId；映射缺失时允许同 ID 直连。 */
export function resolveMilestoneRef(
  sqlite: Sqlite,
  teamId: string,
  localMilestoneId: string | null | undefined,
): string | null {
  if (!localMilestoneId) return null;
  const mapped = findIdMap(sqlite, teamId, 'milestone', localMilestoneId);
  if (mapped && getMilestoneRow(sqlite, mapped.cloudId)) return mapped.cloudId;
  return getMilestoneRow(sqlite, localMilestoneId) ? localMilestoneId : null;
}

/** 本地 issueId → 云端 issueId；映射缺失时允许同 ID 直连。 */
export function resolveIssueRef(
  sqlite: Sqlite,
  teamId: string,
  localIssueId: string | null | undefined,
): string | null {
  if (!localIssueId) return null;
  const mapped = findIdMap(sqlite, teamId, 'issue', localIssueId);
  if (mapped && sqlite.prepare('SELECT 1 FROM issues WHERE id = ?').get(mapped.cloudId)) {
    return mapped.cloudId;
  }
  const direct = sqlite
    .prepare('SELECT id FROM issues WHERE id = ? AND team_id = ?')
    .get(localIssueId, teamId) as { id: string } | undefined;
  return direct?.id ?? null;
}

/** 本地评论父 ID → 云端评论 ID；父评论必须与同一事项同批/已存在。 */
export function resolveCommentRef(
  sqlite: Sqlite,
  teamId: string,
  localCommentId: string | null | undefined,
): string | null {
  if (!localCommentId) return null;
  const mapped = findIdMap(sqlite, teamId, 'comment', localCommentId);
  if (mapped && getCommentRow(sqlite, mapped.cloudId)) return mapped.cloudId;
  return getCommentRow(sqlite, localCommentId) ? localCommentId : null;
}

export function projectSyncFields(sqlite: Sqlite, row: ProjectRow): Record<string, unknown> {
  return {
    projectId: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    state: row.state,
    priority: row.priority,
    health: row.health,
    leadId: row.lead_id,
    startAt: row.start_at,
    targetAt: row.target_at,
    archivedAt: row.archived_at,
    teamIds: projectTeamIds(sqlite, row.id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 本地项目团队 ID → 云端团队 ID；映射缺失时允许同 ID 直连。 */
export function resolveProjectTeamRefs(
  sqlite: Sqlite,
  teamId: string,
  requested: string[],
): string[] {
  const resolved: string[] = [];
  for (const raw of requested) {
    const mapped = findIdMap(sqlite, teamId, 'team', raw);
    const candidate = mapped?.cloudId ?? raw;
    if (sqlite.prepare('SELECT 1 FROM teams WHERE id = ?').get(candidate)) {
      resolved.push(candidate);
    }
  }
  return [...new Set(resolved)];
}

export function milestoneSyncFields(row: MilestoneRow): Record<string, unknown> {
  return {
    milestoneId: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    targetAt: row.target_at,
    state: row.state,
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function commentSyncFields(row: CommentRow): Record<string, unknown> {
  return {
    commentId: row.id,
    issueId: row.issue_id,
    authorType: row.author_type,
    authorId: row.author_id,
    body: row.body,
    parentId: row.parent_id,
    editedAt: row.edited_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function appendProjectEvent(
  sqlite: Sqlite,
  row: ProjectRow,
  op: 'create' | 'update' | 'delete',
  fields: Record<string, unknown>,
  input: EntityWriteContext,
  teamIds?: string[],
): void {
  appendSyncEventForTeams(sqlite, {
    entityType: 'project',
    entityId: row.id,
    op,
    fields,
    version: row.version,
    clientId: input.clientId,
    deviceId: input.deviceId ?? 'import',
    clientAt: input.now,
    at: input.now,
    teamIds: teamIds ?? projectTeamIds(sqlite, row.id),
  });
}

function appendMilestoneEvent(
  sqlite: Sqlite,
  row: MilestoneRow,
  op: 'create' | 'update' | 'delete',
  fields: Record<string, unknown>,
  input: EntityWriteContext,
): void {
  appendSyncEventForTeams(sqlite, {
    entityType: 'milestone',
    entityId: row.id,
    op,
    fields,
    version: row.version,
    clientId: input.clientId,
    deviceId: input.deviceId ?? 'import',
    clientAt: input.now,
    at: input.now,
    teamIds: projectTeamIds(sqlite, row.project_id),
  });
}

function appendCommentEvent(
  sqlite: Sqlite,
  row: CommentRow,
  op: 'create' | 'update' | 'delete',
  fields: Record<string, unknown>,
  input: EntityWriteContext,
  version = row.version,
): void {
  const issue = sqlite.prepare('SELECT team_id AS teamId FROM issues WHERE id = ?').get(row.issue_id) as
    | { teamId: string }
    | undefined;
  appendSyncEventForTeams(sqlite, {
    entityType: 'comment',
    entityId: row.id,
    op,
    fields: { ...commentSyncFields(row), ...fields },
    version,
    clientId: input.clientId,
    deviceId: input.deviceId ?? 'import',
    clientAt: input.now,
    at: input.now,
    teamIds: [issue?.teamId ?? null],
  });
}

export function slugifyProjectName(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return slug || 'project';
}

export function uniqueProjectSlug(
  sqlite: Sqlite,
  base: string,
  ignoreProjectId?: string,
): string {
  const exists = (candidate: string): boolean =>
    !!sqlite
      .prepare('SELECT 1 FROM projects WHERE slug = ? AND id <> ?')
      .get(candidate, ignoreProjectId ?? '');
  if (!exists(base)) return base;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`;
    if (!exists(candidate)) return candidate;
  }
  return `${base}-${randomUUID().slice(0, 8)}`;
}

function teamIdsForProject(
  sqlite: Sqlite,
  requested: string[],
  fallbackTeamId: string,
): string[] {
  const candidates = requested.length > 0 ? requested : [fallbackTeamId];
  const ids: string[] = [];
  for (const teamId of candidates) {
    if (!teamId) continue;
    const row = sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(teamId) as
      | { id: string }
      | undefined;
    if (row) ids.push(row.id);
  }
  return [...new Set(ids)];
}

function writeProjectTeams(sqlite: Sqlite, projectId: string, teamIds: string[]): void {
  sqlite.prepare('DELETE FROM project_teams WHERE project_id = ?').run(projectId);
  const insert = sqlite.prepare(
    'INSERT INTO project_teams (project_id, team_id, is_primary) VALUES (?, ?, ?)',
  );
  teamIds.forEach((teamId, index) => insert.run(projectId, teamId, index === 0 ? 1 : 0));
}

export interface CreateProjectInput {
  teamId: string;
  localId: string;
  localVersion: number;
  fields: Record<string, unknown>;
  clientId: string;
  preferredCloudId?: string;
  forceNewSlug?: boolean;
  now?: string;
}

export function createProjectFromLocal(
  sqlite: Sqlite,
  input: CreateProjectInput,
): { cloudId: string; slug: string; version: number; created: boolean } {
  const mapped = findIdMap(sqlite, input.teamId, 'project', input.localId);
  if (mapped) {
    const current = getProjectRow(sqlite, mapped.cloudId);
    if (current) {
      return { cloudId: current.id, slug: current.slug, version: current.version, created: false };
    }
  }
  const direct = getProjectRow(sqlite, input.preferredCloudId ?? input.localId);
  if (
    direct &&
    !input.preferredCloudId &&
    projectVisibleToTeam(sqlite, direct.id, input.teamId)
  ) {
    upsertIdMap(sqlite, {
      teamId: input.teamId,
      entityType: 'project',
      localId: input.localId,
      cloudId: direct.id,
      clientId: input.clientId,
      localVersion: input.localVersion,
      now: input.now,
    });
    return { cloudId: direct.id, slug: direct.slug, version: direct.version, created: false };
  }

  const normalized = normalizeProjectFields(input.fields);
  if (!normalized.ok) throw appError('VALIDATION_ERROR', normalized.error);
  const fields = normalized.fields;
  const now = nowIso(input.now);
  const cloudId = input.preferredCloudId ?? randomUUID();
  let slug: string;
  if (fields.slug) {
    const taken = sqlite.prepare('SELECT id FROM projects WHERE slug = ?').get(fields.slug) as
      | { id: string }
      | undefined;
    if (taken && !input.forceNewSlug) {
      throw appError('CONFLICT', `项目 slug 已被占用：${fields.slug}`, {
        slug: fields.slug,
        existingId: taken.id,
      });
    }
    slug = uniqueProjectSlug(sqlite, fields.slug);
  } else {
    slug = uniqueProjectSlug(sqlite, slugifyProjectName(fields.name));
  }
  const teamIds = teamIdsForProject(
    sqlite,
    resolveProjectTeamRefs(sqlite, input.teamId, fields.teamIds),
    input.teamId,
  );
  const primaryTeamId = teamIds[0] ?? null;

  sqlite
    .prepare(
      `INSERT INTO projects
         (id, name, slug, description, state, priority, health, lead_id,
          team_id, start_at, target_at, archived_at, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      cloudId,
      fields.name,
      slug,
      fields.description,
      fields.state,
      fields.priority,
      fields.health,
      fields.leadId,
      primaryTeamId,
      fields.startAt,
      fields.targetAt,
      fields.archivedAt,
      now,
      now,
    );
  if (teamIds.length > 0) writeProjectTeams(sqlite, cloudId, teamIds);
  upsertIdMap(sqlite, {
    teamId: input.teamId,
    entityType: 'project',
    localId: input.localId,
    cloudId,
    clientId: input.clientId,
    localVersion: input.localVersion,
    now,
  });
  const row = getProjectRow(sqlite, cloudId)!;
  appendProjectEvent(
    sqlite,
    row,
    'create',
    projectSyncFields(sqlite, row),
    { clientId: input.clientId, deviceId: 'import', now },
    teamIds,
  );
  return { cloudId, slug, version: row.version, created: true };
}

export interface UpdateProjectInput {
  teamId: string;
  map: { localId: string; cloudId: string };
  localVersion: number;
  fields: Record<string, unknown>;
  clientId: string;
  now?: string;
}

export function updateProjectFromLocal(
  sqlite: Sqlite,
  input: UpdateProjectInput,
): { cloudId: string; version: number; changed: boolean } {
  const current = getProjectRow(sqlite, input.map.cloudId);
  if (!current) throw appError('NOT_FOUND', '映射的云端项目不存在');
  const normalized = normalizeProjectFields(input.fields);
  if (!normalized.ok) throw appError('VALIDATION_ERROR', normalized.error);
  const fields = normalized.fields;
  const now = nowIso(input.now);

  const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
  for (const [apiField, column] of Object.entries(PROJECT_FIELD_COLUMNS)) {
    const before = (current as unknown as Record<string, unknown>)[column] ?? null;
    const after = (fields as unknown as Record<string, unknown>)[apiField] ?? null;
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changes.push({ field: apiField, from: before, to: after });
    }
  }
  const nextTeams = teamIdsForProject(
    sqlite,
    resolveProjectTeamRefs(sqlite, input.teamId, fields.teamIds),
    current.team_id ?? input.teamId,
  );
  const previousTeams = projectTeamIds(sqlite, current.id);
  const teamsChanged = JSON.stringify(previousTeams) !== JSON.stringify(nextTeams);
  if (changes.length === 0 && !teamsChanged) {
    upsertIdMap(sqlite, {
      teamId: input.teamId,
      entityType: 'project',
      localId: input.map.localId,
      cloudId: current.id,
      clientId: input.clientId,
      localVersion: input.localVersion,
      now,
    });
    return { cloudId: current.id, version: current.version, changed: false };
  }

  const sets = changes.map((change) => `"${PROJECT_FIELD_COLUMNS[change.field]}" = ?`);
  const values = changes.map((change) => change.to);
  sets.push('updated_at = ?', 'version = version + 1');
  values.push(now);
  if (teamsChanged) {
    sets.push('team_id = ?');
    values.push(nextTeams[0] ?? null);
  }
  sqlite.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...values, current.id);
  if (teamsChanged) {
    writeProjectTeams(sqlite, current.id, nextTeams);
    changes.push({ field: 'teamIds', from: previousTeams, to: nextTeams });
  }
  upsertIdMap(sqlite, {
    teamId: input.teamId,
    entityType: 'project',
    localId: input.map.localId,
    cloudId: current.id,
    clientId: input.clientId,
    localVersion: input.localVersion,
    now,
  });
  const next = getProjectRow(sqlite, current.id)!;
  appendProjectEvent(
    sqlite,
    next,
    'update',
    Object.fromEntries(changes.map((change) => [change.field, change.to])),
    { clientId: input.clientId, deviceId: 'import', now },
  );
  return { cloudId: next.id, version: next.version, changed: true };
}

export function deleteProjectFromLocal(
  sqlite: Sqlite,
  projectId: string,
  context: EntityWriteContext,
): { version: number } {
  const current = getProjectRow(sqlite, projectId);
  if (!current) throw appError('NOT_FOUND', '项目不存在');
  const teams = projectTeamIds(sqlite, projectId);
  const nextVersion = current.version + 1;
  recordTombstone(sqlite, {
    entityType: 'project',
    entityId: projectId,
    teamId: teams[0] ?? current.team_id ?? '',
    version: nextVersion,
    deletedAt: nowIso(context.now),
    clientId: context.clientId,
    deviceId: context.deviceId ?? 'import',
  });
  appendSyncEventForTeams(sqlite, {
    entityType: 'project',
    entityId: projectId,
    op: 'delete',
    fields: { deleted: true, projectId, teamIds: teams },
    version: nextVersion,
    clientId: context.clientId,
    deviceId: context.deviceId ?? 'import',
    clientAt: context.now,
    at: context.now,
    teamIds: teams,
  });
  sqlite.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
  return { version: nextVersion };
}

export interface CreateMilestoneInput {
  teamId: string;
  localId: string;
  localVersion: number;
  fields: Record<string, unknown>;
  clientId: string;
  preferredCloudId?: string;
  now?: string;
}

export function createMilestoneFromLocal(
  sqlite: Sqlite,
  input: CreateMilestoneInput,
): { cloudId: string; version: number; created: boolean; projectId: string } {
  const mapped = findIdMap(sqlite, input.teamId, 'milestone', input.localId);
  if (mapped) {
    const current = getMilestoneRow(sqlite, mapped.cloudId);
    if (current) {
      return {
        cloudId: current.id,
        version: current.version,
        created: false,
        projectId: current.project_id,
      };
    }
  }
  const direct = getMilestoneRow(sqlite, input.preferredCloudId ?? input.localId);
  if (
    direct &&
    !input.preferredCloudId &&
    milestoneVisibleToTeam(sqlite, direct.id, input.teamId)
  ) {
    upsertIdMap(sqlite, {
      teamId: input.teamId,
      entityType: 'milestone',
      localId: input.localId,
      cloudId: direct.id,
      clientId: input.clientId,
      localVersion: input.localVersion,
      now: input.now,
    });
    return {
      cloudId: direct.id,
      version: direct.version,
      created: false,
      projectId: direct.project_id,
    };
  }

  const normalized = normalizeMilestoneFields(input.fields, nowIso(input.now));
  if (!normalized.ok) throw appError('VALIDATION_ERROR', normalized.error);
  const fields = normalized.fields;
  const projectId = resolveProjectRef(sqlite, input.teamId, fields.projectId);
  if (!projectId) throw appError('VALIDATION_ERROR', '里程碑缺少可映射的项目');
  const now = nowIso(input.now);
  const cloudId = input.preferredCloudId ?? randomUUID();
  const last = sqlite
    .prepare('SELECT MAX(position) AS position FROM milestones WHERE project_id = ?')
    .get(projectId) as { position: number | null };
  const position =
    input.fields['position'] === undefined || input.fields['position'] === null
      ? (last.position ?? -1) + 1
      : fields.position;
  sqlite
    .prepare(
      `INSERT INTO milestones
         (id, project_id, name, description, target_at, state, position, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      cloudId,
      projectId,
      fields.name,
      fields.description,
      fields.targetAt,
      fields.state,
      position,
      fields.createdAt,
      fields.updatedAt,
    );
  upsertIdMap(sqlite, {
    teamId: input.teamId,
    entityType: 'milestone',
    localId: input.localId,
    cloudId,
    clientId: input.clientId,
    localVersion: input.localVersion,
    now,
  });
  const row = getMilestoneRow(sqlite, cloudId)!;
  appendMilestoneEvent(
    sqlite,
    row,
    'create',
    milestoneSyncFields(row),
    { clientId: input.clientId, deviceId: 'import', now },
  );
  return { cloudId, version: row.version, created: true, projectId };
}

export interface UpdateMilestoneInput {
  teamId: string;
  map: { localId: string; cloudId: string };
  localVersion: number;
  fields: Record<string, unknown>;
  clientId: string;
  now?: string;
}

export function updateMilestoneFromLocal(
  sqlite: Sqlite,
  input: UpdateMilestoneInput,
): { cloudId: string; version: number; changed: boolean } {
  const current = getMilestoneRow(sqlite, input.map.cloudId);
  if (!current) throw appError('NOT_FOUND', '映射的云端里程碑不存在');
  const normalized = normalizeMilestoneFields(input.fields, nowIso(input.now));
  if (!normalized.ok) throw appError('VALIDATION_ERROR', normalized.error);
  const fields = normalized.fields;
  const projectId =
    resolveProjectRef(sqlite, input.teamId, fields.projectId) ?? current.project_id;
  const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
  for (const [apiField, column] of Object.entries(MILESTONE_FIELD_COLUMNS)) {
    const before = (current as unknown as Record<string, unknown>)[column] ?? null;
    const after = (fields as unknown as Record<string, unknown>)[apiField] ?? null;
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changes.push({ field: apiField, from: before, to: after });
    }
  }
  if (projectId !== current.project_id) {
    changes.push({ field: 'projectId', from: current.project_id, to: projectId });
  }
  if (changes.length === 0) {
    upsertIdMap(sqlite, {
      teamId: input.teamId,
      entityType: 'milestone',
      localId: input.map.localId,
      cloudId: current.id,
      clientId: input.clientId,
      localVersion: input.localVersion,
      now: input.now,
    });
    return { cloudId: current.id, version: current.version, changed: false };
  }
  const now = nowIso(input.now);
  const sets = changes
    .filter((change) => change.field !== 'projectId')
    .map((change) => `"${MILESTONE_FIELD_COLUMNS[change.field]}" = ?`);
  const values = changes
    .filter((change) => change.field !== 'projectId')
    .map((change) => change.to);
  if (projectId !== current.project_id) {
    sets.push('project_id = ?');
    values.push(projectId);
  }
  sets.push('updated_at = ?', 'version = version + 1');
  values.push(now);
  sqlite.prepare(`UPDATE milestones SET ${sets.join(', ')} WHERE id = ?`).run(...values, current.id);
  upsertIdMap(sqlite, {
    teamId: input.teamId,
    entityType: 'milestone',
    localId: input.map.localId,
    cloudId: current.id,
    clientId: input.clientId,
    localVersion: input.localVersion,
    now,
  });
  const next = getMilestoneRow(sqlite, current.id)!;
  appendMilestoneEvent(
    sqlite,
    next,
    'update',
    Object.fromEntries(changes.map((change) => [change.field, change.to])),
    { clientId: input.clientId, deviceId: 'import', now },
  );
  return { cloudId: next.id, version: next.version, changed: true };
}

export function deleteMilestoneFromLocal(
  sqlite: Sqlite,
  milestoneId: string,
  context: EntityWriteContext,
): { version: number } {
  const current = getMilestoneRow(sqlite, milestoneId);
  if (!current) throw appError('NOT_FOUND', '里程碑不存在');
  const nextVersion = current.version + 1;
  const affected = sqlite
    .prepare(
      `SELECT i.id, i.team_id AS teamId, i.version
         FROM issues i WHERE i.milestone_id = ?`,
    )
    .all(milestoneId) as Array<{ id: string; teamId: string; version: number }>;
  recordTombstone(sqlite, {
    entityType: 'milestone',
    entityId: milestoneId,
    teamId: projectTeamIds(sqlite, current.project_id)[0] ?? '',
    version: nextVersion,
    deletedAt: nowIso(context.now),
    clientId: context.clientId,
    deviceId: context.deviceId ?? 'import',
  });
  appendSyncEventForTeams(sqlite, {
    entityType: 'milestone',
    entityId: milestoneId,
    op: 'delete',
    fields: {
      deleted: true,
      milestoneId,
      projectId: current.project_id,
      name: current.name,
    },
    version: nextVersion,
    clientId: context.clientId,
    deviceId: context.deviceId ?? 'import',
    clientAt: context.now,
    at: context.now,
    teamIds: projectTeamIds(sqlite, current.project_id),
  });
  // 与项目服务保持一致：删除里程碑只解除关联，事项保留。
  sqlite
    .prepare(
      'UPDATE issues SET milestone_id = NULL, updated_at = ?, version = version + 1 WHERE milestone_id = ?',
    )
    .run(nowIso(context.now), milestoneId);
  for (const issue of affected) {
    appendSyncEventForTeams(sqlite, {
      entityType: 'issue',
      entityId: issue.id,
      op: 'update',
      fields: { milestoneId: null },
      version: issue.version + 1,
      clientId: context.clientId,
      deviceId: context.deviceId ?? 'import',
      clientAt: context.now,
      at: context.now,
      teamIds: [issue.teamId],
    });
  }
  sqlite.prepare('DELETE FROM milestones WHERE id = ?').run(milestoneId);
  return { version: nextVersion };
}

export interface CreateCommentInput {
  teamId: string;
  localId: string;
  localVersion: number;
  fields: Record<string, unknown>;
  clientId: string;
  now?: string;
}

export function createCommentFromLocal(
  sqlite: Sqlite,
  input: CreateCommentInput,
): { cloudId: string; version: number; created: boolean; issueId: string } {
  const mapped = findIdMap(sqlite, input.teamId, 'comment', input.localId);
  if (mapped) {
    const current = getCommentRow(sqlite, mapped.cloudId);
    if (current) {
      return {
        cloudId: current.id,
        version: current.version,
        created: false,
        issueId: current.issue_id,
      };
    }
  }
  const issueId = resolveIssueRef(sqlite, input.teamId, input.fields['issueId'] as string | null);
  if (!issueId) throw appError('VALIDATION_ERROR', '评论父事项尚未映射');
  const existing = getCommentRow(sqlite, input.localId);
  if (existing && commentVisibleToTeam(sqlite, existing.id, input.teamId)) {
    upsertIdMap(sqlite, {
      teamId: input.teamId,
      entityType: 'comment',
      localId: input.localId,
      cloudId: existing.id,
      clientId: input.clientId,
      localVersion: input.localVersion,
      now: input.now,
    });
    return {
      cloudId: existing.id,
      version: existing.version,
      created: false,
      issueId: existing.issue_id,
    };
  }

  const normalized = normalizeCommentFields(
    { ...input.fields, issueId },
    nowIso(input.now),
    input.clientId,
  );
  if (!normalized.ok) throw appError('VALIDATION_ERROR', normalized.error);
  const fields = normalized.fields;
  const cloudId = input.localId;
  const parentId = resolveCommentRef(sqlite, input.teamId, fields.parentId);
  const now = nowIso(input.now);
  sqlite
    .prepare(
      `INSERT INTO comments
         (id, issue_id, author_type, author_id, body, parent_id, edited_at,
          deleted_at, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      cloudId,
      issueId,
      fields.authorType,
      fields.authorId,
      fields.body,
      parentId,
      fields.editedAt,
      fields.deletedAt,
      fields.createdAt,
      fields.updatedAt,
    );
  upsertIdMap(sqlite, {
    teamId: input.teamId,
    entityType: 'comment',
    localId: input.localId,
    cloudId,
    clientId: input.clientId,
    localVersion: input.localVersion,
    now,
  });
  const row = getCommentRow(sqlite, cloudId)!;
  appendCommentEvent(
    sqlite,
    row,
    'create',
    { issueId, commentId: cloudId },
    { clientId: input.clientId, deviceId: 'import', now },
  );
  return { cloudId, version: row.version, created: true, issueId };
}

export interface UpdateCommentInput {
  teamId: string;
  map: { localId: string; cloudId: string };
  localVersion: number;
  fields: Record<string, unknown>;
  clientId: string;
  now?: string;
}

export function updateCommentFromLocal(
  sqlite: Sqlite,
  input: UpdateCommentInput,
): { cloudId: string; version: number; changed: boolean } {
  const current = getCommentRow(sqlite, input.map.cloudId);
  if (!current) throw appError('NOT_FOUND', '映射的云端评论不存在');
  if (current.deleted_at) throw appError('CONFLICT', '评论已删除，不能重放编辑');
  const normalized = normalizeCommentFields(
    { ...input.fields, issueId: current.issue_id },
    nowIso(input.now),
    current.author_id,
  );
  if (!normalized.ok) throw appError('VALIDATION_ERROR', normalized.error);
  const fields = normalized.fields;
  const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
  if (fields.body !== current.body) {
    changes.push({ field: 'body', from: current.body, to: fields.body });
  }
  const parentId = resolveCommentRef(sqlite, input.teamId, fields.parentId) ?? current.parent_id;
  if (parentId !== current.parent_id) {
    changes.push({ field: 'parentId', from: current.parent_id, to: parentId });
  }
  if (fields.authorType !== current.author_type) {
    changes.push({ field: 'authorType', from: current.author_type, to: fields.authorType });
  }
  if (fields.authorId !== current.author_id) {
    changes.push({ field: 'authorId', from: current.author_id, to: fields.authorId });
  }
  if (changes.length === 0) {
    upsertIdMap(sqlite, {
      teamId: input.teamId,
      entityType: 'comment',
      localId: input.map.localId,
      cloudId: current.id,
      clientId: input.clientId,
      localVersion: input.localVersion,
      now: input.now,
    });
    return { cloudId: current.id, version: current.version, changed: false };
  }
  const now = nowIso(input.now);
  const nextVersion = current.version + 1;
  sqlite
    .prepare(
      `UPDATE comments SET body = ?, parent_id = ?, author_type = ?, author_id = ?,
         edited_at = ?, updated_at = ?, version = ? WHERE id = ?`,
    )
    .run(fields.body, parentId, fields.authorType, fields.authorId, now, now, nextVersion, current.id);
  upsertIdMap(sqlite, {
    teamId: input.teamId,
    entityType: 'comment',
    localId: input.map.localId,
    cloudId: current.id,
    clientId: input.clientId,
    localVersion: input.localVersion,
    now,
  });
  const next = getCommentRow(sqlite, current.id)!;
  appendCommentEvent(
    sqlite,
    next,
    'update',
    Object.fromEntries(changes.map((change) => [change.field, change.to])),
    { clientId: input.clientId, deviceId: 'import', now },
    nextVersion,
  );
  return { cloudId: next.id, version: nextVersion, changed: true };
}

export function deleteCommentFromLocal(
  sqlite: Sqlite,
  commentId: string,
  context: EntityWriteContext,
): { version: number; deleted: boolean } {
  const current = getCommentRow(sqlite, commentId);
  if (!current) return { version: 0, deleted: false };
  if (current.deleted_at) return { version: current.version, deleted: false };
  const now = nowIso(context.now);
  const nextVersion = current.version + 1;
  sqlite
    .prepare(
      'UPDATE comments SET deleted_at = ?, deleted_by = ?, updated_at = ?, version = ? WHERE id = ?',
    )
    .run(now, context.clientId, now, nextVersion, commentId);
  const next = getCommentRow(sqlite, commentId)!;
  appendCommentEvent(
    sqlite,
    next,
    'delete',
    { deleted: true, deletedAt: now },
    { clientId: context.clientId, deviceId: context.deviceId ?? 'import', now },
    nextVersion,
  );
  return { version: nextVersion, deleted: true };
}

/** 团队映射只做「本地团队 ID → 已存在的云端团队」，不在同步链路上创建团队。 */
export function linkTeamFromLocal(
  sqlite: Sqlite,
  input: {
    teamId: string;
    localId: string;
    localVersion: number;
    fields: Record<string, unknown>;
    clientId: string;
    now?: string;
  },
): { cloudId: string; version: number; created: boolean } {
  const target = teamMappingTarget(input.fields);
  const candidates: string[] = [];
  if (target.cloudTeamId) candidates.push(target.cloudTeamId);
  if (input.teamId) candidates.push(input.teamId);
  candidates.push(input.localId);
  for (const candidate of [...new Set(candidates)]) {
    const row = sqlite
      .prepare('SELECT id, version FROM teams WHERE id = ?')
      .get(candidate) as { id: string; version: number } | undefined;
    if (!row) continue;
    upsertIdMap(sqlite, {
      teamId: row.id,
      entityType: 'team',
      localId: input.localId,
      cloudId: row.id,
      clientId: input.clientId,
      localVersion: input.localVersion,
      now: input.now,
    });
    return { cloudId: row.id, version: row.version, created: false };
  }
  if (target.key) {
    const rows = sqlite
      .prepare('SELECT id, version FROM teams WHERE key = ? ORDER BY created_at ASC, id ASC LIMIT 2')
      .all(target.key) as Array<{ id: string; version: number }>;
    if (rows.length > 1) {
      throw appError('CONFLICT', `团队 key ${target.key} 对应多个云端团队，请提供 cloudTeamId`, {
        key: target.key,
      });
    }
    const row = rows[0];
    if (row) {
      upsertIdMap(sqlite, {
        teamId: row.id,
        entityType: 'team',
        localId: input.localId,
        cloudId: row.id,
        clientId: input.clientId,
        localVersion: input.localVersion,
        now: input.now,
      });
      return { cloudId: row.id, version: row.version, created: false };
    }
  }
  throw appError('NOT_FOUND', '云端不存在可映射的团队，请先在云端创建团队');
}

/** 评论规范化结果中参与 diff 的纯值（供导入预览复用）。 */
export function comparableCommentFields(
  fields: NormalizedCommentFields,
): Record<string, unknown> {
  return {
    body: fields.body,
    authorType: fields.authorType,
    authorId: fields.authorId,
    parentId: fields.parentId,
  };
}
