/** 建 Agent 向导状态机（TAN-9895）：纯逻辑，便于单测。 */
export type WizardMode = 'local' | 'remote';
export type WizardStep = 'mode' | 'device' | 'origin' | 'type' | 'probe' | 'config' | 'done';
export type WizardAgentType = 'dsh' | 'codex' | 'claude' | 'gemini' | 'coze' | 'workbuddy';
export interface DeviceView {
    id: string;
    name: string;
    online?: boolean;
}
export interface ProbeAgentView {
    kind: string;
    installed: boolean;
    version: string | null;
    status: string;
    detail?: string | null;
}
/** 各 Agent 的真实可执行命令/探测参数（与服务端 AGENT_PRESETS 对齐）。 */
export declare const AGENT_COMMANDS: Record<Exclude<WizardAgentType, 'coze'>, {
    command: string;
    args: string[];
    detectArgs: string[];
}>;
export interface WizardState {
    step: WizardStep;
    mode: WizardMode;
    deviceId: string;
    deviceName: string;
    existing: boolean | null;
    agentType: WizardAgentType;
    name: string;
    serverUrl: string;
    /** 扣子 API 型 Agent 配置。 */
    token: string;
    botId: string;
    probe: ProbeAgentView[];
    error: string;
}
export declare const AGENT_TYPES: Array<{
    key: WizardAgentType;
    label: string;
    apiType?: boolean;
}>;
export declare function initialState(input?: {
    serverUrl?: string;
}): WizardState;
export declare function stepsOf(state: WizardState): WizardStep[];
export declare function canGoNext(state: WizardState): boolean;
export declare function nextStep(state: WizardState): WizardState;
export declare function prevStep(state: WizardState): WizardState;
/** 提交给 POST /api/agents 的载荷（与 AgentForm 的 adapterType 对齐）。 */
export declare function buildCreatePayload(state: WizardState): Record<string, unknown>;
/** 本机探测请求：真实执行 detectArgs（服务端 POST /api/agents/detect）。 */
export declare function detectRequest(state: WizardState): {
    command: string;
    args: string[];
};
/** 探测结果摘要（步骤 5 展示）。 */
export declare function probeSummary(probe: ProbeAgentView[]): string;
export declare function probeBadge(item: ProbeAgentView): string;
