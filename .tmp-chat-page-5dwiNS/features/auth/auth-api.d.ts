/** 前端账号 API（M7-1）：注册/登录/刷新/登出/设备会话/密码重置。 */
import { type ApiClient } from '../../lib/api.ts';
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
    register(input: {
        email: string;
        name: string;
        password: string;
        deviceId?: string;
    }): Promise<{
        user: AuthUser;
        verificationRequired: true;
    }>;
    requestEmailVerification(email: string): Promise<{
        ok: boolean;
    }>;
    verifyEmail(token: string): Promise<{
        ok: boolean;
        userId: string;
    }>;
    login(input: {
        email: string;
        password: string;
        deviceId?: string;
    }): Promise<{
        user: AuthUser;
        tokens: AuthTokens;
    }>;
    refresh(refreshToken: string): Promise<{
        user: AuthUser;
        tokens: AuthTokens;
    }>;
    logout(refreshToken: string): Promise<{
        revoked: boolean;
    }>;
    me(accessToken: string): Promise<{
        user: AuthUser;
        sessionId: string;
    }>;
    sessions(accessToken: string): Promise<AuthSession[]>;
    revokeSession(accessToken: string, sessionId: string): Promise<{
        revoked: string;
    }>;
    revokeOtherSessions(accessToken: string, keepCurrent?: boolean): Promise<{
        revoked: number;
    }>;
    requestPasswordReset(email: string): Promise<{
        ok: boolean;
    }>;
    resetPassword(token: string, password: string): Promise<{
        ok: boolean;
    }>;
}
export declare function createAuthApi(client?: ApiClient): AuthApi;
