/**
 * Issue 状态纯函数（优先级/标签）：不碰 DOM，便于 Node 单测。
 */
/** 改某条 issue 的优先级（返回新数组，不改入参）。 */
export function setIssuePriority(list, id, priority) {
    return list.map((issue) => (issue.id === id ? { ...issue, priority } : issue));
}
/** 整组覆盖某条 issue 的标签。 */
export function setIssueLabels(list, id, labelIds) {
    return list.map((issue) => (issue.id === id ? { ...issue, labels: [...labelIds] } : issue));
}
/** 标签 id → 标签对象（未知 id 忽略，避免旧数据炸页面）。 */
export function resolveLabels(ids, all) {
    return ids
        .map((id) => all.find((label) => label.id === id))
        .filter((label) => Boolean(label));
}
//# sourceMappingURL=issue-state.js.map