/**
 * 资源级权限（TAN-9890 / M7-3）。
 *
 * - 角色来自 memberships（owner/admin/member/viewer）；
 * - 资源必须属于 actor 有成员关系的 team，跨租户统一 404（不泄露存在性）；
 * - 权限矩阵复用 teams/roles（issue.read/write/delete、team.*、settings.update）；
 * - agent/kb 为 workspace 级资源（无 team_id）：只校验 team 成员关系与资源存在。
 */
import type { DbHandle } from '../../db/client.ts';
import { can, type Permission, type Role, isRole } from '../teams/roles.ts';

export type ResourceType = 'issue' | 'project' | 'projectUpdate' | 'agent' | 'kb' | 'cycle';
export type ResourceAction = 'read' | 'write' | 'delete' | 'triage';

const ACTIONS: Record<ResourceType, Record<ResourceAction, Permission>> = {
  issue: { read: 'issue.read', write: 'issue.write', delete: 'issue.delete', triage: 'issue.triage' },
  project: { read: 'team.read', write: 'team.update', delete: 'team.delete', triage: 'team.update' },
  // TAN-11020：发布/编辑项目状态更新是团队成员协作动作，不等同于修改项目配置。
  projectUpdate: { read: 'team.read', write: 'issue.write', delete: 'issue.write', triage: 'issue.write' },
  agent: { read: 'team.read', write: 'settings.update', delete: 'settings.update', triage: 'settings.update' },
  kb: { read: 'team.read', write: 'issue.write', delete: 'settings.update', triage: 'issue.write' },
  cycle: { read: 'team.read', write: 'cycle.write', delete: 'cycle.write', triage: 'cycle.write' },
};

const TEAM_SCOPED_TABLES: Partial<Record<ResourceType, string>> = {
  issue: 'issues',
  project: 'projects',
  cycle: 'cycles',
};

export interface AuthorizeInput {
  userId: string;
  /** 请求所在的 team（用于 agent/kb 等无 team_id 资源）。 */
  teamId: string;
  resourceType: ResourceType;
  resourceId: string;
  action: ResourceAction;
}

export interface AuthorizeResult {
  allowed: boolean;
  role: Role | null;
  /** 403=无权限；404=资源不存在或跨租户。 */
  status?: 403 | 404;
  reason?: string;
  resourceTeamId?: string;
}

export function resolveRole(handle: DbHandle, teamId: string, userId: string): Role | null {
  const row = handle.sqlite
    .prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?')
    .get(teamId, userId) as { role: string } | undefined;
  return row && isRole(row.role) ? row.role : null;
}

/** 资源所属 team；返回 undefined 表示资源不存在。 */
function resourceTeam(handle: DbHandle, type: ResourceType, id: string): string | undefined {
  const table = TEAM_SCOPED_TABLES[type];
  if (!table) return undefined;
  const row = handle.sqlite.prepare(`SELECT team_id FROM ${table} WHERE id = ?`).get(id) as
    | { team_id: string }
    | undefined;
  return row?.team_id;
}

/**
 * 按显式 teamId 校验权限（用于 teamId 出现在 query/body、尚无资源 id 的场景，
 * 例如周期列表/创建/结转）。只校验成员关系与角色权限，不做资源归属查询。
 */
export function authorizeTeam(
  handle: DbHandle,
  input: Omit<AuthorizeInput, 'resourceId'>,
): AuthorizeResult {
  const role = resolveRole(handle, input.teamId, input.userId);
  if (!role) return { allowed: false, role: null, status: 403, reason: '不是该团队成员' };
  const permission = ACTIONS[input.resourceType][input.action];
  return can(role, permission)
    ? { allowed: true, role, resourceTeamId: input.teamId }
    : {
        allowed: false,
        role,
        status: 403,
        reason: `缺少权限：${permission}`,
        resourceTeamId: input.teamId,
      };
}

export function authorize(handle: DbHandle, input: AuthorizeInput): AuthorizeResult {
  if (input.resourceType === 'project' || input.resourceType === 'projectUpdate' || input.resourceType === 'agent' || input.resourceType === 'kb') {
    // workspace 级资源：先确认 actor 属于该 team，再确认资源存在。
    const role = resolveRole(handle, input.teamId, input.userId);
    if (!role) return { allowed: false, role: null, status: 403, reason: '不是该团队成员' };
    if (input.resourceType === 'agent') {
      const exists = handle.sqlite.prepare('SELECT id FROM agents WHERE id = ?').get(input.resourceId) as
        | { id: string }
        | undefined;
      if (!exists) return { allowed: false, role, status: 404, reason: '资源不存在' };
    }
    // kb 目前没有独立表（知识库文件走对象存储/索引），只校验团队成员关系。
    const permission = ACTIONS[input.resourceType][input.action];
    return can(role, permission)
      ? { allowed: true, role, resourceTeamId: input.teamId }
      : { allowed: false, role, status: 403, reason: `缺少权限：${permission}`, resourceTeamId: input.teamId };
  }

  const ownerTeam = resourceTeam(handle, input.resourceType, input.resourceId);
  if (!ownerTeam) return { allowed: false, role: null, status: 404, reason: '资源不存在' };
  // 跨租户：一律 404，避免探测其它 team 的资源。
  if (ownerTeam !== input.teamId) return { allowed: false, role: null, status: 404, reason: '资源不存在' };
  const role = resolveRole(handle, ownerTeam, input.userId);
  if (!role) return { allowed: false, role: null, status: 403, reason: '不是该团队成员', resourceTeamId: ownerTeam };

  const permission = ACTIONS[input.resourceType][input.action];
  if (!can(role, permission)) {
    return { allowed: false, role, status: 403, reason: `缺少权限：${permission}`, resourceTeamId: ownerTeam };
  }
  return { allowed: true, role, resourceTeamId: ownerTeam };
}
