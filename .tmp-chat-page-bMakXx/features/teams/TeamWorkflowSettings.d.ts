import { type ReactElement } from 'react';
import { type WorkflowStateCreateInput } from '../workflow-states/api.ts';
import type { WorkflowState } from '../workflow-states/types.ts';
export interface TeamWorkflowApi {
    list(teamId: string): Promise<WorkflowState[]>;
    create(teamId: string, input: WorkflowStateCreateInput): Promise<WorkflowState>;
    update(id: string, patch: Partial<WorkflowState>): Promise<WorkflowState>;
    remove(id: string): Promise<void>;
}
export interface TeamWorkflowSettingsProps {
    teamId: string;
    canEdit: boolean;
    onChange?: () => void;
    /** TAN-11005：状态继承自父团队时的只读说明（非空即只读）。 */
    lockedReason?: string | null;
    /** 测试/自定义接入可注入 API；缺省走 workflow-states 模块客户端。 */
    api?: TeamWorkflowApi;
}
/** 团队管理员工作流设置：查看/新增/改名/改类别/排序/设默认/停用替换/删除。 */
export declare function TeamWorkflowSettings({ teamId, canEdit: canEditProp, onChange, lockedReason, api }: TeamWorkflowSettingsProps): ReactElement;
