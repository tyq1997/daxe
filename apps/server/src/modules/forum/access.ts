/**
 * TAN-11118 / F01：论坛访问策略（服务端唯一裁决点）。
 *
 * - 登录只授予 author 能力；游客没有任何写权限。
 * - announcer / moderator 是论坛作用域角色，存在 forum_role_assignments；
 *   它们不会让用户获得主站后台或团队管理权限。
 * - 平台 users.role='admin' 可审核论坛；团队 owner/admin 不等于论坛审核员。
 * - 所有角色都从数据库重新解析，不信任 token 内的角色或客户端声明。
 */
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import type { ForumAccess } from './contracts.ts';

export interface ForumUserInput {
  id: string;
  name: string;
}

export interface ForumIdentity extends ForumUserInput {
  access: ForumAccess;
}

interface UserRow {
  role: string;
  disabled_at: string | null;
}

const GUEST_ACCESS: ForumAccess = {
  role: 'guest',
  canAuthor: false,
  canAnnounce: false,
  canModerate: false,
};

export function resolveForumAccess(handle: DbHandle, user: ForumUserInput | null): ForumAccess {
  if (!user) return { ...GUEST_ACCESS };
  const row = handle.sqlite
    .prepare('SELECT role, disabled_at FROM users WHERE id = ?')
    .get(user.id) as UserRow | undefined;
  if (!row || row.disabled_at) return { ...GUEST_ACCESS };

  const assignments = handle.sqlite
    .prepare('SELECT role FROM forum_role_assignments WHERE user_id = ?')
    .all(user.id) as Array<{ role: string }>;
  const forumRoles = new Set(assignments.map((assignment) => assignment.role));
  const admin = row.role === 'admin';
  const moderator = admin || forumRoles.has('moderator');
  const announcer = forumRoles.has('announcer');

  return {
    role: admin ? 'admin' : moderator ? 'moderator' : announcer ? 'announcer' : 'author',
    canAuthor: true,
    canAnnounce: moderator || announcer,
    canModerate: moderator,
  };
}

export function resolveForumIdentity(
  handle: DbHandle,
  user: ForumUserInput | null,
): ForumIdentity | null {
  if (!user) return null;
  const access = resolveForumAccess(handle, user);
  // 账号不存在/被禁用时 access 退化为 guest，不能继续当作者。
  if (!access.canAuthor) return null;
  return { id: user.id, name: user.name, access };
}

export function assertCanAuthor(identity: ForumIdentity | null): ForumIdentity {
  if (!identity || !identity.access.canAuthor) throw appError('UNAUTHORIZED', '需要登录');
  return identity;
}

export function assertCanModerate(identity: ForumIdentity | null): ForumIdentity {
  const actor = assertCanAuthor(identity);
  if (!actor.access.canModerate) throw appError('FORBIDDEN', '需要论坛审核权限');
  return actor;
}

export function assertCanAnnounce(identity: ForumIdentity, announceOnly: boolean): void {
  if (announceOnly && !identity.access.canAnnounce) {
    throw appError('FORBIDDEN', '该板块仅允许公告角色发布');
  }
}

/** 角色管理是平台管理员能力；论坛审核员不能给自己/他人授予审核角色。 */
export function assertPlatformAdmin(handle: DbHandle, userId: string): void {
  const row = handle.sqlite
    .prepare('SELECT role, disabled_at FROM users WHERE id = ?')
    .get(userId) as UserRow | undefined;
  if (!row || row.disabled_at || row.role !== 'admin') {
    throw appError('FORBIDDEN', '需要平台管理员权限');
  }
}
