/**
 * TAN-11024：Agent 平台统一注册表（前后端共用同一份事实来源）。
 *
 * 边界：这里只登记「平台选择器提供什么」以及**可验证的既有事实**
 * （命令来自 AGENT_PRESETS / 适配器源码，限制来自适配器或集成文档）。
 * 没有本地适配器实现的平台一律不给出 command，也不声称已连接；
 * 其能力状态必须由服务端真实探测后填充。
 */

import { dshDefaultRunArgs } from './dsh-cli.ts';
export { isOpenClawServerName, normalizeOpenClawPlatformId } from './openclaw-platform.ts';

export const AGENT_PLATFORM_IDS = [
  'codex',
  'grok',
  'trae',
  'workbuddy',
  'coze',
  'doubao',
  'anti-gravity',
  'deepseek-harness',
  /** TAN-11065：官方发行名成为规范 ID；`openclaud` 仅作历史兼容。 */
  'openclaw',
  'openclaud',
  'deepseek-superagent',
] as const;

export type AgentPlatformId = (typeof AGENT_PLATFORM_IDS)[number];

export type AgentPlatformConnection = 'local-cli' | 'bridge';

export interface AgentPlatformDefinition {
  id: AgentPlatformId;
  label: string;
  /** 执行侧 adapter_type；null = 无本地适配器，落库时用 custom 占位。 */
  adapterType: 'codex' | 'acp' | 'workbuddy' | 'coze' | 'dsh' | 'antigravity' | 'superagent' | null;
  /** 运行命令；null = 不能在本机执行（不存在或受限平台不编造命令）。 */
  command: string | null;
  args: string[];
  /** probe 专用参数；空数组表示没有可探测的本机命令。 */
  detectArgs: string[];
  localCli: boolean;
  connection: AgentPlatformConnection;
  /** 需要团队绑定才能使用 MCP / Honcho 等团队能力。 */
  requiresTeam: boolean;
  /** 已有限制/未验证的真实原因；null 表示没有已知限制。 */
  reason: string | null;
  /** packages/adapters 是否已提供该平台的适配器实现。 */
  adapterImplemented: boolean;
  models: string[];
  capabilities: { streaming: boolean; toolCalls: boolean; resumable: boolean };
}

export const AGENT_PLATFORMS: readonly AgentPlatformDefinition[] = [
  {
    id: 'codex',
    label: 'Codex',
    adapterType: 'codex',
    command: 'codex',
    args: ['exec', '--json', '-'],
    detectArgs: ['--version'],
    localCli: true,
    connection: 'local-cli',
    requiresTeam: false,
    reason: null,
    adapterImplemented: true,
    models: ['gpt-5-codex'],
    capabilities: { streaming: true, toolCalls: true, resumable: false },
  },
  {
    id: 'grok',
    label: 'Grok',
    adapterType: 'acp',
    command: 'grok',
    args: ['--no-auto-update', 'agent', 'stdio'],
    detectArgs: ['--version'],
    localCli: true,
    connection: 'local-cli',
    requiresTeam: false,
    reason: null,
    adapterImplemented: true,
    // 账号可用范围随订阅/CLI 版本变化；这里只给出当前常见候选，运行时优先使用 ACP
    // session/new 返回的模型目录（见 AgentCapabilityChecks）。
    models: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3'],
    capabilities: { streaming: true, toolCalls: true, resumable: true },
  },
  {
    // TAN-11241：字节跳动官方 TRAE CLI 2.0（traecli）原生 ACP。
    // 命令为 `traecli acp serve`；登录态是独立 CLI 会话（traecli login status），
    // 与 TRAE IDE 的登录互不共享。
    id: 'trae',
    label: 'Trae',
    adapterType: 'acp',
    command: 'traecli',
    args: ['acp', 'serve'],
    detectArgs: ['--version'],
    localCli: true,
    connection: 'local-cli',
    requiresTeam: false,
    reason: null,
    adapterImplemented: true,
    // 型号随账号/套餐动态发现（ACP session/new 的 models / configOptions），
    // 不在仓库里写死；发现结果同步到智能体模型目录。
    models: [],
    capabilities: { streaming: true, toolCalls: true, resumable: true },
  },
  {
    // TAN-11032：桌面端 5.11.3 没有公开 CLI，也没有可免交互调用的开放 HTTP API
    // （`where workbuddy` 无结果）。真实接入只有两条：MCP 服务端（mcp.json）+ 自动化周期触发。
    // 因此这里不给 command（不编造 `workbuddy run` 之类不存在的命令），
    // 连接方式为桥接；需要本机执行时由用户自备 shim 并在表单里填写命令。
    // TAN-11059：另有独立的 WorkBuddy Code CLI HTTP Beta（codebuddy --serve），
    // 它不是桌面端 5.11.3 的能力；本机未安装 codebuddy，故平台事实不变。
    id: 'workbuddy',
    label: 'WorkBuddy',
    adapterType: 'workbuddy',
    command: null,
    args: [],
    detectArgs: [],
    localCli: false,
    connection: 'bridge',
    requiresTeam: true,
    reason:
      '桌面端无公开 CLI/开放 HTTP API：官方接入为 MCP（mcp.json，需在客户端信任后生效）+ 自动化周期触发；' +
      '本机执行需自备 CLI shim 并填写命令',
    // 通用 CustomCliAdapter 包装仍需要用户提供命令，不能算「开箱可用」的适配器实现。
    adapterImplemented: false,
    models: [],
    capabilities: { streaming: false, toolCalls: false, resumable: false },
  },
  {
    id: 'coze',
    label: '扣子（Coze）',
    adapterType: 'coze',
    command: null,
    args: [],
    detectArgs: [],
    localCli: false,
    connection: 'bridge',
    requiresTeam: true,
    reason: 'Coze Bot 走 OpenAPI，凭据必须由密钥保险库提供；无本机文件系统能力',
    adapterImplemented: true,
    models: [],
    capabilities: { streaming: true, toolCalls: false, resumable: false },
  },
  {
    id: 'doubao',
    label: '豆包（Doubao）',
    adapterType: null,
    command: null,
    args: [],
    detectArgs: [],
    localCli: false,
    connection: 'bridge',
    requiresTeam: true,
    reason: '豆包无本机 CLI/适配器：消费端只能用桌面自定义连接器（本机），可编程端需方舟 Ark 且要求公网 HTTPS，未实测',
    adapterImplemented: false,
    models: [],
    capabilities: { streaming: false, toolCalls: false, resumable: false },
  },
  {
    id: 'anti-gravity',
    label: '反重力（AntiGravity）',
    adapterType: 'antigravity',
    // 官方 CLI：agy（Windows 安装到 %LOCALAPPDATA%\agy\bin\agy.exe）。
    command: 'agy',
    // prompt 走 stdin 的 stream-json 消息，不进命令行；默认沙箱 + 接受工作区编辑。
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
    connection: 'local-cli',
    requiresTeam: false,
    reason:
      'headless 拿不到权限确认：default 模式下 shell 命令等会被软拒绝且仍退出 0；需要命令执行时改配置或在隔离机器上显式开启 --dangerously-skip-permissions',
    adapterImplemented: true,
    // 型号随账号/套餐变化，不在仓库里写死；以 `agy models` 实测为准。
    models: [],
    capabilities: { streaming: true, toolCalls: true, resumable: true },
  },
  {
    id: 'deepseek-harness',
    label: 'DeepSeek Harness',
    adapterType: 'dsh',
    command: 'dsh',
    args: dshDefaultRunArgs(),
    detectArgs: ['--version'],
    localCli: true,
    connection: 'local-cli',
    // TAN-11036：调度与团队记忆按团队授权，前置条件由 dsh-profile 给出（同 Codex）。
    requiresTeam: false,
    reason: null,
    adapterImplemented: true,
    models: [],
    capabilities: { streaming: true, toolCalls: true, resumable: true },
  },
  {
    id: 'openclaw',
    label: 'OpenClaw',
    adapterType: null,
    command: null,
    args: [],
    detectArgs: [],
    localCli: false,
    connection: 'bridge',
    requiresTeam: true,
    reason: 'TAN-11065：官方发行名 OpenClaw 为规范标识；Gateway 会话按用户/JWT+团队+设备+会话授权，runner 仍是 Daxe MCP/Worker 桥；真实 Gateway 连通需运行实例实证',
    adapterImplemented: false,
    models: [],
    capabilities: { streaming: false, toolCalls: false, resumable: false },
  },
  {
    id: 'openclaud',
    label: 'OpenClaud（旧标识）',
    adapterType: null,
    command: null,
    args: [],
    detectArgs: [],
    localCli: false,
    connection: 'bridge',
    requiresTeam: true,
    reason: 'TAN-11065：历史兼容标识，授权 Gateway 会话时迁移为 openclaw；TAN-11037 的平台档案继续可用',
    adapterImplemented: false,
    models: [],
    capabilities: { streaming: false, toolCalls: false, resumable: false },
  },
  {
    id: 'deepseek-superagent',
    label: 'DeepSeek SuperAgent',
    adapterType: 'superagent',
    command: null,
    args: [],
    detectArgs: [],
    localCli: false,
    connection: 'bridge',
    requiresTeam: true,
    reason:
      '管理 API 只绑定 127.0.0.1 且要求 x-orchestrator-request:1 同源头；本机实测 setup 未完成时 trigger 只入队，不产生 ticket 与结果回传',
    adapterImplemented: true,
    models: [],
    capabilities: { streaming: false, toolCalls: true, resumable: false },
  },
] as const;

export const AGENT_PLATFORM_BY_ID: Readonly<Record<AgentPlatformId, AgentPlatformDefinition>> =
  Object.fromEntries(AGENT_PLATFORMS.map((item) => [item.id, item])) as Record<
    AgentPlatformId,
    AgentPlatformDefinition
  >;

export function isAgentPlatformId(value: string | null | undefined): value is AgentPlatformId {
  return typeof value === 'string' && AGENT_PLATFORM_IDS.includes(value as AgentPlatformId);
}

export function findAgentPlatform(id: string | null | undefined): AgentPlatformDefinition | undefined {
  return isAgentPlatformId(id) ? AGENT_PLATFORM_BY_ID[id] : undefined;
}

/** 旧 adapter_type → 新平台 ID。只列能确定的映射，其余保持 legacy（platformId=null）。 */
export const LEGACY_ADAPTER_PLATFORM: Readonly<Record<string, AgentPlatformId>> = {
  codex: 'codex',
  workbuddy: 'workbuddy',
  coze: 'coze',
  // DSH 即 DeepSeek Harness（packages/adapters/src/dsh.ts 中的命名）。
  dsh: 'deepseek-harness',
  // TAN-11035：反重力（Antigravity）CLI 适配器。
  antigravity: 'anti-gravity',
  // TAN-11065：历史 adapter_type 可能直接写官方发行名。
  openclaw: 'openclaw',
};

export function resolvePlatformId(
  platformId: string | null | undefined,
  adapterType: string | null | undefined,
): AgentPlatformId | null {
  if (isAgentPlatformId(platformId)) return platformId;
  return adapterType ? (LEGACY_ADAPTER_PLATFORM[adapterType] ?? null) : null;
}

/** worker-key / MCP 通道支持的平台（含历史 external）。 */
export const BRIDGE_PLATFORM_IDS: readonly AgentPlatformId[] = AGENT_PLATFORMS.filter(
  (item) => item.connection === 'bridge',
).map((item) => item.id);
