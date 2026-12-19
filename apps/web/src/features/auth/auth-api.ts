/** 前端账号 API（M7-1）：注册/登录/刷新/登出/设备会话/密码重置。 */

import { createApiClient, type ApiClient } from '../../lib/api.ts';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
}

export interface AuthSession {
  id: string;
  deviceId: string | null;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  revokedAt: string | null;
  current?: boolean;
}

export interface AuthApi {
  register(input: { email: string; name: string; password: string; deviceId?: string }): Promise<{
    user: AuthUser;
    verificationRequired: true;
  }>;
  requestEmailVerification(email: string): Promise<{ ok: boolean }>;
  verifyEmail(email: string, code: string): Promise<{ ok: boolean; userId: string }>;
  login(input: { email: string; password: string; deviceId?: string }): Promise<{
    user: AuthUser;
    tokens: AuthTokens;
  }>;
  refresh(refreshToken: string): Promise<{ user: AuthUser; tokens: AuthTokens }>;
  logout(refreshToken: string): Promise<{ revoked: boolean }>;
  me(accessToken: string): Promise<{ user: AuthUser; sessionId: string }>;
  sessions(accessToken: string): Promise<AuthSession[]>;
  revokeSession(accessToken: string, sessionId: string): Promise<{ revoked: string }>;
  revokeOtherSessions(accessToken: string, keepCurrent?: boolean): Promise<{ revoked: number }>;
  requestPasswordReset(email: string): Promise<{ ok: boolean }>;
  resetPassword(token: string, password: string): Promise<{ ok: boolean }>;
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

export function createAuthApi(client: ApiClient = createApiClient()): AuthApi {
  return {
    register: (input) => client.post('/api/auth/register', input),
    requestEmailVerification: (email) => client.post('/api/auth/email/request-verification', { email }),
    verifyEmail: (email, code) => client.post('/api/auth/email/verify', { email, code }),
    login: (input) => client.post('/api/auth/login', input),
    refresh: (refreshToken) => client.post('/api/auth/refresh', { refreshToken }),
    logout: (refreshToken) => client.post('/api/auth/logout', { refreshToken }),
    me: (accessToken) => client.get('/api/auth/me', { headers: bearer(accessToken) }),
    async sessions(accessToken) {
      const body = await client.get<{ items: AuthSession[] }>('/api/auth/sessions', {
        headers: bearer(accessToken),
      });
      return body.items;
    },
    revokeSession: (accessToken, sessionId) =>
      client.post('/api/auth/sessions/revoke', { sessionId }, { headers: bearer(accessToken) }),
    revokeOtherSessions: (accessToken, keepCurrent = true) =>
      client.post('/api/auth/sessions/revoke-all', { keepCurrent }, { headers: bearer(accessToken) }),
    requestPasswordReset: (email) => client.post('/api/auth/password/request-reset', { email }),
    resetPassword: (token, password) => client.post('/api/auth/password/reset', { token, password }),
  };
}
