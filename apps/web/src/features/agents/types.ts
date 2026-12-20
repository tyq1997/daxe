/**
 * 智能体注册表：前端共享类型（与 apps/server/src/modules/agents/schemas.ts 对齐）。
 *
 * 只放类型，不放运行时逻辑；页面/表单用它约束 API 响应，避免字段漂移。
 */

export type AgentHealth = 'connected' | 'unauthenticated' | 'missing' | 'error' | 'unknown';

export type AgentScope = 'local' | 'remote';

export interface InstalledAgent {
  id: string;
  name: string;
  status: 'connected' | 'installed' | 'missing' | 'unauthenticated' | 'error';
  version: string | null;
  command: string | null;
  detail?: string;
}

export type AdapterType = 'dsh' | 'codex' | 'claude' | 'gemini' | 'coze' | 'workbuddy' | 'antigravity' | 'superagent' | 'custom' | 'acp' | 'external';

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
  teamIds?: string[];
  deviceId: string | null;
  scope: AgentScope;
  enabled: boolean;
  installedVersion: string | null;
  models: string[];
  health: AgentHealth;
  healthDetail: string | null;
  lastHeartbeatAt: string | null;
  maxConcurrentRuns: number | null;
  modelRef: string | null;
  /** 自动处理模式（唯一数据源，dispatcher 读取）：off/assigned/labeled/all。 */
  autoProcessMode: 'off' | 'assigned' | 'labeled' | 'all';
  autoProcessLabels: string[];
  /** TAN-11033：平台专属非敏感配置（扣子：botId/apiBase/mode/pollIntervalMs/enable）。 */
  adapterConfig?: Record<string, unknown>;
  /** TAN-11232/11237/11244：远端桥接平台（dsh / workbuddy / codex / antigravity / trae）。 */
  remotePlatform?: 'dsh' | 'workbuddy' | 'codex' | 'antigravity' | 'trae' | null;
  /** TAN-11037：平台专属可选配置（仅 OpenClaud）。 */
  platformConfig?: {
    mcpServerName?: string;
    mcpMode?: 'bridge' | 'native';
    remotePlatform?: 'dsh' | 'workbuddy' | 'codex' | 'antigravity' | 'trae';
  };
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
  maxConcurrentRuns?: number | null;
  modelRef?: string;
  autoProcessMode?: 'off' | 'assigned' | 'labeled' | 'all';
  autoProcessLabels?: string[];
  /** TAN-11033：平台专属配置，仅扣子平台提交。 */
  adapterConfig?: Record<string, unknown>;
  /** TAN-11037：平台专属配置，仅 OpenClaud 平台提交。 */
  platformConfig?: { mcpServerName?: string; mcpMode?: 'bridge' | 'native' };
}

/** 编辑表单（PATCH /api/agents/:id，version 必填用于乐观锁）。 */
export type UpdateAgentPayload = { version: number } & Partial<
  Omit<CreateAgentPayload, 'presetKey'>
>;

export interface AgentListResponse {
  items: AgentRecord[];
}

export interface AgentPresetListResponse {
  items: AgentPresetView[];
}

/** 健康状态 → 中文标签/颜色提示，列表页直接用。 */
export const AGENT_HEALTH_LABELS: Record<AgentHealth, string> = {
  connected: '已连接',
  unauthenticated: '未登录',
  missing: '未安装',
  error: '异常',
  unknown: '未探测',
};

/** TAN-11024：GET /api/agents/:id/capabilities 的结构化能力状态。 */
export type AgentCapabilityState = 'ready' | 'configured' | 'partial' | 'unavailable' | 'unknown';

export interface AgentCapabilityItem {
  key: 'mcp' | 'memory' | 'dispatcher' | 'executor';
  state: AgentCapabilityState;
  ready: boolean;
  /** 真实原因/证据；非 ready 时必定有可读说明，不编造数据。 */
  detail: string;
}

export interface AgentCapabilitiesResponse {
  agentId: string;
  platformId: string | null;
  legacy: boolean;
  connection: 'local-cli' | 'bridge' | 'acp' | 'worker' | 'legacy';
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
  structuredOutput: { jsonl: boolean; outputSchema: boolean; lastMessageFile: boolean };
  mcp: { options: CodexMcpOptionView[]; note: string };
  team: {
    teamId: string | null;
    memoryConfigured: boolean;
    canBeDispatcher: boolean;
    dispatcherReason: string;
  };
  unsupported: string[];
  facts: Array<{ key: string; value: string; evidence: string; verified: boolean }>;
}

/** TAN-11036：GET /api/agents/:id/dsh-profile 的只读平台档案。 */
export interface DshProfileFact {
  key: string;
  value: string;
  evidence: string;
  verified: boolean;
}

export interface DshProfileMcpOption {
  mode: 'native' | 'bridge';
  label: string;
  endpoint: string;
  credentialEnv: string;
  available: boolean;
  reason: string | null;
  configPath: string;
  patch: string;
  command: string;
}

export interface DshProfileResponse {
  agentId: string;
  platformId: string | null;
  supported: boolean;
  reason: string | null;
  installedVersion: string | null;
  health: string;
  launch: {
    command: string | null;
    args: string[];
    cwd: string | null;
    promptVia: 'stdin';
    permissionMode: string;
    approvalPolicy: string;
    patchFiles: string[];
    rejected: string[];
  };
  workdir: { value: string | null; note: string };
  result: { jsonl: boolean; events: readonly string[]; note: string };
  mcp: { options: DshProfileMcpOption[]; note: string };
  team: {
    teamId: string | null;
    memoryConfigured: boolean;
    canBeDispatcher: boolean;
    dispatcherReason: string;
  };
  unsupported: readonly string[];
  facts: readonly DshProfileFact[];
}

/** TAN-11038：GET /api/agents/:id/superagent-profile 的结构（与 server superagent-profile.ts 对齐）。 */
export interface SuperAgentMcpOptionView {
  mode: 'native-patch' | 'rest-bridge';
  label: string;
  endpoint: string;
  credentialEnv: string;
  available: boolean;
  reason: string | null;
  /** 与 server McpClientConfig 对齐，不另起一套配置结构。 */
  client: {
    format: 'codex-toml' | 'mcp-json' | 'workbuddy-mcp-json' | 'superagent-cordis-yaml';
    configPath: string;
    content: string;
    command: string | null;
    note: string;
    json?: Record<string, unknown>;
    steps?: string[];
    notes?: string[];
  };
}

export interface SuperAgentProfileResponse {
  agentId: string;
  platformId: string | null;
  supported: boolean;
  reason: string | null;
  endpoint: string;
  chatId: string;
  actorId: string;
  profile: string;
  setup: { status: 'ready' | 'setup-pending' | 'unreachable' | 'unknown'; detail: string };
  execution: {
    intake: boolean;
    resultPoll: boolean;
    streaming: boolean;
    structuredOutput: boolean;
    resume: boolean;
  };
  mcp: { options: SuperAgentMcpOptionView[]; note: string };
  team: {
    teamId: string | null;
    memoryConfigured: boolean;
    canBeDispatcher: boolean;
    dispatcherReason: string;
  };
  capabilities: Array<{
    key:
      | 'periodic-sync'
      | 'goal-analysis'
      | 'issue-crud'
      | 'cross-platform-dispatch'
      | 'result-writeback';
    state: 'ready' | 'configured' | 'unavailable' | 'unverified';
    detail: string;
    source: 'daxe' | 'superagent';
  }>;
  unsupported: readonly string[];
  facts: Array<{ key: string; value: string; evidence: string; verified: boolean }>;
}

/** TAN-11026：GET /api/agents/:id/memory 的 Agent 团队记忆连接状态。 */
export interface AgentMemoryConnection {
  agentId: string;
  teamId: string;
  platformId: string | null;
  state: 'connected' | 'disconnected';
  consent: 'granted' | 'withdrawn';
  writePolicy: 'read_write' | 'read_only';
  /** 写入 Daxe Memory 时使用的独立来源身份（同团队内每个 Agent 不同）。 */
  sourceIdentity: string;
  workspace: string;
  configured: boolean;
  lastCheck: {
    at: string;
    status: 'ok' | 'timeout' | 'permission' | 'error';
    detail: string | null;
  } | null;
}

/** TAN-11034：GET /api/agents/:id/doubao-profile。 */
export type DoubaoCapabilityStatus = 'verified' | 'configured' | 'blocked' | 'unsupported';

export interface DoubaoCapabilityView {
  key: 'mcp-tools' | 'memory' | 'dispatcher' | 'issue-crud' | 'cross-platform-dispatch' | 'result-writeback';
  label: string;
  status: DoubaoCapabilityStatus;
  detail: string;
}

export interface DoubaoChannelView {
  key: 'native' | 'worker';
  label: string;
  endpoint: string;
  credential: 'mcp_token' | 'worker_key';
  tools: readonly string[];
  covers: readonly string[];
  ready: boolean;
  detail: string;
}

export interface DoubaoConnectorFormView {
  fields: { label: string; value: string }[];
  url: string;
  headers: Record<string, string>;
  localOnly: boolean;
  notes: string[];
}

export interface DoubaoOptionView {
  id: 'desktop-connector' | 'ark-agent' | 'ark-responses';
  mode: 'desktop-connector' | 'ark-agent';
  label: string;
  origin: string | null;
  available: boolean;
  reason: string | null;
  connector?: DoubaoConnectorFormView;
  arkAgentBody?: Record<string, unknown>;
  arkResponsesRequest?: { url: string; headers: Record<string, string>; body: Record<string, unknown>; notes: string[] };
  channels: DoubaoChannelView[];
  notes: string[];
}

export interface DoubaoPlatformFactView {
  key: string;
  area: 'consumer' | 'ark';
  claim: string;
  evidence: 'official-doc' | 'probed' | 'third-party' | 'unverified';
  source: string;
  verifiedAt: string;
}

export interface DoubaoProfileResponse {
  agentId: string;
  platformId: string | null;
  adapterType: string;
  connection: 'bridge';
  supported: false;
  reason: string;
  access: { recommended: 'desktop-connector' | 'ark-agent' | null; options: DoubaoOptionView[] };
  team: {
    teamId: string | null;
    memoryConfigured: boolean;
    canBeDispatcher: boolean;
    dispatcherReason: string;
  };
  scheduling: { daxeWakesAgent: false; detail: string };
  recovery: { lease: string; report: string; platform: string };
  capabilities: DoubaoCapabilityView[];
  unsupported: readonly string[];
  facts: readonly DoubaoPlatformFactView[];
  evidence: { checkedAt: string; blockers: string[] };
}

/** TAN-11037：GET /api/agents/:id/openclaw-profile。 */
export interface OpenClawProfileResponse {
  agentId: string;
  platformId: 'openclaud';
  product: {
    issueName: string;
    officialName: string;
    officialSite: string;
    officialDocs: string;
    npmPackage: string;
    registryVersion: string;
    nodeEngines: string;
    configPath: string;
  };
  verifiedVersion: string | null;
  optionalConfig: { mcpServerName?: string; mcpMode?: 'bridge' | 'native' };
  mcp: {
    mode: 'bridge' | 'native';
    endpoint: string;
    header: string;
    tools: string[];
    client?: {
      format: 'openclaw-cli';
      serverName: string;
      command: string;
      configPath: string;
      verificationCommands: string[];
      note: string;
    };
    permission: string;
    probeVerified: boolean;
  };
  capabilities: Array<{
    key: string;
    state: 'ready' | 'configured' | 'partial' | 'unavailable';
    detail: string;
  }>;
  prerequisites: string[];
  unsupported: string[];
  observedAt: string;
}

export interface OpenClawVerifyResponse {
  version: { ok: boolean; output: string };
  probe: { ok: boolean; output: string };
  serverName: string;
  observedAt: string;
}
