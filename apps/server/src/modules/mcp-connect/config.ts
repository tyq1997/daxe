/**
 * TAN-11025：按平台生成 Daxe MCP 连接配置。
 * TAN-11031：Codex 走原生 TOML（`$CODEX_HOME/config.toml`），不再给无效的 mcpServers JSON。
 * TAN-11034：豆包桌面走「自定义连接器」表单，云侧方舟要求公网 HTTPS，二者都不读通用 JSON。
 * TAN-11035：反重力有原生 Streamable HTTP MCP，配置 schema 为 serverUrl + headers（不是通用 type:http）。
 * 凭据只以引用（环境变量名 / 凭据 ID / Agent ID）出现在配置里，
 * 明文只由签发接口一次性返回。
 *
 * native  -> /api/mcp                偏用户作用域凭据（daxe_mcp_）
 * bridge  -> /api/agent-worker/mcp  偏 Worker 密钥（daxe_agent_），按 Agent 绑定团队
 *
 * TAN-11036：DeepSeek Harness 走原生 dsh-mcp-client 的 cordis patch，不是通用 mcpServers JSON。
 * TAN-11037：OpenClaud（官方发行版 OpenClaw）有原生 MCP 客户端注册表，
 * 因此额外生成 `openclaw mcp set` 命令；不声称环境变量展开已验证。
 */
import {
  ANTIGRAVITY_MCP_CONFIG_GLOBAL,
  ANTIGRAVITY_MCP_CONFIG_WORKSPACE,
  ANTIGRAVITY_MCP_TOOL_ALLOWLIST,
  CODEX_MCP_CONFIG_PATH,
  CODEX_MCP_DEFAULT_CONFIG_PATH,
  SUPERAGENT_CREDENTIAL_ENV,
  SUPERAGENT_MCP_SERVER_NAME,
  DSH_MCP_CONFIG_HINT,
  buildAntigravityMcpConfigText,
  buildCodexMcpAddCommand,
  buildCodexMcpToml,
  buildDshMcpPatch,
  buildSuperAgentMcpPatch,
  buildDoubaoConnectorForm,
  buildOpenClawMcpSetCommand,
  buildOpenClawVerificationCommands,
  isOpenClawServerName,
  OPENCLAW_PRODUCT,
  type OpenClawMcpServerConfig,
} from '@daex/core';
export const MCP_CONNECT_PLATFORMS = [
  { id: 'codex', label: 'Codex', mode: 'native', reason: null },
  {
    id: 'workbuddy',
    label: 'WorkBuddy',
    mode: 'native',
    // TAN-11032：桌面端 5.11.3 没有公开 CLI / 开放 HTTP API，官方接入是 MCP 服务端 + 自动化。
    reason: '桌面端无公开 CLI：MCP 走 mcp.json（客户端需信任后生效），调度需另配 Worker 通道；本机执行需自备 shim',
  },
  { id: 'coze', label: '扣子（Coze）', mode: 'bridge', reason: 'OpenAPI Bot 无本机文件系统能力，使用 HTTP/MCP 兼容桥' },
  { id: 'doubao', label: '豆包（Doubao）', mode: 'bridge', reason: '无本机 CLI；消费端只能用桌面自定义连接器（本机生效），可编程端需方舟 Ark 且要求公网 HTTPS，连接未实测' },
  {
    id: 'anti-gravity',
    label: '反重力（AntiGravity）',
    mode: 'native',
    reason: '原生支持 Streamable HTTP MCP（serverUrl + headers）；headless 执行受权限模式限制，派单请用 Worker 密钥并绑定团队',
  },
  { id: 'deepseek-harness', label: 'DeepSeek Harness', mode: 'native', reason: null },
  {
    id: 'openclaw',
    label: 'OpenClaw',
    mode: 'bridge',
    reason: 'TAN-11065：规范平台标识；Gateway 会话按用户/团队/设备授权，Daxe MCP 仍走 Worker 桥；真实连通需运行实例实证',
  },
  {
    id: 'openclaud',
    label: 'OpenClaud',
    mode: 'bridge',
    reason: '保留 OpenClaud 名称（官方发行版为 OpenClaw）；无 Daxe 本机适配器，走 OpenClaw 原生 MCP 注册表 + Worker 桥；环境变量展开与真实模型轮次未验证',
  },
  {
    id: 'deepseek-superagent',
    label: 'DeepSeek SuperAgent',
    mode: 'bridge',
    reason:
      '原生 MCP 走 DSH cordis patch；管理 API 只绑定回环地址，真实模型 turn 的工具发现尚未验证',
  },
] as const;

export type McpConnectPlatformId = (typeof MCP_CONNECT_PLATFORMS)[number]['id'];
export type McpConnectMode = 'native' | 'bridge';

export const MCP_CONNECT_PLATFORM_IDS = MCP_CONNECT_PLATFORMS.map((item) => item.id);

export function findMcpConnectPlatform(id: string) {
  return MCP_CONNECT_PLATFORMS.find((item) => item.id === id);
}

/**
 * TAN-11038：SuperAgent 的 MCP 配置同样是 McpClientConfig 的一种格式。
 * 采用 DSH 原生 dsh-mcp-client 的 cordis patch，不另起配置体系。
 */
export function buildSuperAgentClientConfig(input: {
  url: string;
  credentialEnv?: string;
  profile?: string;
}): McpClientConfig {
  const credentialEnv = input.credentialEnv ?? SUPERAGENT_CREDENTIAL_ENV;
  const profile = input.profile?.trim() || '<profile>';
  const configPath = `$DSH_HOME/profiles/${profile}/cordis.patch.yml`;
  let content = '';
  try {
    content = buildSuperAgentMcpPatch({
      url: input.url,
      credentialEnv,
      serverName: SUPERAGENT_MCP_SERVER_NAME,
    });
  } catch (error) {
    return {
      format: 'superagent-cordis-yaml',
      configPath,
      content: '',
      command: null,
      note: `暂不支持：${(error as Error).message}`,
      steps: [],
      notes: ['未验证：真实 SuperAgent 模型 turn 内的工具发现与调用'],
    };
  }
  return {
    format: 'superagent-cordis-yaml',
    configPath,
    content,
    command: null,
    note: 'DSH 原生 dsh-mcp-client 通过 cordis patch 加载；Bearer 值只从环境变量读取，不写进 patch。',
    steps: [
      `把上面的 patch 写入 ${configPath}（或合并到现有 cordis.patch.yml）`,
      `把 ${credentialEnv} 设为已签发的 Worker 密钥，不要写入仓库`,
      '重启/重载该 DSH profile，确认工具列表出现 mcp__daxe__claim_issue 等',
    ],
    notes: [
      '未验证：真实 SuperAgent 模型 turn 是否能发现并调用 MCP 工具',
      '未验证：远端 HTTPS 管理 API；原生只绑定回环地址',
    ],
  };
}


export interface McpConnectionConfigInput {
  platformId: McpConnectPlatformId;
  /** 对外可达的 Daxe 服务根地址；同机为 http://127.0.0.1:5181，远程必须 HTTPS。 */
  origin: string;
  credentialId: string;
  scopes: readonly string[];
  binding: 'local' | 'remote';
  teamIds: readonly string[];
  workerPath?: string;
  /** 实际选择的连接方式；缺省用平台推荐方式。 */
  mode?: McpConnectMode;
  /** bridge 模式绑定的外部 Agent（Worker 密钥归属于它）。 */
  workerAgentId?: string;
  /** TAN-11037：OpenClaw 原生 MCP 客户端中的服务器名，默认 daxe。 */
  serverName?: string;
}

export interface McpConnectionEndpointConfig {
  transport: 'streamable-http';
  endpoint: string;
  header: string;
  credentialRef: string;
  credentialKind: 'mcp_token' | 'worker_key';
  mcpJson: Record<string, unknown>;
  /** 目标客户端真正能读的配置（Codex=TOML，DSH=patch YAML，WorkBuddy=mcp.json，豆包=连接器表单，反重力=antigravity JSON，其它=mcpServers JSON）。 */
  client: McpClientConfig;
  installSteps: string[];
}

/** 客户端配置：不同平台的文件格式不同，不能一份 JSON 打天下。 */
export interface McpClientConfig {
  format: 'codex-toml' | 'mcp-json' | 'workbuddy-mcp-json' | 'dsh-patch-yaml' | 'doubao-connector' | 'antigravity-json' | 'openclaw-cli' | 'superagent-cordis-yaml';
  /** 需要写入的文件；Codex 用 $CODEX_HOME/config.toml。 */
  configPath: string;
  /** 可直接粘贴的配置正文（Codex=TOML，WorkBuddy=JSON，反重力=serverUrl JSON，其它=mcpServers JSON）。 */
  content: string;
  /** 等价的 CLI 安装命令（Codex 为 codex mcp add，其它为 null）。 */
  command: string | null;
  note: string;
  /** WorkBuddy 等客户端需要的结构化 JSON 与分步说明。 */
  json?: Record<string, unknown>;
  steps?: string[];
  notes?: string[];
  /** TAN-11037：OpenClaw 原生注册表服务器名与固定参数校验命令。 */
  serverName?: string;
  verificationCommands?: string[];
}

export interface McpConnectionConfig {
  platformId: McpConnectPlatformId;
  label: string;
  recommended: McpConnectMode;
  /** 本次实际采用的连接方式。 */
  mode: McpConnectMode;
  /** 实际入口：自检和客户端必须使用这一条。 */
  endpoint: string;
  header: string;
  credentialRef: string;
  credentialKind: 'mcp_token' | 'worker_key';
  mcpJson: Record<string, unknown>;
  /** 本次采用入口对应的客户端配置（平台格式正确的那一份）。 */
  client: McpClientConfig;
  installSteps: string[];
  native: McpConnectionEndpointConfig;
  bridge: McpConnectionEndpointConfig;
  scopes: readonly string[];
  binding: 'local' | 'remote';
  teamIds: readonly string[];
  restriction: string | null;
  remoteNotice: string;
}

type McpEndpoints = { native: string; worker: string };

function endpointConfig(
  endpoint: string,
  envName: string,
  credentialRef: string,
  credentialKind: 'mcp_token' | 'worker_key',
  installSteps: string[],
  platformId: McpConnectPlatformId,
  endpoints: McpEndpoints,
): McpConnectionEndpointConfig {
  const mcpJson = {
    mcpServers: {
      daxe: { type: 'http', url: endpoint, headers: { Authorization: `Bearer \${${envName}}` } },
    },
  };
  return {
    transport: 'streamable-http',
    endpoint,
    header: `Authorization: Bearer \${${envName}}`,
    credentialRef,
    credentialKind,
    mcpJson,
    client: clientConfig(platformId, endpoint, envName, mcpJson, endpoints),
    installSteps,
  };
}

/**
 * 平台原生客户端配置。
 *
 * Codex 只读 `$CODEX_HOME/config.toml` 的 `[mcp_servers.*]`（实测 0.173.0），
 * WorkBuddy 读 `~/.workbuddy/mcp.json`，DSH 读 `@deepseek-ai/dsh-mcp-client` 的 cordis patch；
 * 豆包桌面是「技能·连接器 → 新建自定义连接器」表单（仅本机生效，无配置文件）；
 * 反重力读 ~/.gemini/config/mcp_config.json（serverUrl + headers）；
 * 通用 `mcpServers` JSON 对这几者无效，其他平台保持通用格式。这里按平台给出唯一正确的一份。
 */
function clientConfig(
  platformId: McpConnectPlatformId,
  endpoint: string,
  envName: string,
  mcpJson: Record<string, unknown>,
  endpoints: McpEndpoints,
): McpClientConfig {
  if (platformId === 'doubao') {
    const form = buildDoubaoConnectorForm({
      endpoint,
      tokenPlaceholder: envName === 'DAEX_AGENT_TOKEN' ? '<粘贴一次性 Worker 密钥>' : '<粘贴一次性用户凭据>',
    });
    return {
      format: 'doubao-connector',
      configPath: '豆包桌面 → 技能·连接器 → 新建自定义连接器',
      content: form.fields.map((field) => `${field.label}：${field.value}`).join('\n'),
      command: null,
      note: '豆包没有 mcpServers 配置文件；逐字段填表。自定义连接器仅在本机可用，密钥明文由豆包侧保存。',
    };
  }
  if (platformId === 'codex') {
    return {
      format: 'codex-toml',
      configPath: `${CODEX_MCP_CONFIG_PATH}（默认 ${CODEX_MCP_DEFAULT_CONFIG_PATH}）`,
      content: buildCodexMcpToml({ url: endpoint, bearerTokenEnvVar: envName }),
      command: buildCodexMcpAddCommand({ url: endpoint, bearerTokenEnvVar: envName }),
      note: 'Codex 使用 TOML 配置；mcpServers JSON 对它无效。桌面 App 与 CLI 共用同一份 config.toml。',
    };
  }
  if (platformId === 'deepseek-harness') {
    return {
      format: 'dsh-patch-yaml',
      configPath: DSH_MCP_CONFIG_HINT,
      content: buildDshMcpPatch({ url: endpoint, tokenEnv: envName, failOnStartupError: true }),
      command: 'dsh --patch <patch-file> --profile headless --json -',
      note: 'DSH 原生 MCP 由 @deepseek-ai/dsh-mcp-client 提供；通用 mcpServers JSON 不会被 headless profile 读取。凭据只引用环境变量。',
    };
  }
  if (platformId === 'deepseek-superagent') {
    return buildSuperAgentClientConfig({ url: endpoint, credentialEnv: envName });
  }
  if (platformId === 'workbuddy') {
    const json = {
      mcpServers: {
        daxe: {
          type: 'http',
          url: endpoints.native,
          headers: { Authorization: 'Bearer ${DAEX_MCP_TOKEN}' },
        },
        'daxe-worker': {
          type: 'http',
          url: endpoints.worker,
          headers: { Authorization: 'Bearer ${DAEX_AGENT_TOKEN}' },
        },
      },
    };
    return {
      format: 'workbuddy-mcp-json',
      configPath: '%USERPROFILE%\\.workbuddy\\mcp.json',
      content: JSON.stringify(json, null, 2),
      json,
      command: null,
      note: 'WorkBuddy 使用 mcp.json 的 mcpServers 映射；写入后需在「连接器」里信任并重载才生效。',
      steps: [
        '在 WorkBuddy 打开「设置 → 连接器 → 自定义连接器」，或直接编辑 %USERPROFILE%\\.workbuddy\\mcp.json',
        '写入上面的 mcpServers；本机地址只对同一台机器可达，云端客户端必须用 HTTPS 地址',
        '把 ${DAEX_MCP_TOKEN} / ${DAEX_AGENT_TOKEN} 设为签发接口一次性返回的令牌（或对应环境变量），不要写进仓库',
        '重载客户端，在连接器管理里点「信任」，确认能发现 get_workspace_info（daxe）与 claim_issue（daxe-worker）',
      ],
      notes: [
        '未验证：WorkBuddy 5.11.3 是否对 mcp.json 的 ${ENV} 做插值；本轮没有重启客户端，工具发现需客户端重载后确认',
        '调度 Agent 必须使用 daxe-worker（Worker 密钥按 Agent 绑定团队）；daxe 只有用户作用域工具',
        '周期同步由 WorkBuddy 侧自动化定时调用 claim_issue，Daxe 不会主动唤醒桌面客户端',
      ],
    };
  }
  if (platformId === 'anti-gravity') {
    const shellToken = process.platform === 'win32' ? `$env:${envName}` : `$${envName}`;
    return {
      format: 'antigravity-json',
      configPath: `${ANTIGRAVITY_MCP_CONFIG_GLOBAL}（工作区可用 ${ANTIGRAVITY_MCP_CONFIG_WORKSPACE}）`,
      content: buildAntigravityMcpConfigText({
        endpoint,
        tokenEnv: envName,
        enabledTools: ANTIGRAVITY_MCP_TOOL_ALLOWLIST,
      }),
      command: `agy mcp add --header "Authorization: Bearer ${shellToken}" daxe ${endpoint}`,
      note: '先在本机终端设置凭据变量，再运行命令。agy 将展开后的认证头保存在用户 MCP 配置中。手动配置时也需替换模板里的占位符，然后在 MCP Servers 中重新加载。',
    };
  }
  return {
    format: 'mcp-json',
    configPath: '客户端 MCP 配置文件（文件名取决于客户端）',
    content: JSON.stringify(mcpJson, null, 2),
    command: null,
    note: '通用 mcpServers JSON；请按客户端文档放到它的配置文件里。',
  };
}

/** 每端的安装步骤；Codex / WorkBuddy / 豆包 / JSON 客户端提示不同，不能混用文案。 */
function installStepsFor(
  platformId: McpConnectPlatformId,
  endpoint: string,
  envName: string,
  credentialLabel: string,
  toolExample: string,
): string[] {
  if (platformId === 'doubao') {
    return [
      `在豆包桌面打开「技能·连接器 → 新建自定义连接器」，服务器 URL 填 ${endpoint}`,
      `传输类型选 HTTP，自定义 Headers 填 Authorization = Bearer ${credentialLabel}`,
      `保存后刷新工具列表，确认出现 ${toolExample} 等工具（未在本机豆包客户端验证）`,
    ];
  }
  if (platformId === 'codex') {
    return [
      `把下面的 TOML 写入 ${CODEX_MCP_CONFIG_PATH}，或直接执行：${buildCodexMcpAddCommand({ url: endpoint, bearerTokenEnvVar: envName })}`,
      `把 ${envName} 设为${credentialLabel}（不要写进仓库；Codex 通过 bearer_token_env_var 读取）`,
      `codex mcp list 应显示 daxe 且 Auth=bearer token，随后确认发现 ${toolExample} 等工具`,
    ];
  }
  if (platformId === 'workbuddy') {
    return [
      '在 WorkBuddy「设置 → 连接器 → 自定义连接器」里写入 mcp.json 的 mcpServers（或直接编辑 %USERPROFILE%\\.workbuddy\\mcp.json）',
      `把 ${envName} 设为${credentialLabel}（不要写进仓库）`,
      '重载客户端并点「信任」，确认发现 daxe 与 daxe-worker 两条连接器',
    ];
  }
  if (platformId === 'deepseek-harness') {
    return dshInstallSteps(endpoint, envName, credentialLabel, toolExample);
  }
  if (platformId === 'deepseek-superagent') {
    return [
      '把 DSH 原生 dsh-mcp-client 的 cordis patch 写入目标 profile 的 cordis.patch.yml',
      `把 ${envName} 设为${credentialLabel}（不要写入仓库）`,
      '重启/重载 DSH profile，确认发现 claim_issue 等工具后再作为调度 Agent 使用',
    ];
  }
  if (platformId === 'anti-gravity') {
    return [
      `把下面的配置合并进 ${ANTIGRAVITY_MCP_CONFIG_GLOBAL}（或当前工作区的 .agents/mcp_config.json）`,
      `把 ${envName} 设为${credentialLabel}（不要写入仓库；配置里只放 \${${envName}} 引用）`,
      `agy mcp list 应能看到 daxe；随后确认发现 ${toolExample} 等工具（工具按 enabledTools 收敛）`,
    ];
  }
  return [
    `将下面的 mcpServers 配置写入 ${platformId} 的 MCP 配置文件`,
    `把 ${envName} 设为${credentialLabel}（不要写入仓库）`,
    `重新加载客户端，确认发现 ${toolExample} 等工具`,
  ];
}

/** DSH 的安装步骤与通用 JSON 客户端不同，不能混用文案。 */
function dshInstallSteps(endpoint: string, envName: string, credentialLabel: string, tool: string): string[] {
  return [
    `把下面的 cordis patch 保存到 ${DSH_MCP_CONFIG_HINT}（或任意文件并通过 --patch 指定）`,
    `把 ${envName} 设为${credentialLabel}（不要写入仓库；patch 只用 !!js 表达式引用环境变量）`,
    `dsh --profile headless --dump-config 应出现 mcp-daxe / @deepseek-ai/dsh-mcp-client；随后确认发现 ${tool} 等 mcp__daxe__* 工具`,
  ];
}

/** TAN-11037：OpenClaw mcp.servers.<name> 的原生配置体（不是通用 mcpServers JSON）。 */
function clientConfigJson(endpoint: string, envName: string): OpenClawMcpServerConfig {
  return {
    url: endpoint,
    transport: 'streamable-http',
    headers: { Authorization: `Bearer \${${envName}}` },
  };
}

/** 生成两套配置，并明确本次采用的入口；不嵌入任何明文密钥。 */
export function buildMcpConnectionConfig(input: McpConnectionConfigInput): McpConnectionConfig {
  const platform = findMcpConnectPlatform(input.platformId);
  if (!platform) throw new Error(`未知平台：${input.platformId}`);
  const origin = input.origin.replace(/\/+$/, '');
  if (input.binding === 'remote' && !origin.startsWith('https://')) {
    throw new Error('远程连接必须使用 HTTPS 端点');
  }
  const nativeEndpoint = `${origin}/api/mcp`;
  const bridgeEndpoint = `${origin}${input.workerPath ?? '/api/agent-worker/mcp'}`;
  const mode = input.mode ?? platform.mode;
  const endpoints = { native: nativeEndpoint, worker: bridgeEndpoint };
  const native = endpointConfig(
    nativeEndpoint,
    'DAEX_MCP_TOKEN',
    input.credentialId,
    'mcp_token',
    installStepsFor(
      platform.id,
      nativeEndpoint,
      'DAEX_MCP_TOKEN',
      '签发接口一次性返回的用户作用域凭据',
      'get_workspace_info',
    ),
    platform.id,
    endpoints,
  );
  const bridge = endpointConfig(
    bridgeEndpoint,
    'DAEX_AGENT_TOKEN',
    input.workerAgentId ?? input.credentialId,
    'worker_key',
    installStepsFor(
      platform.id,
      bridgeEndpoint,
      'DAEX_AGENT_TOKEN',
      `绑定 Agent ${input.workerAgentId ?? input.credentialId} 的一次性 Worker 密钥`,
      'claim_issue',
    ),
    platform.id,
    endpoints,
  );
  const active = mode === 'bridge' ? bridge : native;
  let client: McpClientConfig | undefined;
  // TAN-11065：规范 openclaw 与历史 openclaud 共用同一份原生注册配置。
  if (input.platformId === 'openclaw' || input.platformId === 'openclaud') {
    const serverName = input.serverName ?? 'daxe';
    if (!isOpenClawServerName(serverName)) throw new Error('非法的 OpenClaw MCP 服务器名');
    const envName = mode === 'bridge' ? 'DAEX_AGENT_TOKEN' : 'DAEX_MCP_TOKEN';
    const rawConfig = clientConfigJson(active.endpoint, envName);
    const openclawClient: McpClientConfig = {
      format: 'openclaw-cli',
      serverName,
      command: buildOpenClawMcpSetCommand(serverName, rawConfig),
      content: JSON.stringify(rawConfig, null, 2),
      configPath: OPENCLAW_PRODUCT.configPath,
      verificationCommands: buildOpenClawVerificationCommands(serverName),
      note: 'OpenClaw 是否展开 headers 中的环境变量未验证；不要把一次性明文令牌写入 openclaw.json，先用 doctor --probe 验证',
    };
    client = openclawClient;
    const steps = [
      `在 OpenClaw 所在机器执行：${openclawClient.command}`,
      `执行 ${`openclaw mcp doctor ${serverName} --probe`} 验证工具发现；失败时用 ${`openclaw mcp status --verbose`} 查看原因`,
      `把 ${envName} 设为签发接口一次性返回的凭据（不写入 openclaw.json）；环境变量展开未验证，失败时保留该阻塞`,
    ];
    bridge.installSteps = steps;
    native.installSteps = steps;
    bridge.mcpJson = rawConfig as unknown as Record<string, unknown>;
    native.mcpJson = clientConfigJson(nativeEndpoint, 'DAEX_MCP_TOKEN') as unknown as Record<string, unknown>;
  }
  return {
    platformId: input.platformId,
    label: platform.label,
    recommended: platform.mode,
    mode,
    endpoint: active.endpoint,
    header: active.header,
    credentialRef: active.credentialRef,
    credentialKind: active.credentialKind,
    mcpJson: active.mcpJson,
    client: client ?? active.client,
    installSteps: active.installSteps,
    native,
    bridge,
    scopes: input.scopes,
    binding: input.binding,
    teamIds: input.teamIds,
    restriction: platform.reason,
    remoteNotice: input.binding === 'remote'
      ? '远程连接必须 HTTPS；本机 mcp 凭据仅允许回环地址，Worker 密钥按 Agent 所属团队隔离'
      : '本机连接仅允许回环地址与同源 Origin；Worker 密钥按 Agent 所属团队隔离',
  };
}
