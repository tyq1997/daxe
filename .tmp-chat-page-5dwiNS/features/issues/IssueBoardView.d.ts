import { type IssueRow, type IssueState } from './types.ts';
import type { WorkflowState } from '../workflow-states/types.ts';
import type { LabelRecord } from '../labels/types.ts';
import { type Swimlane } from './dnd/model.ts';
export interface IssueBoardViewProps {
    issues: readonly IssueRow[];
    /** 持久化移动；抛错时组件回滚并 toast。 */
    onMove: (issue: IssueRow, from: IssueState, to: IssueState, toIndex: number) => Promise<void>;
    onQuickCreate?: (title: string, state: IssueState) => Promise<void> | void;
    swimlane?: Swimlane;
    hidden?: readonly IssueState[];
    labels?: readonly LabelRecord[];
    onToggleColumn?: (state: IssueState) => void;
    /** TAN-11004：团队配置的在用状态；列顺序、名称与键盘移动都据此计算。 */
    states?: readonly WorkflowState[] | null;
}
export declare function IssueBoardView({ issues, onMove, onQuickCreate, swimlane, hidden, labels, onToggleColumn, states, }: IssueBoardViewProps): JSX.Element;
