/** Issue 关系（M1-4）：类型、视图模型与四类关系的中文标签。 */
export const RELATION_TYPES = ['blocks', 'blocked_by', 'related', 'duplicate'];
export const RELATION_LABEL = {
    blocks: '阻塞',
    blocked_by: '被阻塞',
    related: '相关',
    duplicate: '重复',
};
/** 从当前事项视角取反关系类型；related/duplicate 自身对称。 */
export function inverseRelationType(type) {
    if (type === 'blocks')
        return 'blocked_by';
    if (type === 'blocked_by')
        return 'blocks';
    return type;
}
/** 关系去重键：blocking 按有向边，related/duplicate 按无向对。 */
export function relationCanonicalKey(type, issueId, relatedIssueId) {
    if (type === 'blocks')
        return `blocking:${issueId}:${relatedIssueId}`;
    if (type === 'blocked_by')
        return `blocking:${relatedIssueId}:${issueId}`;
    const pair = [issueId, relatedIssueId].sort();
    return `${type}:${pair[0]}:${pair[1]}`;
}
/**
 * 子 issue 完成进度。
 *
 * 口径按验收「done / total」：
 * - 只有 `state === 'done'` 计入完成；
 * - `canceled` 不计完成，也从 total 中排除（不拿取消项抬高或拉低进度）；
 * - 空集合返回 0/0/0。
 */
export function subtaskProgress(subtasks) {
    const active = subtasks.filter((task) => task.state !== 'canceled');
    const total = active.length;
    const done = active.filter((task) => task.state === 'done').length;
    return { done, total, percent: total === 0 ? 0 : Math.round((done / total) * 100) };
}
/**
 * TAN-11008：按团队状态类别统计子事项进度。
 * 归档项不计入 total；completed 计入完成，canceled 从 total 排除。
 */
export function subtaskProgressByState(subtasks, isCompleted, isCanceled) {
    const active = subtasks.filter((task) => !task.archivedAt && !isCanceled(task.state));
    const total = active.length;
    const done = active.filter((task) => isCompleted(task.state)).length;
    return { done, total, percent: total === 0 ? 0 : Math.round((done / total) * 100) };
}
/** 关系去重键：同一对 issue 的同一类型只允许一条。 */
export function relationKey(type, relatedIssueId) {
    return `${type}:${relatedIssueId}`;
}
//# sourceMappingURL=types.js.map