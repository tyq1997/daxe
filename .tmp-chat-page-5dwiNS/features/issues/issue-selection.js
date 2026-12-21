/** 搜索深链 → issue 详情选择（`#/issues?issue=DCL-1`）。 */
/** 从 search（`?issue=DCL-1`）或 hash（`#/issues?issue=DCL-1`）取出 issue 参数。 */
export function extractIssueParam(search, hash) {
    const fromSearch = new URLSearchParams((search ?? '').replace(/^\?/, '')).get('issue');
    if (fromSearch?.trim())
        return fromSearch.trim();
    const hashQuery = (hash ?? '').split('?')[1] ?? '';
    const fromHash = new URLSearchParams(hashQuery).get('issue');
    return fromHash?.trim() ? fromHash.trim() : null;
}
/** 按 identifier（DCL-1）或 id 找行；找不到返回 null（例如筛选后不在当前页）。 */
export function resolveSelectedIssue(rows, identifier) {
    if (!identifier)
        return null;
    return rows.find((row) => row.identifier === identifier || row.id === identifier) ?? null;
}
/**
 * 深链目标不在当前行集合时（分页/筛选），给出可读提示而不是静默无反应。
 * 返回 null 表示能定位。
 */
export function selectionNotice(rows, identifier) {
    if (!identifier)
        return null;
    if (resolveSelectedIssue(rows, identifier))
        return null;
    return `未找到 ${identifier}（可能被当前筛选条件排除）`;
}
//# sourceMappingURL=issue-selection.js.map