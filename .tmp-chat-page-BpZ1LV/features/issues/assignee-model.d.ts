/** AssigneePicker 的纯逻辑（.ts 便于 node 单测；.tsx 组件引用并再导出）。 */
export type AgentRuntimeStatus = 'idle' | 'working' | 'offline' | 'error' | 'paused';
export interface AgentOption {
    id: string;
    name: string;
    status: AgentRuntimeStatus;
    enabled: boolean;
    acceptsOfflineAssignment?: boolean;
    teamId?: string | null;
    /** team=本机团队智能体；remote=远程设备/云 Agent（M7-4/M8-2）。 */
    source?: 'team' | 'remote';
    avatarUrl?: string;
}
export interface PersonOption {
    id: string;
    name: string;
    avatarUrl?: string;
}
export interface AssigneeValue {
    type: 'user' | 'agent';
    id: string;
}
/** 不可选：禁用（paused/disabled）或离线。异常（error）仍可选，由使用方决定。 */
export declare function isAgentUnavailable(agent: Pick<AgentOption, 'enabled' | 'status' | 'acceptsOfflineAssignment'>): boolean;
export declare function statusLabel(status: AgentRuntimeStatus): string;
/** 头像文字：取前两个词首字母 / 中文前两字。 */
export declare function initials(name: string): string;
/** 头像底色：按 id 稳定取色。 */
export declare function avatarColor(id: string): string;
/** 默认加载器：/api/agents/status → AgentOption[]（DB status online/busy 映射为 runtime 状态）。 */
export declare function loadAgentsFromApi(fetchImpl?: typeof fetch): Promise<AgentOption[]>;
