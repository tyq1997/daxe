import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import {
  canAccessProject,
  type ProjectActor,
  actorTeamIds,
  projectTeamIds,
} from '../projects/teams.ts';
import { can, isRole } from '../teams/roles.ts';
import { ProjectService } from '../projects/service.ts';
import type {
  CreateInitiativeInput,
  InitiativeProjectView,
  InitiativeProgress,
  InitiativeView,
  UpdateInitiativeInput,
} from './schemas.ts';

export type InitiativeErrorCode = 'NOT_FOUND' | 'VALIDATION' | 'CONFLICT' | 'FORBIDDEN';

export class InitiativeServiceError extends Error {
  readonly code: InitiativeErrorCode;
  readonly details?: unknown;

  constructor(code: InitiativeErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'InitiativeServiceError';
    this.code = code;
    this.details = details;
  }
}

interface InitiativeRow {
  id: string;
  name: string;
  description: string | null;
  owner_id: string | null;
  state: string;
  visibility: string;
  parent_id: string | null;
  start_at: string | null;
  target_at: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

const MAX_DEPTH = 5;

function nowIso(): string {
  return new Date().toISOString();
}

function percent(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((done / total) * 100);
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

/**
 * TAN-11023: 工作区目标层。
 *
 * 聚合口径始终是「当前可见项目里、非 canceled 事项的 done/total 加权」，
 * 每次读取都从项目服务重新计算，所以项目状态、权限或事项变化后无需刷新缓存。
 * 归档只设置 archived_at，历史关系保留，详情仍可按 ID 打开。
 */
export class InitiativeService {
  private readonly handle: DbHandle;
  private readonly projects: ProjectService;

  constructor(handle: DbHandle, projects?: ProjectService) {
    this.handle = handle;
    this.projects = projects ?? new ProjectService(handle);
  }

  private get sqlite() {
    return this.handle.sqlite;
  }

  listInitiatives(
    filter: { includeArchived?: boolean; parentId?: string | null; teamId?: string } = {},
    viewer?: ProjectActor | null,
  ): InitiativeView[] {
    let rows = this.sqlite
      .prepare('SELECT * FROM initiatives ORDER BY created_at DESC, name COLLATE NOCASE')
      .all() as InitiativeRow[];
    rows = rows.filter((row) => this.canSee(row, viewer, Boolean(filter.includeArchived)));
    if (filter.parentId !== undefined) {
      rows = rows.filter((row) => row.parent_id === filter.parentId);
    }
    if (filter.teamId) {
      // 团队筛选不能成为探测他人团队归属的通道。
      if (!viewer || (!viewer.admin && !actorTeamIds(viewer).includes(filter.teamId))) return [];
      rows = rows.filter((row) => this.teamIds(row.id).includes(filter.teamId!));
    }
    return rows.map((row) => this.view(row, viewer));
  }

  getInitiative(id: string, viewer?: ProjectActor | null): InitiativeView {
    const row = this.row(id);
    if (!this.canSee(row, viewer, true)) {
      throw new InitiativeServiceError('NOT_FOUND', `计划不存在：${id}`);
    }
    return this.view(row, viewer);
  }

  createInitiative(input: CreateInitiativeInput, actor?: ProjectActor | null): InitiativeView {
    const visibility = input.visibility ?? 'workspace';
    const teamIds = unique(input.teamIds ?? []);
    if (visibility === 'teams' && teamIds.length === 0) {
      throw new InitiativeServiceError('VALIDATION', '限定团队可见时必须至少选择一个团队');
    }
    this.assertTeamsExist(teamIds);
    this.assertProjectsExist(unique(input.projectIds ?? []));
    if (input.parentId) {
      this.assertParent(input.parentId, null);
    }

    const id = randomUUID();
    const now = nowIso();
    this.sqlite
      .prepare(
        `INSERT INTO initiatives
          (id, name, description, owner_id, state, visibility, parent_id, start_at, target_at, created_at, updated_at, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        id,
        input.name,
        input.description ?? null,
        input.ownerId ?? null,
        input.state ?? 'planned',
        visibility,
        input.parentId ?? null,
        input.startAt ?? null,
        input.targetAt ?? null,
        now,
        now,
      );
    this.replaceTeams(id, teamIds);
    this.replaceProjects(id, unique(input.projectIds ?? []));
    return this.getInitiative(id, actor ?? null);
  }

  updateInitiative(id: string, input: UpdateInitiativeInput, actor?: ProjectActor | null): InitiativeView {
    const current = this.row(id);
    if (current.version !== input.version) {
      throw new InitiativeServiceError('CONFLICT', '版本冲突：请刷新后重试', {
        version: current.version,
      });
    }
    const teams = input.teamIds === undefined ? this.teamIds(id) : unique(input.teamIds);
    const visibility = input.visibility ?? current.visibility;
    if (visibility === 'teams' && teams.length === 0) {
      throw new InitiativeServiceError('VALIDATION', '限定团队可见时必须至少选择一个团队');
    }
    if (input.teamIds !== undefined) this.assertTeamsExist(teams);
    if (input.projectIds !== undefined) this.assertProjectsExist(unique(input.projectIds));
    if (input.parentId !== undefined && input.parentId !== null) {
      this.assertParent(input.parentId, id);
    }

    const fields: Array<[string, unknown]> = [
      ['name', input.name],
      ['description', input.description],
      ['owner_id', input.ownerId],
      ['state', input.state],
      ['visibility', visibility],
      ['parent_id', input.parentId],
      ['start_at', input.startAt],
      ['target_at', input.targetAt],
      [
        'archived_at',
        input.archived === undefined ? undefined : input.archived ? (current.archived_at ?? nowIso()) : null,
      ],
    ];
    const sets = fields.filter(([, value]) => value !== undefined).map(([column]) => `${column} = ?`);
    const params = fields.filter(([, value]) => value !== undefined).map(([, value]) => value);
    const result = this.sqlite
      .prepare(
        `UPDATE initiatives SET ${[...sets, 'updated_at = ?', 'version = version + 1'].join(', ')}
         WHERE id = ? AND version = ?`,
      )
      .run(...params, nowIso(), id, input.version);
    if (result.changes === 0) {
      throw new InitiativeServiceError('CONFLICT', '版本冲突：请刷新后重试');
    }
    if (input.teamIds !== undefined) this.replaceTeams(id, teams);
    if (input.projectIds !== undefined) this.replaceProjects(id, unique(input.projectIds));
    return this.getInitiative(id, actor ?? null);
  }

  /** 显式归档入口；历史项目和子计划关系都保留。 */
  archiveInitiative(id: string, version: number, archived: boolean, actor?: ProjectActor | null): InitiativeView {
    return this.updateInitiative(id, { version, archived }, actor);
  }

  private row(id: string): InitiativeRow {
    const row = this.sqlite.prepare('SELECT * FROM initiatives WHERE id = ?').get(id) as
      | InitiativeRow
      | undefined;
    if (!row) throw new InitiativeServiceError('NOT_FOUND', `计划不存在：${id}`);
    return row;
  }

  private teamIds(initiativeId: string): string[] {
    return (
      this.sqlite
        .prepare('SELECT team_id AS teamId FROM initiative_teams WHERE initiative_id = ? ORDER BY team_id')
        .all(initiativeId) as Array<{ teamId: string }>
    ).map((row) => row.teamId);
  }

  private projectIds(initiativeId: string): string[] {
    return (
      this.sqlite
        .prepare('SELECT project_id AS projectId FROM initiative_projects WHERE initiative_id = ? ORDER BY project_id')
        .all(initiativeId) as Array<{ projectId: string }>
    ).map((row) => row.projectId);
  }

  private childIds(initiativeId: string): string[] {
    return (
      this.sqlite
        .prepare('SELECT id FROM initiatives WHERE parent_id = ? AND archived_at IS NULL ORDER BY name COLLATE NOCASE')
        .all(initiativeId) as Array<{ id: string }>
    ).map((row) => row.id);
  }

  private canSee(row: InitiativeRow, viewer: ProjectActor | null | undefined, includeArchived: boolean): boolean {
    if (row.archived_at && !includeArchived) return false;
    // 匿名身份只保留工作区级读取；限定团队的计划和其中的项目细节一律不暴露。
    if (!viewer) return row.visibility !== 'teams';
    if (viewer.admin) return true;
    if (row.visibility !== 'teams') return true;
    const allowed = new Set(actorTeamIds(viewer));
    return this.teamIds(row.id).some((teamId) => allowed.has(teamId));
  }

  /** 写入前逐团队校验：目标团队集合来自显式团队、关联项目和父级链路。 */
  assertCreatePermission(input: CreateInitiativeInput, actor: ProjectActor | null): void {
    this.assertWritePermission(actor, {
      teamIds: unique(input.teamIds ?? []),
      projectIds: unique(input.projectIds ?? []),
      parentId: input.parentId ?? null,
    });
  }

  assertUpdatePermission(id: string, input: UpdateInitiativeInput, actor: ProjectActor | null): void {
    const current = this.row(id);
    this.assertEditable(current, actor);
    // 更新归属是双向操作：既要能写变更后的目标，也要能写正在被移除的原归属，
    // 否则 A 可写、B 只读的用户可以先把 B 团队/项目/父级摘掉，再继续修改。
    const before = {
      teamIds: this.teamIds(id),
      projectIds: this.projectIds(id),
      parentId: current.parent_id,
    };
    const after = {
      teamIds: input.teamIds === undefined ? before.teamIds : unique(input.teamIds),
      projectIds: input.projectIds === undefined ? before.projectIds : unique(input.projectIds),
      parentId: input.parentId === undefined ? before.parentId : input.parentId,
    };
    this.assertWritePermission(actor, before);
    this.assertWritePermission(actor, after);
  }

  assertArchivePermission(id: string, actor: ProjectActor | null): void {
    const current = this.row(id);
    this.assertEditable(current, actor);
    this.assertWritePermission(actor, {
      teamIds: this.teamIds(id),
      projectIds: this.projectIds(id),
      parentId: current.parent_id,
    });
  }

  private assertEditable(row: InitiativeRow, actor: ProjectActor | null): void {
    if (!actor) {
      throw new InitiativeServiceError('FORBIDDEN', '请先登录后再编辑计划');
    }
    if (!this.canSee(row, actor, true)) {
      throw new InitiativeServiceError('FORBIDDEN', '无权编辑该计划');
    }
  }

  private assertWritePermission(
    actor: ProjectActor | null,
    target: { teamIds: string[]; projectIds: string[]; parentId: string | null },
  ): void {
    if (!actor) {
      throw new InitiativeServiceError('FORBIDDEN', '请先登录后再创建或编辑计划');
    }
    if (actor.admin) return;

    const required = new Set<string>(target.teamIds);
    for (const projectId of target.projectIds) {
      if (!canAccessProject(this.sqlite, projectId, actor)) {
        throw new InitiativeServiceError('FORBIDDEN', `无权把项目加入计划：${projectId}`);
      }
      for (const teamId of projectTeamIds(this.sqlite, projectId)) required.add(teamId);
    }
    if (target.parentId) {
      this.collectParentTargets(target.parentId, required, new Set<string>());
    }
    for (const teamId of required) {
      if (!this.hasWritePermission(actor, teamId)) {
        throw new InitiativeServiceError('FORBIDDEN', `没有团队 ${teamId} 的 issue.write 权限`);
      }
    }
    // 无明确目标团队的工作区级计划，至少要有任一团队的写权限。
    if (required.size === 0 && !actorTeamIds(actor).some((teamId) => this.hasWritePermission(actor, teamId))) {
      throw new InitiativeServiceError('FORBIDDEN', '没有创建或编辑计划的权限');
    }
  }

  /** 父级链路上的团队也是写入目标，避免跨团队挂靠绕过权限。 */
  private collectParentTargets(parentId: string, required: Set<string>, seen: Set<string>): void {
    let cursor: string | null = parentId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const row = this.sqlite.prepare('SELECT * FROM initiatives WHERE id = ?').get(cursor) as
        | InitiativeRow
        | undefined;
      if (!row) {
        throw new InitiativeServiceError('VALIDATION', `父计划不存在：${cursor}`);
      }
      for (const teamId of this.teamIds(row.id)) required.add(teamId);
      for (const projectId of this.projectIds(row.id)) {
        for (const teamId of projectTeamIds(this.sqlite, projectId)) required.add(teamId);
      }
      cursor = row.parent_id;
    }
  }

  private hasWritePermission(actor: ProjectActor, teamId: string): boolean {
    const row = this.sqlite
      .prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?')
      .get(teamId, actor.actorId) as { role: unknown } | undefined;
    return Boolean(row && isRole(row.role) && can(row.role, 'issue.write'));
  }

  private assertTeamsExist(ids: string[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.sqlite
      .prepare(`SELECT id FROM teams WHERE id IN (${placeholders})`)
      .all(...ids) as Array<{ id: string }>;
    if (rows.length !== ids.length) {
      throw new InitiativeServiceError('VALIDATION', '存在不存在的团队');
    }
  }

  private assertProjectsExist(ids: string[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.sqlite
      .prepare(`SELECT id FROM projects WHERE id IN (${placeholders})`)
      .all(...ids) as Array<{ id: string }>;
    if (rows.length !== ids.length) {
      throw new InitiativeServiceError('VALIDATION', '存在不存在的项目');
    }
  }

  /** 父计划必须存在、未归档，且不会形成环或超过最大层级。 */
  private assertParent(parentId: string, selfId: string | null): void {
    const seen = new Set<string>(selfId ? [selfId] : []);
    let cursor: string | null = parentId;
    let depth = 0;
    while (cursor) {
      if (seen.has(cursor)) {
        throw new InitiativeServiceError('VALIDATION', '子计划不能形成循环层级');
      }
      seen.add(cursor);
      depth += 1;
      if (depth > MAX_DEPTH) {
        throw new InitiativeServiceError('VALIDATION', `计划层级不能超过 ${MAX_DEPTH} 层`);
      }
      const parent = this.sqlite.prepare('SELECT parent_id, archived_at FROM initiatives WHERE id = ?').get(cursor) as
        | { parent_id: string | null; archived_at: string | null }
        | undefined;
      if (!parent) {
        throw new InitiativeServiceError('VALIDATION', `父计划不存在：${cursor}`);
      }
      if (parent.archived_at) {
        throw new InitiativeServiceError('VALIDATION', '不能把计划挂到已归档的父计划下');
      }
      cursor = parent.parent_id;
    }
  }

  private replaceTeams(initiativeId: string, teamIds: string[]): void {
    this.sqlite.prepare('DELETE FROM initiative_teams WHERE initiative_id = ?').run(initiativeId);
    const insert = this.sqlite.prepare(
      'INSERT OR IGNORE INTO initiative_teams (initiative_id, team_id) VALUES (?, ?)',
    );
    for (const teamId of teamIds) insert.run(initiativeId, teamId);
  }

  private replaceProjects(initiativeId: string, projectIds: string[]): void {
    this.sqlite.prepare('DELETE FROM initiative_projects WHERE initiative_id = ?').run(initiativeId);
    const insert = this.sqlite.prepare(
      'INSERT OR IGNORE INTO initiative_projects (initiative_id, project_id, added_at) VALUES (?, ?, ?)',
    );
    const now = nowIso();
    for (const projectId of projectIds) insert.run(initiativeId, projectId, now);
  }

  private visibleProjects(
    initiativeId: string,
    viewer: ProjectActor | null | undefined,
    visited: Set<string>,
    collected: Map<string, InitiativeProjectView>,
  ): InitiativeProjectView[] {
    if (visited.has(initiativeId)) return [];
    visited.add(initiativeId);
    const direct: InitiativeProjectView[] = [];
    for (const projectId of this.projectIds(initiativeId)) {
      if (!canAccessProject(this.sqlite, projectId, viewer ?? null)) continue;
      try {
        const project = this.projects.getProject(projectId, viewer);
        const item: InitiativeProjectView = {
          id: project.id,
          name: project.name,
          state: project.state,
          health: project.health,
          leadId: project.leadId,
          teamIds: project.teamIds,
          issueCounts: project.issueCounts,
          progressPercent: project.progressPercent,
          archived: false,
        };
        direct.push(item);
        if (!collected.has(item.id)) collected.set(item.id, item);
      } catch {
        // 项目被删除或当前用户不可见：组合列表不泄漏其存在。
      }
    }
    for (const childId of this.childIds(initiativeId)) {
      const child = this.sqlite.prepare('SELECT * FROM initiatives WHERE id = ?').get(childId) as
        | InitiativeRow
        | undefined;
      if (child && this.canSee(child, viewer, false)) {
        this.visibleProjects(childId, viewer, visited, collected);
      }
    }
    return direct;
  }

  private view(row: InitiativeRow, viewer: ProjectActor | null | undefined): InitiativeView {
    const collected = new Map<string, InitiativeProjectView>();
    const projects = this.visibleProjects(row.id, viewer, new Set<string>(), collected);
    const all = [...collected.values()];
    const issueCounts = all.reduce(
      (acc, project) => ({
        total: acc.total + project.issueCounts.total,
        done: acc.done + project.issueCounts.done,
        canceled: acc.canceled + project.issueCounts.canceled,
      }),
      { total: 0, done: 0, canceled: 0 },
    );
    const progress: InitiativeProgress = {
      issueCounts,
      progressPercent: percent(issueCounts.done, issueCounts.total),
      projectCount: projects.length,
      completedProjectCount: all.filter((project) => project.state === 'completed').length,
      totalProjectCount: all.length,
      formula: 'done / (done + open)',
    };
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      ownerId: row.owner_id,
      state: row.state,
      visibility: row.visibility,
      parentId: row.parent_id,
      teamIds: this.teamIds(row.id),
      startAt: row.start_at,
      targetAt: row.target_at,
      archivedAt: row.archived_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      version: row.version,
      childIds: this.childIds(row.id).filter((childId) => {
        const child = this.sqlite.prepare('SELECT * FROM initiatives WHERE id = ?').get(childId) as
          | InitiativeRow
          | undefined;
        return Boolean(child && this.canSee(child, viewer, false));
      }),
      projects,
      progress,
    };
  }
}
