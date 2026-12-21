/** 看板纯逻辑（TAN-9829）：列/泳道、拖拽移动、键盘移动。 */
import type { IssuePriority, IssueRow, IssueState } from '../types.ts';
import type { WorkflowState } from '../../workflow-states/types.ts';
export declare const BOARD_COLUMNS: Array<{
    state: IssueState;
    label: string;
}>;
export type Swimlane = 'none' | 'priority' | 'assignee' | 'label';
export interface BoardCard extends IssueRow {
    sortOrder: number;
}
export interface BoardColumn {
    state: IssueState;
    label: string;
    cards: BoardCard[];
}
export interface BoardLane {
    key: string;
    label: string;
    columns: BoardColumn[];
}
export declare function toCard(issue: IssueRow, index: number): BoardCard;
/** 按泳道分组后再按状态分列；隐藏列不输出。 */
export declare function buildBoard(issues: readonly IssueRow[], options?: {
    swimlane?: Swimlane;
    hidden?: readonly IssueState[];
    /** TAN-11004：按团队配置决定列名与顺序；缺省使用内置六态。 */
    states?: readonly WorkflowState[] | null;
}): BoardLane[];
/**
 * 把 issue 移到目标列/位置；返回新数组（state + 该列 sortOrder 重新编号）。
 * 纯函数：调用方负责乐观更新/失败回滚。
 */
export declare function moveIssue(issues: readonly IssueRow[], issueId: string, toState: IssueState, toIndex: number): IssueRow[];
/** 拖拽落点解析：overId 可以是列（col:state）或卡片 id。 */
export declare function resolveDrop(issues: readonly IssueRow[], activeId: string, overId: string): {
    issue: IssueRow;
    toState: IssueState;
    index: number;
} | null;
/** 键盘移动：左右切列，返回目标状态（已在边界返回 null）。 */
export declare function nextStateFor(state: IssueState, direction: -1 | 1, states?: readonly WorkflowState[] | null): IssueState | null;
export declare function countByColumn(lane: BoardLane): Record<string, number>;
export declare function priorityLabel(priority: IssuePriority): string;
