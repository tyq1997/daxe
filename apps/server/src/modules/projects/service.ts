import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DbHandle } from '../../db/client.ts';
import type {
  CreateMilestoneInput,
  CreateProjectInput,
  CreateProjectUpdateInput,
  EditProjectUpdateInput,
  ProjectUpdateView,
  MilestoneView,
  ProjectView,
  RevokeProjectUpdateInput,
  ReorderMilestonesInput,
  UpdateMilestoneInput,
  UpdateProjectInput,
} from './schemas.ts';
import { writeAudit } from '../../lib/audit.ts';
import { actorTeamIds, projectPrimaryTeamId, projectTeamIds, type ProjectActor } from './teams.ts';
import { setProjectLabelLinks } from '../project-labels/links.ts';
import { isProjectLabelIdVisible, isProjectLabelVisible } from '../project-labels/visibility.ts';
import { ProjectMemberService } from './members.ts';
import { ProjectServiceError } from './errors.ts';
import { listProjectDependencies } from './dependencies.ts';
import { recordProgressEventsForRows } from './progress-history.ts';
import { recordChange } from '../changes/ledger.ts';
import type { ProjectDependencyList } from './schemas.ts';

export { ProjectServiceError } from './errors.ts';
export type { ProjectErrorCode } from './errors.ts';

interface ProjectRow {
  team_id?: string | null;
  default_agent_id: string | null;
  auto_assign_new_issues: number | boolean;
  id: string;
  name: string;
  slug: string;
  description: string | null;
  state: string;
  priority: string;
  health: string;
  lead_id: string | null;
  archived_at?: string | null;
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
  version: number;
}

interface CountRow {
  total: number;
  done: number;
  canceled: number;
  started: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

type Snapshot = Record<string, unknown>;

/** 只记录真正发生变化的字段，避免账本里塞整行噪声。 */
function diffFields(before: Snapshot, after: Snapshot): Array<{ field: string; from: unknown; to: unknown }> {
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...fields]
    .filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
    .sort()
    .map((field) => ({ field, from: before[field], to: after[field] }));
}

function projectSnapshot(row: ProjectRow, teamIds: string[]): Snapshot {
  return {
    name: row.name,
    description: row.description,
    state: row.state,
    priority: row.priority,
    health: row.health,
    leadId: row.lead_id,
    archivedAt: row.archived_at ?? null,
    startAt: row.start_at,
    targetAt: row.target_at,
    teamIds,
  };
}

function percent(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((done / total) * 100);
}

/** TAN-11020：超过该天数没有人工更新，视为健康度需要刷新（不是新的健康等级）。 */
export const PROJECT_UPDATE_STALE_DAYS = 14;

const HUMAN_UPDATE_KINDS = ['update', 'update_edited'];

interface UpdateRow {
  id: string;
  project_id: string;
  body: string;
  health: string;
  kind: string;
  author_id: string | null;
  authorName: string | null;
  supersedes_id: string | null;
  selected_recipient_ids: string;
  milestone_id: string | null;
  issue_id: string | null;
  issueIdentifier: string | null;
  issueTitle: string | null;
  issueTeamId: string | null;
  issueArchivedAt: string | null;
  milestoneName: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

/** TAN-11090：关联目标带稳定 ID；目标详情左连接后按访问身份决定下发。 */
const UPDATE_SELECT = `
  SELECT u.*, a.name AS authorName,
         i.identifier AS issueIdentifier, i.title AS issueTitle,
         i.team_id AS issueTeamId, i.archived_at AS issueArchivedAt,
         m.name AS milestoneName
    FROM project_updates u
    LEFT JOIN users a ON a.id = u.author_id
    LEFT JOIN issues i ON i.id = u.issue_id
    LEFT JOIN milestones m ON m.id = u.milestone_id
   WHERE u.project_id = ?`;

const UPDATE_ORDER = ' ORDER BY u.created_at DESC, u.id DESC';

type UpdateActor = Pick<ProjectActor, 'actorId' | 'admin' | 'teamId' | 'teamIds'>;

interface UpdatePageOptions {
  limit?: number;
  /** `${createdAt}|${id}`；与排序键一致，避免同日同名事件翻页重复或漏项。 */
  before?: string | null;
}

interface UpdatePage {
  items: ProjectUpdateView[];
  nextCursor: string | null;
}

function parseRecipients(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw || '[]');
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function assertProject(value: ProjectRow | undefined, id: string): ProjectRow {
  if (!value) throw new ProjectServiceError('NOT_FOUND', `项目不存在：${id}`);
  return value;
}

/**
 * 项目可见 ≠ 项目内所有事项可见。共享项目只展示当前用户成员团队的那部分事项；
 * 无归属的旧项目保持工作区级可见，admin 与直接服务调用维持原行为。
 */
function issueVisibility(
  sqlite: DbHandle['sqlite'],
  projectId: string,
  viewer?: ProjectActor | null,
): { filter: boolean; teamIds: string[] } {
  if (!viewer || viewer.admin) return { filter: false, teamIds: [] };
  const owners = projectTeamIds(sqlite, projectId);
  if (owners.length === 0) return { filter: false, teamIds: [] };
  const allowed = new Set(actorTeamIds(viewer));
  return { filter: true, teamIds: owners.filter((teamId) => allowed.has(teamId)) };
}

interface TeamAssignmentInput {
  teamId?: string | null;
  teamIds?: string[];
}

interface TeamAssignment {
  teamIds: string[];
  primaryTeamId: string | null;
}

/** 计算团队归属；未提供团队字段时保留原值，避免误清空。 */
function resolveTeamAssignment(
  input: TeamAssignmentInput,
  current: TeamAssignment,
  isCreate: boolean,
): TeamAssignment {
  if (input.teamIds === undefined && input.teamId === undefined) {
    return isCreate ? { teamIds: [], primaryTeamId: null } : current;
  }
  if (input.teamId === null && (input.teamIds ?? current.teamIds).length > 0) {
    throw new ProjectServiceError('VALIDATION', '主团队不能为空：请先移除全部归属团队');
  }
  if (input.teamId && input.teamIds && !input.teamIds.includes(input.teamId)) {
    throw new ProjectServiceError('VALIDATION', `主团队必须属于项目团队：${input.teamId}`);
  }
  // 只传 teamId 的更新表示切换主团队，不应清空其余归属；new Set 也避免重复。
  const teamIds = input.teamIds !== undefined
    ? [...new Set(input.teamIds.filter(Boolean))]
    : isCreate
      ? (input.teamId ? [input.teamId] : [])
      : (current.teamIds.length > 0
          ? [...current.teamIds]
          : (input.teamId ? [input.teamId] : []));
  let primaryTeamId: string | null;
  if (input.teamId === null) {
    primaryTeamId = null;
  } else if (input.teamId && teamIds.includes(input.teamId)) {
    primaryTeamId = input.teamId;
  } else if (current.primaryTeamId && teamIds.includes(current.primaryTeamId)) {
    primaryTeamId = current.primaryTeamId;
  } else {
    primaryTeamId = teamIds[0] ?? null;
  }
  return { teamIds, primaryTeamId };
}

/**
 * 项目与里程碑。
 *
 * 进度 = 非 canceled 的 issue 中 done 的占比（0–100 整数），实时按库内数据计算，
 * 因此「完成一个 issue 后进度变化」不需要额外缓存或定时任务。
 */
export class ProjectService {
  private readonly handle: DbHandle;

  constructor(handle: DbHandle) {
    this.handle = handle;
  }

  private get sqlite() {
    return this.handle.sqlite;
  }

  /** TAN-11092：批量变更前后读取事项真实状态，写入历史账本。 */
  private progressRows(where: string, ...params: unknown[]) {
    return this.sqlite
      .prepare(
        `SELECT id, team_id AS teamId, project_id AS projectId,
                milestone_id AS milestoneId, state, archived_at AS archivedAt
           FROM issues WHERE ${where}`,
      )
      .all(...params) as Array<{
      id: string;
      teamId: string;
      projectId: string | null;
      milestoneId: string | null;
      state: string;
      archivedAt: string | null;
    }>;
  }

  /**
   * 工作区列表按项目 ID 去重；传团队时只取这些团队可见的项目；q 按名称/slug 模糊搜索。
   * TAN-11015：labelIds 为「同时具备全部标签」的交集筛选；archived 控制归档可见性。
   */
  listProjects(
    filter: {
      teamId?: string; teamIds?: string[]; labelIds?: string[];
      archived?: boolean; q?: string; limit?: number;
    } = {},
    viewer?: ProjectActor | null,
  ): ProjectView[] {
    const teamIds = filter.teamId
      ? [filter.teamId]
      : [...new Set((filter.teamIds ?? []).filter(Boolean))];
    const where: string[] = [];
    const params: unknown[] = [];
    if (teamIds.length > 0) {
      const placeholders = teamIds.map(() => '?').join(', ');
      where.push(
        `(EXISTS (SELECT 1 FROM project_teams pt
                    WHERE pt.project_id = p.id AND pt.team_id IN (${placeholders}))
          OR (NOT EXISTS (SELECT 1 FROM project_teams pt2 WHERE pt2.project_id = p.id)
              AND p.team_id IN (${placeholders})))`,
      );
      params.push(...teamIds, ...teamIds);
    }
    // 默认隐藏归档项目；显式 archived=true 时只看归档。
    where.push(filter.archived ? 'p.archived_at IS NOT NULL' : 'p.archived_at IS NULL');
    const labelIds = [...new Set((filter.labelIds ?? []).filter(Boolean))];
    for (const labelId of labelIds) {
      where.push('EXISTS (SELECT 1 FROM project_label_links pll WHERE pll.project_id = p.id AND pll.label_id = ?)');
      params.push(labelId);
    }
    const rows = this.sqlite
      .prepare(
        `SELECT p.* FROM projects p ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY p.created_at DESC`,
      )
      .all(...params) as ProjectRow[];
    const query = filter.q?.trim().toLocaleLowerCase() ?? '';
    const limit = filter.limit === undefined ? (query ? 100 : undefined) : Math.max(1, Math.min(100, filter.limit));
    const matches = (row: ProjectRow): boolean =>
      !query || row.name.toLocaleLowerCase().includes(query) || row.slug.toLocaleLowerCase().includes(query);
    // 标签筛选也必须遵守标签可见性：A 成员不能用 B 团队标签筛出共享项目。
    return rows
      .filter((row) => matches(row)
        && labelIds.every((labelId) => isProjectLabelIdVisible(this.sqlite, labelId, viewer, row.id)))
      .slice(0, limit)
      .map((row) => this.projectView(row, viewer));
  }

  getProject(
    id: string,
    viewer?: ProjectActor | null,
  ): ProjectView & { milestones: MilestoneView[]; dependencies: ProjectDependencyList } {
    const row = assertProject(
      this.sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined,
      id,
    );
    const milestones = (
      this.sqlite
        .prepare('SELECT * FROM milestones WHERE project_id = ? ORDER BY position, created_at')
        .all(id) as MilestoneRow[]
    ).map((milestone) => this.milestoneView(milestone, viewer));

    return {
      ...this.projectView(row, viewer),
      milestones,
      dependencies: listProjectDependencies(this.sqlite, id, viewer),
    };
  }

  private assertTeamsExist(teamIds: string[]): void {
    if (teamIds.length === 0) return;
    const placeholders = teamIds.map(() => '?').join(', ');
    const rows = this.sqlite
      .prepare(`SELECT id FROM teams WHERE id IN (${placeholders})`)
      .all(...teamIds) as Array<{ id: string }>;
    const found = new Set(rows.map((row) => row.id));
    const missing = teamIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new ProjectServiceError('VALIDATION', `团队不存在：${missing.join(', ')}`, {
        teamIds: missing,
      });
    }
  }

  /** 写入归属集合，并同步旧 projects.team_id 为主团队。 */
  private writeTeamAssignments(projectId: string, assignment: TeamAssignment): void {
    this.sqlite.prepare('DELETE FROM project_teams WHERE project_id = ?').run(projectId);
    const insert = this.sqlite.prepare(
      'INSERT INTO project_teams (project_id, team_id, is_primary) VALUES (?, ?, ?)',
    );
    for (const teamId of assignment.teamIds) {
      insert.run(projectId, teamId, teamId === assignment.primaryTeamId ? 1 : 0);
    }
    this.sqlite.prepare('UPDATE projects SET team_id = ? WHERE id = ?').run(
      assignment.primaryTeamId,
      projectId,
    );
  }

  /**
   * 移除团队时，属于该团队且指向本项目的事项解除项目关联（保留事项本身及其里程碑）。
   * 这样跨团队项目不会给已移除团队留下不可见的事项引用。
   */
  private detachRemovedTeams(
    projectId: string,
    removedTeamIds: string[],
    confirmed: boolean,
  ): void {
    if (removedTeamIds.length === 0) return;
    const placeholders = removedTeamIds.map(() => '?').join(', ');
    const affected = this.sqlite
      .prepare(`SELECT COUNT(*) AS count FROM issues WHERE project_id = ? AND team_id IN (${placeholders})`)
      .get(projectId, ...removedTeamIds) as { count: number };
    if (affected.count > 0 && !confirmed) {
      throw new ProjectServiceError(
        'VALIDATION',
        `移除团队仍会影响 ${affected.count} 个事项；请显式确认解绑后重试`,
        { teamIds: removedTeamIds, issueCount: affected.count, requiresConfirmation: true },
      );
    }
    const affectedRows = this.progressRows(
      `project_id = ? AND team_id IN (${placeholders})`,
      projectId,
      ...removedTeamIds,
    );
    this.sqlite
      .prepare(
        `UPDATE issues SET project_id = NULL, milestone_id = NULL,
                updated_at = ?, version = version + 1
          WHERE project_id = ? AND team_id IN (${placeholders})`,
      )
      .run(nowIso(), projectId, ...removedTeamIds);
    const previousById = new Map(affectedRows.map((row) => [row.id, row]));
    recordProgressEventsForRows(
      this.sqlite,
      affectedRows.map((row) => ({ ...row, projectId: null, milestoneId: null })),
      'issue.moved_out_of_project_team',
      null,
      undefined,
      (row) => ({
        projectId: previousById.get(row.id)?.projectId ?? projectId,
        milestoneId: previousById.get(row.id)?.milestoneId ?? null,
      }),
    );
  }

  createProject(input: CreateProjectInput, viewer?: ProjectActor | null): ProjectView {
    const id = randomUUID();
    return this.sqlite.transaction(() => {
      const assignment = resolveTeamAssignment(input, { teamIds: [], primaryTeamId: null }, true);
      this.assertTeamsExist(assignment.teamIds);
      const existing = this.sqlite
        .prepare('SELECT id FROM projects WHERE slug = ?')
        .get(input.slug) as { id: string } | undefined;
      if (existing) {
        throw new ProjectServiceError('CONFLICT', `项目 slug 已存在：${input.slug}`, {
          slug: input.slug,
        });
      }

      this.sqlite
        .prepare(
          `INSERT INTO projects (id, name, slug, description, state, priority, health, lead_id, start_at, target_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.name,
          input.slug,
          input.description ?? null,
          input.state ?? 'planned',
          input.priority ?? 'none',
          input.health ?? 'on_track',
          input.leadId ?? null,
          input.startAt ?? null,
          input.targetAt ?? null,
        );
      this.writeTeamAssignments(id, assignment);
      // 成员与负责人跟随团队归属一起落库；创建不额外递增版本。
      new ProjectMemberService(this.handle).replace(
        id,
        { memberIds: input.memberIds ?? [], leadId: input.leadId ?? null },
        { bumpVersion: false, allowAnyUser: viewer?.admin === true, actorId: viewer?.actorId },
      );
      if (input.labelIds !== undefined) setProjectLabelLinks(this.sqlite, id, input.labelIds, viewer ?? null);
      const created = this.sqlite
        .prepare('SELECT * FROM projects WHERE id = ?')
        .get(id) as ProjectRow;
      recordChange(this.sqlite, {
        entityType: 'project',
        entityId: id,
        action: 'created',
        version: created.version,
        teamId: assignment.primaryTeamId ?? '',
        projectId: id,
        actorId: viewer?.actorId ?? 'local-user',
        actorType: 'user',
        changes: diffFields({}, projectSnapshot(created, assignment.teamIds)),
        metadata: { slug: created.slug, teamIds: assignment.teamIds },
      });
      return this.getProjectView(id, viewer);
    })();
  }

  updateProject(id: string, input: UpdateProjectInput, viewer?: ProjectActor | null): ProjectView {
    const memberService = new ProjectMemberService(this.handle);
    return this.sqlite.transaction(() => {
      const current = assertProject(
        this.sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined,
        id,
      );
      if (current.version !== input.version) {
        throw new ProjectServiceError('CONFLICT', '版本冲突：请重读后重试', {
          version: current.version,
          latestVersion: current.version,
          latest: this.getProjectView(id, viewer),
        });
      }

      const currentAssignment: TeamAssignment = {
        teamIds: projectTeamIds(this.sqlite, id),
        primaryTeamId: projectPrimaryTeamId(this.sqlite, id),
      };
      const assignment = resolveTeamAssignment(input, currentAssignment, false);
      const teamChanged =
        input.teamId !== undefined || input.teamIds !== undefined;
      if (teamChanged) this.assertTeamsExist(assignment.teamIds);
      // TAN-11014 返工：团队与负责人同时变更时，按变更后的归属校验；
      // 校验在任何写入之前、同一事务内完成，非法负责人会让整次更新回滚。
      if (input.leadId !== undefined && input.leadId !== null) {
        memberService.assertCandidateUser(
          id,
          input.leadId,
          viewer?.admin === true,
          assignment.teamIds,
        );
      }

      const sets: string[] = [];
      const params: unknown[] = [];
      for (const [field, column] of [
        ['name', 'name'],
        ['description', 'description'],
        ['state', 'state'],
        ['priority', 'priority'],
        ['health', 'health'],
        ['leadId', 'lead_id'],
        ['startAt', 'start_at'],
        ['targetAt', 'target_at'],
      ] as const) {
        const next = input[field];
        if (next === undefined) continue;
        sets.push(`${column} = ?`);
        params.push(next);
      }
      if (input.archived !== undefined) {
        sets.push('archived_at = ?');
        params.push(input.archived ? nowIso() : null);
      }
      const labelsChanged = input.labelIds !== undefined;
      if (sets.length === 0 && !teamChanged && !labelsChanged) return this.getProjectView(id, viewer);

      sets.push('updated_at = ?', 'version = version + 1');
      params.push(nowIso(), id, input.version);
      const result = this.sqlite
        .prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ? AND version = ?`)
        .run(...params);
      if (result.changes === 0) {
        throw new ProjectServiceError('CONFLICT', '版本冲突：请重读后重试', {
          latestVersion: this.getProject(id, viewer).version,
          latest: this.getProjectView(id, viewer),
        });
      }
      if (input.leadId !== undefined && input.leadId !== null) {
        memberService.ensureMember(id, input.leadId);
      }
      if (teamChanged) {
        const kept = new Set(assignment.teamIds);
        const removed = currentAssignment.teamIds.filter((teamId) => !kept.has(teamId));
        this.detachRemovedTeams(id, removed, input.detachRemovedTeamIssues === true);
        this.writeTeamAssignments(id, assignment);
        // 团队移除后，不再属于任何参与团队的人自动退出项目，负责人置空。
        memberService.reconcile(id);
      }
      if (labelsChanged) setProjectLabelLinks(this.sqlite, id, input.labelIds ?? [], viewer ?? null);
      const next = this.sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow;
      const action =
        input.archived === true
          ? 'archived'
          : input.archived === false
            ? 'restored'
            : 'updated';
      recordChange(this.sqlite, {
        entityType: 'project',
        entityId: id,
        action,
        version: next.version,
        teamId: assignment.primaryTeamId ?? '',
        projectId: id,
        actorId: viewer?.actorId ?? 'local-user',
        actorType: 'user',
        changes: diffFields(
          projectSnapshot(current, currentAssignment.teamIds),
          projectSnapshot(next, assignment.teamIds),
        ),
        metadata: { teamIds: assignment.teamIds, labelIds: input.labelIds },
      });
      return this.getProjectView(id, viewer);
    })();
  }

  deleteProject(id: string, actorId = 'local-user'): void {
    this.sqlite.transaction(() => {
      const current = this.sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
        | ProjectRow
        | undefined;
      if (!current) throw new ProjectServiceError('NOT_FOUND', `项目不存在：${id}`);
      const teamIds = projectTeamIds(this.sqlite, id);
      recordChange(this.sqlite, {
        entityType: 'project',
        entityId: id,
        action: 'deleted',
        version: current.version,
        teamId: current.team_id ?? teamIds[0] ?? '',
        projectId: id,
        actorId,
        changes: [{ field: 'deleted', from: false, to: true }],
        metadata: { slug: current.slug, teamIds },
      });
      const affectedRows = this.progressRows('project_id = ?', id);
      const previousById = new Map(affectedRows.map((row) => [row.id, row]));
      // issues.milestone_id 没有外键；必须在级联删除里程碑前清空，避免悬空引用。
      this.sqlite.prepare('UPDATE issues SET milestone_id = NULL WHERE project_id = ?').run(id);
      const result = this.sqlite.prepare('DELETE FROM projects WHERE id = ?').run(id);
      if (result.changes === 0) {
        throw new ProjectServiceError('NOT_FOUND', `项目不存在：${id}`);
      }
      recordProgressEventsForRows(
        this.sqlite,
        affectedRows.map((row) => ({ ...row, projectId: null, milestoneId: null })),
        'project.deleted',
        null,
        undefined,
        (row) => ({
          projectId: previousById.get(row.id)?.projectId ?? id,
          milestoneId: previousById.get(row.id)?.milestoneId ?? null,
        }),
      );
    })();
  }

  /**
   * 项目动态按 `created_at` 倒序分页；同一毫秒内连续发布时用 +1ms 保证全序，
   * 避免 UUID 兜底排序让“最新的更新”随机漂移。
   */
  private nextUpdateTimestamp(projectId: string): string {
    const row = this.sqlite
      .prepare('SELECT MAX(created_at) AS at FROM project_updates WHERE project_id = ?')
      .get(projectId) as { at: string | null };
    const now = Date.now();
    const previous = row.at ? Date.parse(row.at) : Number.NaN;
    return new Date(Number.isFinite(previous) && previous >= now ? previous + 1 : now).toISOString();
  }

  /** TAN-11090：里程碑事件写入稳定 milestoneId，删除后仍可回指原目标。 */
  private recordMilestoneActivity(
    projectId: string,
    kind: string,
    body: string,
    actorId: string | null,
    milestoneId: string,
  ): void {
    this.sqlite.prepare(`
      INSERT INTO project_updates (id, project_id, body, health, kind, author_id, milestone_id, created_at)
      VALUES (?, ?, ?, 'on_track', ?, ?, ?, ?)
    `).run(
      randomUUID(),
      projectId,
      body,
      kind,
      actorId,
      milestoneId,
      this.nextUpdateTimestamp(projectId),
    );
  }

  createMilestone(projectId: string, input: CreateMilestoneInput, actorId: string | null = null): MilestoneView {
    assertProject(
      this.sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
        | ProjectRow
        | undefined,
      projectId,
    );
    return this.sqlite.transaction(() => {
      const id = randomUUID();
      const last = this.sqlite
        .prepare('SELECT MAX(position) AS position FROM milestones WHERE project_id = ?')
        .get(projectId) as { position: number | null };
      this.sqlite
        .prepare(
          `INSERT INTO milestones (id, project_id, name, description, target_at, state, position)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          projectId,
          input.name,
          input.description ?? null,
          input.targetAt ?? null,
          input.state ?? 'open',
          input.position ?? (last.position ?? -1) + 1,
        );
      this.recordMilestoneActivity(projectId, 'milestone_created', `创建了里程碑「${input.name}」`, actorId, id);
      const created = this.sqlite
        .prepare('SELECT * FROM milestones WHERE id = ?')
        .get(id) as MilestoneRow;
      const projectTeam = this.sqlite
        .prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
        .get(projectId) as { teamId: string | null } | undefined;
      recordChange(this.sqlite, {
        entityType: 'milestone',
        entityId: id,
        action: 'created',
        version: created.version,
        teamId: projectTeam?.teamId ?? '',
        projectId,
        actorId: actorId ?? 'local-user',
        changes: diffFields({}, this.milestoneSnapshot(created)),
      });
      return this.milestoneView(created);
    })();
  }

  updateMilestone(id: string, input: UpdateMilestoneInput, actorId: string | null = null): MilestoneView {
    const current = this.sqlite.prepare('SELECT * FROM milestones WHERE id = ?').get(id) as
      | MilestoneRow
      | undefined;
    if (!current) throw new ProjectServiceError('NOT_FOUND', `里程碑不存在：${id}`);
    if (current.version !== input.version) {
      throw new ProjectServiceError('CONFLICT', '版本冲突：请重读后重试', {
        version: current.version,
        latestVersion: current.version,
        latest: this.milestoneView(current),
      });
    }

    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [field, column] of [
      ['name', 'name'],
      ['description', 'description'],
      ['targetAt', 'target_at'],
      ['state', 'state'],
      ['position', 'position'],
    ] as const) {
      const next = input[field];
      if (next === undefined || next === current[column]) continue;
      sets.push(`${column} = ?`);
      params.push(next);
    }
    if (sets.length === 0) return this.milestoneView(current);

    sets.push('updated_at = ?', 'version = version + 1');
    params.push(nowIso(), id, input.version);
    return this.sqlite.transaction(() => {
      const result = this.sqlite
        .prepare(`UPDATE milestones SET ${sets.join(', ')} WHERE id = ? AND version = ?`)
        .run(...params);
      if (result.changes === 0) {
        throw new ProjectServiceError('CONFLICT', '版本冲突：请重读后重试', {
          latestVersion: (this.sqlite.prepare('SELECT version FROM milestones WHERE id = ?').get(id) as { version: number }).version,
          latest: this.milestoneView(this.sqlite.prepare('SELECT * FROM milestones WHERE id = ?').get(id) as MilestoneRow),
        });
      }
      const next = this.sqlite.prepare('SELECT * FROM milestones WHERE id = ?').get(id) as MilestoneRow;
      if (next.state === 'done' && current.state !== 'done') {
        this.recordMilestoneActivity(next.project_id, 'milestone_completed', `完成了里程碑「${next.name}」`, actorId, next.id);
      } else {
        this.recordMilestoneActivity(next.project_id, 'milestone_updated', `更新了里程碑「${next.name}」`, actorId, next.id);
      }
      recordChange(this.sqlite, {
        entityType: 'milestone',
        entityId: id,
        action: 'updated',
        version: next.version,
        teamId: (this.sqlite.prepare('SELECT team_id AS teamId FROM projects WHERE id = ?').get(next.project_id) as { teamId: string | null } | undefined)?.teamId ?? '',
        projectId: next.project_id,
        actorId: actorId ?? 'local-user',
        changes: diffFields(this.milestoneSnapshot(current), this.milestoneSnapshot(next)),
      });
      return this.milestoneView(next);
    })();
  }

  deleteMilestone(id: string, actorId: string | null = null): void {
    this.sqlite.transaction(() => {
      const current = this.sqlite.prepare('SELECT * FROM milestones WHERE id = ?').get(id) as
        | MilestoneRow
        | undefined;
      if (!current) throw new ProjectServiceError('NOT_FOUND', `里程碑不存在：${id}`);
      recordChange(this.sqlite, {
        entityType: 'milestone',
        entityId: id,
        action: 'deleted',
        version: current.version,
        teamId: (this.sqlite.prepare('SELECT team_id AS teamId FROM projects WHERE id = ?').get(current.project_id) as { teamId: string | null } | undefined)?.teamId ?? '',
        projectId: current.project_id,
        actorId: actorId ?? 'local-user',
        changes: [{ field: 'deleted', from: false, to: true }],
        metadata: { name: current.name, snapshot: this.milestoneSnapshot(current) },
      });
      const affectedRows = this.progressRows('milestone_id = ?', id);
      const previousById = new Map(affectedRows.map((row) => [row.id, row]));
      // 移除里程碑只解除关联；事项保留并回到“未分配”，同时递增版本便于其它入口刷新。
      this.sqlite
        .prepare(
          `UPDATE issues SET milestone_id = NULL, updated_at = ?, version = version + 1
            WHERE milestone_id = ?`,
        )
        .run(nowIso(), id);
      recordProgressEventsForRows(
        this.sqlite,
        affectedRows.map((row) => ({ ...row, milestoneId: null })),
        'milestone.deleted',
        null,
        undefined,
        (row) => ({
          projectId: previousById.get(row.id)?.projectId ?? current.project_id,
          milestoneId: previousById.get(row.id)?.milestoneId ?? id,
        }),
      );
      this.sqlite.prepare('DELETE FROM milestones WHERE id = ?').run(id);
      this.recordMilestoneActivity(current.project_id, 'milestone_deleted', `删除了里程碑「${current.name}」`, actorId, id);
    })();
  }

  /** TAN-11019：按给定顺序重排同一项目的里程碑；跨项目/重复/缺项都在写入前拒绝。 */
  reorderMilestones(
    projectId: string,
    input: ReorderMilestonesInput,
    actorId = 'local-user',
  ): MilestoneView[] {
    assertProject(
      this.sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
        | ProjectRow
        | undefined,
      projectId,
    );
    const rows = this.sqlite
      .prepare('SELECT id FROM milestones WHERE project_id = ?')
      .all(projectId) as Array<{ id: string }>;
    const owned = new Set(rows.map((row) => row.id));
    const seen = new Set<string>();
    for (const id of input.ids) {
      if (!owned.has(id)) {
        throw new ProjectServiceError('VALIDATION', `里程碑不属于项目：${projectId}`, {
          milestoneId: id,
          projectId,
        });
      }
      if (seen.has(id)) {
        throw new ProjectServiceError('VALIDATION', `里程碑顺序重复：${id}`, { milestoneId: id });
      }
      seen.add(id);
    }
    if (seen.size !== owned.size) {
      throw new ProjectServiceError('VALIDATION', '排序必须包含本项目的全部里程碑', {
        expected: owned.size,
        received: seen.size,
      });
    }
    return this.sqlite.transaction(() => {
      const before = this.sqlite
        .prepare('SELECT id, position FROM milestones WHERE project_id = ?')
        .all(projectId) as Array<{ id: string; position: number }>;
      const beforePosition = new Map(before.map((row) => [row.id, row.position]));
      const update = this.sqlite.prepare(
        'UPDATE milestones SET position = ?, updated_at = ?, version = version + 1 WHERE id = ? AND project_id = ?',
      );
      const stamp = nowIso();
      const teamId = (this.sqlite.prepare('SELECT team_id AS teamId FROM projects WHERE id = ?').get(projectId) as { teamId: string | null } | undefined)?.teamId ?? '';
      input.ids.forEach((id, index) => {
        update.run(index, stamp, id, projectId);
        recordChange(this.sqlite, {
          entityType: 'milestone',
          entityId: id,
          action: 'reordered',
          version: (this.sqlite.prepare('SELECT version FROM milestones WHERE id = ?').get(id) as { version: number }).version,
          teamId,
          projectId,
          actorId,
          changes: [{ field: 'position', from: beforePosition.get(id) ?? null, to: index }],
        });
      });
      return this.getProject(projectId).milestones;
    })();
  }

  /** 项目内 issue（可选按 state 过滤），只返回当前用户可见团队的事项。 */
  projectIssues(id: string, state?: string, viewer?: ProjectActor | null): Array<Record<string, unknown>> {
    const exists = this.sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(id);
    if (!exists) throw new ProjectServiceError('NOT_FOUND', `项目不存在：${id}`);
    const where = ['project_id = ?', 'archived_at IS NULL'];
    const params: unknown[] = [id];
    if (state) {
      where.push('state = ?');
      params.push(state);
    }
    const visibility = issueVisibility(this.sqlite, id, viewer);
    if (visibility.filter) {
      if (visibility.teamIds.length === 0) return [];
      where.push(`team_id IN (${visibility.teamIds.map(() => '?').join(', ')})`);
      params.push(...visibility.teamIds);
    }
    const rows = this.sqlite
      .prepare(
        `SELECT id, identifier, title, state, priority, team_id AS teamId,
                milestone_id, assignee_type, assignee_id, updated_at, created_at, sort_order, version,
                (SELECT json_group_array(label_id) FROM issue_labels WHERE issue_id = issues.id) AS label_ids_json
         FROM issues WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 500`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(({ label_ids_json, ...issue }) => ({ ...issue, labelIds: JSON.parse(String(label_ids_json ?? '[]')) as string[] }));
  }

  /** TAN-11020：原更新保留，编辑/撤销以新事件追加；只选定项目成员与负责人为通知对象，不执行投递。 */
  private selectedRecipients(projectId: string, authorId: string | null, notify: boolean): string[] {
    if (!notify) return [];
    const rows = this.sqlite
      .prepare('SELECT user_id AS userId FROM project_members WHERE project_id = ?')
      .all(projectId) as Array<{ userId: string }>;
    const lead = this.sqlite.prepare('SELECT lead_id AS leadId FROM projects WHERE id = ?').get(projectId) as { leadId: string | null } | undefined;
    return [...new Set([...rows.map((row) => row.userId), ...(lead?.leadId ? [lead.leadId] : [])])]
      .filter((userId) => userId !== authorId);
  }

  private auditProjectUpdate(action: string, projectId: string, actor: UpdateActor | null | undefined, before: unknown, after: unknown): void {
    const teamId = projectPrimaryTeamId(this.sqlite, projectId);
    if (!teamId) return;
    writeAudit(this.handle, {
      teamId,
      actorType: actor?.actorId === 'dashboard' ? 'system' : 'user',
      actorId: actor?.actorId ?? 'dashboard',
      action,
      resourceType: 'project',
      resourceId: projectId,
      before,
      after,
    });
  }

  private syncProjectHealth(projectId: string, health: string): void {
    this.sqlite
      .prepare('UPDATE projects SET health = ?, updated_at = ?, version = version + 1 WHERE id = ?')
      .run(health, nowIso(), projectId);
  }

  /** 撤销后回退到最近仍有效的更新健康度；没有任何有效更新时回到 on_track。 */
  private effectiveHealth(projectId: string): string {
    const revoked = new Set(
      (
        this.sqlite
          .prepare("SELECT supersedes_id AS id FROM project_updates WHERE project_id = ? AND kind = 'update_revoked' AND supersedes_id IS NOT NULL")
          .all(projectId) as Array<{ id: string }>
      ).map((row) => row.id),
    );
    const rows = this.sqlite
      .prepare(
        `SELECT id, health FROM project_updates
          WHERE project_id = ? AND kind IN ('update', 'update_edited')
          ORDER BY created_at DESC, id DESC`,
      )
      .all(projectId) as Array<{ id: string; health: string }>;
    return rows.find((row) => !revoked.has(row.id))?.health ?? 'on_track';
  }

  /** TAN-11090：项目可见不等于事项可见；链接目标详情只在授权范围内下发。 */
  private issueLinkState(row: UpdateRow, viewer?: ProjectActor | null): ProjectUpdateView['issueState'] {
    if (!row.issue_id) return 'none';
    if (!row.issueIdentifier) return 'missing';
    const visibility = issueVisibility(this.sqlite, row.project_id, viewer ?? null);
    if (visibility.filter && !row.issueTeamId) return 'forbidden';
    if (visibility.filter && !visibility.teamIds.includes(row.issueTeamId!)) return 'forbidden';
    if (row.issueArchivedAt) return 'archived';
    return 'available';
  }

  private toUpdateView(
    row: UpdateRow,
    options: {
      canEdit?: boolean;
      canEditAny?: boolean;
      viewerId?: string | null;
      viewer?: ProjectActor | null;
    } = {},
  ): ProjectUpdateView {
    const human = HUMAN_UPDATE_KINDS.includes(row.kind);
    const issueState = this.issueLinkState(row, options.viewer);
    const milestoneState = !row.milestone_id ? 'none' : row.milestoneName ? 'available' : 'missing';
    const canShowIssue = issueState !== 'forbidden' && issueState !== 'missing';
    return {
      id: row.id,
      projectId: row.project_id,
      body: row.body,
      health: row.health,
      kind: row.kind,
      authorId: row.author_id,
      authorName: row.authorName?.trim() || row.author_id || (row.author_id === null ? '系统' : row.author_id),
      supersedesId: row.supersedes_id,
      selectedRecipientIds: parseRecipients(row.selected_recipient_ids),
      milestoneId: row.milestone_id ?? null,
      milestoneName: milestoneState === 'available' ? row.milestoneName : null,
      milestoneAvailable: milestoneState === 'available',
      milestoneState,
      issueId: row.issue_id ?? null,
      issueIdentifier: canShowIssue ? row.issueIdentifier : null,
      issueTitle: canShowIssue ? row.issueTitle : null,
      issueTeamId: canShowIssue ? row.issueTeamId : null,
      issueArchived: issueState === 'archived',
      issueAvailable: issueState === 'available',
      issueState,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      version: row.version,
      editable: human && (options.canEditAny === true
        || (options.canEdit === true && Boolean(options.viewerId) && options.viewerId === row.author_id)),
    };
  }

  private updateRow(projectId: string, updateId: string): UpdateRow | undefined {
    return this.sqlite
      .prepare(
        `SELECT u.*, a.name AS authorName,
                i.identifier AS issueIdentifier, i.title AS issueTitle,
                i.team_id AS issueTeamId, i.archived_at AS issueArchivedAt,
                m.name AS milestoneName
           FROM project_updates u
           LEFT JOIN users a ON a.id = u.author_id
           LEFT JOIN issues i ON i.id = u.issue_id
           LEFT JOIN milestones m ON m.id = u.milestone_id
          WHERE u.project_id = ? AND u.id = ?`,
      )
      .get(projectId, updateId) as UpdateRow | undefined;
  }

  /**
   * TAN-11090：游标按 (created_at, id) 排序键翻页；同日同名事件不会重复或漏项。
   * 多取一条用于判断是否还有下一页，真正的 items 始终不超过 limit。
   */
  listUpdatesPage(
    projectId: string,
    options: {
      canEdit?: boolean;
      canEditAny?: boolean;
      viewerId?: string | null;
      viewer?: ProjectActor | null;
    } = {},
    page: UpdatePageOptions = {},
  ): UpdatePage {
    assertProject(this.sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow | undefined, projectId);
    const limit = Math.max(1, Math.min(100, Math.trunc(page.limit ?? 50)));
    const sql = `${UPDATE_SELECT}${page.before ? ' AND (u.created_at < ? OR (u.created_at = ? AND u.id < ?))' : ''}${UPDATE_ORDER} LIMIT ?`;
    const params: unknown[] = [projectId];
    if (page.before) {
      const split = page.before.indexOf('|');
      const createdAt = split > 0 ? page.before.slice(0, split) : '';
      const id = split > 0 ? page.before.slice(split + 1) : '';
      if (!createdAt || !id) throw new ProjectServiceError('VALIDATION', '分页游标格式无效');
      params.push(createdAt, createdAt, id);
    }
    params.push(limit + 1);
    const rows = this.sqlite.prepare(sql).all(...params) as UpdateRow[];
    const items = rows.slice(0, limit).map((row) => this.toUpdateView(row, options));
    const last = rows[limit - 1];
    const nextCursor = rows.length > limit && last ? `${last.created_at}|${last.id}` : null;
    return { items, nextCursor };
  }

  listUpdates(
    projectId: string,
    options: {
      canEdit?: boolean;
      canEditAny?: boolean;
      viewerId?: string | null;
      viewer?: ProjectActor | null;
    } = {},
  ): ProjectUpdateView[] {
    assertProject(this.sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow | undefined, projectId);
    return (this.sqlite.prepare(`${UPDATE_SELECT}${UPDATE_ORDER}`).all(projectId) as UpdateRow[])
      .map((row) => this.toUpdateView(row, options));
  }

  /** TAN-11090：链接目标按稳定 ID 校验归属与授权，不从文案反查。 */
  private assertUpdateLinks(projectId: string, input: CreateProjectUpdateInput, actor?: UpdateActor | null): void {
    if (input.milestoneId) {
      const milestone = this.sqlite
        .prepare('SELECT id FROM milestones WHERE id = ? AND project_id = ?')
        .get(input.milestoneId, projectId);
      if (!milestone) throw new ProjectServiceError('VALIDATION', '关联里程碑不属于当前项目或不存在');
    }
    if (input.issueId) {
      const issue = this.sqlite
        .prepare('SELECT id, team_id AS teamId, archived_at AS archivedAt FROM issues WHERE id = ? AND project_id = ?')
        .get(input.issueId, projectId) as { id: string; teamId: string | null; archivedAt: string | null } | undefined;
      if (!issue) throw new ProjectServiceError('VALIDATION', '关联事项不属于当前项目或不存在');
      if (issue.archivedAt) throw new ProjectServiceError('VALIDATION', '关联事项已归档，不能作为新更新的目标');
      if (actor && !actor.admin) {
        const visibility = issueVisibility(this.sqlite, projectId, actor as ProjectActor);
        if (visibility.filter && !issue.teamId) {
          throw new ProjectServiceError('VALIDATION', '无权关联该事项');
        }
        if (visibility.filter && !visibility.teamIds.includes(issue.teamId!)) {
          throw new ProjectServiceError('VALIDATION', '无权关联该事项');
        }
      }
    }
  }

  createUpdate(projectId: string, input: CreateProjectUpdateInput, actor?: UpdateActor | null): ProjectUpdateView {
    return this.sqlite.transaction(() => {
      const project = assertProject(
        this.sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow | undefined,
        projectId,
      );
      this.assertUpdateLinks(projectId, input, actor);
      const id = randomUUID();
      const selectedRecipientIds = this.selectedRecipients(projectId, actor?.actorId ?? null, input.notify !== false);
      const health = input.health ?? project.health ?? 'on_track';
      this.sqlite
        .prepare(
          `INSERT INTO project_updates
             (id, project_id, body, health, kind, author_id, supersedes_id, selected_recipient_ids, milestone_id, issue_id, created_at)
           VALUES (?, ?, ?, ?, 'update', ?, NULL, ?, ?, ?, ?)`,
        )
        .run(
          id, projectId, input.body, health, actor?.actorId ?? null,
          JSON.stringify(selectedRecipientIds), input.milestoneId ?? null, input.issueId ?? null,
          this.nextUpdateTimestamp(projectId),
        );
      this.syncProjectHealth(projectId, health);
      this.auditProjectUpdate('project.update.create', projectId, actor, { health: project.health }, { health, updateId: id, selectedRecipientIds });
      return this.toUpdateView(this.updateRow(projectId, id)!, {
        canEdit: true, canEditAny: true, viewerId: actor?.actorId ?? null, viewer: actor ?? null,
      });
    })();
  }

  editUpdate(projectId: string, updateId: string, input: EditProjectUpdateInput, actor?: UpdateActor | null): ProjectUpdateView {
    return this.sqlite.transaction(() => {
      const original = this.updateRow(projectId, updateId);
      if (!original) throw new ProjectServiceError('NOT_FOUND', `项目更新不存在：${updateId}`);
      if (!HUMAN_UPDATE_KINDS.includes(original.kind)) {
        throw new ProjectServiceError('VALIDATION', '只能编辑项目状态更新');
      }
      if (original.version !== input.version) {
        throw new ProjectServiceError('CONFLICT', '版本冲突：该更新已被修改，请刷新后重试', { version: original.version });
      }
      const correction = this.sqlite
        .prepare("SELECT id FROM project_updates WHERE project_id = ? AND supersedes_id = ? AND kind IN ('update_edited', 'update_revoked') LIMIT 1")
        .get(projectId, updateId);
      if (correction) {
        throw new ProjectServiceError('CONFLICT', '该更新已被更正或撤销，请刷新后基于最新记录操作');
      }
      const id = randomUUID();
      const health = input.health ?? original.health;
      const selectedRecipientIds = this.selectedRecipients(projectId, actor?.actorId ?? null, input.notify !== false);
      this.sqlite
        .prepare(
          `INSERT INTO project_updates
             (id, project_id, body, health, kind, author_id, supersedes_id, selected_recipient_ids, created_at)
           VALUES (?, ?, ?, ?, 'update_edited', ?, ?, ?, ?)`,
        )
        .run(
          id, projectId, input.body, health, actor?.actorId ?? null, original.id,
          JSON.stringify(selectedRecipientIds), this.nextUpdateTimestamp(projectId),
        );
      this.syncProjectHealth(projectId, health);
      this.auditProjectUpdate('project.update.edit', projectId, actor, { updateId: original.id }, { updateId: id, health, selectedRecipientIds });
      return this.toUpdateView(this.updateRow(projectId, id)!, {
        canEdit: true, canEditAny: true, viewerId: actor?.actorId ?? null, viewer: actor ?? null,
      });
    })();
  }

  revokeUpdate(projectId: string, updateId: string, input: RevokeProjectUpdateInput, actor?: UpdateActor | null): ProjectUpdateView {
    return this.sqlite.transaction(() => {
      const original = this.updateRow(projectId, updateId);
      if (!original) throw new ProjectServiceError('NOT_FOUND', `项目更新不存在：${updateId}`);
      if (!HUMAN_UPDATE_KINDS.includes(original.kind)) {
        throw new ProjectServiceError('VALIDATION', '只能撤销项目状态更新');
      }
      if (original.version !== input.version) {
        throw new ProjectServiceError('CONFLICT', '版本冲突：该更新已被修改，请刷新后重试', { version: original.version });
      }
      const revoked = this.sqlite
        .prepare("SELECT id FROM project_updates WHERE project_id = ? AND kind = 'update_revoked' AND supersedes_id = ?")
        .get(projectId, updateId);
      if (revoked) throw new ProjectServiceError('CONFLICT', '该更新已撤销');
      const id = randomUUID();
      const selectedRecipientIds = this.selectedRecipients(projectId, actor?.actorId ?? null, input.notify !== false);
      const body = input.reason ?? '已撤销该项目更新';
      this.sqlite
        .prepare(
          `INSERT INTO project_updates
             (id, project_id, body, health, kind, author_id, supersedes_id, selected_recipient_ids, created_at)
           VALUES (?, ?, ?, ?, 'update_revoked', ?, ?, ?, ?)`,
        )
        .run(
          id, projectId, body, original.health, actor?.actorId ?? null, original.id,
          JSON.stringify(selectedRecipientIds), this.nextUpdateTimestamp(projectId),
        );
      const health = this.effectiveHealth(projectId);
      this.syncProjectHealth(projectId, health);
      this.auditProjectUpdate('project.update.revoke', projectId, actor, { updateId: original.id }, { updateId: id, health, selectedRecipientIds });
      return this.toUpdateView(this.updateRow(projectId, id)!, {
        canEdit: true, canEditAny: true, viewerId: actor?.actorId ?? null, viewer: actor ?? null,
      });
    })();
  }

  private counters(
    filter: { projectId: string; milestoneId?: string },
    viewer?: ProjectActor | null,
  ): CountRow {
    const where = ['project_id = ?', 'archived_at IS NULL'];
    const params: unknown[] = [filter.projectId];
    if (filter.milestoneId) {
      where.push('milestone_id = ?');
      params.push(filter.milestoneId);
    }
    const visibility = issueVisibility(this.sqlite, filter.projectId, viewer);
    if (visibility.filter) {
      if (visibility.teamIds.length === 0) return { total: 0, done: 0, canceled: 0, started: 0 };
      where.push(`team_id IN (${visibility.teamIds.map(() => '?').join(', ')})`);
      params.push(...visibility.teamIds);
    }
    const row = this.sqlite
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN COALESCE(ws.category, CASE i.state WHEN 'done' THEN 'completed' WHEN 'canceled' THEN 'canceled' ELSE 'unstarted' END) = 'completed' THEN 1 ELSE 0 END) AS done,
           SUM(CASE WHEN COALESCE(ws.category, CASE WHEN i.state IN ('in_progress', 'in_review') THEN 'started' ELSE 'unstarted' END) = 'started' THEN 1 ELSE 0 END) AS started,
           SUM(CASE WHEN COALESCE(ws.category, CASE i.state WHEN 'canceled' THEN 'canceled' ELSE 'unstarted' END) = 'canceled' THEN 1 ELSE 0 END) AS canceled
         FROM issues i
         LEFT JOIN workflow_states ws ON ws.team_id = i.team_id AND ws.key = i.state
         WHERE ${where.map((clause) => `i.${clause}`).join(' AND ')}`,
      )
      .get(...params) as { total: number; done: number | null; canceled: number | null; started: number | null };

    const canceled = row.canceled ?? 0;
    const total = Math.max(0, (row.total ?? 0) - canceled);
    const done = Math.min(total, row.done ?? 0);
    return { total, done, canceled, started: row.started ?? 0 };
  }

  private getProjectView(id: string, viewer?: ProjectActor | null): ProjectView {
    const row = assertProject(
      this.sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined,
      id,
    );
    return this.projectView(row, viewer);
  }

  private projectView(row: ProjectRow, viewer?: ProjectActor | null): ProjectView {
    const counts = this.counters({ projectId: row.id }, viewer);
    // 项目 DTO 与标签专用接口共用同一可见性规则，不再直接暴露全部关联。
    const linkedLabels = this.sqlite
      .prepare(
        `SELECT pl.id, pl.name, pl.color, pl.team_id AS teamId
           FROM project_labels pl JOIN project_label_links pll ON pll.label_id = pl.id
          WHERE pll.project_id = ? ORDER BY pl.name`,
      )
      .all(row.id) as Array<{ id: string; name: string; color: string; teamId: string | null }>;
    const visibleLabels = linkedLabels.filter((label) =>
      isProjectLabelVisible(this.sqlite, label, viewer, row.id),
    );
    const visibleIds = new Set(visibleLabels.map((label) => label.id));
    // TAN-11020：列表与详情共用同一份服务端派生口径，撤销的更新不参与"最近更新"。
    const revokedIds = new Set(
      (
        this.sqlite
          .prepare("SELECT supersedes_id AS id FROM project_updates WHERE project_id = ? AND kind = 'update_revoked' AND supersedes_id IS NOT NULL")
          .all(row.id) as Array<{ id: string }>
      ).map((item) => item.id),
    );
    const latestUpdate = (
      this.sqlite
        .prepare(
          `SELECT id, created_at AS createdAt FROM project_updates
            WHERE project_id = ? AND kind IN ('update', 'update_edited')
            ORDER BY created_at DESC, id DESC`,
        )
        .all(row.id) as Array<{ id: string; createdAt: string }>
    ).find((item) => !revokedIds.has(item.id));
    const lastUpdateAt = latestUpdate?.createdAt ?? null;
    const open = !['completed', 'done', 'canceled'].includes(row.state);
    const freshnessDate = lastUpdateAt ?? row.created_at;
    const freshnessTime = Date.parse(freshnessDate.includes('T')
      ? freshnessDate
      : freshnessDate.replace(' ', 'T') + 'Z');
    const healthStale = open && Number.isFinite(freshnessTime)
      && Date.now() - freshnessTime >= PROJECT_UPDATE_STALE_DAYS * 24 * 60 * 60 * 1000;
    const targetTime = row.target_at ? Date.parse(row.target_at) : Number.NaN;
    const dueReminder = open && Number.isFinite(targetTime) && targetTime < Date.now()
      && percent(counts.done, counts.total) < 100;
    const primaryTeamId = projectPrimaryTeamId(this.sqlite, row.id);
    const teamIds = projectTeamIds(this.sqlite, row.id);
    const teamNames = Object.fromEntries(teamIds.flatMap((id) => {
      const team = this.sqlite.prepare('SELECT name FROM teams WHERE id = ?').get(id) as { name: string } | undefined;
      return team ? [[id, team.name]] : [];
    }));
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      description: row.description,
      state: row.state,
      priority: row.priority ?? 'none',
      health: row.health ?? 'on_track',
      leadId: row.lead_id,
      startAt: row.start_at,
      targetAt: row.target_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      version: row.version,
      lastUpdateAt,
      healthStale,
      dueReminder,
      issueCounts: { total: counts.total, done: counts.done, canceled: counts.canceled },
      startedIssueCount: counts.started,
      progressPercent: percent(counts.done, counts.total),
      teamId: primaryTeamId,
      primaryTeamId,
      teamIds,
      teamNames,
      labels: visibleLabels,
      labelIds: (
        this.sqlite
          .prepare('SELECT label_id AS id FROM project_label_links WHERE project_id = ? ORDER BY label_id')
          .all(row.id) as Array<{ id: string }>
      ).map((item) => item.id).filter((labelId) => visibleIds.has(labelId)),
      archivedAt: row.archived_at ?? null,
      defaultAgentId: row.default_agent_id,
      autoAssignNewIssues: Boolean(row.auto_assign_new_issues),
      agents: this.sqlite
        .prepare(
          `SELECT pa.agent_id AS id, a.name, pa.role, a.status,
                  (SELECT COUNT(*) FROM runs r WHERE r.agent_id = pa.agent_id AND r.status IN ('queued','running','awaiting_approval')) AS activeRuns
             FROM project_agents pa JOIN agents a ON a.id = pa.agent_id
            WHERE pa.project_id = ?
            ORDER BY CASE pa.role WHEN 'lead' THEN 0 ELSE 1 END, a.name`,
        )
        .all(row.id)
        .map((agent) => agent as { id: string; name: string; role: string; status: string; activeRuns: number }),
      memberIds: (
        this.sqlite
          .prepare('SELECT user_id AS userId FROM project_members WHERE project_id = ? ORDER BY user_id')
          .all(row.id) as Array<{ userId: string }>
      ).map((member) => member.userId),
    };
  }

  private milestoneSnapshot(row: MilestoneRow): Snapshot {
    return {
      name: row.name,
      description: row.description,
      targetAt: row.target_at,
      state: row.state,
      position: row.position,
    };
  }

  private milestoneView(row: MilestoneRow, viewer?: ProjectActor | null): MilestoneView {
    const counts = this.counters({ projectId: row.project_id, milestoneId: row.id }, viewer);
    const milestonePercent = percent(counts.done, counts.total);
    // 目标日已过、未完成且完成率 < 100% 才算延期（issue 全部完成视同达成）。
    const overdue =
      row.state !== 'done' &&
      row.state !== 'canceled' &&
      milestonePercent < 100 &&
      row.target_at !== null &&
      Date.parse(row.target_at) < Date.now();

    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      description: row.description,
      targetAt: row.target_at,
      state: row.state,
      position: row.position,
      version: row.version,
      issueCounts: { total: counts.total, done: counts.done },
      startedIssueCount: counts.started,
      progressPercent: percent(counts.done, counts.total),
      overdue,
    };
  }
}

/** 确保目录存在（测试直接传临时库路径时用）。 */
export function ensureParentDir(path: string): void {
  if (path === ':memory:') return;
  mkdirSync(dirname(path), { recursive: true });
}

