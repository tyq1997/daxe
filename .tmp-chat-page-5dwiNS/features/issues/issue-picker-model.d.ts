/** TAN-11008：事项选择器的纯筛选逻辑（与 React 解耦，便于单测）。 */
import type { IssueRow } from './types.ts';
export interface IssueOption {
    id: string;
    identifier: string;
    title: string;
    version?: number;
    teamId?: string;
    archivedAt?: string | null;
}
export declare function issueToOption(row: IssueRow): IssueOption;
/** 编号/标题模糊匹配；排除当前事项与已选项；归档项默认显示但不可选。 */
export declare function filterIssueOptions(options: readonly IssueOption[], query: string, excludeIds?: readonly string[], includeArchived?: boolean): IssueOption[];
