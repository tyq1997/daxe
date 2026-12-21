export type AgentStatus = 'offline' | 'idle' | 'working' | 'error' | 'paused';
export interface AgentStatusItem {
    agentId: string;
    name: string;
    status: AgentStatus;
    enabled: boolean;
    activeRuns: number;
    queuedRuns: number;
    currentRunId: string | null;
    currentIssueId: string | null;
    currentIssueIdentifier?: string | null;
    lastHeartbeatAt: string | null;
    lastError: string | null;
    progress: number | null;
    message: string | null;
    updatedAt: string;
}
export interface AgentStatusState {
    items: AgentStatusItem[];
    counts: Record<AgentStatus, number>;
    error: string | null;
}
/** 初始拉取 + SSE 增量；侧栏/徽标/管理页共用这一份状态。 */
export declare function useAgentStatus(options?: {
    enabled?: boolean;
    streamUrl?: string;
}): AgentStatusState;
