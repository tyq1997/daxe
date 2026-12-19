import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../auth/session.ts';

/**
 * 标签请求的团队上下文头（TAN-11011 返修）。
 *
 * - 云端（有 JWT）：必须同时带 Bearer 与真实团队 x-daex-team，否则服务端会拒绝；
 * - 桌面（只有静态 x-daex-token）：不带团队头，服务端按本地管理员兼容旧版读取。
 *
 * 该函数只生成身份头；静态 token 由 api client 自动注入。
 */
export function labelTeamHeaders(teamId?: string | null): Record<string, string> {
  const token = createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY);
  return token ? { authorization: `Bearer ${token}`, ...(teamId ? { 'x-daex-team': teamId } : {}) } : {};
}
