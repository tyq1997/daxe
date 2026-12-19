/**
 * AND-8 / TAN-11175：可预览的首次导入与完整导出（本地库副本 → 云端）。
 *
 * - `previewImport` 只读：逐条给出 create / link / update / skip / conflict / error；
 * - `applyImport` 按 `sync_id_map` 幂等，并按 team → project → milestone → issue →
 *   comment 的依赖顺序应用；同一份本地库副本导入两次、换 clientId 再导入都不会重复；
 * - 本地 projectId / milestoneId / parentId / 评论 issueId 全部按
 *   `(team_id, entity_type, local_id)` 解析为云端 ID，不再跨端丢项目/里程碑；
 * - 导出按团队分页，可选择 team/project/milestone/issue/comment 五类实体，
 *   默认仍只导出 issue（兼容 AND-8 客户端）。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { allocateIssueIdentifier, observeIssueIdentifier } from '../issues/identifier.ts';
import { appendSyncEvent } from './events.ts';
import { findIdMap, isSyncIdEntityType, upsertIdMap, type SyncIdEntityType, type SyncIdMapRow } from './id-map.ts';
import {
  ISSUE_FIELD_COLUMNS,
  normalizeCommentFields,
  normalizeIssueFields,
  normalizeMilestoneFields,
  normalizeProjectFields,
  type NormalizedIssueFields,
  type NormalizedProjectFields,
} from './fields.ts';
import {
  createCommentFromLocal,
  createMilestoneFromLocal,
  createProjectFromLocal,
  commentVisibleToTeam,
  getCommentRow,
  getMilestoneRow,
  getProjectRow,
  linkTeamFromLocal,
  milestoneVisibleToTeam,
  projectVisibleToTeam,
  resolveCommentRef,
  resolveIssueRef,
  resolveMilestoneRef,
  resolveProjectRef,
  resolveProjectTeamRefs,
  updateCommentFromLocal,
  updateMilestoneFromLocal,
  updateProjectFromLocal,
} from './entities.ts';

const MAX_IMPORT_ITEMS = 2000;

export const IMPORT_ENTITY_TYPES = [
  'team',
  'project',
  'milestone',
  'issue',
  'comment',
] as const;
export type ImportEntityType = (typeof IMPORT_ENTITY_TYPES)[number];

export interface LocalSyncItem {
  entityType: ImportEntityType;
  localId: string;
  localVersion: number;
  fields: Record<string, unknown>;
}

/** AND-8 兼容别名：items 仍是同一种结构，只是 entityType 可以是五类实体。 */
export type LocalIssueItem = LocalSyncItem;

export interface ImportPreviewInput {
  clientId: string;
  teamId: string;
  items: LocalSyncItem[];
}

export interface ImportPreviewItem {
  entityType: ImportEntityType;
  localId: string;
  localVersion: number;
  action: 'create' | 'link' | 'update' | 'skip' | 'conflict' | 'error';
  title: string | null;
  identifier: string | null;
  cloudId?: string;
  cloudVersion?: number;
  reason?: string;
}

export interface ImportCounts {
  create: number;
  link: number;
  update: number;
  skip: number;
  conflict: number;
  error: number;
}

export interface ImportPreview {
  previewToken: string;
  teamId: string;
  counts: ImportCounts;
  items: ImportPreviewItem[];
}

export type ImportResolution = 'local' | 'cloud';

export interface ImportApplyInput extends ImportPreviewInput {
  previewToken?: string;
  /** 冲突逐条选择：键优先用 `${entityType}:${localId}`，兼容旧客户端的 localId。 */
  resolutions?: Record<string, ImportResolution>;
}

export interface ImportApplyItem {
  entityType: ImportEntityType;
  localId: string;
  action: ImportPreviewItem['action'];
  cloudId?: string;
  identifier?: string;
  version?: number;
  error?: string;
}

export interface ImportApplyResult {
  applied: number;
  created: number;
  linked: number;
  updated: number;
  skipped: number;
  conflict: number;
  results: ImportApplyItem[];
}

export interface LocalExportPage {
  teamId: string;
  items: LocalSyncItem[];
  hasMore: boolean;
  total: number;
  cursor: number;
  counts: Partial<Record<ImportEntityType, number>>;
}

interface IssueRow {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  state: string;
  priority: string;
  assignee_type: string | null;
  assignee_id: string | null;
  project_id: string | null;
  milestone_id: string | null;
  parent_id: string | null;
  estimate: number | null;
  due_at: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

const ISSUE_COLUMNS = `i.id, i.identifier, i.title, i.description, i.state, i.priority,
  i.assignee_type, i.assignee_id, i.project_id, i.milestone_id, i.parent_id,
  i.estimate, i.due_at, i.archived_at, i.created_at, i.updated_at, i.version`;

function issueApiFields(row: IssueRow, teamId: string): Record<string, unknown> {
  return {
    teamId,
    identifier: row.identifier,
    title: row.title,
    description: row.description,
    state: row.state,
    priority: row.priority,
    assigneeType: row.assignee_type,
    assigneeId: row.assignee_id,
    projectId: row.project_id,
    milestoneId: row.milestone_id,
    parentId: row.parent_id,
    estimate: row.estimate,
    dueAt: row.due_at,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getIssue(sqlite: DbHandle['sqlite'], id: string): IssueRow | undefined {
  return sqlite.prepare(`SELECT ${ISSUE_COLUMNS} FROM issues i WHERE i.id = ?`).get(id) as
    | IssueRow
    | undefined;
}

function getIssueForTeam(
  sqlite: DbHandle['sqlite'],
  id: string,
  teamId: string,
): IssueRow | undefined {
  return sqlite
    .prepare(`SELECT ${ISSUE_COLUMNS} FROM issues i WHERE i.id = ? AND i.team_id = ?`)
    .get(id, teamId) as IssueRow | undefined;
}

/* ------------------------------------------------------------------ *
 * 导出
 * ------------------------------------------------------------------ */

export interface ExportOptions {
  offset?: number;
  limit?: number;
  updatedSince?: string;
  entityTypes?: ImportEntityType[];
}

const ENTITY_ORDER: ImportEntityType[] = [...IMPORT_ENTITY_TYPES];

function selectedTypes(input: ImportEntityType[] | undefined): ImportEntityType[] {
  if (!input || input.length === 0) return ['issue'];
  const wanted = new Set(input.filter((type) => isSyncIdEntityType(type)));
  return ENTITY_ORDER.filter((type) => wanted.has(type));
}

function projectScopeSql(alias = 'p'): string {
  return `(${alias}.team_id = ? OR EXISTS (
    SELECT 1 FROM project_teams pt WHERE pt.project_id = ${alias}.id AND pt.team_id = ?
  ))`;
}

function countExportRows(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  type: ImportEntityType,
  updatedSince: string | null,
): number {
  const since = updatedSince ? ' AND x.updated_at >= ?' : '';
  const params = (): unknown[] => (updatedSince ? [teamId, updatedSince] : [teamId]);
  if (type === 'team') {
    return Number(
      (
        sqlite
          .prepare(`SELECT COUNT(*) AS n FROM teams x WHERE x.id = ?${updatedSince ? ' AND x.created_at >= ?' : ''}`)
          .get(...params()) as { n: number }
      ).n,
    );
  }
  if (type === 'project') {
    return Number(
      (
        sqlite
          .prepare(
            `SELECT COUNT(*) AS n FROM projects x
              WHERE ${projectScopeSql('x')}
                AND NOT EXISTS (SELECT 1 FROM sync_tombstones t
                                 WHERE t.entity_type = 'project' AND t.entity_id = x.id)${since}`,
          )
          .get(teamId, teamId, ...(updatedSince ? [updatedSince] : [])) as { n: number }
      ).n,
    );
  }
  if (type === 'milestone') {
    return Number(
      (
        sqlite
          .prepare(
            `SELECT COUNT(*) AS n FROM milestones x
              WHERE EXISTS (SELECT 1 FROM projects p WHERE p.id = x.project_id AND ${projectScopeSql()})
                AND NOT EXISTS (SELECT 1 FROM sync_tombstones t
                                 WHERE t.entity_type = 'milestone' AND t.entity_id = x.id)${since}`,
          )
          .get(teamId, teamId, ...(updatedSince ? [updatedSince] : [])) as { n: number }
      ).n,
    );
  }
  if (type === 'issue') {
    return Number(
      (
        sqlite
          .prepare(
            `SELECT COUNT(*) AS n FROM issues x
              WHERE x.team_id = ?
                AND NOT EXISTS (SELECT 1 FROM sync_tombstones t
                                 WHERE t.entity_type = 'issue' AND t.entity_id = x.id)${since}`,
          )
          .get(...params()) as { n: number }
      ).n,
    );
  }
  return Number(
    (
      sqlite
        .prepare(
          `SELECT COUNT(*) AS n FROM comments x
            JOIN issues i ON i.id = x.issue_id
            WHERE i.team_id = ? AND x.deleted_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM sync_tombstones t
                               WHERE t.entity_type = 'issue' AND t.entity_id = i.id)${since}`,
        )
        .get(...params()) as { n: number }
    ).n,
  );
}

function exportRows(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  type: ImportEntityType,
  updatedSince: string | null,
  limit: number,
  offset: number,
): LocalSyncItem[] {
  const since = updatedSince ? ' AND x.updated_at >= ?' : '';
  const tail = [...(updatedSince ? [updatedSince] : []), limit, offset];
  if (type === 'team') {
    const rows = sqlite
      .prepare(
        `SELECT x.id, x.name, x.key, x.icon, x.timezone, x.cycle_length_days AS cycleLengthDays,
                x.created_at AS createdAt, x.updated_at AS updatedAt
           FROM teams x WHERE x.id = ?${updatedSince ? ' AND x.created_at >= ?' : ''}
          LIMIT ? OFFSET ?`,
      )
      .all(teamId, ...tail) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      entityType: 'team',
      localId: String(row['id']),
      localVersion: 1,
      fields: { ...row },
    }));
  }
  if (type === 'project') {
    const rows = sqlite
      .prepare(
        `SELECT x.id, x.name, x.slug, x.description, x.state, x.priority, x.health,
                x.lead_id AS leadId, x.team_id AS teamId, x.start_at AS startAt,
                x.target_at AS targetAt, x.archived_at AS archivedAt,
                x.created_at AS createdAt, x.updated_at AS updatedAt, x.version
           FROM projects x
          WHERE ${projectScopeSql('x')}
            AND NOT EXISTS (SELECT 1 FROM sync_tombstones t
                             WHERE t.entity_type = 'project' AND t.entity_id = x.id)${since}
          ORDER BY x.updated_at ASC, x.id ASC
          LIMIT ? OFFSET ?`,
      )
      .all(teamId, teamId, ...tail) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const id = String(row['id']);
      const teamIds = (
        sqlite
          .prepare('SELECT team_id AS teamId FROM project_teams WHERE project_id = ? ORDER BY team_id')
          .all(id) as Array<{ teamId: string }>
      ).map((item) => item.teamId);
      return {
        entityType: 'project',
        localId: id,
        localVersion: Number(row['version'] ?? 1),
        fields: { ...row, teamIds },
      };
    });
  }
  if (type === 'milestone') {
    const rows = sqlite
      .prepare(
        `SELECT x.id, x.project_id AS projectId, x.name, x.description,
                x.target_at AS targetAt, x.state, x.position,
                x.created_at AS createdAt, x.updated_at AS updatedAt, x.version
           FROM milestones x
          WHERE EXISTS (SELECT 1 FROM projects p WHERE p.id = x.project_id AND ${projectScopeSql()})
            AND NOT EXISTS (SELECT 1 FROM sync_tombstones t
                             WHERE t.entity_type = 'milestone' AND t.entity_id = x.id)${since}
          ORDER BY x.updated_at ASC, x.id ASC
          LIMIT ? OFFSET ?`,
      )
      .all(teamId, teamId, ...tail) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      entityType: 'milestone',
      localId: String(row['id']),
      localVersion: Number(row['version'] ?? 1),
      fields: { ...row },
    }));
  }
  if (type === 'issue') {
    const rows = sqlite
      .prepare(
        `SELECT ${ISSUE_COLUMNS}
           FROM issues i
          WHERE i.team_id = ?
            AND NOT EXISTS (SELECT 1 FROM sync_tombstones t
                             WHERE t.entity_type = 'issue' AND t.entity_id = i.id)${since}
          ORDER BY i.updated_at ASC, i.id ASC
          LIMIT ? OFFSET ?`,
      )
      .all(teamId, ...tail) as IssueRow[];
    return rows.map((row) => ({
      entityType: 'issue',
      localId: row.id,
      localVersion: Number(row.version),
      fields: issueApiFields(row, teamId),
    }));
  }
  const rows = sqlite
    .prepare(
      `SELECT x.id, x.issue_id AS issueId, x.author_type AS authorType,
              x.author_id AS authorId, x.body, x.parent_id AS parentId,
              x.edited_at AS editedAt, x.created_at AS createdAt,
              x.updated_at AS updatedAt, x.version
         FROM comments x
         JOIN issues i ON i.id = x.issue_id
        WHERE i.team_id = ? AND x.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM sync_tombstones t
                           WHERE t.entity_type = 'issue' AND t.entity_id = i.id)${since}
        ORDER BY x.updated_at ASC, x.id ASC
        LIMIT ? OFFSET ?`,
    )
    .all(teamId, ...tail) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    entityType: 'comment',
    localId: String(row['id']),
    localVersion: Number(row['version'] ?? 1),
    fields: { ...row },
  }));
}

/** 桌面服务变更出口：按团队分页导出指定实体；默认只导出 issue。 */
export function exportLocalSync(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  options: ExportOptions = {},
): LocalExportPage {
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const limit = Math.min(2000, Math.max(1, Math.trunc(options.limit ?? 500)));
  const updatedSince = options.updatedSince?.trim() || null;
  const types = selectedTypes(options.entityTypes);
  const counts: Partial<Record<ImportEntityType, number>> = {};
  for (const type of types) {
    counts[type] = countExportRows(sqlite, teamId, type, updatedSince);
  }
  const total = types.reduce((sum, type) => sum + (counts[type] ?? 0), 0);
  const start = Math.min(offset, total);
  const end = Math.min(start + limit, total);
  const items: LocalSyncItem[] = [];
  let cursorTypeOffset = 0;
  for (const type of types) {
    const typeCount = counts[type] ?? 0;
    const typeStart = cursorTypeOffset;
    cursorTypeOffset += typeCount;
    const localStart = Math.max(0, start - typeStart);
    const localEnd = Math.min(typeCount, end - typeStart);
    if (localEnd <= localStart) continue;
    items.push(
      ...exportRows(sqlite, teamId, type, updatedSince, localEnd - localStart, localStart),
    );
  }
  const cursor = Number(
    (
      sqlite
        .prepare('SELECT MAX(seq) AS seq FROM sync_changes WHERE team_id = ?')
        .get(teamId) as { seq: number | null }
    ).seq ?? 0,
  );
  return {
    teamId,
    items,
    hasMore: end < total,
    total,
    cursor,
    counts,
  };
}

/** AND-8 兼容：只导出事项。 */
export function exportLocalIssues(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  options: { offset?: number; limit?: number; updatedSince?: string } = {},
): Omit<LocalExportPage, 'counts'> {
  const page = exportLocalSync(sqlite, teamId, { ...options, entityTypes: ['issue'] });
  return {
    teamId: page.teamId,
    items: page.items,
    hasMore: page.hasMore,
    total: page.total,
    cursor: page.cursor,
  };
}

/* ------------------------------------------------------------------ *
 * 预览
 * ------------------------------------------------------------------ */

function normalizedForItem(item: LocalSyncItem): NormalizedIssueFields | null {
  if (item.entityType !== 'issue') return null;
  const result = normalizeIssueFields(item.fields);
  return result.ok ? result.fields : null;
}

function issueDiff(
  current: IssueRow,
  fields: NormalizedIssueFields,
  resolved: { projectId: string | null; milestoneId: string | null; parentId: string | null },
): Record<string, unknown> {
  const pairs: Array<[string, unknown, unknown]> = [
    ['title', current.title, fields.title],
    ['description', current.description, fields.description],
    ['state', current.state, fields.state],
    ['priority', current.priority, fields.priority],
    ['assigneeType', current.assignee_type, fields.assigneeType],
    ['assigneeId', current.assignee_id, fields.assigneeId],
    ['projectId', current.project_id, resolved.projectId],
    ['milestoneId', current.milestone_id, resolved.milestoneId],
    ['parentId', current.parent_id, resolved.parentId],
    ['estimate', current.estimate, fields.estimate],
    ['dueAt', current.due_at, fields.dueAt],
  ];
  const diff: Record<string, unknown> = {};
  for (const [field, before, after] of pairs) {
    if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) diff[field] = after;
  }
  return diff;
}

function findByIdentifier(
  sqlite: DbHandle['sqlite'],
  identifier: string,
): { id: string; team_id: string; title: string } | undefined {
  return sqlite
    .prepare('SELECT id, team_id, title FROM issues WHERE identifier = ?')
    .get(identifier) as { id: string; team_id: string; title: string } | undefined;
}

function projectDiff(
  sqlite: DbHandle['sqlite'],
  current: NonNullable<ReturnType<typeof getProjectRow>>,
  fields: NormalizedProjectFields,
  resolvedTeamIds: string[],
): Record<string, unknown> {
  const pairs: Array<[string, unknown, unknown]> = [
    ['name', current.name, fields.name],
    ['description', current.description, fields.description],
    ['state', current.state, fields.state],
    ['priority', current.priority, fields.priority],
    ['health', current.health, fields.health],
    ['leadId', current.lead_id, fields.leadId],
    ['startAt', current.start_at, fields.startAt],
    ['targetAt', current.target_at, fields.targetAt],
    ['archivedAt', current.archived_at, fields.archivedAt],
  ];
  const diff: Record<string, unknown> = {};
  for (const [field, before, after] of pairs) {
    if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) diff[field] = after;
  }
  const teams = (
    sqlite
      .prepare('SELECT team_id AS teamId FROM project_teams WHERE project_id = ? ORDER BY team_id')
      .all(current.id) as Array<{ teamId: string }>
  ).map((row) => row.teamId);
  if (JSON.stringify(teams) !== JSON.stringify(resolvedTeamIds)) {
    diff['teamIds'] = resolvedTeamIds;
  }
  return diff;
}

function inspectItem(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  item: LocalSyncItem,
): ImportPreviewItem {
  const base: ImportPreviewItem = {
    entityType: item.entityType,
    localId: item.localId,
    localVersion: item.localVersion,
    action: 'error',
    title: typeof item.fields['title'] === 'string' ? String(item.fields['title']) : null,
    identifier:
      typeof item.fields['identifier'] === 'string' ? String(item.fields['identifier']) : null,
  };
  if (!item.localId.trim()) return { ...base, reason: '本地 ID 为空' };
  if (!Number.isFinite(item.localVersion) || item.localVersion < 0) {
    return { ...base, reason: '本地版本不合法' };
  }
  if (!isSyncIdEntityType(item.entityType)) return { ...base, reason: '未知实体类型' };

  if (item.entityType === 'team') return inspectTeam(sqlite, teamId, item, base);
  if (item.entityType === 'project') return inspectProject(sqlite, teamId, item, base);
  if (item.entityType === 'milestone') return inspectMilestone(sqlite, teamId, item, base);
  if (item.entityType === 'comment') return inspectComment(sqlite, teamId, item, base);

  const normalized = normalizedForItem(item);
  if (!normalized) {
    const result = normalizeIssueFields(item.fields);
    return { ...base, reason: result.ok ? '字段不合法' : result.error };
  }
  base.title = normalized.title;
  base.identifier = normalized.identifier;
  const resolved = {
    projectId: resolveProjectRef(sqlite, teamId, normalized.projectId),
    milestoneId: resolveMilestoneRef(sqlite, teamId, normalized.milestoneId),
    parentId: resolveIssueRef(sqlite, teamId, normalized.parentId),
  };

  const mapped: SyncIdMapRow | undefined = findIdMap(sqlite, teamId, 'issue', item.localId);
  if (mapped) {
    const current = getIssue(sqlite, mapped.cloudId);
    if (!current) {
      return {
        ...base,
        action: 'create',
        cloudId: mapped.cloudId,
        reason: '映射仍在但云端事项已删除，将用原云端 ID 重建',
      };
    }
    const diff = issueDiff(current, normalized, resolved);
    if (Object.keys(diff).length === 0) {
      return {
        ...base,
        action: 'skip',
        cloudId: current.id,
        cloudVersion: current.version,
        reason: '已导入且内容一致',
      };
    }
    if (item.localVersion > mapped.localVersion) {
      return {
        ...base,
        action: 'update',
        cloudId: current.id,
        cloudVersion: current.version,
        reason: '本地有更新',
      };
    }
    return {
      ...base,
      action: 'conflict',
      cloudId: current.id,
      cloudVersion: current.version,
      reason: '本地版本未推进但内容不同，云端可能已被其它端修改',
    };
  }

  const direct = sqlite
    .prepare(`SELECT ${ISSUE_COLUMNS} FROM issues i WHERE i.id = ? AND i.team_id = ?`)
    .get(item.localId, teamId) as IssueRow | undefined;
  if (direct) {
    return {
      ...base,
      action: 'link',
      cloudId: direct.id,
      cloudVersion: direct.version,
      reason: '云端已存在同 ID 事项，建立映射即可',
    };
  }

  if (normalized.identifier) {
    const duplicate = findByIdentifier(sqlite, normalized.identifier);
    if (duplicate) {
      return duplicate.team_id === teamId
        ? {
            ...base,
            action: 'conflict',
            cloudId: duplicate.id,
            reason: `编号 ${normalized.identifier} 已被其它事项占用`,
          }
        : {
            ...base,
            action: 'conflict',
            reason: `编号 ${normalized.identifier} 已被其它团队占用`,
          };
    }
  }
  return { ...base, action: 'create', reason: '云端不存在，将新建' };
}

function inspectTeam(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  item: LocalSyncItem,
  base: ImportPreviewItem,
): ImportPreviewItem {
  const mapped = findIdMap(sqlite, teamId, 'team', item.localId);
  if (mapped) {
    const row = sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(mapped.cloudId) as
      | { id: string }
      | undefined;
    if (row) {
      return { ...base, action: 'skip', cloudId: row.id, reason: '团队映射已存在' };
    }
  }
  const target =
    (typeof item.fields['cloudTeamId'] === 'string' ? item.fields['cloudTeamId'] : null) ??
    (typeof item.fields['teamId'] === 'string' ? item.fields['teamId'] : null);
  const candidates = [target, teamId, item.localId].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  for (const candidate of candidates) {
    const row = sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(candidate) as
      | { id: string }
      | undefined;
    if (row) {
      return {
        ...base,
        action: 'link',
        cloudId: row.id,
        reason: '建立本地团队到云端团队的映射',
      };
    }
  }
  if (typeof item.fields['key'] === 'string') {
    const rows = sqlite
      .prepare('SELECT id FROM teams WHERE key = ? ORDER BY created_at ASC, id ASC LIMIT 2')
      .all(item.fields['key']) as Array<{ id: string }>;
    if (rows.length === 1) {
      return { ...base, action: 'link', cloudId: rows[0]!.id, reason: '按团队 key 建立映射' };
    }
  }
  return {
    ...base,
    action: 'conflict',
    reason: '云端不存在可映射的团队，请先在云端创建团队或传 cloudTeamId',
  };
}

function inspectProject(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  item: LocalSyncItem,
  base: ImportPreviewItem,
): ImportPreviewItem {
  const normalized = normalizeProjectFields(item.fields);
  if (!normalized.ok) return { ...base, reason: normalized.error };
  base.title = normalized.fields.name;
  const mapped = findIdMap(sqlite, teamId, 'project', item.localId);
  if (mapped) {
    const current = getProjectRow(sqlite, mapped.cloudId);
    if (!current) {
      return {
        ...base,
        action: 'create',
        cloudId: mapped.cloudId,
        reason: '映射仍在但云端项目已删除，将重建',
      };
    }
    const diff = projectDiff(
      sqlite,
      current,
      normalized.fields,
      resolveProjectTeamRefs(sqlite, teamId, normalized.fields.teamIds),
    );
    if (Object.keys(diff).length === 0) {
      return {
        ...base,
        action: 'skip',
        cloudId: current.id,
        cloudVersion: current.version,
        reason: '已导入且内容一致',
      };
    }
    if (item.localVersion > mapped.localVersion) {
      return {
        ...base,
        action: 'update',
        cloudId: current.id,
        cloudVersion: current.version,
        reason: '本地有更新',
      };
    }
    return {
      ...base,
      action: 'conflict',
      cloudId: current.id,
      cloudVersion: current.version,
      reason: '本地版本未推进但内容不同',
    };
  }
  const directProject = getProjectRow(sqlite, item.localId);
  const direct =
    directProject && projectVisibleToTeam(sqlite, directProject.id, teamId)
      ? directProject
      : undefined;
  if (direct) {
    return { ...base, action: 'link', cloudId: direct.id, cloudVersion: direct.version, reason: '云端已有同 ID 项目' };
  }
  if (normalized.fields.slug) {
    const duplicate = sqlite.prepare('SELECT id FROM projects WHERE slug = ?').get(
      normalized.fields.slug,
    ) as { id: string } | undefined;
    if (duplicate) {
      return {
        ...base,
        action: 'conflict',
        cloudId: duplicate.id,
        reason: `项目 slug ${normalized.fields.slug} 已被占用`,
      };
    }
  }
  return { ...base, action: 'create', reason: '云端不存在，将新建项目' };
}

function inspectMilestone(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  item: LocalSyncItem,
  base: ImportPreviewItem,
): ImportPreviewItem {
  const normalized = normalizeMilestoneFields(item.fields);
  if (!normalized.ok) return { ...base, reason: normalized.error };
  base.title = normalized.fields.name;
  if (!normalized.fields.projectId) {
    return { ...base, action: 'error', reason: '里程碑缺少所属项目' };
  }
  const mapped = findIdMap(sqlite, teamId, 'milestone', item.localId);
  if (mapped) {
    const current = getMilestoneRow(sqlite, mapped.cloudId);
    if (!current) {
      return {
        ...base,
        action: 'create',
        cloudId: mapped.cloudId,
        reason: '映射仍在但云端里程碑已删除，将重建',
      };
    }
    const pairs: Array<[string, unknown, unknown]> = [
      ['name', current.name, normalized.fields.name],
      ['description', current.description, normalized.fields.description],
      ['targetAt', current.target_at, normalized.fields.targetAt],
      ['state', current.state, normalized.fields.state],
      ['position', current.position, normalized.fields.position],
    ];
    const diff = pairs.filter(
      ([, before, after]) => JSON.stringify(before ?? null) !== JSON.stringify(after ?? null),
    );
    if (diff.length === 0) {
      return {
        ...base,
        action: 'skip',
        cloudId: current.id,
        cloudVersion: current.version,
        reason: '已导入且内容一致',
      };
    }
    if (item.localVersion > mapped.localVersion) {
      return {
        ...base,
        action: 'update',
        cloudId: current.id,
        cloudVersion: current.version,
        reason: '本地有更新',
      };
    }
    return {
      ...base,
      action: 'conflict',
      cloudId: current.id,
      cloudVersion: current.version,
      reason: '本地版本未推进但内容不同',
    };
  }
  const directMilestone = getMilestoneRow(sqlite, item.localId);
  const direct =
    directMilestone && milestoneVisibleToTeam(sqlite, directMilestone.id, teamId)
      ? directMilestone
      : undefined;
  if (direct) {
    return { ...base, action: 'link', cloudId: direct.id, cloudVersion: direct.version, reason: '云端已有同 ID 里程碑' };
  }
  return { ...base, action: 'create', reason: '云端不存在，将新建里程碑' };
}

function inspectComment(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  item: LocalSyncItem,
  base: ImportPreviewItem,
): ImportPreviewItem {
  const localIssueId =
    typeof item.fields['issueId'] === 'string' ? item.fields['issueId'] : null;
  if (!localIssueId) return { ...base, action: 'error', reason: '评论缺少父事项' };
  // 同批导入时父事项可能还没写入；apply 按 issue → comment 顺序执行，这里仍按
  // create 预览，最终由 apply 的事务内映射解析失败时逐条报错。
  const issueId = resolveIssueRef(sqlite, teamId, localIssueId) ?? localIssueId;
  const normalized = normalizeCommentFields(
    { ...item.fields, issueId },
    new Date().toISOString(),
    'local-user',
  );
  if (!normalized.ok) return { ...base, reason: normalized.error };
  base.title = normalized.fields.body.slice(0, 120);
  const mapped = findIdMap(sqlite, teamId, 'comment', item.localId);
  if (mapped) {
    const current = getCommentRow(sqlite, mapped.cloudId);
    if (!current) {
      return { ...base, action: 'create', cloudId: mapped.cloudId, reason: '映射仍在但云端评论已删除，将重建' };
    }
    const parentId =
      resolveCommentRef(sqlite, teamId, normalized.fields.parentId) ?? current.parent_id;
    const same =
      current.body === normalized.fields.body &&
      current.author_type === normalized.fields.authorType &&
      current.author_id === normalized.fields.authorId &&
      current.parent_id === parentId;
    if (same) {
      return {
        ...base,
        action: 'skip',
        cloudId: current.id,
        cloudVersion: current.version,
        reason: '已导入且内容一致',
      };
    }
    if (item.localVersion > mapped.localVersion) {
      return {
        ...base,
        action: 'update',
        cloudId: current.id,
        cloudVersion: current.version,
        reason: '本地有更新',
      };
    }
    return {
      ...base,
      action: 'conflict',
      cloudId: current.id,
      cloudVersion: current.version,
      reason: '本地版本未推进但内容不同',
    };
  }
  const directComment = getCommentRow(sqlite, item.localId);
  const direct =
    directComment && commentVisibleToTeam(sqlite, directComment.id, teamId)
      ? directComment
      : undefined;
  if (direct) {
    return { ...base, action: 'link', cloudId: direct.id, cloudVersion: direct.version, reason: '云端已有同 ID 评论' };
  }
  return { ...base, action: 'create', reason: '云端不存在，将新建评论' };
}

export function previewTokenFor(input: ImportPreviewInput): string {
  const canonical = JSON.stringify({
    teamId: input.teamId,
    clientId: input.clientId,
    items: [...input.items]
      .map((item) => ({
        entityType: item.entityType,
        localId: item.localId,
        localVersion: item.localVersion,
        fields: item.fields,
      }))
      .sort((a, b) =>
        a.entityType === b.entityType
          ? a.localId.localeCompare(b.localId)
          : a.entityType.localeCompare(b.entityType),
      ),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function previewImport(
  sqlite: DbHandle['sqlite'],
  input: ImportPreviewInput,
): ImportPreview {
  if (input.items.length > MAX_IMPORT_ITEMS) {
    throw appError('VALIDATION_ERROR', `单次最多预览 ${MAX_IMPORT_ITEMS} 条`);
  }
  const counts: ImportCounts = { create: 0, link: 0, update: 0, skip: 0, conflict: 0, error: 0 };
  const items = input.items.map((item) => {
    const preview = inspectItem(sqlite, input.teamId, item);
    counts[preview.action] += 1;
    return preview;
  });
  return {
    previewToken: previewTokenFor(input),
    teamId: input.teamId,
    counts,
    items,
  };
}

/* ------------------------------------------------------------------ *
 * 事项写入（push create/update 与 import apply 共用）
 * ------------------------------------------------------------------ */

function uniqueIdentifier(sqlite: DbHandle['sqlite'], base: string): string {
  if (!findByIdentifier(sqlite, base)) return base;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`;
    if (!findByIdentifier(sqlite, candidate)) return candidate;
  }
  return `${base}-${randomUUID().slice(0, 8)}`;
}

function resolvedIssueFields(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  fields: NormalizedIssueFields,
): NormalizedIssueFields & {
  resolvedProjectId: string | null;
  resolvedMilestoneId: string | null;
  resolvedParentId: string | null;
} {
  return {
    ...fields,
    resolvedProjectId: resolveProjectRef(sqlite, teamId, fields.projectId),
    resolvedMilestoneId: resolveMilestoneRef(sqlite, teamId, fields.milestoneId),
    resolvedParentId: resolveIssueRef(sqlite, teamId, fields.parentId),
  };
}

export interface CreateIssueFromLocalInput {
  teamId: string;
  localId: string;
  localVersion: number;
  fields: Record<string, unknown>;
  clientId: string;
  /** 映射缺失但云端已有指定 ID 时复用它（重建被删实体）。 */
  preferredCloudId?: string;
  /** 编号冲突时自动加后缀（用户选择保留本地）。 */
  forceNewIdentifier?: boolean;
  now?: string;
}

export interface CreateIssueFromLocalResult {
  cloudId: string;
  identifier: string;
  version: number;
  created: boolean;
}

/**
 * 创建云端事项并写映射与 create 事件；幂等入口。
 * 调用方负责外层事务（push 或 import apply 已经在事务内）。
 */
export function createIssueFromLocal(
  sqlite: DbHandle['sqlite'],
  input: CreateIssueFromLocalInput,
): CreateIssueFromLocalResult {
  const existingMap = findIdMap(sqlite, input.teamId, 'issue', input.localId);
  if (existingMap) {
    const current = getIssue(sqlite, existingMap.cloudId);
    if (current) {
      return {
        cloudId: current.id,
        identifier: current.identifier,
        version: current.version,
        created: false,
      };
    }
  }

  const normalized = normalizeIssueFields(input.fields, input.now);
  if (!normalized.ok) throw appError('VALIDATION_ERROR', normalized.error);
  const fields = resolvedIssueFields(sqlite, input.teamId, normalized.fields);

  // 云端已有同 ID 事项：只建映射，不复制。
  const direct = getIssueForTeam(sqlite, input.localId, input.teamId);
  if (direct && !input.preferredCloudId) {
    upsertIdMap(sqlite, {
      teamId: input.teamId,
      entityType: 'issue',
      localId: input.localId,
      cloudId: direct.id,
      clientId: input.clientId,
      localVersion: input.localVersion,
      now: input.now,
    });
    return {
      cloudId: direct.id,
      identifier: direct.identifier,
      version: direct.version,
      created: false,
    };
  }

  let identifier = fields.identifier ?? allocateIssueIdentifier(sqlite, input.teamId);
  if (fields.identifier) {
    const duplicate = findByIdentifier(sqlite, identifier);
    if (duplicate) {
      if (!input.forceNewIdentifier) {
        throw appError('CONFLICT', `编号 ${identifier} 已被占用`, {
          identifier,
          existingId: duplicate.id,
        });
      }
      identifier = uniqueIdentifier(sqlite, identifier);
    }
  }

  const cloudId = input.preferredCloudId ?? randomUUID();
  const now = input.now ?? new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO issues
         (id, identifier, title, description, state, priority,
          assignee_type, assignee_id, creator_type, creator_id, team_id,
          project_id, milestone_id, parent_id, estimate, due_at, archived_at,
          created_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'user', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      cloudId,
      identifier,
      fields.title,
      fields.description,
      fields.state,
      fields.priority,
      fields.assigneeType,
      fields.assigneeId,
      input.clientId,
      input.teamId,
      fields.resolvedProjectId,
      fields.resolvedMilestoneId,
      fields.resolvedParentId,
      fields.estimate,
      fields.dueAt,
      fields.archivedAt,
      fields.createdAt,
      fields.updatedAt,
    );

  upsertIdMap(sqlite, {
    teamId: input.teamId,
    entityType: 'issue',
    localId: input.localId,
    cloudId,
    clientId: input.clientId,
    localVersion: input.localVersion,
    now,
  });

  observeIssueIdentifier(sqlite, input.teamId, identifier);

  const row = getIssue(sqlite, cloudId)!;
  appendSyncEvent(sqlite, {
    teamId: input.teamId,
    entityType: 'issue',
    entityId: cloudId,
    op: 'create',
    fields: { ...issueApiFields(row, input.teamId), localId: input.localId },
    version: row.version,
    clientId: input.clientId,
    deviceId: 'import',
    clientAt: now,
    at: now,
  });

  return { cloudId, identifier, version: row.version, created: true };
}

function updateIssueFromLocal(
  sqlite: DbHandle['sqlite'],
  input: {
    teamId: string;
    map: SyncIdMapRow;
    localVersion: number;
    fields: Record<string, unknown>;
    clientId: string;
    now?: string;
  },
): { cloudId: string; identifier: string; version: number; changed: boolean } {
  const current = getIssue(sqlite, input.map.cloudId);
  if (!current) throw appError('NOT_FOUND', '映射的云端事项不存在');
  const normalized = normalizeIssueFields(input.fields, input.now);
  if (!normalized.ok) throw appError('VALIDATION_ERROR', normalized.error);
  const fields = resolvedIssueFields(sqlite, input.teamId, normalized.fields);
  const diff = issueDiff(current, normalized.fields, {
    projectId: fields.resolvedProjectId,
    milestoneId: fields.resolvedMilestoneId,
    parentId: fields.resolvedParentId,
  });
  if (Object.keys(diff).length === 0) {
    upsertIdMap(sqlite, {
      teamId: input.teamId,
      entityType: 'issue',
      localId: input.map.localId,
      cloudId: current.id,
      clientId: input.clientId,
      localVersion: input.localVersion,
      now: input.now,
    });
    return {
      cloudId: current.id,
      identifier: current.identifier,
      version: current.version,
      changed: false,
    };
  }

  const now = input.now ?? new Date().toISOString();
  const nextVersion = current.version + 1;
  const changedFields = Object.keys(diff);
  const columns = changedFields.map((field) => ISSUE_FIELD_COLUMNS[field]!);
  sqlite
    .prepare(
      `UPDATE issues SET ${columns.map((column) => `"${column}" = ?`).join(', ')},
         version = ?, updated_at = ? WHERE id = ?`,
    )
    .run(...changedFields.map((field) => diff[field]), nextVersion, now, current.id);

  const upsertField = sqlite.prepare(
    `INSERT INTO sync_field_versions (entity_type, entity_id, field, client_at, device_id, value_json)
     VALUES ('issue', ?, ?, ?, 'import', ?)
     ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET
       client_at = excluded.client_at, device_id = excluded.device_id, value_json = excluded.value_json`,
  );
  for (const field of changedFields) {
    upsertField.run(current.id, field, now, JSON.stringify(diff[field] ?? null));
  }

  upsertIdMap(sqlite, {
    teamId: input.teamId,
    entityType: 'issue',
    localId: input.map.localId,
    cloudId: current.id,
    clientId: input.clientId,
    localVersion: input.localVersion,
    now,
  });

  appendSyncEvent(sqlite, {
    teamId: input.teamId,
    entityType: 'issue',
    entityId: current.id,
    op: 'update',
    fields: Object.fromEntries(
      changedFields.map((field) => [field, diff[field] === undefined ? null : diff[field]]),
    ),
    version: nextVersion,
    clientId: input.clientId,
    deviceId: 'import',
    clientAt: now,
    at: now,
  });

  return {
    cloudId: current.id,
    identifier: current.identifier,
    version: nextVersion,
    changed: true,
  };
}

/* ------------------------------------------------------------------ *
 * 应用
 * ------------------------------------------------------------------ */

function resolutionFor(
  resolutions: Record<string, ImportResolution> | undefined,
  item: ImportPreviewItem,
): ImportResolution | undefined {
  if (!resolutions) return undefined;
  return resolutions[`${item.entityType}:${item.localId}`] ?? resolutions[item.localId];
}

function linkMapping(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  entityType: SyncIdEntityType,
  localId: string,
  cloudId: string,
  clientId: string,
  localVersion: number,
): void {
  upsertIdMap(sqlite, {
    teamId,
    entityType,
    localId,
    cloudId,
    clientId,
    localVersion,
  });
}

function createEntityFromLocal(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  item: LocalSyncItem,
  action: ImportPreviewItem,
  clientId: string,
  resolution: ImportResolution | undefined,
): { cloudId?: string; identifier?: string; version?: number } {
  const preferredCloudId =
    action.action === 'create' && action.cloudId ? action.cloudId : undefined;
  if (item.entityType === 'team') {
    const linked = linkTeamFromLocal(sqlite, {
      teamId,
      localId: item.localId,
      localVersion: item.localVersion,
      fields: item.fields,
      clientId,
    });
    return { cloudId: linked.cloudId, version: linked.version };
  }
  if (item.entityType === 'project') {
    return createProjectFromLocal(sqlite, {
      teamId,
      localId: item.localId,
      localVersion: item.localVersion,
      fields: item.fields,
      clientId,
      ...(preferredCloudId ? { preferredCloudId } : {}),
      forceNewSlug: resolution === 'local',
    });
  }
  if (item.entityType === 'milestone') {
    return createMilestoneFromLocal(sqlite, {
      teamId,
      localId: item.localId,
      localVersion: item.localVersion,
      fields: item.fields,
      clientId,
      ...(preferredCloudId ? { preferredCloudId } : {}),
    });
  }
  if (item.entityType === 'comment') {
    const result = createCommentFromLocal(sqlite, {
      teamId,
      localId: item.localId,
      localVersion: item.localVersion,
      fields: item.fields,
      clientId,
    });
    return { cloudId: result.cloudId, version: result.version };
  }
  return createIssueFromLocal(sqlite, {
    teamId,
    localId: item.localId,
    localVersion: item.localVersion,
    fields: item.fields,
    clientId,
    ...(preferredCloudId ? { preferredCloudId } : {}),
    forceNewIdentifier: resolution === 'local',
  });
}

function updateEntityFromLocal(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  item: LocalSyncItem,
  clientId: string,
): { cloudId?: string; identifier?: string; version?: number } {
  const map = findIdMap(sqlite, teamId, item.entityType, item.localId);
  if (!map) throw appError('NOT_FOUND', '映射不存在');
  if (item.entityType === 'project') {
    return updateProjectFromLocal(sqlite, {
      teamId,
      map,
      localVersion: item.localVersion,
      fields: item.fields,
      clientId,
    });
  }
  if (item.entityType === 'milestone') {
    return updateMilestoneFromLocal(sqlite, {
      teamId,
      map,
      localVersion: item.localVersion,
      fields: item.fields,
      clientId,
    });
  }
  if (item.entityType === 'comment') {
    return updateCommentFromLocal(sqlite, {
      teamId,
      map,
      localVersion: item.localVersion,
      fields: item.fields,
      clientId,
    });
  }
  if (item.entityType === 'issue') {
    return updateIssueFromLocal(sqlite, {
      teamId,
      map,
      localVersion: item.localVersion,
      fields: item.fields,
      clientId,
    });
  }
  throw appError('VALIDATION_ERROR', '团队映射不支持更新');
}

export function applyImport(
  sqlite: DbHandle['sqlite'],
  input: ImportApplyInput,
): ImportApplyResult {
  if (input.items.length > MAX_IMPORT_ITEMS) {
    throw appError('VALIDATION_ERROR', `单次最多导入 ${MAX_IMPORT_ITEMS} 条`);
  }
  const expectedToken = previewTokenFor(input);
  if (input.previewToken && input.previewToken !== expectedToken) {
    throw appError('CONFLICT', '预览内容已变化，请重新预览', {
      expectedPreviewToken: expectedToken,
    });
  }

  const preview = previewImport(sqlite, input);
  const byKey = new Map(
    input.items.map((item) => [`${item.entityType}:${item.localId}`, item] as const),
  );
  const results: ImportApplyItem[] = [];
  let created = 0;
  let linked = 0;
  let updated = 0;
  let skipped = 0;
  let conflict = 0;
  let applied = 0;

  const ordered = [...preview.items].sort((a, b) => {
    const byType = ENTITY_ORDER.indexOf(a.entityType) - ENTITY_ORDER.indexOf(b.entityType);
    return byType !== 0 ? byType : a.localId.localeCompare(b.localId);
  });

  for (const item of ordered) {
    const local = byKey.get(`${item.entityType}:${item.localId}`);
    if (!local) continue;
    if (item.action === 'error') {
      results.push({
        entityType: item.entityType,
        localId: item.localId,
        action: 'error',
        error: item.reason ?? '字段不合法',
      });
      skipped += 1;
      continue;
    }
    if (item.action === 'conflict') {
      const choice = resolutionFor(input.resolutions, item);
      if (choice === 'cloud' && item.cloudId) {
        try {
          sqlite.transaction(() => {
            linkMapping(
              sqlite,
              input.teamId,
              item.entityType,
              item.localId,
              item.cloudId!,
              input.clientId,
              item.localVersion,
            );
          })();
          linked += 1;
          applied += 1;
          results.push({
            entityType: item.entityType,
            localId: item.localId,
            action: 'link',
            cloudId: item.cloudId,
            identifier: item.identifier ?? undefined,
          });
        } catch (error) {
          results.push({
            entityType: item.entityType,
            localId: item.localId,
            action: 'error',
            error: error instanceof Error ? error.message : '映射失败',
          });
        }
        continue;
      }
      if (choice === 'local') {
        try {
          const result = sqlite.transaction(() =>
            createEntityFromLocal(sqlite, input.teamId, local, item, input.clientId, 'local'),
          )();
          created += 1;
          applied += 1;
          results.push({
            entityType: item.entityType,
            localId: item.localId,
            action: 'create',
            ...(result.cloudId ? { cloudId: result.cloudId } : {}),
            ...(result.identifier ? { identifier: result.identifier } : {}),
            ...(result.version !== undefined ? { version: result.version } : {}),
          });
        } catch (error) {
          results.push({
            entityType: item.entityType,
            localId: item.localId,
            action: 'error',
            error: error instanceof Error ? error.message : '导入失败',
          });
        }
        continue;
      }
      conflict += 1;
      skipped += 1;
      results.push({
        entityType: item.entityType,
        localId: item.localId,
        action: 'conflict',
        ...(item.cloudId ? { cloudId: item.cloudId } : {}),
        error: item.reason ?? '需要选择保留本地或采用云端',
      });
      continue;
    }

    try {
      const run = sqlite.transaction(() => {
        if ((item.action === 'link' || item.action === 'skip') && item.cloudId) {
          linkMapping(
            sqlite,
            input.teamId,
            item.entityType,
            item.localId,
            item.cloudId,
            input.clientId,
            item.localVersion,
          );
          return;
        }
        if (item.action === 'update') {
          updateEntityFromLocal(sqlite, input.teamId, local, input.clientId);
          return;
        }
        createEntityFromLocal(sqlite, input.teamId, local, item, input.clientId, undefined);
      });
      run();

      const map = findIdMap(sqlite, input.teamId, item.entityType, item.localId);
      const cloudId = map?.cloudId ?? item.cloudId;
      const version =
        item.entityType === 'issue' && map
          ? getIssue(sqlite, map.cloudId)?.version
          : item.entityType === 'project' && map
            ? getProjectRow(sqlite, map.cloudId)?.version
            : item.entityType === 'milestone' && map
              ? getMilestoneRow(sqlite, map.cloudId)?.version
              : item.entityType === 'comment' && map
                ? getCommentRow(sqlite, map.cloudId)?.version
                : item.cloudVersion;
      if (item.action === 'link') {
        linked += 1;
        applied += 1;
        results.push({
          entityType: item.entityType,
          localId: item.localId,
          action: 'link',
          ...(cloudId ? { cloudId } : {}),
          identifier: item.identifier ?? undefined,
          version: item.cloudVersion,
        });
      } else if (item.action === 'update') {
        updated += 1;
        applied += 1;
        results.push({
          entityType: item.entityType,
          localId: item.localId,
          action: 'update',
          ...(cloudId ? { cloudId } : {}),
          identifier: item.identifier ?? undefined,
          ...(version !== undefined ? { version } : {}),
        });
      } else if (item.action === 'skip') {
        skipped += 1;
        results.push({
          entityType: item.entityType,
          localId: item.localId,
          action: 'skip',
          ...(cloudId ? { cloudId } : {}),
          identifier: item.identifier ?? undefined,
          version: item.cloudVersion,
        });
      } else {
        created += 1;
        applied += 1;
        results.push({
          entityType: item.entityType,
          localId: item.localId,
          action: 'create',
          ...(cloudId ? { cloudId } : {}),
          identifier:
            item.entityType === 'issue' && map
              ? (getIssue(sqlite, map.cloudId)?.identifier ?? item.identifier ?? undefined)
              : (item.identifier ?? undefined),
          ...(version !== undefined ? { version } : {}),
        });
      }
    } catch (error) {
      skipped += 1;
      results.push({
        entityType: item.entityType,
        localId: item.localId,
        action: 'error',
        error: error instanceof Error ? error.message : '导入失败',
      });
    }
  }

  // 第二遍补父关系：本地父项可能排在子项之后，创建时只能先置空。
  for (const local of input.items) {
    if (local.entityType === 'issue') {
      const parentLocal =
        typeof local.fields['parentId'] === 'string' ? local.fields['parentId'] : null;
      if (!parentLocal) continue;
      const map = findIdMap(sqlite, input.teamId, 'issue', local.localId);
      const parentMap = findIdMap(sqlite, input.teamId, 'issue', parentLocal);
      if (!map || !parentMap) continue;
      const current = getIssue(sqlite, map.cloudId);
      if (!current || current.parent_id === parentMap.cloudId) continue;
      const now = new Date().toISOString();
      sqlite
        .prepare('UPDATE issues SET parent_id = ?, updated_at = ?, version = version + 1 WHERE id = ?')
        .run(parentMap.cloudId, now, map.cloudId);
      const parentId = resolveIssueRef(sqlite, input.teamId, parentLocal);
      if (parentId) {
        appendSyncEvent(sqlite, {
          teamId: input.teamId,
          entityType: 'issue',
          entityId: map.cloudId,
          op: 'update',
          fields: { parentId },
          version: current.version + 1,
          clientId: input.clientId,
          deviceId: 'import',
          clientAt: now,
          at: now,
        });
      }
    } else if (local.entityType === 'comment') {
      const parentLocal =
        typeof local.fields['parentId'] === 'string' ? local.fields['parentId'] : null;
      if (!parentLocal) continue;
      const map = findIdMap(sqlite, input.teamId, 'comment', local.localId);
      const parentMap = findIdMap(sqlite, input.teamId, 'comment', parentLocal);
      if (!map || !parentMap) continue;
      const current = getCommentRow(sqlite, map.cloudId);
      if (!current || current.parent_id === parentMap.cloudId) continue;
      updateCommentFromLocal(sqlite, {
        teamId: input.teamId,
        map,
        localVersion: local.localVersion,
        fields: { ...local.fields, parentId: parentLocal },
        clientId: input.clientId,
      });
    }
  }

  return { applied, created, linked, updated, skipped, conflict, results };
}
