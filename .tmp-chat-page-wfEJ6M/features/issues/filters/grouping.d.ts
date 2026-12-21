import { type GroupBy, type IssueRow } from '../types.ts';
import type { WorkflowState } from '../../workflow-states/types.ts';
export interface IssueGroup {
    key: string;
    label: string;
    items: IssueRow[];
}
/**
 * 分组。返回顺序稳定：状态按工作流顺序、优先级按紧急度、其它按字母；
 * `none` 与空值统一归到「无 X」组并排最后，避免空组跳来跳去。
 */
export declare function groupIssues(issues: readonly IssueRow[], groupBy: GroupBy, states?: readonly WorkflowState[] | null): IssueGroup[];
/**
 * 把分组结果摊平成虚拟列表的行序列。
 * 头行（组标题）与数据行混排，虚拟滚动只需要一个一维行数组。
 */
export type FlatRow = {
    kind: 'group';
    key: string;
    label: string;
    count: number;
} | {
    kind: 'issue';
    key: string;
    issue: IssueRow;
    groupKey: string;
};
export declare function flattenGroups(groups: readonly IssueGroup[]): FlatRow[];
