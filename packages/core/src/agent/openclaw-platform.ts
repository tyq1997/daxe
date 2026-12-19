/**
 * TAN-11037：OpenClaud 平台事实与 MCP 配置契约。
 *
 * 命名边界：issue 标题写的是「OpenClaud」，Daxe 平台 ID / 展示名继续保留该名称；
 * 核对到的官方发行版是 OpenClaw（docs.openclaw.ai / npm `openclaw`）。
 * 本文件只登记可核对的事实；无法从真实实例取得的字段明确写「未验证」，
 * 不把 Daxe 自身已有的能力伪装成平台原生能力。
 */

/**
 * TAN-11065：平台标识以官方发行名 OpenClaw 为准；TAN-11037 的 `openclaud`
 * 作为旧标识继续接受并迁移，不把两者当成两个不同平台。
 */
export const OPENCLAW_PLATFORM_ID = 'openclaw' as const;
export const OPENCLAW_LEGACY_PLATFORM_ID = 'openclaud' as const;

/** 只归一化已知的历史标识；其它值原样返回，交由调用方按未知平台处理。 */
export function normalizeOpenClawPlatformId(
  value: string | null | undefined,
): 'openclaw' | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === OPENCLAW_PLATFORM_ID || normalized === OPENCLAW_LEGACY_PLATFORM_ID) {
    return OPENCLAW_PLATFORM_ID;
  }
  return null;
}

export const OPENCLAW_PRODUCT = {
  /** TAN-11037 使用的旧产品名；仅用于兼容旧配置与历史档案。 */
  issueName: 'OpenClaud',
  /** 实际核对到的官方发行版名称。 */
  officialName: 'OpenClaw',
  officialSite: 'https://openclaw.ai',
  officialDocs: 'https://docs.openclaw.ai',
  npmPackage: 'openclaw',
  /** npm registry 元数据；本机 CLI 实测版本见 openclaw-profile 的 verifiedVersion。 */
  registryVersion: '2026.12.1',
  nodeEngines: '>=24.16.0 <25 || >=26.1.0',
  configPath: '~/.openclaw/openclaw.json',
  /** OpenClaw 作为 MCP 客户端的注册表命令（官方 CLI 参考）。 */
  clientRegistryCommands: [
    'list',
    'show',
    'status',
    'doctor',
    'probe',
    'add',
    'set',
    'configure',
    'tools',
    'login',
    'logout',
    'reload',
    'unset',
  ],
  /** OpenClaw 作为 MCP 服务端的 stdio 桥（官方 CLI 参考）。 */
  serverBridgeCommand: 'openclaw mcp serve',
  /** 周期任务能力（官方功能页）；具体调度仍由 Daxe ScheduleService 负责。 */
  schedulerCommand: 'openclaw cron',
} as const;

/** Daxe 暴露给外部 Agent 的真实 MCP 工具名（与 WORKER_MCP_TOOLS / MCP 业务工具一致）。 */
export const OPENCLAW_DAXE_TOOLS = [
  'claim_issue',
  'renew_issue_lease',
  'report_issue_result',
  'search_team_memory',
  'save_team_memory',
] as const;

/** 未在真实实例上验证或平台本身不具备的能力，一律列在这里供 UI 展示。 */
export const OPENCLAW_UNSUPPORTED = [
  'Daxe 未提供 OpenClaud/OpenClaw 本机执行适配器：不能作为本机 CLI Agent 直接起 run',
  'OpenClaw 是否把 headers 中的 ${ENV_VAR} 展开为环境变量未验证；不得把明文 Worker 密钥写进 openclaw.json',
  'Daxe 不会主动唤醒 OpenClaw 网关：周期同步需要 Daxe 调度循环或 OpenClaw cron 主动拉取',
  'OpenClaw MCP 桥只公开会话/消息类工具，不提供 Daxe 事项 CRUD 或跨平台派单的原生 RPC',
  '事项增删改查与结果回写只能经 Daxe MCP/HTTP 工具完成，权限按绑定团队与 Worker 密钥隔离',
] as const;

export interface OpenClawMcpServerConfig {
  url: string;
  transport: 'streamable-http';
  headers: { Authorization: string };
}

/** OpenClaw 规则：服务器名不能是保留字 __proto__，用保守字符集避免 shell/JSON 注入。 */
export function isOpenClawServerName(value: string): boolean {
  return /^[A-Za-z0-9._-]{1,64}$/.test(value) && value !== '__proto__';
}

/**
 * 生成 OpenClaw 原生 MCP 客户端注册表命令。
 * 只生成命令，不执行、不嵌入明文凭据；Bearer 值使用环境变量占位符。
 */
export function buildOpenClawMcpSetCommand(
  serverName: string,
  config: OpenClawMcpServerConfig,
): string {
  if (!isOpenClawServerName(serverName)) throw new Error('非法的 OpenClaw MCP 服务器名');
  if (!config.url.startsWith('http://') && !config.url.startsWith('https://')) {
    throw new Error('OpenClaw MCP 端点必须是 HTTP(S)');
  }
  const payload = JSON.stringify({
    url: config.url,
    transport: config.transport,
    headers: config.headers,
  });
  // 单引号包裹 JSON：URL/header 中不含单引号，仍做防御性转义。
  const quoted = `'${payload.replaceAll("'", "'\\''")}'`;
  return `openclaw mcp set ${serverName} ${quoted}`;
}

/** 生成不启动 Agent 轮次的只读校验命令序列（用于档案与验收记录）。 */
export function buildOpenClawVerificationCommands(serverName: string): string[] {
  return [
    'openclaw --version',
    'openclaw mcp list',
    `openclaw mcp status --verbose`,
    `openclaw mcp doctor ${serverName} --probe`,
    `openclaw mcp probe ${serverName} --json`,
  ];
}

/**
 * TAN-11065：旧平台配置键 → 新键。只接受非敏感偏好；任何令牌/URL/header
 * 即使出现在旧配置里也一律丢弃，迁移函数不会复制凭据字段。
 */
export const OPENCLAW_LEGACY_CONFIG_KEYS: Readonly<Record<string, 'mcpServerName' | 'mcpMode'>> = {
  mcp_server_name: 'mcpServerName',
  mcpservername: 'mcpServerName',
  serverName: 'mcpServerName',
  mcp_mode: 'mcpMode',
  mcpmode: 'mcpMode',
};

export interface OpenClawMigratedPlatformConfig {
  mcpServerName?: string;
  mcpMode?: 'bridge' | 'native';
}

/** 旧配置迁移：只保留合法偏好，未知键/凭据键 fail-closed 丢弃。 */
export function migrateOpenClawPlatformConfig(input: unknown): OpenClawMigratedPlatformConfig {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return {};
  const source = input as Record<string, unknown>;
  const result: OpenClawMigratedPlatformConfig = {};
  for (const [key, target] of Object.entries(OPENCLAW_LEGACY_CONFIG_KEYS)) {
    const value = source[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (target === 'mcpServerName') {
      if (isOpenClawServerName(trimmed)) result.mcpServerName = trimmed;
    } else if (trimmed === 'bridge' || trimmed === 'native') {
      result.mcpMode = trimmed;
    }
  }
  if (typeof source['mcpServerName'] === 'string' && isOpenClawServerName(source['mcpServerName'].trim())) {
    result.mcpServerName = source['mcpServerName'].trim();
  }
  if (source['mcpMode'] === 'bridge' || source['mcpMode'] === 'native') {
    result.mcpMode = source['mcpMode'];
  }
  return result;
}

/**
 * Daxe MCP 工具 → 所需 scope。复用 E02 的能力/动作 scope 命名，
 * 不另造一套权限；Gateway 桥只按这里的表过滤工具，真正的资源鉴权仍在 MCP 服务端。
 */
export const OPENCLAW_GATEWAY_TOOL_SCOPES: Readonly<Record<string, readonly string[]>> = {
  get_workspace_info: ['read'],
  search_issues: ['read', 'issue:read'],
  get_issue: ['read', 'issue:read'],
  get_dispatch_plan: ['read', 'issue:read'],
  search_team_memory: ['read'],
  list_teams: ['read'],
  create_issue: ['write', 'issue:create'],
  update_issue: ['write', 'issue:update'],
  set_issue_state: ['write', 'issue:update'],
  set_issue_labels: ['write', 'issue:update'],
  archive_issue: ['write', 'issue:archive'],
  restore_issue: ['write', 'issue:archive'],
  approve_issue: ['write', 'issue:approve'],
  claim_issue: ['write', 'issue:claim'],
  renew_issue_lease: ['write', 'issue:claim'],
  release_issue_lease: ['write', 'issue:claim'],
  report_issue_result: ['write', 'issue:claim'],
  save_team_memory: ['write'],
};

/** 未知工具/未知 scope 一律不放行（fail-closed）。 */
export function filterOpenClawGatewayTools(
  tools: readonly string[],
  scopes: readonly string[],
): string[] {
  const granted = new Set(scopes.filter((scope) => typeof scope === 'string'));
  return tools.filter((tool) =>
    (OPENCLAW_GATEWAY_TOOL_SCOPES[tool] ?? []).some((scope) => granted.has(scope)),
  );
}
