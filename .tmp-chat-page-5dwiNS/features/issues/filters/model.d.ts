import { type FilterState, type IssueRow, type SortBy } from '../types.ts';
/** 筛选：所有维度之间 AND，维度内部 OR（与 Linear 直觉一致）。 */
export declare function applyFilters(issues: readonly IssueRow[], filters: FilterState): IssueRow[];
/** 排序：priority/state 用固定序，时间用字符串比较（ISO-8601 可直接比较）。 */
export declare function sortIssues(issues: readonly IssueRow[], sortBy: SortBy): IssueRow[];
export interface FilterChip {
    /** 稳定 key，用于 React key 与「清除单个 chip」。 */
    key: string;
    kind: keyof FilterState;
    value: string;
    label: string;
}
/** 把筛选状态摊平成 chips；搜索单独一条，便于“清除”时保留其它筛选。 */
export declare function toChips(filters: FilterState): FilterChip[];
/** 移除单个 chip：只影响对应维度的那一个值。 */
export declare function removeChip(filters: FilterState, chip: FilterChip): FilterState;
export declare function clearFilters(): FilterState;
/** 切换某维度的某个值（多选）。 */
export declare function toggleFilterValue<K extends Exclude<keyof FilterState, 'search'>>(filters: FilterState, kind: K, value: string): FilterState;
export declare function hasActiveFilters(filters: FilterState): boolean;
