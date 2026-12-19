/** 团队角色与权限矩阵（TAN-9889 / M7-2）。 */

export const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

/** 数值越高权限越大；用于「不能操作同级或更高」的判断。 */
export const ROLE_RANK: Record<Role, number> = {
  owner: 4,
  admin: 3,
  member: 2,
  viewer: 1,
};

export const PERMISSIONS = [
  'team.read',
  'team.update',
  'team.delete',
  'member.invite',
  'member.remove',
  'member.role.update',
  'owner.transfer',
  'issue.read',
  'issue.write',
  'issue.delete',
  /** TAN-11021：处理分诊队列（接受/延后/拒绝/标记重复），独立于普通写权限。 */
  'issue.triage',
  /** TAN-11022：团队周期管理（创建/编辑/事项归属/结转）。 */
  'cycle.write',
  'run.execute',
  'settings.update',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const MATRIX: Record<Role, readonly Permission[]> = {
  owner: [...PERMISSIONS],
  admin: [
    'team.read',
    'team.update',
    'member.invite',
    'member.remove',
    'member.role.update',
    'issue.read',
    'issue.write',
    'issue.delete',
    'issue.triage',
    'cycle.write',
    'run.execute',
    'settings.update',
  ],
  member: ['team.read', 'member.invite', 'issue.read', 'issue.write', 'run.execute'],
  viewer: ['team.read', 'issue.read'],
};

export function permissionsOf(role: Role): readonly Permission[] {
  return MATRIX[role] ?? [];
}

export function can(role: Role | null | undefined, permission: Permission): boolean {
  if (!role) return false;
  return permissionsOf(role).includes(permission);
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** actor 能否管理 target（改角色/移除）：只能动比自己低的角色。 */
export function canManageRole(actor: Role, target: Role): boolean {
  if (actor === 'owner') return true;
  return ROLE_RANK[actor] > ROLE_RANK[target];
}

export function isValidPermissionMatrix(): boolean {
  return ROLES.every((role) => MATRIX[role].every((permission) => PERMISSIONS.includes(permission)));
}