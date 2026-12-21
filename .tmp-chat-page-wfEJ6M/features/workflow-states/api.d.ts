import { type ApiClient } from '../../lib/api.ts';
import type { WorkflowState, WorkflowStateCategory } from './types.ts';
/** 主入口在登录后注入带 Bearer 的客户端，保证状态配置 API 走真实身份。 */
export declare function configureWorkflowStatesApi(next: ApiClient): void;
/** 使用者视角：只取启用中的状态。 */
export declare function workflowStates(teamId: string): Promise<WorkflowState[]>;
/** 管理员视角：含停用状态，用于工作流设置。 */
export declare function allWorkflowStates(teamId: string): Promise<WorkflowState[]>;
export declare function cachedWorkflowStates(teamId: string): WorkflowState[];
export declare function clearWorkflowStatesCache(teamId?: string): void;
export interface WorkflowStateCreateInput {
    key: string;
    name: string;
    category: WorkflowStateCategory;
    position: number;
    color?: string;
    isActive?: boolean;
    isDefault?: boolean;
    replacesKey?: string | null;
}
export declare function createWorkflowState(teamId: string, input: WorkflowStateCreateInput): Promise<WorkflowState>;
export declare function updateWorkflowState(id: string, patch: Partial<Pick<WorkflowState, 'name' | 'category' | 'position' | 'color' | 'isActive' | 'isDefault' | 'replacesKey'>>): Promise<WorkflowState>;
export declare function deleteWorkflowState(id: string): Promise<void>;
