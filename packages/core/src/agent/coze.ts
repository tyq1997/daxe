/**
 * TAN-11033：扣子（Coze）平台事实与「添加 Agent」可选配置契约。
 *
 * 这里只登记**可核对的事实**（官方文档 + 本机可复现的接口行为），
 * 没有的事实不写；平台不提供的能力统一进 `COZE_UNSUPPORTED`，
 * 由服务端档案接口原样下发给前端，避免用文案冒充能力。
 *
 * 文档基线：docs.coze.cn / www.coze.cn/open/docs（2026-12 核对）。
 */

export const COZE_DEFAULT_API_BASE = 'https://api.coze.cn';

/** 执行方式：流式 SSE，或非流式 + 轮询（文档称为「非流式响应」）。 */
export const COZE_MODES = ['stream', 'async'] as const;
export type CozeMode = (typeof COZE_MODES)[number];

export type CozeFactArea = 'auth' | 'tool' | 'async' | 'mcp' | 'callback';

export interface CozePlatformFact {
  id: string;
  area: CozeFactArea;
  /** 可直接展示给用户的事实陈述（不含营销措辞）。 */
  statement: string;
  /** 官方文档地址或本机验证方式。 */
  source: string;
  /** 涉及的接口版本，便于随平台升级复核。 */
  apiVersion: string;
}

/**
 * 平台事实表。
 *
 * `verified` 说明证据来源：
 * - `doc`：官方文档明确写出；
 * - `live`：本机对该端点发过真实请求并记录了响应（见 docs/agent-integration/coze-platform.md）。
 */
export interface CozePlatformFactWithEvidence extends CozePlatformFact {
  verified: 'doc' | 'live';
}

export const COZE_PLATFORM_FACTS: readonly CozePlatformFactWithEvidence[] = [
  {
    id: 'chat-v3-async',
    area: 'async',
    apiVersion: 'v3',
    statement:
      '发起对话 POST /v3/chat 支持 stream=false：立即返回 chat_id / conversation_id / status；终态需轮询 GET /v3/chat/retrieve，再用 GET /v3/chat/message/list 取完整回复。非流式必须 auto_save_history=true。',
    source: 'https://www.coze.cn/open/docs/developer_guides/chat_v3',
    verified: 'doc',
  },
  {
    id: 'chat-v3-status',
    area: 'async',
    apiVersion: 'v3',
    statement:
      '对话状态枚举 created / in_progress / completed / failed / requires_action / canceled；轮询建议间隔 ≥1 秒。',
    source: 'https://www.coze.cn/open/docs/developer_guides/retrieve_chat',
    verified: 'doc',
  },
  {
    id: 'chat-v3-tool-outputs',
    area: 'tool',
    apiVersion: 'v3',
    statement:
      '端插件被触发时对话停在 requires_action（流式事件 conversation.chat.requires_action），调用方执行工具后 POST /v3/chat/submit_tool_outputs（tool_call_id + output）继续对话；该接口要求发起对话时 auto_save_history=true。',
    source: 'https://www.coze.cn/open/docs/developer_guides/chat_submit_tool_outputs',
    verified: 'doc',
  },
  {
    id: 'chat-v3-tool-messages',
    area: 'tool',
    apiVersion: 'v3',
    statement:
      'function_call / tool_output / tool_response 三类消息随对话返回，可还原插件调用与结果；流式下同样以 conversation.message.completed 下发。',
    source: 'https://www.coze.cn/open/docs/developer_guides/list_chat_messages',
    verified: 'doc',
  },
  {
    id: 'workflow-async',
    area: 'async',
    apiVersion: 'v1',
    statement:
      '工作流 POST /v1/workflow/run 支持 is_async=true，返回 execute_id，再用「查询工作流异步执行结果」取结果；异步运行仅限扣子个人付费版/企业版，否则返回 6003。',
    source: 'https://www.coze.cn/open/docs/developer_guides/workflow_run',
    verified: 'doc',
  },
  {
    id: 'mcp-plugin',
    area: 'mcp',
    apiVersion: 'console',
    statement:
      '扣子内置 MCP 客户端：在控制台「资源库 → 插件 → 类型=MCP」用 MCP URL/JSON 创建插件并发布后，智能体或工作流即可调用该 MCP 工具；OpenAPI 没有创建或绑定 MCP 插件的接口，只能人工在控制台导入。',
    source: 'https://www.coze.cn/open/docs/guides/create_a_plugin_based_on_mcp',
    verified: 'doc',
  },
  {
    id: 'bot-info',
    area: 'auth',
    apiVersion: 'v1',
    statement:
      'GET /v1/bot/get_online_info?bot_id= 返回已发布 Bot 的配置，含 plugin_info_list 与 workflow_info_list，可用于验证「工具是否真的绑到 Bot 上」；该接口官方标注即将下线（替代为查看智能体配置）。',
    source: 'https://docs.coze.cn/developer_guides/get_metadata',
    verified: 'doc',
  },
  {
    id: 'auth-bearer',
    area: 'auth',
    apiVersion: 'v1/v3',
    statement:
      '鉴权为 Authorization: Bearer <访问令牌（pat_…）>；令牌无效时 HTTP 状态仍可能为 200，需读取响应体 code（如 4101 token incorrect）判定失败。',
    source: '本机 2026-12-03 对 POST /v3/chat 的空请求探测：HTTP 200 + {"code":4101}',
    verified: 'live',
  },
  {
    id: 'no-chat-callback',
    area: 'callback',
    apiVersion: 'v3',
    statement:
      '对话 OpenAPI 未提供结果回调/订阅入口，异步结果只能轮询 retrieve + message list，或让扣子侧工作流主动调用外部 HTTP 接口。',
    source: 'https://www.coze.cn/open/docs/developer_guides/chat_v3',
    verified: 'doc',
  },
] as const;

/** 平台确实没有的能力：前端原样展示，禁止用「已支持」话术覆盖。 */
export const COZE_UNSUPPORTED: readonly string[] = [
  '本机文件系统 / 命令执行：Bot 运行在扣子侧，不能读写或执行 daxe 所在机器的文件',
  '通过 OpenAPI 创建/绑定 MCP 插件：只能在扣子控制台导入 MCP URL/JSON，daxe 只产出连接配置',
  '对话结果回调/Webhook：只能轮询 /v3/chat/retrieve 与 /v3/chat/message/list',
  '由 daxe 自动执行端插件并回传结果：当前只上报 requires_action 的工具调用，不代执行任意工具',
  '工作流异步执行（is_async=true）需扣子付费版，免费版会返回 6003',
] as const;

/** 「添加 Agent」时可选的三项团队能力开关（只记录意图，实际状态由服务端实测）。 */
export interface CozeEnableOptions {
  /** 通过 Worker MCP / HTTP 让扣子调用 daxe 工具（claim/report/memory）。 */
  mcp: boolean;
  /** 同一团队 Honcho 记忆读写（走 daxe MCP 工具）。 */
  honcho: boolean;
  /** 作为调度 Agent 接收周期同步派单。 */
  scheduler: boolean;
}

export interface CozeAdapterConfig {
  botId: string;
  apiBase: string;
  mode: CozeMode;
  pollIntervalMs: number;
  userId: string;
  enable: CozeEnableOptions;
}

export const COZE_ADAPTER_CONFIG_DEFAULTS: CozeAdapterConfig = {
  botId: '',
  apiBase: COZE_DEFAULT_API_BASE,
  // 默认走非流式 + 轮询：远程部署下 SSE 长连接更容易被中间层掐断。
  mode: 'async',
  pollIntervalMs: 1_000,
  userId: 'daxe',
  enable: { mcp: true, honcho: true, scheduler: false },
};

export const COZE_POLL_INTERVAL_MIN = 500;
export const COZE_POLL_INTERVAL_MAX = 5_000;

export interface CozeConfigIssue {
  field: string;
  message: string;
}

export interface CozeConfigParseResult {
  config: CozeAdapterConfig;
  issues: CozeConfigIssue[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * 归一化并校验扣子配置（纯函数，服务端 zod、适配器构造与前端预览共用）。
 *
 * 只做「能否安全使用」的判断，不补业务默认值以外的东西：
 * - botId 必填；
 * - apiBase 必须是 http(s) 且不带尾部斜杠；
 * - mode 仅 stream / async；
 * - pollIntervalMs 落在 500–5000。
 */
export function parseCozeAdapterConfig(raw: unknown): CozeConfigParseResult {
  const input = asRecord(raw);
  const issues: CozeConfigIssue[] = [];

  const botId = typeof input['botId'] === 'string' ? input['botId'].trim() : '';
  if (!botId) issues.push({ field: 'adapterConfig.botId', message: '请填写扣子 Bot ID' });
  else if (botId.length > 128)
    issues.push({ field: 'adapterConfig.botId', message: 'Bot ID 过长（≤128）' });

  const rawBase = typeof input['apiBase'] === 'string' ? input['apiBase'].trim() : '';
  let apiBase = rawBase || COZE_ADAPTER_CONFIG_DEFAULTS.apiBase;
  if (!/^https?:\/\/[^\s]+$/i.test(apiBase)) {
    issues.push({
      field: 'adapterConfig.apiBase',
      message: 'API 地址需以 http:// 或 https:// 开头',
    });
    apiBase = COZE_ADAPTER_CONFIG_DEFAULTS.apiBase;
  }
  apiBase = apiBase.replace(/\/+$/, '');

  const mode = (COZE_MODES as readonly string[]).includes(String(input['mode']))
    ? (input['mode'] as CozeMode)
    : COZE_ADAPTER_CONFIG_DEFAULTS.mode;
  if (input['mode'] !== undefined && mode !== input['mode']) {
    issues.push({ field: 'adapterConfig.mode', message: '执行方式只能是 stream 或 async' });
  }

  const rawInterval = input['pollIntervalMs'];
  let pollIntervalMs = COZE_ADAPTER_CONFIG_DEFAULTS.pollIntervalMs;
  if (rawInterval !== undefined) {
    const valid =
      typeof rawInterval === 'number' &&
      Number.isInteger(rawInterval) &&
      rawInterval >= COZE_POLL_INTERVAL_MIN &&
      rawInterval <= COZE_POLL_INTERVAL_MAX;
    if (valid) pollIntervalMs = rawInterval as number;
    else {
      issues.push({
        field: 'adapterConfig.pollIntervalMs',
        message: `轮询间隔需为 ${COZE_POLL_INTERVAL_MIN}–${COZE_POLL_INTERVAL_MAX} 的整数毫秒`,
      });
    }
  }

  const rawUser = typeof input['userId'] === 'string' ? input['userId'].trim() : '';
  let userId = rawUser || COZE_ADAPTER_CONFIG_DEFAULTS.userId;
  if (rawUser.length > 128) {
    issues.push({ field: 'adapterConfig.userId', message: 'userId 过长（≤128）' });
    userId = COZE_ADAPTER_CONFIG_DEFAULTS.userId;
  }

  const enableInput = asRecord(input['enable']);
  const enable: CozeEnableOptions = {
    mcp: asBoolean(enableInput['mcp'], COZE_ADAPTER_CONFIG_DEFAULTS.enable.mcp),
    honcho: asBoolean(enableInput['honcho'], COZE_ADAPTER_CONFIG_DEFAULTS.enable.honcho),
    scheduler: asBoolean(enableInput['scheduler'], COZE_ADAPTER_CONFIG_DEFAULTS.enable.scheduler),
  };

  return {
    config: {
      botId,
      apiBase,
      mode,
      pollIntervalMs,
      userId,
      enable,
    },
    issues,
  };
}

/** 是否声明了需要团队绑定的能力。 */
export function cozeNeedsTeam(enable: CozeEnableOptions): boolean {
  return enable.mcp || enable.honcho || enable.scheduler;
}

/**
 * 扣子控制台「MCP 插件」可用的 MCP JSON。
 *
 * 说明：扣子按 MCP 客户端使用该配置（控制台导入），凭据只写环境变量名占位，
 * 不把 Worker 密钥明文塞进配置文本。
 */
export function buildCozeMcpJson(input: {
  url: string;
  tokenEnvVar?: string;
}): Record<string, unknown> {
  const tokenEnvVar = input.tokenEnvVar ?? 'DAEX_AGENT_TOKEN';
  return {
    mcpServers: {
      daxe: {
        url: input.url,
        headers: { Authorization: `Bearer \${${tokenEnvVar}}` },
      },
    },
  };
}

/** daxe 给扣子工作流/插件用的 HTTP 兼容桥（REST，与 Worker MCP 同一套语义）。 */
export const COZE_REST_BRIDGE = {
  claim: '/api/agent-worker/claim',
  heartbeat: '/api/agent-worker/heartbeat',
  report: '/api/agent-worker/report',
  memorySearch: '/api/agent-worker/memory/search',
  memoryRemember: '/api/agent-worker/memory/remember',
} as const;

/** 对话请求体：流式/非流式共用，非流式强制 auto_save_history=true（回调工具结果的硬要求）。 */
export function buildCozeChatBody(input: {
  botId: string;
  userId: string;
  prompt: string;
  mode: CozeMode;
}): Record<string, unknown> {
  return {
    bot_id: input.botId,
    user_id: input.userId,
    stream: input.mode === 'stream',
    auto_save_history: true,
    additional_messages: [{ role: 'user', content: input.prompt, content_type: 'text' }],
  };
}
