import type { DbHandle } from '../../db/client.ts';
import { can, isRole } from '../teams/roles.ts';
import { actorTeamIds, canAccessProject, projectTeamIds, type ProjectActor } from '../projects/teams.ts';
import { ProjectLabelServiceError } from './schemas.ts';

type Sqlite = DbHandle['sqlite'];

interface LabelRow {
  id: string;
  name: string;
  team_id: string | null;
  is_active: number | boolean;
}

function hasTeamRole(
  sqlite: Sqlite,
  teamId: string,
  actor: ProjectActor | null,
  permission: 'issue.write',
): boolean {
  if (!actor || !actorTeamIds(actor).includes(teamId)) return false;
  const row = sqlite
    .prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?')
    .get(teamId, actor.actorId) as { role: unknown } | undefined;
  return Boolean(row && isRole(row.role) && can(row.role, permission));
}

function findRow(sqlite: Sqlite, id: string): LabelRow | undefined {
  return sqlite.prepare('SELECT id, name, team_id, is_active FROM project_labels WHERE id = ?').get(id) as
    | LabelRow
    | undefined;
}

/**
 * 项目标签关联的单一写入口：`PUT /api/projects/:id/labels` 与
 * `PATCH /api/projects/:id` 的 labelIds 都走这里，避免两个入口语义分叉。
 *
 * 只覆盖当前用户在该项目上可编辑的关联（启用、可见、作用域匹配）；停用、
 * 非成员团队或已移出项目团队的既有关联一律保留，避免编辑窗口只加载可选标签时
 * 静默清除历史数据。新提交的标签仍逐项校验，不允许提交停用或越界标签。
 */
export function setProjectLabelLinks(
  sqlite: Sqlite,
  projectId: string,
  labelIds: string[],
  actor: ProjectActor | null,
): string[] {
  if (!sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)) {
    throw new ProjectLabelServiceError('NOT_FOUND', `项目不存在：${projectId}`);
  }
  if (actor && !canAccessProject(sqlite, projectId, actor)) {
    throw new ProjectLabelServiceError('NOT_FOUND', `项目不存在：${projectId}`);
  }
  if (actor && !actor.admin) {
    const teams = projectTeamIds(sqlite, projectId);
    if (!teams.some((teamId) => hasTeamRole(sqlite, teamId, actor, 'issue.write'))) {
      throw new ProjectLabelServiceError('FORBIDDEN', '没有该项目的标签编辑权限');
    }
  }

  const submitted = new Set(labelIds);
  const currentIds = (
    sqlite
      .prepare('SELECT label_id AS labelId FROM project_label_links WHERE project_id = ?')
      .all(projectId) as Array<{ labelId: string }>
  ).map((row) => row.labelId);
  const owners = projectTeamIds(sqlite, projectId);
  const editable = new Set(
    (
      sqlite
        .prepare('SELECT id, team_id FROM project_labels WHERE is_active = 1')
        .all() as Array<{ id: string; team_id: string | null }>
    )
      .filter((label) => !label.team_id || owners.includes(label.team_id))
      .filter((label) => !actor || actor.admin || !label.team_id || actorTeamIds(actor).includes(label.team_id))
      .map((label) => label.id),
  );
  const preserved = currentIds.filter((labelId) => !editable.has(labelId));
  const finalIds = [...new Set([...submitted, ...preserved])];

  const rows: LabelRow[] = [];
  for (const labelId of finalIds) {
    const label = findRow(sqlite, labelId);
    if (!label) {
      if (preserved.includes(labelId)) continue; // 清理可能残留的悬挂关联
      throw new ProjectLabelServiceError('NOT_FOUND', `项目标签不存在：${labelId}`);
    }
    if (submitted.has(labelId)) {
      if (!label.is_active) {
        throw new ProjectLabelServiceError('VALIDATION', `标签已停用：${label.name}`);
      }
      if (label.team_id && !owners.includes(label.team_id)) {
        throw new ProjectLabelServiceError('VALIDATION', `标签所属团队不属于该项目：${label.name}`, {
          labelId,
          teamId: label.team_id,
        });
      }
      if (label.team_id && actor && !actor.admin && !actorTeamIds(actor).includes(label.team_id)) {
        throw new ProjectLabelServiceError('FORBIDDEN', `没有该团队标签的使用权限：${label.name}`);
      }
    }
    rows.push(label);
  }

  sqlite.transaction(() => {
    sqlite.prepare('DELETE FROM project_label_links WHERE project_id = ?').run(projectId);
    const insert = sqlite.prepare(
      'INSERT INTO project_label_links (project_id, label_id) VALUES (?, ?)',
    );
    for (const row of rows) insert.run(projectId, row.id);
  })();
  return rows.map((row) => row.id);
}
