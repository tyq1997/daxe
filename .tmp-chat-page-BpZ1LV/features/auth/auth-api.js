/** 前端账号 API（M7-1）：注册/登录/刷新/登出/设备会话/密码重置。 */
import { createApiClient } from "../../lib/api.js";
const bearer = (token) => ({ authorization: `Bearer ${token}` });
export function createAuthApi(client = createApiClient()) {
    return {
        register: (input) => client.post('/api/auth/register', input),
        requestEmailVerification: (email) => client.post('/api/auth/email/request-verification', { email }),
        verifyEmail: (token) => client.post('/api/auth/email/verify', { token }),
        login: (input) => client.post('/api/auth/login', input),
        refresh: (refreshToken) => client.post('/api/auth/refresh', { refreshToken }),
        logout: (refreshToken) => client.post('/api/auth/logout', { refreshToken }),
        me: (accessToken) => client.get('/api/auth/me', { headers: bearer(accessToken) }),
        async sessions(accessToken) {
            const body = await client.get('/api/auth/sessions', {
                headers: bearer(accessToken),
            });
            return body.items;
        },
        revokeSession: (accessToken, sessionId) => client.post('/api/auth/sessions/revoke', { sessionId }, { headers: bearer(accessToken) }),
        revokeOtherSessions: (accessToken, keepCurrent = true) => client.post('/api/auth/sessions/revoke-all', { keepCurrent }, { headers: bearer(accessToken) }),
        requestPasswordReset: (email) => client.post('/api/auth/password/request-reset', { email }),
        resetPassword: (token, password) => client.post('/api/auth/password/reset', { token, password }),
    };
}
//# sourceMappingURL=auth-api.js.map