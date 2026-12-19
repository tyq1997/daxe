/**
 * TAN-11034：豆包（Doubao）平台档案。
 *
 * 豆包有两条互不相通的接入面，不能混为一谈：
 *
 * 1. 消费端：豆包桌面客户端的「技能·连接器 → 新建自定义连接器」，表单字段为
 *    服务器名称 / 传输类型（HTTP）/ 服务器 URL / 自定义 Headers。它没有本机 CLI，
 *    也没有公开的「领取任务 / 回传结果」API，Daxe 无法主动唤醒，只能等它来调用 MCP。
 * 2. 可编程端：火山方舟（Ark）官方文档支持把 Remote MCP 挂到 Managed Agent
 *    （`POST /api/v3/agents` 的 `mcp_servers`），或用 Responses API 在单次请求里带
 *    `tools: [{ type: 'mcp' }]`（需要 `ark-beta-mcp: true`）。MCP 工具在云端执行，
 *    因此只能访问公网可达的 Streamable HTTP 地址。
 *
 * 本文件只登记可核对的事实和可直接粘贴的配置：豆包没有本机适配器，
 * 所以任何「已连接 / 已验证」都必须来自真实实例，不能由这里推断。
 */

export const DOUBAO_ARK_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';

/** 官方文档示例中的模型 ID，不是完整列表；实际可用模型取决于账号权限。 */
export const DOUBAO_DOC_MODEL_IDS = [
  'doubao-seed-2-1-pro-260915',
  'doubao-seed-2-1-pro-260628',
] as const;

/** 方舟 Managed Agent 的内置工具集版本（文档示例）。 */
export const DOUBAO_ARK_AGENT_TOOLSET = 'agent_toolset_20260916';

/** 豆包连接器的自定义 Header 只能填明文，这里给占位符，绝不写真实密钥。 */
export const DOUBAO_CONNECTOR_TOKEN_PLACEHOLDER = '<粘贴一次性签发的 Daxe 密钥>';

export type DoubaoEvidenceLevel = 'official-doc' | 'probed' | 'third-party' | 'unverified';

export interface DoubaoPlatformFact {
  key: string;
  area: 'consumer' | 'ark';
  claim: string;
  evidence: DoubaoEvidenceLevel;
  /** 核对来源：官方文档地址、探测命令或第三方实操记录。 */
  source: string;
  verifiedAt: string;
}

/** 核对时间：2026-12-03（Asia/Shanghai）。 */
const CHECKED_AT = '2026-12-03';

export const DOUBAO_PLATFORM_FACTS: readonly DoubaoPlatformFact[] = [
  {
    key: 'consumer-connector-form',
    area: 'consumer',
    claim:
      '桌面客户端提供「技能·连接器 → 新建自定义连接器」，字段为服务器名称、传输类型（HTTP）、服务器 URL、自定义 Headers；页面提示自定义连接器仅在本机可用。',
    evidence: 'third-party',
    source: '第三方实操记录（含客户端截图，2026-08）',
    verifiedAt: CHECKED_AT,
  },
  {
    key: 'consumer-scheduled-task',
    area: 'consumer',
    claim: '桌面客户端侧栏提供「定时任务」入口，可在客户端内按周期触发会话。',
    evidence: 'third-party',
    source: '第三方实操记录（含客户端截图，2026-08）',
    verifiedAt: CHECKED_AT,
  },
  {
    key: 'consumer-no-worker-api',
    area: 'consumer',
    claim:
      '豆包开放平台面向「插件 / 应用」上架（需提审，参考周期 4~6 周）；本次核对未发现面向外部 Agent 的任务领取或执行结果回调接口。',
    evidence: 'official-doc',
    source: 'https://open.doubao.com/document/plugin-docs-center/plugin-capabilities/app-plugins',
    verifiedAt: CHECKED_AT,
  },
  {
    key: 'ark-agent-mcp',
    area: 'ark',
    claim:
      '创建 Managed Agent 时用 mcp_servers: [{ type: "url", name, url }] 声明 MCP Server，并用 tools: [{ type: "mcp_toolset", mcp_server_name }] 启用其工具；只声明 Server 不会启用工具。',
    evidence: 'official-doc',
    source: 'https://docs.volcengine.com/docs/ark/mcp',
    verifiedAt: CHECKED_AT,
  },
  {
    key: 'ark-vaults-auth',
    area: 'ark',
    claim:
      'MCP 凭据不在 Agent 定义里传，而是在创建 Session 时用 vault_ids 引用 Vaults（支持 mcp_oauth / static_bearer），避免把终端用户 token 写进 Agent。',
    evidence: 'official-doc',
    source: 'https://docs.volcengine.com/docs/ark/mcp',
    verifiedAt: CHECKED_AT,
  },
  {
    key: 'ark-responses-mcp',
    area: 'ark',
    claim:
      'Responses API 可在单次请求里带 tools: [{ type: "mcp", server_label, server_url, require_approval, headers, allowed_tools }]；测试期需附加请求头 ark-beta-mcp: true。',
    evidence: 'official-doc',
    source: 'https://www.volcengine.com/docs/82379/1827534',
    verifiedAt: CHECKED_AT,
  },
  {
    key: 'ark-remote-mcp-limits',
    area: 'ark',
    claim:
      '云部署 / Remote MCP 只支持 Streamable HTTP，且工具在云端执行，不支持本地 MCP；默认账号限流 1000 RPM。',
    evidence: 'official-doc',
    source: 'https://www.volcengine.com/docs/82379/1827534',
    verifiedAt: CHECKED_AT,
  },
  {
    key: 'ark-endpoints-probed',
    area: 'ark',
    claim:
      '未带凭据请求 /api/v3/chat/completions 与 /api/v3/agents 均返回 HTTP 401 AuthenticationError，说明端点存在且强制鉴权。',
    evidence: 'probed',
    source: 'curl -X POST https://ark.cn-beijing.volces.com/api/v3/{chat/completions,agents}',
    verifiedAt: CHECKED_AT,
  },
];

/** 明确「暂不支持」的能力；前端与文档必须原样展示，不许改写成已支持。 */
export const DOUBAO_UNSUPPORTED: readonly string[] = [
  '本机 CLI / 可执行适配器：豆包没有 CLI，Daxe 不代跑豆包，也没有 doubao 适配器实现',
  'Daxe 主动唤醒豆包消费端：外部 Agent 只能自己来 claim，Daxe 不会推送',
  '云端方舟访问 127.0.0.1 / 内网 MCP：云侧只接受公网可达的 Streamable HTTP 地址',
  '读取豆包「定时任务」的执行结果：没有公开 API，无法回写运行状态',
  '消费端凭据托管与自动轮换：自定义 Header 由豆包侧保存明文，轮换后必须手动重填',
  '把豆包当作 Daxe 本机执行者：dispatcher 只登记 external run，等豆包认领',
  '方舟模型权限与额度核验：本机没有 ARK 凭据，只能确认端点与鉴权行为',
];

export interface DoubaoConnectorForm {
  /** 客户端表单逐字段填法，字段名与客户端界面一致。 */
  fields: { label: string; value: string }[];
  url: string;
  headers: Record<string, string>;
  /** 自定义连接器只在定义它的电脑上可用。 */
  localOnly: boolean;
  notes: string[];
}

/** 生成豆包桌面「自定义连接器」的填法；token 只给占位符。 */
export function buildDoubaoConnectorForm(input: {
  endpoint: string;
  tokenPlaceholder?: string;
}): DoubaoConnectorForm {
  const placeholder = input.tokenPlaceholder ?? DOUBAO_CONNECTOR_TOKEN_PLACEHOLDER;
  const authorization = `Bearer ${placeholder}`;
  return {
    fields: [
      { label: '服务器名称', value: 'daxe' },
      { label: '传输类型', value: 'HTTP' },
      { label: '服务器 URL', value: input.endpoint },
      { label: '自定义 Headers', value: `Authorization = ${authorization}` },
    ],
    url: input.endpoint,
    headers: { Authorization: authorization },
    localOnly: true,
    notes: [
      '自定义连接器仅在当前电脑生效；换机器要重新添加。',
      '保存后先刷新工具列表，看到 daxe 的工具名再发指令。',
      '豆包侧保存的是 Header 明文；Daxe 轮换密钥后必须回来重填。',
    ],
  };
}

export interface DoubaoArkAgentInput {
  name: string;
  model: string;
  mcpUrl: string;
  serverName?: string;
  /** 只开白名单工具时传入；不传则开启该 Server 的全部工具并始终询问。 */
  toolNames?: string[];
}

/**
 * 方舟 Managed Agent 创建请求体（`POST /api/v3/agents`）。
 * 形状取自官方文档示例：mcp_servers 用 type=url 声明，tools 用 mcp_toolset 启用。
 */
export function buildDoubaoArkAgentBody(input: DoubaoArkAgentInput): Record<string, unknown> {
  const serverName = input.serverName ?? 'daxe';
  const toolset: Record<string, unknown> = input.toolNames?.length
    ? {
        type: 'mcp_toolset',
        mcp_server_name: serverName,
        default_config: { enabled: false, permission_policy: { type: 'always_ask' } },
        configs: input.toolNames.map((name) => ({ name, enabled: true })),
      }
    : {
        type: 'mcp_toolset',
        mcp_server_name: serverName,
        default_config: { enabled: true, permission_policy: { type: 'always_ask' } },
      };
  return {
    name: input.name,
    model: { id: input.model },
    mcp_servers: [{ type: 'url', name: serverName, url: input.mcpUrl }],
    tools: [{ type: DOUBAO_ARK_AGENT_TOOLSET }, toolset],
  };
}

export interface DoubaoArkResponsesInput {
  model: string;
  mcpUrl: string;
  prompt: string;
  serverLabel?: string;
  requireApproval?: 'never' | 'always';
  toolNames?: string[];
}

export interface DoubaoArkResponsesRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  notes: string[];
}

/**
 * 方舟 Responses API 单次请求（`POST /api/v3/responses`）。
 * 注意：工具在云端执行，URL 必须是公网可达的 Streamable HTTP。
 */
export function buildDoubaoArkResponsesRequest(
  input: DoubaoArkResponsesInput,
): DoubaoArkResponsesRequest {
  return {
    url: `${DOUBAO_ARK_BASE_URL}/responses`,
    headers: { 'ark-beta-mcp': 'true' },
    body: {
      model: input.model,
      stream: true,
      tools: [
        {
          type: 'mcp',
          server_label: input.serverLabel ?? 'daxe',
          server_url: input.mcpUrl,
          require_approval: input.requireApproval ?? 'never',
          headers: { Authorization: `Bearer ${DOUBAO_CONNECTOR_TOKEN_PLACEHOLDER}` },
          ...(input.toolNames?.length ? { allowed_tools: { tool_names: input.toolNames } } : {}),
        },
      ],
      input: [
        {
          role: 'user',
          content: [{ type: 'input_text', text: input.prompt }],
        },
      ],
    },
    notes: [
      'Authorization 只能填明文；长期使用建议改走 Managed Agent + Vaults。',
      'Responses 的 MCP 工具在云端执行，127.0.0.1 与内网地址不可用。',
    ],
  };
}

export type DoubaoAccessMode = 'desktop-connector' | 'ark-agent';

export const DOUBAO_ACCESS_MODE_LABEL: Record<DoubaoAccessMode, string> = {
  'desktop-connector': '豆包桌面 · 自定义连接器',
  'ark-agent': '火山方舟 · Managed Agent',
};

/** 回环地址只能用桌面连接器；公网 HTTPS 才能给方舟云侧调用。 */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/** 根据 Daxe 对外入口推断可行接入方式；无法判断时返回 null，不猜。 */
export function recommendDoubaoAccessMode(origin: string | null): DoubaoAccessMode | null {
  if (!origin) return null;
  if (isLoopbackOrigin(origin)) return 'desktop-connector';
  try {
    return new URL(origin).protocol === 'https:' ? 'ark-agent' : null;
  } catch {
    return null;
  }
}
