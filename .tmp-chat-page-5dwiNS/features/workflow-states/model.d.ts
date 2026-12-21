/**
 * TAN-11004：按团队状态配置驱动列表/看板/进度/指派。
 * 配置缺失时退回内置六态，保证旧页面与未配置团队仍能工作。
 */
import { type IssueState } from '../issues/types.ts';
import type { WorkflowState, WorkflowStateCategory } from './types.ts';
export declare const LEGACY_STATES: WorkflowState[];
/** 启用中的状态，按团队配置顺序；无配置时返回内置六态。 */
export declare function activeStates(states?: readonly WorkflowState[] | null): WorkflowState[];
export declare function stateRank(states?: readonly WorkflowState[] | null): string[];
export declare function stateLabel(key: string, states?: readonly WorkflowState[] | null): string;
export declare function stateCategory(key: string, states?: readonly WorkflowState[] | null): WorkflowStateCategory;
export declare function isCompletedState(key: string, states?: readonly WorkflowState[] | null): boolean;
export declare function isCanceledState(key: string, states?: readonly WorkflowState[] | null): boolean;
/** 看板列：列顺序与列名都来自团队配置。 */
export declare function boardColumns(states?: readonly WorkflowState[] | null): Array<{
    state: IssueState;
    label: string;
    color: string;
}>;
/** 键盘左右移动：按团队列顺序，停用状态不会成为落点。 */
export declare function nextStateKey(key: string, direction: -1 | 1, states?: readonly WorkflowState[] | null): IssueState | null;
