/** TAN-11022：团队周期前端访问封装。 */
export function createCyclesApi(deps) {
    return {
        async list(teamId) {
            const body = await deps.get(`/api/cycles?teamId=${encodeURIComponent(teamId)}`);
            return body.items ?? [];
        },
        async create(teamId, input) {
            return deps.post(`/api/cycles`, { teamId, ...input });
        },
        async update(id, input) {
            return deps.patch(`/api/cycles/${encodeURIComponent(id)}`, input);
        },
        async setIssue(cycleId, issueId, cycle, reason) {
            await deps.post(`/api/cycles/${encodeURIComponent(cycleId)}/issues`, { issueId, cycleId: cycle, reason });
        },
        async history(id) {
            const body = await deps.get(`/api/cycles/${encodeURIComponent(id)}/history`);
            return body.items ?? [];
        },
    };
}
//# sourceMappingURL=api.js.map