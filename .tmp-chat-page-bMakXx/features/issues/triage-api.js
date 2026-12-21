/** TAN-11021：分诊队列的前端访问封装（后端契约见 issues/schemas.ts TriageInputSchema）。 */
export const TRIAGE_STATE_LABEL = {
    pending: '待分诊',
    accepted: '已接受',
    deferred: '已延后',
    rejected: '已拒绝',
    duplicate: '重复',
};
export const TRIAGE_STATE_ORDER = ['pending', 'accepted', 'deferred', 'duplicate', 'rejected'];
export function createTriageApi(deps) {
    return {
        async act(issueId, version, input) {
            return deps.post(`/api/issues/${encodeURIComponent(issueId)}/triage`, { version, ...input });
        },
    };
}
/** 纯函数：按分诊状态分组，供视图与单测复用。 */
export function groupByTriageState(issues) {
    return TRIAGE_STATE_ORDER.map((state) => ({
        state,
        items: issues.filter((issue) => issue.triageState === state),
    })).filter((group) => group.items.length > 0);
}
//# sourceMappingURL=triage-api.js.map