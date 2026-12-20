/**
 * TAN-11031：Codex 平台契约（纯函数，前后端共用一份事实来源）。
 *
 * 事实基线：本机真实 `codex-cli 0.173.0` 的 `codex --help` / `codex exec --help` /
 * `codex mcp --help` / `codex mcp add|list|get` / `codex doctor --json` 实测，
 * 记录见 `docs/agent-integration/codex-platform.md`。
 *
 * 边界：
 * - 只登记「help 明确列出」或「实测跑通」的参数与字段；
 * - 没有证据的能力一律进 `CODEX_UNSUPPORTED`，不在配置生成里编造；
 * - 本文件不读文件系统、不 spawn 进程，因此 Web 端也可直接用。
 */

/** 核对时使用的真实 CLI 版本（`codex --version` → `codex-cli 0.173.0`）。 */
export const CODEX_CLI_VERIFIED_VERSION = '0.173.0';

export type CodexSandbox = 'read-only' | 'workspace-write' | 'danger-full-access';
/** 与 `codex --ask-for-approval` 的取值一致；exec 子命令没有该开关，只能走 `-c approval_policy`。 */
export type CodexApproval = 'untrusted' | 'on-failure' | 'on-request' | 'never';

export const CODEX_SANDBOX_MODES: readonly CodexSandbox[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
];

export const CODEX_APPROVAL_POLICIES: readonly CodexApproval[] = [
  'untrusted',
  'on-failure',
  'on-request',
  'never',
];

/** `codex exec` 的固定前缀；`--json` 表示结构化 JSONL 事件流。 */
export const CODEX_EXEC_BASE_ARGS: readonly string[] = ['exec', '--json', '--skip-git-repo-check'];

/** prompt 从 stdin 读取的占位符；prompt 永不进命令行。 */
export const CODEX_PROMPT_STDIN_ARG = '-';

/**
 * TAN-11057：App Server 是独立子命令，stdio 下走双向 JSON-RPC（每行一条消息）。
 * 不复用 `codex exec`，因此现有 exec 入口保持兼容不变。
 */
export const CODEX_APP_SERVER_BASE_ARGS: readonly string[] = ['app-server'];

export const CODEX_APP_SERVER_METHODS = {
  initialize: 'initialize',
  initialized: 'initialized',
  threadStart: 'thread/start',
  threadResume: 'thread/resume',
  turnStart: 'turn/start',
  turnInterrupt: 'turn/interrupt',
  approvalCommand: 'item/commandExecution/requestApproval',
  approvalFile: 'item/fileChange/requestApproval',
  approvalPermissions: 'item/permissions/requestApproval',
  legacyApprovalCommand: 'execCommandApproval',
  legacyApprovalFile: 'applyPatchApproval',
} as const;

/** app-server 参数：默认 stdio；只在显式指定 listen 时追加开关。 */
export function buildCodexAppServerArgs(options: { listen?: string } = {}): string[] {
  const args = [...CODEX_APP_SERVER_BASE_ARGS];
  if (options.listen) args.push('--listen', options.listen);
  return args;
}

/**
 * 0.174.0 生成的 JSON Schema：`SandboxMode` 与 exec 一样是 kebab-case，
 * `AskForApproval` 只接受 untrusted/on-request/never（文档示例里的 camelCase 不适用于该版本）。
 * exec 的 `on-failure` 在 app-server 无对应枚举，降级为 on-request 并在文档中说明。
 */
export function codexAppServerPolicy(input: {
  sandbox?: CodexSandbox;
  approval?: CodexApproval;
}): { sandbox?: string; approvalPolicy?: string } {
  const approvalPolicy = input.approval
    ? input.approval === 'on-failure'
      ? 'on-request'
      : input.approval
    : undefined;
  return {
    ...(input.sandbox ? { sandbox: input.sandbox } : {}),
    ...(approvalPolicy ? { approvalPolicy } : {}),
  };
}

export interface CodexAppServerRequest {
  method: string;
  id?: number;
  params?: Record<string, unknown>;
}

/** 统一请求构造；JSON-RPC 2.0 的 `jsonrpc` 字段在线上省略（官方文档）。 */
export function codexAppServerRequest(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): CodexAppServerRequest {
  return { method, id, params };
}

export function codexAppServerThreadStartParams(input: {
  cwd: string;
  model?: string;
  sandbox?: CodexSandbox;
  approval?: CodexApproval;
}): Record<string, unknown> {
  return {
    cwd: input.cwd,
    ...(input.model ? { model: input.model } : {}),
    ...codexAppServerPolicy(input),
    serviceName: 'daex',
  };
}

export function codexAppServerTurnStartParams(input: {
  threadId: string;
  prompt: string;
  imagePaths?: readonly string[];
}): Record<string, unknown> {
  return {
    threadId: input.threadId,
    input: [
      { type: 'text', text: input.prompt },
      ...(input.imagePaths ?? []).map((path) => ({ type: 'localImage', path })),
    ],
  };
}

/** 审批回复的 result 载荷（channel 负责补 id）：命令/文件用 decision，权限用 permissions + scope。 */
export function codexAppServerApprovalResult(
  method: string,
  decision: 'accept' | 'reject',
  availableDecisions: readonly string[] = [],
): Record<string, unknown> {
  if (method === CODEX_APP_SERVER_METHODS.approvalPermissions) {
    // PermissionsRequestApprovalResponse 只要求 permissions + scope：拒绝即不授予任何权限。
    return { scope: 'turn', permissions: {} };
  }
  // 官方文档：命令/文件审批决定为 accept / acceptForSession / decline / cancel。
  // 旧客户端发 reject 时按同一语义兼容，但首选 decline。
  const accept = availableDecisions.includes('accept') ? 'accept' : (availableDecisions[0] ?? 'accept');
  const reject = availableDecisions.includes('decline')
    ? 'decline'
    : availableDecisions.includes('reject')
      ? 'reject'
      : 'decline';
  return { decision: decision === 'accept' ? accept : reject };
}

/** adapterConfig.codex.transport='app-server' 时启用 App Server 默认登录 profile。 */
export function isCodexAppServerConfig(config: unknown): boolean {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  const codex = (config as Record<string, unknown>)['codex'];
  if (!codex || typeof codex !== 'object' || Array.isArray(codex)) return false;
  return (codex as Record<string, unknown>)['transport'] === 'app-server';
}

export interface CodexExecOptions {
  cwd?: string;
  model?: string;
  sandbox?: CodexSandbox;
  approval?: CodexApproval;
  /** TAN-11214：原生 `codex exec resume <UUID>`；prompt 仍从 stdin 读取。 */
  resumeSessionId?: string;
  /** `--output-schema`：最终答复的 JSON Schema 文件路径（结构化输出）。 */
  outputSchema?: string;
  /** `-o/--output-last-message`：最后一条消息落盘路径。 */
  lastMessageFile?: string;
  /** 关闭结构化 JSONL（默认开启）。 */
  json?: boolean;
  /** 额外透传参数，放在固定参数之后。 */
  extraArgs?: string[];
}

/**
 * 生成 `codex exec` 参数。
 *
 * 关键差异（实测）：`codex exec` **不接受** `--ask-for-approval`，
 * 传了会直接 `error: unexpected argument '--ask-for-approval' found` 并零工作退出；
 * 审批策略在 exec 下只能通过配置覆盖 `-c approval_policy=<value>` 生效。
 */
export function buildCodexExecArgs(options: CodexExecOptions = {}): string[] {
  const args: string[] = ['exec'];
  if (options.resumeSessionId) args.push('resume');
  if (options.json !== false) args.push('--json');
  args.push('--skip-git-repo-check');
  if (options.cwd) args.push('-C', options.cwd);
  if (options.model) args.push('--model', options.model);
  if (options.sandbox) args.push('--sandbox', options.sandbox);
  if (options.approval) args.push('-c', `approval_policy=${options.approval}`);
  if (options.outputSchema) args.push('--output-schema', options.outputSchema);
  if (options.lastMessageFile) args.push('-o', options.lastMessageFile);
  if (options.extraArgs?.length) args.push(...options.extraArgs);
  if (options.resumeSessionId) args.push(options.resumeSessionId);
  args.push(CODEX_PROMPT_STDIN_ARG);
  return args;
}

export interface ParsedCodexArgs {
  options: CodexExecOptions;
  /** 已识别意图但本版本 exec 不支持的参数（例如 --ask-for-approval）。 */
  rejected: string[];
  /** 完全不认识的参数，原样透传。 */
  unknown: string[];
}

const APPROVAL_FLAGS = ['--ask-for-approval', '-a'];

/**
 * 把注册表里保存的 `args` 解析成 Codex 选项。
 *
 * 用于两处：`/api/agents` 执行时映射为适配器选项；表单编辑态回填。
 * 历史配置里的 `--ask-for-approval <policy>` 会被转成 `-c approval_policy=<policy>`
 * 并记入 `rejected`，不再原样下发（否则真实 CLI 直接拒绝启动）。
 */
export function parseCodexExecArgs(args: readonly string[]): ParsedCodexArgs {
  const options: CodexExecOptions = {};
  const rejected: string[] = [];
  const unknown: string[] = [];

  const take = (index: number): string | undefined => args[index + 1];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === 'exec' || arg === '--json' || arg === '--skip-git-repo-check') continue;
    if (arg === CODEX_PROMPT_STDIN_ARG) continue;
    if (arg === 'resume') {
      const value = take(i);
      if (value && !value.startsWith('-')) {
        options.resumeSessionId = value;
        i += 1;
      }
      continue;
    }
    if (arg === '-C' || arg === '--cd') {
      const value = take(i);
      if (value) options.cwd = value;
      i += 1;
      continue;
    }
    if (arg === '-m' || arg === '--model') {
      const value = take(i);
      if (value) options.model = value;
      i += 1;
      continue;
    }
    if (arg === '-s' || arg === '--sandbox') {
      const value = take(i);
      if (value && (CODEX_SANDBOX_MODES as readonly string[]).includes(value)) {
        options.sandbox = value as CodexSandbox;
      } else if (value) {
        rejected.push(`${arg} ${value}`);
      }
      i += 1;
      continue;
    }
    if (arg === '--output-schema') {
      const value = take(i);
      if (value) options.outputSchema = value;
      i += 1;
      continue;
    }
    if (arg === '-o' || arg === '--output-last-message') {
      const value = take(i);
      if (value) options.lastMessageFile = value;
      i += 1;
      continue;
    }
    if (arg === '-c' || arg === '--config') {
      const value = take(i);
      if (value?.startsWith('approval_policy=')) {
        const policy = value.slice('approval_policy='.length).replace(/^"|"$/g, '');
        if ((CODEX_APPROVAL_POLICIES as readonly string[]).includes(policy)) {
          options.approval = policy as CodexApproval;
        } else {
          rejected.push(`${arg} ${value}`);
        }
      } else if (value) {
        // 其它 -c 覆盖原样保留，交给 CLI 解析。
        options.extraArgs = [...(options.extraArgs ?? []), arg, value];
      }
      i += 1;
      continue;
    }
    if (APPROVAL_FLAGS.includes(arg)) {
      const value = take(i);
      if (value && (CODEX_APPROVAL_POLICIES as readonly string[]).includes(value)) {
        options.approval = value as CodexApproval;
        rejected.push(`${arg} ${value}`);
        i += 1;
      } else if (value && !value.startsWith('-')) {
        // 取值非法：整条丢弃并记录，避免重新生成时把坏参数继续下发。
        rejected.push(`${arg} ${value}`);
        i += 1;
      } else {
        rejected.push(arg);
      }
      continue;
    }
    unknown.push(arg);
  }

  if (unknown.length > 0) options.extraArgs = [...(options.extraArgs ?? []), ...unknown];
  return { options, rejected, unknown };
}

/** Codex 的 MCP 配置位置（桌面 App 与 CLI 共用同一个 CODEX_HOME）。 */
export const CODEX_MCP_CONFIG_PATH = '$CODEX_HOME/config.toml';
export const CODEX_MCP_DEFAULT_CONFIG_PATH = '~/.codex/config.toml';

export const CODEX_GATEWAY_PROVIDER = 'daex-gateway';
export const CODEX_GATEWAY_TOKEN_ENV = 'DAEX_GATEWAY_TOKEN';
export const CODEX_GATEWAY_BEARER_ENV = 'DAEX_GATEWAY_BEARER';

/** Standalone config.toml for an opt-in CODEX_HOME using Daxe's translated Responses route. */
export function buildCodexGatewayToml(input: { baseUrl: string; model?: string }): string {
  return [
    ...(input.model ? [`model = ${tomlString(input.model)}`] : []),
    `model_provider = "${CODEX_GATEWAY_PROVIDER}"`,
    'cli_auth_credentials_store = "file"',
    'web_search = "disabled"',
    '',
    '[features]',
    // Codex 0.172 exposes the built-in collaboration tools as a namespace.
    'multi_agent = false',
    'multi_agent_v2 = false',
    '',
    `[model_providers.${CODEX_GATEWAY_PROVIDER}]`,
    'name = "Daxe Responses Gateway"',
    `base_url = ${tomlString(input.baseUrl)}`,
    `env_key = "${CODEX_GATEWAY_BEARER_ENV}"`,
    `env_http_headers = { "x-daex-token" = "${CODEX_GATEWAY_TOKEN_ENV}" }`,
    'wire_api = "responses"',
    'supports_websockets = false',
    '',
  ].join('\n');
}

export interface CodexMcpServerInput {
  /** `[mcp_servers.<name>]` 的表名，默认 `daxe`。 */
  name?: string;
  url: string;
  /** 读取 Bearer 的环境变量名；`codex mcp add` 只支持这种凭据引用方式。 */
  bearerTokenEnvVar?: string;
}

/**
 * 生成 Codex 原生 MCP 配置片段（TOML）。
 *
 * 实测：`codex mcp add daxe --url <url> --bearer-token-env-var <ENV>` 写出的正是下面两行；
 * Codex 不读 `mcpServers` JSON 结构，通用 JSON 片段对它无效。
 */
export function buildCodexMcpToml(input: CodexMcpServerInput): string {
  const name = input.name ?? 'daxe';
  const lines = [`[mcp_servers.${name}]`, `url = ${tomlString(input.url)}`];
  if (input.bearerTokenEnvVar) {
    lines.push(`bearer_token_env_var = ${tomlString(input.bearerTokenEnvVar)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** 生成 `codex mcp add` 命令（等价于上面手写 TOML，用户二选一）。 */
export function buildCodexMcpAddCommand(input: CodexMcpServerInput): string {
  const name = input.name ?? 'daxe';
  const parts = ['codex', 'mcp', 'add', name, '--url', shellQuote(input.url)];
  if (input.bearerTokenEnvVar) {
    parts.push('--bearer-token-env-var', input.bearerTokenEnvVar);
  }
  return parts.join(' ');
}

function tomlString(value: string): string {
  return JSON.stringify(value).replace(/\u007f/g, '\\u007f');
}

/** 跨平台可读的 shell 引用：含空白或 $ 时用单引号包裹（Windows 也接受）。 */
function shellQuote(value: string): string {
  return /[\s$"'`]/.test(value) ? `'${value.replace(/'/g, `'\\''`)}'` : value;
}

export interface CodexPlatformFact {
  key: string;
  /** 已核对到的结论。 */
  value: string;
  /** 证据来源（命令或文档）。 */
  evidence: string;
  verified: boolean;
}

/** 桌面端 / CLI 的官方 MCP 配置、任务触发与结构化输出核对结果。 */
export const CODEX_PLATFORM_FACTS: readonly CodexPlatformFact[] = [
  {
    key: 'cli.version',
    value: `codex-cli ${CODEX_CLI_VERIFIED_VERSION}`,
    evidence: 'codex --version',
    verified: true,
  },
  {
    key: 'mcp.configFile',
    value: `桌面 App 与 CLI 共用 ${CODEX_MCP_CONFIG_PATH}（默认 ${CODEX_MCP_DEFAULT_CONFIG_PATH}）`,
    evidence: 'codex mcp add 写入 CODEX_HOME/config.toml；mcp get 显示 transport/url/bearer_token_env_var',
    verified: true,
  },
  {
    key: 'mcp.transport',
    value: '支持 streamable HTTP（url + bearer_token_env_var）与 stdio（command/args/env）两种 server',
    evidence: 'codex mcp add --url / -- <COMMAND>，配置实测落盘',
    verified: true,
  },
  {
    key: 'mcp.management',
    value: 'codex mcp list|get|add|remove 可直接管理，无需改 JSON',
    evidence: 'codex mcp --help / list / get',
    verified: true,
  },
  {
    key: 'desktop.app',
    value: '桌面 App 由 `codex app` 启动（未安装则引导安装器）；配置目录同样是 CODEX_HOME',
    evidence: 'codex --help 的 app 子命令',
    verified: true,
  },
  {
    key: 'desktop.mcpUi',
    value: '桌面 App 图形界面的 MCP 管理入口未验证（本机未安装桌面 App）',
    evidence: 'codex app 未安装；只有 CLI 侧证据',
    verified: false,
  },
  {
    key: 'trigger.exec',
    value: 'codex exec 非交互触发；prompt 走 argv 或 stdin（`-` 表示 stdin）',
    evidence: 'codex exec --help 的 PROMPT 说明',
    verified: true,
  },
  {
    key: 'trigger.stdin',
    value: 'prompt 通过 stdin 传入，不进入命令行，避免 shell 注入',
    evidence: 'codex exec - <<< prompt 实测（thread.started 事件）',
    verified: true,
  },
  {
    key: 'output.jsonl',
    value: '--json 输出 JSONL 事件流（thread.started / turn.started / item.* / turn.* / error）',
    evidence: 'codex exec --json 实测 stdout',
    verified: true,
  },
  {
    key: 'output.schema',
    value: '--output-schema <FILE> 约束最终答复的 JSON Schema；-o/--output-last-message 落盘最后一条消息',
    evidence: 'codex exec --help；--output-schema 实测被接受',
    verified: true,
  },
  {
    key: 'health.doctor',
    value: 'codex doctor --json 输出机器可读体检报告（含 auth.credentials、config.load 的 mcp servers 计数）',
    evidence: 'codex doctor --json 实测',
    verified: true,
  },
  {
    key: 'appServer.transport',
    value: 'codex app-server 默认 stdio，双向 JSON-RPC（每行一条消息，线上省略 jsonrpc 字段）',
    evidence: 'https://developers.openai.com/codex/app-server/（中文镜像可访问）；CLI app-server generate-json-schema',
    verified: false,
  },
  {
    key: 'appServer.nativeThread',
    value: 'initialize → initialized → thread/start|resume → turn/start → turn/interrupt；审批由服务端请求客户端回复',
    evidence: 'https://developers.openai.com/codex/app-server/；0.174.0 隔离安装可生成 schema',
    verified: false,
  },
];

/** 明确「暂不支持」的项；UI 与文档都必须照实展示，不能编造。 */
export const CODEX_UNSUPPORTED: readonly string[] = [
  'codex exec 没有 --ask-for-approval 开关（0.173.0 实测报 unexpected argument），审批策略只能走 -c approval_policy',
  'codex exec 不支持 supervisor 级 resume：Daxe 只做同进程断线重放，不自动续跑 CLI 会话',
  'MCP 凭据只能引用环境变量（bearer_token_env_var），Codex CLI 的 mcp add 不接受静态 header 值',
  '桌面 App 的图形化 MCP 入口未验证（本机未安装桌面 App）',
  '未验证真实模型调用成功（本机网络经代理访问 OpenAI 失败，doctor 报告 auth.credentials=fail）',
  'App Server 原生线程跨进程续接/审批/取消尚无默认登录态的真实运行证据（TAN-11057 待主审回放）',
];

/** 平台默认执行参数（写进新建 Agent 的 args；不含 cwd/模型）。 */
export function codexDefaultExecArgs(): string[] {
  return buildCodexExecArgs({ sandbox: 'read-only', approval: 'never' });
}
