/**
 * TAN-11172（M02）：原生客户端运行时工具可见性的平台能力矩阵。
 *
 * 这里只记录“当前接入能可靠做到什么”，不把配置存在、包可 import 或服务端
 * tools/list 成功当作客户端已加载工具。没有可复现的运行时查询入口时，
 * 明确标成 `config_only` / `unsupported`，由健康判定输出“尚未验证”。
 */

export const MCP_PLATFORM_IDS = [
  'dsh',
  'codex',
  'claude',
  'antigravity',
  'gemini',
  'grok',
  'trae',
  'workbuddy',
] as const;
export type McpPlatformId = (typeof MCP_PLATFORM_IDS)[number];

/** 客户端工具清单的来源；`client_report` 才可能证明原生客户端真的看到了工具。 */
export type McpRuntimeToolQuery = 'client_report' | 'config_only' | 'unsupported';

/** 安全重载方式：运行中的客户端一律不因巡检被重启。 */
export type McpSafeReload = 'restart_profile' | 'new_session' | 'reload_client' | 'unsupported';

export interface McpPlatformCapability {
  platform: McpPlatformId;
  label: string;
  runtimeToolQuery: McpRuntimeToolQuery;
  runtimeToolQueryNote: string;
  /** 是否在新会话/新任务启动时按需注入 MCP，不依赖常驻进程。 */
  onDemandInjection: boolean;
  onDemandInjectionNote: string;
  safeReload: McpSafeReload;
  safeReloadNote: string;
  /** 该平台被发现工具时允许的前缀；用于识别 `mcp__daxe__*` 或平台等价命名。 */
  toolPrefixes: readonly string[];
  /** 关键工具（不带前缀）；按 Agent 实际授权范围核对。 */
  keyTools: readonly string[];
  /** 没有客户端回报时，健康判定应给出的证据等级。 */
  verification: 'client_report_required' | 'config_only' | 'unsupported';
  unverifiedReason: string;
}

export const DEFAULT_MCP_KEY_TOOLS = [
  'get_workspace_info',
  'search_issues',
  'list_agents',
] as const;

const PLATFORM_ALIASES: Record<string, McpPlatformId> = {
  dsh: 'dsh',
  'deepseek-harness': 'dsh',
  deepseek_harness: 'dsh',
  codex: 'codex',
  'codex-cli': 'codex',
  claude: 'claude',
  'claude-code': 'claude',
  claude_code: 'claude',
  antigravity: 'antigravity',
  agy: 'antigravity',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  grok: 'grok',
  'grok-build': 'grok',
  'xai-grok': 'grok',
  trae: 'trae',
  'trae-cli': 'trae',
  traecli: 'trae',
  traecode: 'trae',
  'traex': 'trae',
  workbuddy: 'workbuddy',
  'work-buddy': 'workbuddy',
};

export function canonicalMcpPlatform(value: string | null | undefined): McpPlatformId | null {
  if (!value) return null;
  return PLATFORM_ALIASES[value.trim().toLowerCase()] ?? null;
}

const PLATFORMS: Record<McpPlatformId, McpPlatformCapability> = {
  dsh: {
    platform: 'dsh',
    label: 'DSH',
    runtimeToolQuery: 'client_report',
    runtimeToolQueryNote:
      'DSH 由 dsh-mcp-client 在会话里注册 mcp__daxe__*；Daxe 不能在不启动模型回合的情况下读取会话工具表，只能接收客户端回报或会话内 tools/list 结果。',
    onDemandInjection: true,
    onDemandInjectionNote: '随 profile 的 cordis patch 在启动会话时注入，不需要模型回合参与。',
    safeReload: 'restart_profile',
    safeReloadNote: '修改 cordis.patch.yml 后需重启 profile；运行中的会话不能安全热重载。',
    toolPrefixes: ['mcp__daxe__'],
    keyTools: DEFAULT_MCP_KEY_TOOLS,
    verification: 'client_report_required',
    unverifiedReason: '尚无 DSH 会话回报原生工具清单；配置与握手不能代替客户端工具可见性。',
  },
  codex: {
    platform: 'codex',
    label: 'Codex',
    runtimeToolQuery: 'client_report',
    runtimeToolQueryNote:
      '当前接入未提供可靠的 Codex 运行时 MCP 工具枚举命令；只能接受会话内 tools/list 或客户端回报。',
    onDemandInjection: true,
    onDemandInjectionNote: '启动 Codex 会话时按任务注入 MCP 配置与令牌。',
    safeReload: 'new_session',
    safeReloadNote: '不重启正在执行的 Codex；修改配置后只在新会话生效。',
    toolPrefixes: ['mcp__daxe__'],
    keyTools: DEFAULT_MCP_KEY_TOOLS,
    verification: 'client_report_required',
    unverifiedReason: '尚未收到 Codex 会话的工具清单回报，不能仅凭配置或服务端握手判正常。',
  },
  claude: {
    platform: 'claude',
    label: 'Claude Code',
    runtimeToolQuery: 'client_report',
    runtimeToolQueryNote:
      'Claude Code CLI 没有独立的运行时工具枚举入口；只能接受会话内 tools/list 或客户端回报。',
    onDemandInjection: true,
    onDemandInjectionNote: '通过受管 ~/.claude.json 注入，新会话读取。',
    safeReload: 'reload_client',
    safeReloadNote: '由用户或客户端自行重新加载；巡检不重启运行中的 Claude Code。',
    toolPrefixes: ['mcp__daxe__'],
    keyTools: DEFAULT_MCP_KEY_TOOLS,
    verification: 'client_report_required',
    unverifiedReason: '尚未收到 Claude Code 会话的工具清单回报；授权存在不等于会话已加载工具。',
  },
  antigravity: {
    platform: 'antigravity',
    label: 'Antigravity',
    runtimeToolQuery: 'client_report',
    runtimeToolQueryNote:
      'Antigravity 使用原生 Streamable HTTP；当前接入未实测到可复现的 CLI 运行时工具枚举命令，只能接受会话回报。',
    onDemandInjection: true,
    onDemandInjectionNote: '新建 Antigravity 会话时读取 mcp_config.json，按需连接。',
    safeReload: 'new_session',
    safeReloadNote: '修改 mcp_config.json 后只在新会话生效，不重启运行中的客户端。',
    toolPrefixes: ['mcp__daxe__', 'mcp_daxe_', 'daxe_'],
    keyTools: DEFAULT_MCP_KEY_TOOLS,
    verification: 'client_report_required',
    unverifiedReason: '尚未收到 Antigravity 会话的工具清单回报；原生配置存在不证明工具已加载。',
  },
  gemini: {
    platform: 'gemini',
    label: 'Gemini',
    runtimeToolQuery: 'config_only',
    runtimeToolQueryNote:
      'settings.json 只能证明 MCP 配置存在；当前接入没有 Gemini CLI 运行时工具枚举入口。',
    onDemandInjection: true,
    onDemandInjectionNote: '启动新 Gemini 会话时读取 settings.json。',
    safeReload: 'new_session',
    safeReloadNote: '只在新会话生效，不重启运行中的 Gemini。',
    toolPrefixes: ['mcp__daxe__', 'mcp_daxe_', 'daxe_'],
    keyTools: DEFAULT_MCP_KEY_TOOLS,
    verification: 'config_only',
    unverifiedReason: '只有配置证据，尚无 Gemini 会话回报工具清单；保持尚未验证。',
  },
  grok: {
    platform: 'grok',
    label: 'Grok',
    runtimeToolQuery: 'client_report',
    runtimeToolQueryNote:
      'Grok 通过 ACP session/new 的 mcpServers 或 ~/.grok/config.toml 加载 MCP；当前没有独立的运行时工具枚举命令，只能接受会话回报。',
    onDemandInjection: true,
    onDemandInjectionNote:
      '新建/续接 Grok ACP 会话时通过 mcpServers 注入本轮 Daxe MCP；本机配置由受管 config.toml 与 AGENTS.md 规则补齐。',
    safeReload: 'new_session',
    safeReloadNote: '修改受管配置后只在新会话或下一次续接生效，不重启运行中的 Grok。',
    toolPrefixes: ['mcp__daxe__', 'daxe_memory__', 'daxe__', 'mcp_daxe_', 'daxe_'],
    keyTools: DEFAULT_MCP_KEY_TOOLS,
    verification: 'client_report_required',
    unverifiedReason: '尚未收到 Grok 会话的工具清单回报；配置存在或服务端握手成功不能证明客户端已加载工具。',
  },
  trae: {
    platform: 'trae',
    label: 'Trae',
    runtimeToolQuery: 'client_report',
    runtimeToolQueryNote:
      'Trae 通过 ACP session/new/load 的 mcpServers 或项目 .trae/mcp.json 加载 MCP；当前没有独立的运行时工具枚举命令，只能接受会话回报。',
    onDemandInjection: true,
    onDemandInjectionNote:
      '新建/续接 Trae ACP 会话时通过 mcpServers 注入本轮 Daxe MCP；本机项目配置由受管 .trae/mcp.json 与 AGENTS.md 规则补齐。',
    safeReload: 'new_session',
    safeReloadNote: '修改受管配置后只在新会话或下一次续接生效，不重启运行中的 Trae。',
    toolPrefixes: ['mcp__daxe__', 'daxe_memory__', 'daxe__', 'mcp_daxe_', 'daxe_'],
    keyTools: DEFAULT_MCP_KEY_TOOLS,
    verification: 'client_report_required',
    unverifiedReason: '尚未收到 Trae 会话的工具清单回报；配置文件存在或服务端握手成功不能证明客户端已加载工具。',
  },
  workbuddy: {
    platform: 'workbuddy',
    label: 'WorkBuddy',
    runtimeToolQuery: 'unsupported',
    runtimeToolQueryNote:
      'WorkBuddy 经 ACP/HTTP 桥接，不是原生 MCP 客户端；Daxe 当前没有它的运行时工具清单入口。',
    onDemandInjection: false,
    onDemandInjectionNote: '没有可验证的原生 MCP 按需注入点。',
    safeReload: 'unsupported',
    safeReloadNote: '不能由 Daxe 安全重载；只能提示用户手动检查客户端。',
    toolPrefixes: ['mcp__daxe__', 'mcp_daxe_', 'daxe_'],
    keyTools: DEFAULT_MCP_KEY_TOOLS,
    verification: 'unsupported',
    unverifiedReason: 'WorkBuddy 没有原生 MCP 工具枚举证据；显示尚未验证，不推断为正常。',
  },
};

export function mcpPlatformCapability(platform: McpPlatformId): McpPlatformCapability {
  return PLATFORMS[platform];
}

export function mcpPlatformForAgent(
  adapterType: string | null | undefined,
): McpPlatformCapability | null {
  const platform = canonicalMcpPlatform(adapterType);
  return platform ? PLATFORMS[platform] : null;
}

export function listMcpPlatformCapabilities(): McpPlatformCapability[] {
  return MCP_PLATFORM_IDS.map((platform) => PLATFORMS[platform]);
}

export interface McpToolClassification {
  /** 去重、去空白后的工具名，最多保留 200 个。 */
  tools: string[];
  /** 能匹配该平台前缀（或裸名）的工具。 */
  recognized: string[];
  /** 既不匹配该平台前缀、也不是已知关键工具的名称。 */
  unrecognized: string[];
  /** 实际命中的前缀；裸名或未知命名时为 null。 */
  prefixMatched: string | null;
  keyToolsFound: string[];
  keyToolsMissing: string[];
  /** false 表示清单里没有一个能确认属于 Daxe 的工具。 */
  belongsToDaxe: boolean;
}

function normalizeToolName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim().slice(0, 200);
  return name || null;
}

/**
 * 识别客户端回报的工具名。接受 `mcp__daxe__claim_issue`、Gemini 风格
 * `mcp_daxe_claim_issue`、以及未加前缀的 `claim_issue`（部分客户端在
 * tools/list 里返回服务端原名）。
 */
export function classifyPlatformTools(
  platform: McpPlatformId,
  names: readonly unknown[],
  keyTools: readonly string[] = PLATFORMS[platform].keyTools,
): McpToolClassification {
  const capability = PLATFORMS[platform];
  const tools: string[] = [];
  for (const raw of names) {
    const name = normalizeToolName(raw);
    if (!name || tools.includes(name)) continue;
    tools.push(name);
    if (tools.length >= 200) break;
  }
  const recognized: string[] = [];
  const unrecognized: string[] = [];
  let prefixMatched: string | null = null;
  for (const name of tools) {
    const prefix = capability.toolPrefixes.find((item) => name.startsWith(item));
    const bare = keyTools.includes(name);
    if (prefix) {
      recognized.push(name);
      prefixMatched ??= prefix;
    } else if (bare) {
      recognized.push(name);
    } else {
      unrecognized.push(name);
    }
  }
  const found: string[] = [];
  const missing: string[] = [];
  for (const key of keyTools) {
    const hit = tools.some(
      (name) =>
        name === key || capability.toolPrefixes.some((prefix) => name === `${prefix}${key}`),
    );
    if (hit) found.push(key);
    else missing.push(key);
  }
  return {
    tools,
    recognized,
    unrecognized,
    prefixMatched,
    keyToolsFound: found,
    keyToolsMissing: missing,
    belongsToDaxe: recognized.length > 0,
  };
}
