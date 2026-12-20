import { z } from 'zod';
import {
  AGENT_PLATFORM_IDS,
  RuntimeAccessSchema,
  dshDefaultRunArgs,
} from '@daex/core';

export const AGENT_HEALTH = [
  'connected',
  'unauthenticated',
  'missing',
  'error',
  'unknown',
] as const;
export type AgentHealth = (typeof AGENT_HEALTH)[number];

export const AGENT_SCOPES = ['local', 'remote'] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

export const ADAPTER_TYPES = [
  'dsh',
  'codex',
  'claude',
  'gemini',
  'coze',
  'workbuddy',
  // TAN-11035：Google Antigravity CLI（agy）。
  'antigravity',
  'superagent',
  'custom',
  // TAN-11067：标准 ACP（stdio JSON-RPC）运行接入。
  'acp',
  'external',
] as const;
export type AdapterType = (typeof ADAPTER_TYPES)[number];

/** 内置预设：与 packages/adapters 的适配器保持一致，供「从预设克隆」。 */
export interface AgentPreset {
  key: AdapterType;
  name: string;
  description: string;
  command: string | null;
  args: string[];
  /** probe 专用参数；缺省 --version。绝不能复用运行 args。 */
  detectArgs?: string[];
  /** 是否本机 CLI（false 表示远端/HTTP 型，探测结果只会是 missing 或 manual）。 */
  localCli: boolean;
  models: string[];
  capabilities: { streaming: boolean; toolCalls: boolean; resumable: boolean };
}

export const AGENT_PRESETS: AgentPreset[] = [
  {
    // TAN-11067：已安装 CLI 与标准 ACP 是三种「运行接入模式」中的两种；
    // 二者都不编造命令，由用户填写本机真实可执行文件或绝对路径。
    key: 'custom',
    name: '自定义已安装 CLI',
    description: '复用 CustomCliAdapter：模板参数 / stdin prompt / JSONL 字段映射',
    command: null,
    args: [],
    detectArgs: ['--version'],
    localCli: true,
    models: [],
    capabilities: { streaming: true, toolCalls: false, resumable: false },
  },
  {
    key: 'acp',
    name: '标准 ACP',
    description: 'ACP stdio JSON-RPC（initialize / session/new / session/prompt / cancel）',
    command: null,
    args: [],
    detectArgs: ['--version'],
    localCli: true,
    models: [],
    capabilities: { streaming: true, toolCalls: true, resumable: true },
  },
  {
    key: 'antigravity',
    name: '反重力（Antigravity CLI）',
    description: 'Google Antigravity CLI（agy）：headless stream-json 事件',
    command: 'agy',
    args: [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--sandbox',
      '--mode',
      'accept-edits',
    ],
    detectArgs: ['--version'],
    localCli: true,
    models: [],
    capabilities: { streaming: true, toolCalls: true, resumable: true },
  },
  {
    key: 'superagent',
    name: 'DeepSeek SuperAgent',
    description: 'SuperAgent orchestrator 管理 API（异步 intake + 票据回传）',
    command: null,
    args: [],
    detectArgs: [],
    localCli: false,
    models: [],
    capabilities: { streaming: false, toolCalls: true, resumable: false },
  },
  {
    key: 'external',
    name: '外部 Agent（MCP / HTTP）',
    description: '连接支持工具调用的客户端，领取事项并读写共享记忆',
    command: null,
    args: [],
    localCli: false,
    models: [],
    capabilities: { streaming: false, toolCalls: true, resumable: false },
  },
  {
    key: 'dsh',
    name: 'DSH',
    description: 'DSH 无头 CLI（JSONL 事件）',
    command: 'dsh',
    // TAN-11036：真实 0.2.2-rc.5 的 launcher 需要 --profile；prompt 走 stdin。
    args: dshDefaultRunArgs(),
    detectArgs: ['--version'],
    localCli: true,
    models: [],
    capabilities: { streaming: true, toolCalls: true, resumable: true },
  },
  {
    key: 'codex',
    name: 'Codex CLI',
    description: 'OpenAI Codex CLI',
    command: 'codex',
    args: ['exec', '--json', '-'],
    detectArgs: ['--version'],
    localCli: true,
    models: ['gpt-5-codex'],
    capabilities: { streaming: true, toolCalls: true, resumable: false },
  },
  {
    key: 'claude',
    name: 'Claude Code',
    description: 'Anthropic Claude Code CLI（stream-json）',
    command: 'claude',
    args: ['-p', '--output-format', 'stream-json', '--verbose'],
    detectArgs: ['--version'],
    localCli: true,
    models: ['claude-sonnet-4', 'claude-opus-4'],
    capabilities: { streaming: true, toolCalls: true, resumable: true },
  },
  {
    key: 'gemini',
    name: 'Gemini CLI',
    description: 'Google Gemini CLI',
    command: 'gemini',
    args: ['--output-format', 'json'],
    detectArgs: ['--version'],
    localCli: true,
    models: ['gemini-2.5-pro'],
    capabilities: { streaming: true, toolCalls: true, resumable: false },
  },
  {
    key: 'coze',
    name: 'Coze Bot',
    description: '扣子 OpenAPI Bot（HTTP/SSE，非本机 CLI）',
    command: null,
    args: [],
    detectArgs: ['--version'],
    localCli: false,
    models: [],
    capabilities: { streaming: true, toolCalls: false, resumable: false },
  },
  {
    key: 'workbuddy',
    name: 'WorkBuddy',
    description: 'WorkBuddy 本机使用官方 CLI，远程使用授权网关',
    // TAN-11032：不编造 CLI 命令。真实接入是 MCP，本机执行由用户填写 shim 命令。
    command: null,
    args: [],
    detectArgs: [],
    localCli: false,
    models: [],
    capabilities: { streaming: false, toolCalls: false, resumable: false },
  },
];

export function findPreset(key: string): AgentPreset | undefined {
  return AGENT_PRESETS.find((preset) => preset.key === key);
}

export const IdSchema = z.string().trim().min(1).max(128);

/**
/**
 * TAN-11033：平台专属非敏感配置（JSON）。
 *
 * 形状按平台在服务端二次校验（扣子用 @daex/core 的 parseCozeAdapterConfig），
 * 这里只兜住「必须是扁平对象、键长度合理、不含嵌套凭据」。
 */
export const AdapterConfigSchema = z
  .object({
    /**
     * TAN-11067：运行 Agent 的接入模式（accessMode）与调用工具的 MCP 通道（mcpChannel）
     * 显式分开保存；其余平台字段（coze / customCli 等）继续原样透传。
     */
    runtime: RuntimeAccessSchema.optional(),
  })
  .passthrough();

/**
 * TAN-11037：平台专属可选配置。只放非敏感偏好；令牌/密钥一律走密钥保险库或环境变量。
 * mcpServerName 与 OpenClaw 保留名冲突时拒绝（官方配置里 __proto__ 是保留字）。
 */
export const PlatformConfigSchema = z
  .object({
    mcpServerName: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,64}$/)
      .refine((value) => value !== '__proto__', '保留名称，不能用作 MCP 服务器名')
      .optional(),
    mcpMode: z.enum(['bridge', 'native']).optional(),
    /** TAN-11232/11237/11244：远端桥接平台标记（dsh / workbuddy / codex / antigravity / trae），由 worker-key 签发接口写入。 */
    remotePlatform: z.enum(['dsh', 'workbuddy', 'codex', 'antigravity', 'trae']).optional(),
  })
  .strict();
export type PlatformConfig = z.infer<typeof PlatformConfigSchema>;

export const CreateAgentSchema = z
  .object({
    id: IdSchema.optional(),
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).optional(),
    presetKey: z.enum(ADAPTER_TYPES).optional(),
    adapterType: z.enum(ADAPTER_TYPES).optional(),
    /** TAN-11024：平台选择器 ID；决定 adapterType 与连接默认值。 */
    platformId: z.enum(AGENT_PLATFORM_IDS).optional(),
    command: z.string().trim().max(512).optional(),
    args: z.array(z.string().max(2000)).max(64).optional(),
    /**
     * 环境变量：**明文存 SQLite**，只放非敏感配置（PATH/代理等）。
     * API Key/Token 请走密钥保险库（/api/keys），不要写在这里。
     */
    env: z.record(z.string().max(128), z.string().max(4096)).optional(),
    /** probe 专用参数；缺省 ["--version"]，与运行时 args 分开。 */
    detectArgs: z.array(z.string().max(2000)).max(16).optional(),
    cwd: z.string().trim().max(1024).optional(),
    deviceId: IdSchema.optional(),
    teamId: IdSchema.optional(),
    scope: z.enum(AGENT_SCOPES).optional(),
    models: z.array(z.string().max(128)).max(64).optional(),
    enabled: z.boolean().optional(),
    maxConcurrentRuns: z.number().int().min(1).max(16).nullish(),
    modelRef: z.string().max(128).optional(),
    /** 自动处理模式（唯一数据源，dispatcher 读取）：off/assigned/labeled/all。 */
    autoProcessMode: z.enum(['off', 'assigned', 'labeled', 'all']).optional(),
    autoProcessLabels: z.array(IdSchema).max(32).optional(),
    /** TAN-11033：平台专属配置（扣子：botId/apiBase/mode/pollIntervalMs/enable）。 */
    adapterConfig: AdapterConfigSchema.optional(),
    /** TAN-11037：仅 OpenClaud（OpenClaw）平台支持，其它平台传入会拒绝。 */
    platformConfig: PlatformConfigSchema.optional(),
  })
  .strict();
export type CreateAgentInput = z.infer<typeof CreateAgentSchema>;

export const UpdateAgentSchema = z
  .object({
    version: z.number().int().min(1),
    /** TAN-11024：切换平台时服务端清理冲突字段。 */
    platformId: z.enum(AGENT_PLATFORM_IDS).optional(),
    teamId: IdSchema.nullable().optional(),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(2000).nullable().optional(),
    command: z.string().trim().max(512).nullable().optional(),
    args: z.array(z.string().max(2000)).max(64).optional(),
    env: z.record(z.string().max(128), z.string().max(4096)).optional(),
    detectArgs: z.array(z.string().max(2000)).max(16).optional(),
    cwd: z.string().trim().max(1024).nullable().optional(),
    deviceId: z.string().trim().max(128).nullable().optional(),
    scope: z.enum(AGENT_SCOPES).optional(),
    models: z.array(z.string().max(128)).max(64).optional(),
    enabled: z.boolean().optional(),
    maxConcurrentRuns: z.number().int().min(1).max(16).nullish(),
    modelRef: z.string().max(128).nullable().optional(),
    autoProcessMode: z.enum(['off', 'assigned', 'labeled', 'all']).optional(),
    autoProcessLabels: z.array(IdSchema).max(32).optional(),
    /** TAN-11033：平台专属配置；传 {} 表示清空。 */
    adapterConfig: AdapterConfigSchema.optional(),
    /** TAN-11037：仅 OpenClaud 平台可写，传 {} 表示清空。 */
    platformConfig: PlatformConfigSchema.optional(),
  })
  .strict();
export type UpdateAgentInput = z.infer<typeof UpdateAgentSchema>;

export const ListAgentsQuerySchema = z.object({
  mine: z.literal('true').optional(),
  health: z.enum(AGENT_HEALTH).optional(),
  enabled: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .transform((value) => value === true || value === 'true' || value === '1')
    .optional(),
  scope: z.enum(AGENT_SCOPES).optional(),
  adapterType: z.enum(ADAPTER_TYPES).optional(),
  platformId: z.enum(AGENT_PLATFORM_IDS).optional(),
  /** 按团队过滤：本团队 Agent + 个人 Agent（TAN-9891）。 */
  teamId: z.string().trim().min(1).max(128).optional(),
});
export type ListAgentsQuery = z.infer<typeof ListAgentsQuerySchema>;

export const CloneAgentSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export interface AgentView {
  id: string;
  name: string;
  description: string | null;
  presetKey: string | null;
  adapterType: string;
  /** TAN-11024：null 表示旧实例（由 adapterType 推导）。 */
  platformId: string | null;
  connectionState: string;
  command: string | null;
  args: string[];
  /** probe 专用参数，默认 ["--version"]。 */
  detectArgs: string[];
  /** 凭据只给 key，值一律 ***（TAN-9891）。 */
  envKeys: string[];
  env: Record<string, string>;
  teamId: string | null;
  teamIds?: string[];
  cwd: string | null;
  deviceId: string | null;
  scope: string;
  enabled: boolean;
  installedVersion: string | null;
  models: string[];
  health: string;
  healthDetail: string | null;
  lastHeartbeatAt: string | null;
  maxConcurrentRuns: number | null;
  modelRef: string | null;
  /** 自动处理模式（dispatcher 读取）：off/assigned/labeled/all。 */
  autoProcessMode: 'off' | 'assigned' | 'labeled' | 'all';
  autoProcessLabels: string[];
  /** TAN-11033：平台专属非敏感配置（扣子：botId/apiBase/mode/enable…）。 */
  adapterConfig: Record<string, unknown>;
  /** TAN-11232/11237/11244：远端桥接平台（dsh / workbuddy / codex / antigravity / trae），来自 adapterConfig.remotePlatform。 */
  remotePlatform?: 'dsh' | 'workbuddy' | 'codex' | 'antigravity' | 'trae' | null;
  /** TAN-11037：平台专属可选配置，默认 {}。 */
  platformConfig: PlatformConfig;
  createdAt: string;
  updatedAt: string;
  version: number;
}

/** TAN-11024：能力状态来自服务端真实配置/探测，不由前端写死。 */
export type AgentCapabilityKey = 'mcp' | 'memory' | 'dispatcher' | 'executor';
/** ready = 已验证；configured = 已配置但尚无实连证据；partial/unavailable = 不可用。 */
export type AgentCapabilityState = 'ready' | 'configured' | 'partial' | 'unavailable';

export interface AgentCapabilityItem {
  key: AgentCapabilityKey;
  state: AgentCapabilityState;
  ready: boolean;
  detail: string;
}

export interface AgentCapabilitiesView {
  agentId: string;
  platformId: string | null;
  legacy: boolean;
  connection: 'local-cli' | 'bridge' | 'acp' | 'worker' | 'legacy';
  restriction: string | null;
  items: AgentCapabilityItem[];
  observedAt: string;
}

export class AgentRegistryError extends Error {
  readonly code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR';
  readonly details?: unknown;

  constructor(
    code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR',
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'AgentRegistryError';
    this.code = code;
    this.details = details;
  }
}

/** 共享/收回 Agent（TAN-9891）：teamId=null 表示个人。 */
export const AgentSharingSchema = z
  .object({ teamId: z.string().trim().min(1).max(128).nullable(), requirePersonal: z.boolean().optional() })
  .strict();
export type AgentSharingInput = z.infer<typeof AgentSharingSchema>;
