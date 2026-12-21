/** TAN-11004：团队工作流状态的前端视图模型。 */
export type WorkflowStateCategory = 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled';
export interface WorkflowState {
    id: string;
    teamId: string;
    key: string;
    name: string;
    category: WorkflowStateCategory;
    position: number;
    color: string;
    isActive: boolean;
    isDefault: boolean;
    replacesKey: string | null;
    version: number;
    transitions?: Array<{
        issueId: string;
        identifier: string;
        from: string;
        to: string;
    }>;
}
