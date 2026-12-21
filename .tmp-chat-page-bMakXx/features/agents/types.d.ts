/**
 * 智能体注册表：前端共享类型（与 apps/server/src/modules/agents/schemas.ts 对齐）。
 *
 * 只放类型，不放运行时逻辑；页面/表单用它约束 API 响应，避免字段漂移。
 */
export type AgentHealth = 'connected' | 'unauthenticated' | 'missing' | 'error' | 'unknown';
export type AgentScope = 'local' | 'remote';
export type AdapterType = 'dsh' | 'codex' | 'claude' | 'gemini' | 'coze' | 'workbuddy' | 'antigravity' | 'custom' | 'external';
/** TAN-11024：平台 ID 与 packages/core/src/agent/platforms.ts 共用。 */
import type { AgentPlatformId } from '@daex/core';
export type { AgentPlatformId } from '@daex/core';
export interface AgentCapabilities {
    streaming: boolean;
    toolCalls: boolean;
    resumable: boolean;
}
/** `GET /api/agents` 的单项。 */
export interface AgentRecord {
    id: string;
    name: string;
    description: string | null;
    presetKey: AdapterType | null;
    adapterType: AdapterType;
    /** TAN-11024：新平台 ID；旧实例为 null，由 adapterType 回退推导。 */
    platformId?: AgentPlatformId | null;
    connectionState?: string;
    command: string | null;
    args: string[];
    env: Record<string, string>;
    cwd: string | null;
    teamId?: string | null;
    deviceId: string | null;
    scope: AgentScope;
    enabled: boolean;
    installedVersion: string | null;
    models: string[];
    health: AgentHealth;
    healthDetail: string | null;
    lastHeartbeatAt: string | null;
    maxConcurrentRuns: number;
    modelRef: string | null;
    /** 自动处理模式（唯一数据源，dispatcher 读取）：off/assigned/labeled/all。 */
    autoProcessMode: 'off' | 'assigned' | 'labeled' | 'all';
    autoProcessLabels: string[];
    /** TAN-11033：平台专属非敏感配置（扣子：botId/apiBase/mode/pollIntervalMs/enable）。 */
    adapterConfig?: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
    version: number;
}
/** `GET /api/agents/presets` 的单项。 */
export interface AgentPresetView {
    key: Exclude<AdapterType, 'custom'>;
    name: string;
    description: string;
    command: string | null;
    args: string[];
    detectArgs?: string[];
    localCli: boolean;
    models: string[];
    capabilities: AgentCapabilities;
}
/** 新建表单（POST /api/agents）。 */
export interface CreateAgentPayload {
    name: string;
    description?: string;
    presetKey?: Exclude<AdapterType, 'custom'>;
    adapterType?: AdapterType;
    platformId?: AgentPlatformId;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
    deviceId?: string;
    teamId?: string;
    scope?: AgentScope;
    models?: string[];
    enabled?: boolean;
    maxConcurrentRuns?: number;
    modelRef?: string;
    autoProcessMode?: 'off' | 'assigned' | 'labeled' | 'all';
    autoProcessLabels?: string[];
    /** TAN-11033：平台专属配置，仅扣子平台提交。 */
    adapterConfig?: Record<string, unknown>;
}
/** 编辑表单（PATCH /api/agents/:id，version 必填用于乐观锁）。 */
export type UpdateAgentPayload = {
    version: number;
} & Partial<Omit<CreateAgentPayload, 'presetKey'>>;
export interface AgentListResponse {
    items: AgentRecord[];
}
export interface AgentPresetListResponse {
    items: AgentPresetView[];
}
/** 健康状态 → 中文标签/颜色提示，列表页直接用。 */
export declare const AGENT_HEALTH_LABELS: Record<AgentHealth, string>;
/** TAN-11024：GET /api/agents/:id/capabilities 的结构化能力状态。 */
export type AgentCapabilityState = 'ready' | 'configured' | 'partial' | 'unavailable' | 'unknown';
export interface AgentCapabilityItem {
    key: 'mcp' | 'honcho' | 'dispatcher' | 'executor';
    state: AgentCapabilityState;
    ready: boolean;
    /** 真实原因/证据；非 ready 时必定有可读说明，不编造数据。 */
    detail: string;
}
export interface AgentCapabilitiesResponse {
    agentId: string;
    platformId: string | null;
    legacy: boolean;
    connection: 'local-cli' | 'bridge' | 'legacy';
    restriction: string | null;
    items: AgentCapabilityItem[];
    observedAt: string;
}
/** TAN-11031：GET /api/agents/:id/codex-profile 的结构（与 server codex-profile.ts 对齐）。 */
export interface CodexMcpOptionView {
    mode: 'native' | 'bridge';
    label: string;
    endpoint: string;
    credentialEnv: string;
    available: boolean;
    reason: string | null;
    configPath: string;
    toml: string;
    command: string;
}
export interface CodexProfileResponse {
    agentId: string;
    platformId: string | null;
    supported: boolean;
    reason: string | null;
    installedVersion: string | null;
    health: string;
    launch: {
        command: string | null;
        args: string[];
        promptVia: 'stdin';
        sandbox: string;
        approval: string;
        outputSchema: string | null;
        rejected: string[];
    };
    structuredOutput: {
        jsonl: boolean;
        outputSchema: boolean;
        lastMessageFile: boolean;
    };
    mcp: {
        options: CodexMcpOptionView[];
        note: string;
    };
    team: {
        teamId: string | null;
        honchoConfigured: boolean;
        canBeDispatcher: boolean;
        dispatcherReason: string;
    };
    unsupported: string[];
    facts: Array<{
        key: string;
        value: string;
        evidence: string;
        verified: boolean;
    }>;
}
/** TAN-11026：GET /api/agents/:id/memory 的 Agent 团队记忆连接状态。 */
export interface AgentMemoryConnection {
    agentId: string;
    teamId: string;
    platformId: string | null;
    state: 'connected' | 'disconnected';
    /** 写入 Honcho 时使用的独立来源身份（同团队内每个 Agent 不同）。 */
    sourceIdentity: string;
    workspace: string;
    configured: boolean;
    lastCheck: {
        at: string;
        status: 'ok' | 'timeout' | 'permission' | 'error';
        detail: string | null;
    } | null;
}
