import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../auth/session.ts';

export function agentTeamHeaders(teamId?: string | null): Record<string, string> {
  const token = createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY);
  return token ? { authorization: `Bearer ${token}`, ...(teamId ? { 'x-daex-team': teamId } : {}) } : {};
}
