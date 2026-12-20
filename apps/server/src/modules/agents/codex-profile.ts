/**
 * TAN-11031：Codex 平台档案。
 *
 * 只把「真实存在」的东西告诉前端：
 * - 启动参数由 `@daex/core` 的 buildCodexExecArgs 生成（与适配器同一份契约）；
 * - MCP 配置是 Codex 原生的 TOML（`$CODEX_HOME/config.toml`），不是 mcpServers JSON；
 * - 团队 / Daxe Memory / 调度能力来自 agents 表与 Daxe Memory 配置的真实状态；
 * - 没有证据的能力一律进 `unsupported`，不编造。
 */
import {
  CODEX_APP_SERVER_METHODS,
  CODEX_GATEWAY_BEARER_ENV,
  CODEX_GATEWAY_PROVIDER,
  CODEX_GATEWAY_TOKEN_ENV,
  CODEX_PLATFORM_FACTS,
  CODEX_UNSUPPORTED,
  buildCodexAppServerArgs,
  buildCodexExecArgs,
  buildCodexGatewayToml,
  buildCodexMcpAddCommand,
  buildCodexMcpToml,
  findAgentPlatform,
  isCodexAppServerConfig,
  parseCodexExecArgs,
  resolvePlatformId,
  type CodexPlatformFact,
} from '@daex/core';
import { RESPONSES_SUPPORTED_TOOL_TYPES } from '../gateway/responses.ts';
import type { AgentView } from './schemas.ts';

export interface CodexMcpOption {
  mode: 'native' | 'bridge';
  label: string;
  endpoint: string;
  credentialEnv: string;
  /** 是否具备签发条件（bridge 需要团队 + 已签发 Worker 密钥）。 */
  available: boolean;
  reason: string | null;
  configPath: string;
  toml: string;
  command: string;
}

/** TAN-11057：默认登录 profile 的 App Server 原生线程能力（尚未取得真实运行证据）。 */
export interface CodexAppServerProfile {
  /** 平台可用（Codex 适配器已实现）；与是否填写 command 无关。 */
  supported: boolean;
  /** adapterConfig.codex.transport === 'app-server' 时启用。 */
  enabled: boolean;
  defaultProfile: {
    command: string;
    login: 'cli-default';
    requiresLogin: true;
    verified: false;
    note: string;
  };
  gatewayProfile: {
    modelProvider: typeof CODEX_GATEWAY_PROVIDER;
    configPath: '$CODEX_HOME/config.toml';
    toml: string;
    credentialEnv: { gatewayToken: string; bearer: string };
    supportedToolTypes: typeof RESPONSES_SUPPORTED_TOOL_TYPES;
    disabledCapabilities: readonly ['web_search', 'multi_agent', 'multi_agent_v2'];
    note: string;
  };
  launch: { command: string; args: string[] };
  methods: readonly string[];
  checkedOnResume: readonly string[];
  note: string;
}

export interface CodexAgentProfile {
  agentId: string;
  platformId: string | null;
  /** 该 agent 是否真的能用 Codex 适配器执行。 */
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
    /** 历史配置里会被丢弃的参数（例如 --ask-for-approval）。 */
    rejected: string[];
  };
  appServer: CodexAppServerProfile;
  structuredOutput: { jsonl: boolean; outputSchema: boolean; lastMessageFile: boolean };
  mcp: { options: CodexMcpOption[]; note: string };
  team: {
    teamId: string | null;
    memoryConfigured: boolean;
    /** 是否满足「切换为调度 Agent」的前置条件（schedule 要求 agent 属于团队）。 */
    canBeDispatcher: boolean;
    dispatcherReason: string;
  };
  unsupported: readonly string[];
  facts: readonly CodexPlatformFact[];
}

export interface CodexProfileContext {
  agent: AgentView;
  /** 对外可达的 Daxe 根地址（本机回环或远程 HTTPS）。 */
  origin: string;
  memoryConfigured: boolean;
  workerKeyPresent: boolean;
}

export function buildCodexProfile(context: CodexProfileContext): CodexAgentProfile {
  const { agent } = context;
  const origin = context.origin.replace(/\/+$/, '');
  const platformId = resolvePlatformId(agent.platformId, agent.adapterType);
  const platform = platformId ? findAgentPlatform(platformId) : undefined;
  const supported = agent.adapterType === 'codex' && Boolean(agent.command);

  const parsed = parseCodexExecArgs(agent.args);
  const sandbox = parsed.options.sandbox ?? 'read-only';
  const approval = parsed.options.approval ?? 'never';
  // 显式 -C（args 里写的）优先于 agent.cwd：执行侧同样按这个顺序取工作目录。
  const launchCwd = parsed.options.cwd ?? agent.cwd ?? undefined;
  const args = buildCodexExecArgs({
    ...(launchCwd ? { cwd: launchCwd } : {}),
    ...(agent.modelRef ? { model: agent.modelRef } : {}),
    sandbox,
    approval,
    ...(parsed.options.outputSchema ? { outputSchema: parsed.options.outputSchema } : {}),
    ...(parsed.options.lastMessageFile ? { lastMessageFile: parsed.options.lastMessageFile } : {}),
    ...(parsed.options.extraArgs?.length ? { extraArgs: parsed.options.extraArgs } : {}),
  });

  const appServer: CodexAppServerProfile = {
    supported: agent.adapterType === 'codex',
    enabled: isCodexAppServerConfig(agent.adapterConfig),
    defaultProfile: {
      command: agent.command ?? 'codex',
      login: 'cli-default',
      requiresLogin: true,
      verified: false,
      note: '使用 CLI 默认登录态；不写入/修改 ~/.codex 配置，真实创建/续接/取消/审批待已登录本机回放。',
    },
    gatewayProfile: {
      modelProvider: CODEX_GATEWAY_PROVIDER,
      configPath: '$CODEX_HOME/config.toml',
      toml: buildCodexGatewayToml({
        baseUrl: `${origin}/v1`,
        ...(agent.modelRef ? { model: agent.modelRef } : {}),
      }),
      credentialEnv: {
        gatewayToken: CODEX_GATEWAY_TOKEN_ENV,
        bearer: CODEX_GATEWAY_BEARER_ENV,
      },
      supportedToolTypes: RESPONSES_SUPPORTED_TOOL_TYPES,
      disabledCapabilities: ['web_search', 'multi_agent', 'multi_agent_v2'],
      note: '将 TOML 写入专用 CODEX_HOME，通过环境变量提供网关凭据。仅支持独立 function；namespace、web_search、tool_search 等类型会返回 400。',
    },
    launch: {
      command: agent.command ?? 'codex',
      args: buildCodexAppServerArgs(),
    },
    methods: Object.values(CODEX_APP_SERVER_METHODS),
    checkedOnResume: ['deviceId', 'teamId', 'accountRef', 'cwd', 'sessionKey', 'threadId', 'runId'],
    note: 'exec 入口保持不变；App Server 是独立模块，续接必须复用 C01 六元连接身份。',
  };

  const nativeEndpoint = `${origin}/api/mcp`;
  const bridgeEndpoint = `${origin}/api/agent-worker/mcp`;
  const configPath = '$CODEX_HOME/config.toml';
  const options: CodexMcpOption[] = [
    {
      mode: 'native',
      label: '用户作用域凭据（/api/mcp）',
      endpoint: nativeEndpoint,
      credentialEnv: 'DAEX_MCP_TOKEN',
      available: true,
      reason: null,
      configPath,
      toml: buildCodexMcpToml({ url: nativeEndpoint, bearerTokenEnvVar: 'DAEX_MCP_TOKEN' }),
      command: buildCodexMcpAddCommand({ url: nativeEndpoint, bearerTokenEnvVar: 'DAEX_MCP_TOKEN' }),
    },
    {
      mode: 'bridge',
      label: 'Worker 密钥（/api/agent-worker/mcp，按团队隔离）',
      endpoint: bridgeEndpoint,
      credentialEnv: 'DAEX_AGENT_TOKEN',
      available: Boolean(agent.teamId) && context.workerKeyPresent,
      reason: !agent.teamId
        ? '该 Codex Agent 未绑定团队，不能使用 Worker 通道'
        : context.workerKeyPresent
          ? null
          : '尚未为该 Agent 签发 Worker 密钥',
      configPath,
      toml: buildCodexMcpToml({ url: bridgeEndpoint, bearerTokenEnvVar: 'DAEX_AGENT_TOKEN' }),
      command: buildCodexMcpAddCommand({ url: bridgeEndpoint, bearerTokenEnvVar: 'DAEX_AGENT_TOKEN' }),
    },
  ];

  // 调度 Agent 的前置条件（schedule_configs 要求 agent.team_id 与团队一致，见 schedule/service.ts）。
  const canBeDispatcher = Boolean(agent.teamId) && supported;
  const dispatcherReason = !supported
    ? '当前平台不是可执行的 Codex CLI（缺少 command 或适配器）'
    : agent.teamId
      ? '已绑定团队，可在该团队/项目下配置周期同步与派单'
      : '调度 Agent 必须绑定团队：先在「共享到团队」选择团队，再配置周期同步';

  return {
    agentId: agent.id,
    platformId,
    supported,
    reason: platform?.reason ?? null,
    installedVersion: agent.installedVersion,
    health: agent.health,
    launch: {
      command: agent.command,
      args,
      promptVia: 'stdin',
      sandbox,
      approval,
      outputSchema: parsed.options.outputSchema ?? null,
      rejected: parsed.rejected,
    },
    appServer,
    structuredOutput: {
      jsonl: true,
      outputSchema: true,
      lastMessageFile: true,
    },
    mcp: {
      options,
      note: '桌面 App 与 CLI 共用 $CODEX_HOME/config.toml；Codex 不读 mcpServers JSON。',
    },
    team: {
      teamId: agent.teamId,
      memoryConfigured: context.memoryConfigured,
      canBeDispatcher,
      dispatcherReason,
    },
    unsupported: CODEX_UNSUPPORTED,
    facts: CODEX_PLATFORM_FACTS,
  };
}
