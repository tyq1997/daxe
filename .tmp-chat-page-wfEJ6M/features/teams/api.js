/** 团队/成员/邀请的访问逻辑（TAN-9889 返工②）。 */
export const TEAM_ROLES = ['owner', 'admin', 'member', 'viewer'];
/** 客户端权限判断（与服务端矩阵一致，仅用于隐藏按钮；真正的门禁在服务端）。 */
const MATRIX = {
    owner: ['member.invite', 'member.remove', 'member.role.update', 'owner.transfer', 'settings.update', 'issue.triage'],
    admin: ['member.invite', 'member.remove', 'member.role.update', 'settings.update', 'issue.triage'],
    member: ['member.invite'],
    viewer: [],
};
export function canManage(role, action) {
    if (!role)
        return false;
    return MATRIX[role].includes(action);
}
/** 从 hash 里取邀请 token（`#/teams/invite?token=...`）。 */
export function inviteTokenFromHash(hash) {
    const value = (hash ?? '').trim();
    const index = value.indexOf('?');
    if (index < 0)
        return null;
    const token = new URLSearchParams(value.slice(index + 1)).get('token');
    return token && token.trim() ? token.trim() : null;
}
export function createTeamsApi(deps) {
    return {
        async listTeams() {
            const body = await deps.get('/api/teams');
            return body.items ?? [];
        },
        async listMembers(teamId) {
            const body = await deps.get(`/api/teams/${encodeURIComponent(teamId)}/members`);
            return body.items ?? [];
        },
        async listInvites(teamId) {
            const body = await deps.get(`/api/teams/${encodeURIComponent(teamId)}/invites`);
            return body.items ?? [];
        },
        async invite(teamId, email, role) {
            const body = await deps.post(`/api/teams/${encodeURIComponent(teamId)}/invites`, { email, role });
            return body.invite;
        },
        async accept(token) {
            return deps.post('/api/teams/invites/accept', { token });
        },
        async removeMember(teamId, userId) {
            await deps.del(`/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`);
        },
        async updateMemberRole(teamId, userId, role) {
            await deps.patch(`/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`, { role });
        },
        async transferOwner(teamId, userId) {
            await deps.post(`/api/teams/${encodeURIComponent(teamId)}/transfer-owner`, { userId });
        },
        async updateSettings(teamId, input) {
            return deps.patch(`/api/teams/${encodeURIComponent(teamId)}/settings`, input);
        },
        async getHierarchy(teamId) {
            return deps.get(`/api/teams/${encodeURIComponent(teamId)}/hierarchy`);
        },
        async setParent(teamId, input) {
            if (!deps.put)
                throw new Error('当前客户端未提供 PUT，无法修改父团队');
            return deps.put(`/api/teams/${encodeURIComponent(teamId)}/parent`, input);
        },
        async setInheritance(teamId, input) {
            return deps.patch(`/api/teams/${encodeURIComponent(teamId)}/inheritance`, input);
        },
        async listAudit(teamId, limit = 50) {
            const body = await deps.get(`/api/teams/${encodeURIComponent(teamId)}/audit?limit=${limit}`);
            return body.items ?? [];
        },
    };
}
//# sourceMappingURL=api.js.map