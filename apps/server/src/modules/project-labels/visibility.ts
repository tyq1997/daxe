import type { DbHandle } from '../../db/client.ts';
import { actorTeamIds, projectTeamIds, type ProjectActor } from '../projects/teams.ts';

type Sqlite = DbHandle['sqlite'];

/**
 * 对外路由未解析出用户时使用的显式身份。
 * 直接传入 null 表示受信任的内部 service 调用（兼容原有直调/迁移测试），
 * 不能用来代表“未登录访问”。
 */
export const ANONYMOUS_PROJECT_ACTOR: ProjectActor = {
  actorId: 'anonymous',
  teamIds: [],
  admin: false,
};

export interface ProjectLabelRef {
  id: string;
  teamId: string | null;
}

/**
 * 项目标签可见性的唯一规则：工作区标签对所有人可见；团队标签仅该团队成员可见；
 * 传 projectId 时，还要求该团队属于项目归属团队（防止共享项目泄漏另一团队的标签）。
 * 停用状态不在这里判断：已关联的停用标签仍要能被看到，只是不可再选。
 */
export function isProjectLabelVisible(
  sqlite: Sqlite,
  label: ProjectLabelRef,
  actor: ProjectActor | null | undefined,
  projectId?: string,
): boolean {
  if (!actor || actor.admin) return true;
  if (!label.teamId) return true;
  if (!actorTeamIds(actor).includes(label.teamId)) return false;
  if (!projectId) return true;
  return projectTeamIds(sqlite, projectId).includes(label.teamId);
}

/** 供项目列表按 labelId 筛选时复用同一可见性规则。 */
export function isProjectLabelIdVisible(
  sqlite: Sqlite,
  labelId: string,
  actor: ProjectActor | null | undefined,
  projectId?: string,
): boolean {
  const row = sqlite
    .prepare('SELECT id, team_id AS teamId FROM project_labels WHERE id = ?')
    .get(labelId) as ProjectLabelRef | undefined;
  return Boolean(row && isProjectLabelVisible(sqlite, row, actor, projectId));
}
