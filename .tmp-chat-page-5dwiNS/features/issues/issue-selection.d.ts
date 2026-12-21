/** 搜索深链 → issue 详情选择（`#/issues?issue=DCL-1`）。 */
export interface IssueLike {
    id: string;
    identifier: string;
}
/** 从 search（`?issue=DCL-1`）或 hash（`#/issues?issue=DCL-1`）取出 issue 参数。 */
export declare function extractIssueParam(search: string | null | undefined, hash: string | null | undefined): string | null;
/** 按 identifier（DCL-1）或 id 找行；找不到返回 null（例如筛选后不在当前页）。 */
export declare function resolveSelectedIssue<T extends IssueLike>(rows: T[], identifier: string | null): T | null;
/**
 * 深链目标不在当前行集合时（分页/筛选），给出可读提示而不是静默无反应。
 * 返回 null 表示能定位。
 */
export declare function selectionNotice(rows: IssueLike[], identifier: string | null): string | null;
