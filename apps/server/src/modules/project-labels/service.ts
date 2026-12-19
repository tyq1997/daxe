import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { can, isRole } from '../teams/roles.ts';
import { actorTeamIds, canAccessProject, projectTeamIds, type ProjectActor } from '../projects/teams.ts';
import {
  DEFAULT_PROJECT_LABEL_COLOR,
  ProjectLabelServiceError,
  type AffectedProjectView,
  type CreateProjectLabelInput,
  type DeleteProjectLabelResult,
  type ListProjectLabelsQuery,
  type ProjectLabelDeletePreview,
  type ProjectLabelView,
  type UpdateProjectLabelInput,
} from './schemas.ts';
import { setProjectLabelLinks } from './links.ts';
import { ANONYMOUS_PROJECT_ACTOR, isProjectLabelVisible } from './visibility.ts';

interface LabelRow {
  id: string;
  name: string;
  color: string;
  description: string | null;
  team_id: string | null;
  is_active: number | boolean;
  created_at: string;
  updated_at: string;
  version: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

function toView(row: LabelRow, projectCount: number): ProjectLabelView {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    description: row.description,
    teamId: row.team_id,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
    projectCount,
  };
}

/**
 * TAN-11015：项目标签与事项标签（labels/issue_labels）完全隔离。
 * 作用域：team_id 为空 = 工作区标签，任何项目可用；否则只有归属该团队的项目可用。
 * 管理：工作区标签仅 admin；团队标签需该团队 team.update 角色。
 */
export class ProjectLabelService {
  private readonly handle: DbHandle;

  constructor(handle: DbHandle) {
    this.handle = handle;
  }

  private get sqlite() {
    return this.handle.sqlite;
  }

  private countOf(labelId: string): number {
    return (
      this.sqlite
        .prepare('SELECT COUNT(*) AS n FROM project_label_links WHERE label_id = ?')
        .get(labelId) as { n: number }
    ).n;
  }

  private findRow(id: string): LabelRow | undefined {
    return this.sqlite.prepare('SELECT * FROM project_labels WHERE id = ?').get(id) as
      | LabelRow
      | undefined;
  }

  private requireRow(id: string): LabelRow {
    const row = this.findRow(id);
    if (!row) throw new ProjectLabelServiceError('NOT_FOUND', `项目标签不存在：${id}`);
    return row;
  }

  private hasTeamRole(teamId: string, actor: ProjectActor | null, permission: 'team.update' | 'issue.write'): boolean {
    if (!actor || !actorTeamIds(actor).includes(teamId)) return false;
    const row = this.sqlite
      .prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?')
      .get(teamId, actor.actorId) as { role: unknown } | undefined;
    return Boolean(row && isRole(row.role) && can(row.role, permission));
  }

  private assertManage(row: LabelRow, actor: ProjectActor | null): void {
    if (actor?.admin) return;
    if (!row.team_id) {
      throw new ProjectLabelServiceError('FORBIDDEN', '工作区标签仅管理员可管理');
    }
    if (!this.hasTeamRole(row.team_id, actor, 'team.update')) {
      throw new ProjectLabelServiceError('FORBIDDEN', '没有该团队标签的管理权限');
    }
  }

  private assertVisible(row: LabelRow, actor: ProjectActor | null): void {
    if (!isProjectLabelVisible(this.sqlite, { id: row.id, teamId: row.team_id }, actor ?? ANONYMOUS_PROJECT_ACTOR)) {
      throw new ProjectLabelServiceError('NOT_FOUND', `项目标签不存在：${row.id}`);
    }
  }

  /** 可选标签：启用中 + 用户可见；传 projectId 时再按归属团队收窄。 */
  list(query: ListProjectLabelsQuery = {}, actor: ProjectActor | null = null): ProjectLabelView[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.includeInactive !== 'true') where.push('is_active = 1');
    if (query.teamId) {
      where.push('team_id = ?');
      params.push(query.teamId);
    }
    if (query.query) {
      where.push('LOWER(name) LIKE ?');
      params.push(`%${query.query.toLowerCase()}%`);
    }
    if (query.projectId) {
      where.push('EXISTS (SELECT 1 FROM project_label_links pll WHERE pll.label_id = project_labels.id AND pll.project_id = ?)');
      params.push(query.projectId);
    }
    const rows = this.sqlite
      .prepare(
        `SELECT * FROM project_labels ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY team_id IS NOT NULL, team_id, name`,
      )
      .all(...params) as LabelRow[];
    // 未解析出用户的对外请求用显式 anonymous 身份，而不是 null（null 代表内部受信任调用）。
    const viewer = actor ?? ANONYMOUS_PROJECT_ACTOR;
    return rows
      .filter((row) => isProjectLabelVisible(this.sqlite, { id: row.id, teamId: row.team_id }, viewer, query.projectId))
      .map((row) => toView(row, this.countOf(row.id)));
  }

  get(id: string, actor: ProjectActor | null = null): ProjectLabelView {
    const row = this.requireRow(id);
    this.assertVisible(row, actor);
    return toView(row, this.countOf(id));
  }

  create(input: CreateProjectLabelInput, actor: ProjectActor | null): ProjectLabelView {
    const teamId = input.teamId ?? null;
    if (teamId) {
      if (!actor?.admin && !this.hasTeamRole(teamId, actor, 'team.update')) {
        throw new ProjectLabelServiceError('FORBIDDEN', '没有该团队的标签创建权限');
      }
      const exists = this.sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(teamId);
      if (!exists) throw new ProjectLabelServiceError('VALIDATION', `团队不存在：${teamId}`);
    } else if (!actor?.admin) {
      throw new ProjectLabelServiceError('FORBIDDEN', '工作区标签仅管理员可创建');
    }
    const duplicate = this.sqlite
      .prepare(`SELECT id FROM project_labels WHERE name = ? AND team_id IS ?`)
      .get(input.name, teamId);
    if (duplicate) throw new ProjectLabelServiceError('CONFLICT', `已存在同名项目标签：${input.name}`);

    const id = `project-label-${randomUUID()}`;
    this.sqlite
      .prepare(
        `INSERT INTO project_labels (id, name, color, description, team_id, is_active, created_at, updated_at, version)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, 1)`,
      )
      .run(
        id,
        input.name,
        (input.color ?? DEFAULT_PROJECT_LABEL_COLOR).toLowerCase(),
        input.description ?? null,
        teamId,
        nowIso(),
        nowIso(),
      );
    return this.get(id, actor);
  }

  update(id: string, input: UpdateProjectLabelInput, actor: ProjectActor | null): ProjectLabelView {
    const current = this.requireRow(id);
    this.assertManage(current, actor);
    if (current.version !== input.version) {
      throw new ProjectLabelServiceError('CONFLICT', '版本冲突：请刷新后重试', {
        expectedVersion: current.version,
      });
    }
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [field, column] of [
      ['name', 'name'],
      ['color', 'color'],
      ['description', 'description'],
    ] as const) {
      const next = input[field];
      if (next === undefined) continue;
      sets.push(`${column} = ?`);
      params.push(field === 'color' && typeof next === 'string' ? next.toLowerCase() : next);
    }
    if (input.isActive !== undefined) {
      sets.push('is_active = ?');
      params.push(input.isActive ? 1 : 0);
    }
    if (sets.length === 0) return toView(current, this.countOf(id));
    sets.push('updated_at = ?', 'version = version + 1');
    params.push(nowIso(), id, input.version);
    try {
      const result = this.sqlite
        .prepare(`UPDATE project_labels SET ${sets.join(', ')} WHERE id = ? AND version = ?`)
        .run(...params);
      if (result.changes === 0) {
        throw new ProjectLabelServiceError('CONFLICT', '版本冲突：请刷新后重试', {
          expectedVersion: current.version,
        });
      }
    } catch (error) {
      if (/UNIQUE constraint failed/i.test(String((error as Error).message))) {
        throw new ProjectLabelServiceError('CONFLICT', '已存在同名项目标签');
      }
      throw error;
    }
    return this.get(id, actor);
  }

  /** 删除前的影响面：只列出当前用户可见且仍关联该标签的项目。 */
  affectedProjects(id: string, actor: ProjectActor | null = null): AffectedProjectView[] {
    const row = this.requireRow(id);
    this.assertVisible(row, actor);
    const projects = this.sqlite
      .prepare(
        `SELECT p.id, p.name, p.slug FROM projects p
           JOIN project_label_links pll ON pll.project_id = p.id
          WHERE pll.label_id = ? ORDER BY p.name`,
      )
      .all(id) as AffectedProjectView[];
    if (actor?.admin) return projects;
    return projects.filter((project) => canAccessProject(this.sqlite, project.id, actor));
  }

  /**
   * 删除预览：可见项目列表 + 是否需要确认。requiresConfirm 按全量关联判断，
   * 即使当前用户看不到任何关联项目，也不能让界面据此跳过显式确认。
   */
  deletePreview(id: string, actor: ProjectActor | null = null): ProjectLabelDeletePreview {
    const items = this.affectedProjects(id, actor);
    return { items, requiresConfirm: this.countOf(id) > 0 };
  }

  private confirmationRequired(id: string, actor: ProjectActor | null, count: number): ProjectLabelServiceError {
    return new ProjectLabelServiceError('VALIDATION', '该标签仍被项目使用，请确认后删除', {
      projectCount: count,
      // 只附带当前用户可见项目；不可见项目仅体现为需要确认。
      projects: this.affectedProjects(id, actor).slice(0, 20),
      requiresConfirmation: true,
    });
  }

  /** 删除标签：只解除关联，不改项目、事项或事项标签；有关联必须显式确认。 */
  remove(id: string, actor: ProjectActor | null, confirm = false): DeleteProjectLabelResult {
    const row = this.requireRow(id);
    this.assertManage(row, actor);
    // 预览阶段先挡一次；真正的判定放在写事务里，防止预览后他人新增关联。
    if (this.deletePreview(id, actor).requiresConfirm && !confirm) {
      throw this.confirmationRequired(id, actor, this.countOf(id));
    }
    let removedLinks = 0;
    this.sqlite.transaction(() => {
      const current = this.findRow(id);
      if (!current) throw new ProjectLabelServiceError('NOT_FOUND', `项目标签不存在：${id}`);
      removedLinks = this.countOf(id);
      if (removedLinks > 0 && !confirm) {
        throw this.confirmationRequired(id, actor, removedLinks);
      }
      this.sqlite.prepare('DELETE FROM project_label_links WHERE label_id = ?').run(id);
      this.sqlite.prepare('DELETE FROM project_labels WHERE id = ?').run(id);
    })();
    return { id, removedLinks };
  }

  /** 项目可选标签：工作区标签 + 项目归属团队标签（停用标签仍在已关联列表中保留）。 */
  availableForProject(projectId: string, actor: ProjectActor | null): ProjectLabelView[] {
    const row = this.sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
    if (!row) throw new ProjectLabelServiceError('NOT_FOUND', `项目不存在：${projectId}`);
    if (!canAccessProject(this.sqlite, projectId, actor)) {
      throw new ProjectLabelServiceError('NOT_FOUND', `项目不存在：${projectId}`);
    }
    return this.list({ projectId: undefined, includeInactive: 'false' }, actor).filter((label) => {
      if (!label.teamId) return true;
      return projectTeamIds(this.sqlite, projectId).includes(label.teamId);
    });
  }

  /**
   * 项目标签专用入口；与 PATCH 项目共用 setProjectLabelLinks，
   * 保证停用/不可见/越界的既有关联在任一入口都不会被静默移除。
   */
  setProjectLabels(projectId: string, labelIds: string[], actor: ProjectActor | null): ProjectLabelView[] {
    setProjectLabelLinks(this.sqlite, projectId, labelIds, actor);
    return this.list({ projectId, includeInactive: 'true' }, actor);
  }

  projectLabels(projectId: string, actor: ProjectActor | null = null): ProjectLabelView[] {
    return this.list({ projectId, includeInactive: 'true' }, actor);
  }
}
