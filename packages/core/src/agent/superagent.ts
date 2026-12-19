/**
 * TAN-11038：DeepSeek SuperAgent 平台契约。
 *
 * 事实来源：C:/dsh-superagent/repo（dsh-superagent 0.1.0）、DSH 0.2.2-rc.5 自带文档
 * `docs/user/guide/mcp-memory.md` 与 `@deepseek-ai/dsh-mcp-client/README.md`。
 * 这里只生成真实存在的配置与能力说明；没有验证的能力放进 unsupported。
 */

export const DEFAULT_SUPERAGENT_BASE_URL = 'http://127.0.0.1:3082';
export const SUPERAGENT_MCP_SERVER_NAME = 'daxe';
export const SUPERAGENT_CREDENTIAL_ENV = 'DAEX_AGENT_TOKEN';

export interface SuperAgentRunConfig {
  /** SuperAgent orchestrator 管理 API 根地址；原生实现只监听 loopback。 */
  baseUrl: string;
  /** intake Trigger 的 chatId（Source 线程标识）。 */
  chatId: string;
  /** intake Trigger 的 actorId（谁请求了工作）。 */
  actorId: string;
  /** DSH profile 名；仅用于生成 MCP patch 的提示，执行仍走管理 API。 */
  profile: string;
}

export interface SuperAgentPlatformFact {
  key: string;
  value: string;
  evidence: string;
  verified: boolean;
}

/** 只列有本地实例/官方包文档证据的事实；verified=false 表示尚未在目标部署复验。 */
export const SUPERAGENT_PLATFORM_FACTS: readonly SuperAgentPlatformFact[] = [
  {
    key: 'bundle',
    value: 'dsh-superagent 0.1.0',
    evidence: 'C:/dsh-superagent/repo/package.json（本机实例）',
    verified: true,
  },
  {
    key: 'runtime',
    value: 'dsh 0.2.2-rc.5',
    evidence: 'dsh --version（DSH_HOME=C:/dsh-superagent/home）',
    verified: true,
  },
  {
    key: 'intake',
    value: 'POST /orchestrator/api/intake 接受 text/chatId/actorId，返回 triggerId 与 thread',
    evidence: '本机实测：2026-12-03 返回 {"ok":true,"result":"stored"}',
    verified: true,
  },
  {
    key: 'result',
    value: 'GET /orchestrator/api/tickets/:id 可读取 stage 与最新 report.summary',
    evidence: 'src/app/http.ts + src/app/views/records.ts（ticketSummary）',
    verified: false,
  },
  {
    key: 'mcp',
    value:
      '@deepseek-ai/dsh-mcp-client 支持 streamable-http + headers，工具名 mcp__<serverName>__<tool>',
    evidence: 'DSH docs/user/guide/mcp-memory.md 与 mcp-client README',
    verified: false,
  },
  {
    key: 'scope',
    value: '管理 API 只绑定 127.0.0.1，并要求 x-orchestrator-request:1 同源头',
    evidence: 'src/app/http.ts:registerHttp / sameOrigin（本机实测无头返回 403）',
    verified: true,
  },
];

/** 明确标出没有真实平台能力或没有验证的部分，前端与文档都必须原样展示。 */
export const SUPERAGENT_UNSUPPORTED: readonly string[] = [
  '暂不支持：SuperAgent 没有公开的结构化输出参数（没有 --output-schema 等价物）',
  '暂不支持：SuperAgent 管理 API 没有断点续跑/会话恢复入口，adapter.resume 固定报错',
  '暂不支持：远端 HTTPS 管理 API（原生只绑定 loopback，且强制同源头校验）',
  '暂不支持：把 Daxe 事项直接改 assignee 或建 run 的 MCP 工具；跨平台派单由 Daxe 调度器执行',
  '暂不支持：无凭据的 REST 桥接读写（只有已验证的 DSH 原生 MCP 客户端 patch 方案）',
  '未验证：本机实例 setup 未完成时 trigger 只入队、不产生 ticket 与回传结果',
  '未验证：真实模型 turn 的文本产出（本机实例 GitHub 仓库未设置、runtime paused）',
];

const FLAG_MAP: Record<string, keyof SuperAgentRunConfig> = {
  '--base-url': 'baseUrl',
  '--chat-id': 'chatId',
  '--actor-id': 'actorId',
  '--profile': 'profile',
};

/** 解析注册表 args；未知参数进入 rejected，绝不静默下发。 */
export function parseSuperAgentArgs(args: readonly string[]): {
  options: SuperAgentRunConfig;
  rejected: string[];
} {
  const options: SuperAgentRunConfig = {
    baseUrl: DEFAULT_SUPERAGENT_BASE_URL,
    chatId: 'daxe-worker',
    actorId: 'daxe',
    profile: 'superagent',
  };
  const rejected: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    const key = FLAG_MAP[flag];
    if (!key) {
      rejected.push(flag);
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith('--')) {
      rejected.push(flag);
      continue;
    }
    options[key] = value;
    index += 1;
  }
  return { options, rejected };
}

export function buildSuperAgentArgs(input: Partial<SuperAgentRunConfig>): string[] {
  const args: string[] = [];
  for (const [flag, key] of Object.entries(FLAG_MAP)) {
    const value = input[key];
    if (value !== undefined && value.trim()) args.push(flag, value.trim());
  }
  return args;
}

/** 管理 API 仅 loopback；拒绝把任意地址当成 SuperAgent 实例，避免服务端 SSRF。 */
export function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:') return false;
    return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

export interface SuperAgentMcpPatchInput {
  /** Daxe MCP Streamable HTTP 地址（例如 http://127.0.0.1:5181/api/agent-worker/mcp）。 */
  url: string;
  /** 持有 Agent Worker 密钥的环境变量名；值由部署者注入，不写进 patch。 */
  credentialEnv?: string;
  serverName?: string;
}

/**
 * 生成 DSH 原生 MCP patch（cordis overlay）。直接复用官方 dsh-mcp-client，
 * 不假设 SuperAgent 有原生 MCP 设置界面；工具名形如 mcp__daxe__claim_issue。
 */
export function buildSuperAgentMcpPatch(input: SuperAgentMcpPatchInput): string {
  const { url } = input;
  const credentialEnv = input.credentialEnv ?? SUPERAGENT_CREDENTIAL_ENV;
  const serverName = input.serverName ?? SUPERAGENT_MCP_SERVER_NAME;
  if (!isLoopbackUrl(url)) throw new Error('Daxe MCP 地址必须是本机 http://127.0.0.1 地址');
  if (!/^[A-Z][A-Z0-9_]*$/.test(credentialEnv)) throw new Error('凭据环境变量名不合法');
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(serverName)) throw new Error('MCP serverName 不合法');
  const header = `\`Bearer \${process.env.${credentialEnv}}\``;
  return (
    [
      '- insert:',
      '    - id: mcp-daxe-superagent',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      `        serverName: ${serverName}`,
      '        transport: streamable-http',
      `        url: ${url}`,
      '        headers:',
      `          Authorization: !!js '${header}'`,
      '        reconnect:',
      '          enabled: true',
      '          maxAttempts: 10',
    ].join('\n') + '\n'
  );
}
