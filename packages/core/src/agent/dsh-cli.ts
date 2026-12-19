/**
 * TAN-11036：DSH（DeepSeek Harness）平台契约（纯函数，前后端共用一份事实来源）。
 *
 * 事实基线：本机真实 `@deepseek-ai/dsh` 0.2.2-rc.5 的 `dsh --version`、
 * `dsh --help`、`dsh headless --help`、`dsh --profile headless --dump-config`
 * 以及 `dsh --profile headless --json -` 的 stdout/stderr 实测，证据见
 * `docs/agent-integration/dsh-platform.md`。
 *
 * 边界：只登记 help 明确列出或实测跑通的参数/字段；没有证据的能力一律进
 * `DSH_UNSUPPORTED`，不在配置生成里编造。本文件不读文件系统、不 spawn 进程。
 */

/** `dsh --version` 实测版本。 */
export const DSH_CLI_VERIFIED_VERSION = '0.2.2-rc.5';

/** launcher 必须显式指定 profile；headless 是一次性任务 profile。 */
export const DSH_PROFILE = 'headless';
/** 任务正文从 stdin 读取；`-` 是唯一的 stdin 标记，避免 prompt 进入命令行。 */
export const DSH_PROMPT_STDIN_ARG = '-';

export type DshPermissionMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type DshApprovalPolicy = 'ask' | 'never';

export const DSH_PERMISSION_MODES: readonly DshPermissionMode[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
];
export const DSH_APPROVAL_POLICIES: readonly DshApprovalPolicy[] = ['ask', 'never'];

export interface DshRunOptions {
  /** profile 名；缺省 headless。 */
  profile?: string;
  /** 结构化 JSONL 事件流；缺省开启。关闭后 stdout 只有最终答复。 */
  json?: boolean;
  /** `--session-id`：续接已持久化的 Session；未知 id 直接失败。 */
  sessionId?: string;
  /** `--permission-mode`：必须是 profile 中已配置的预设。 */
  permissionMode?: DshPermissionMode;
  /** `--approval-policy`：覆盖权限预设自带的审批策略。 */
  approvalPolicy?: DshApprovalPolicy;
  /** `--add-dir`：workspace-write 下额外可写目录（真实绝对路径，可重复）。 */
  addDirs?: readonly string[];
  /** `--patch`：cordis 配置覆盖文件，必须在 `--profile` 之前。 */
  patchFiles?: readonly string[];
  /** 其它透传的 headless 参数。 */
  extraArgs?: readonly string[];
}

/**
 * 生成真实 `dsh` 启动参数。
 *
 * 关键差异（0.2.2-rc.5 实测）：旧契约 `dsh --headless --json --prompt <text>`
 * 会直接报 `error: --profile <name> is required`；正确形式是
 * `dsh [--patch <file>] --profile headless --json [-]`，prompt 走 stdin。
 */
export function buildDshRunArgs(options: DshRunOptions = {}): string[] {
  const args: string[] = [];
  for (const file of options.patchFiles ?? []) {
    if (file.trim()) args.push('--patch', file);
  }
  args.push('--profile', options.profile?.trim() || DSH_PROFILE);
  if (options.json !== false) args.push('--json');
  if (options.sessionId?.trim()) args.push('--session-id', options.sessionId.trim());
  if (options.permissionMode) args.push('--permission-mode', options.permissionMode);
  if (options.approvalPolicy) args.push('--approval-policy', options.approvalPolicy);
  for (const dir of options.addDirs ?? []) {
    if (dir.trim()) args.push('--add-dir', dir);
  }
  if (options.extraArgs?.length) args.push(...options.extraArgs);
  args.push(DSH_PROMPT_STDIN_ARG);
  return args;
}

export interface ParsedDshArgs {
  options: DshRunOptions;
  /** 已识别但当前版本不支持、不会下发的旧配置（例如 --prompt）。 */
  rejected: string[];
  /** 完全不认识的参数，原样透传。 */
  unknown: string[];
}

/** 把注册表里保存的 `args` 解析成 DSH 选项（同时兼容历史错误配置）。 */
export function parseDshRunArgs(args: readonly string[]): ParsedDshArgs {
  const options: DshRunOptions = {};
  const rejected: string[] = [];
  const unknown: string[] = [];
  const take = (index: number): string | undefined => args[index + 1];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === DSH_PROMPT_STDIN_ARG || arg === '--json') continue;
    if (arg === '--headless') {
      // 旧预设把 `--headless` 当 profile 开关；真实 launcher 没有这个开关。
      options.profile ??= DSH_PROFILE;
      rejected.push(arg);
      continue;
    }
    if (arg === '--profile' || arg === '--patch' || arg === '--session-id') {
      const value = take(i);
      if (!value || value.startsWith('-')) {
        rejected.push(arg);
        continue;
      }
      i += 1;
      if (arg === '--profile') options.profile = value;
      else if (arg === '--patch') options.patchFiles = [...(options.patchFiles ?? []), value];
      else options.sessionId = value;
      continue;
    }
    if (arg === '--prompt') {
      const value = take(i);
      i += 1;
      rejected.push(value === undefined ? arg : `${arg} <omitted>`);
      continue;
    }
    if (arg === '--model') {
      // DSH 模型来自 profile 的 provider 配置；真实 CLI 没有 --model。
      const value = take(i);
      i += 1;
      rejected.push(value === undefined ? arg : `${arg} ${value}`);
      continue;
    }
    if (arg === '--permission-mode') {
      const value = take(i);
      i += 1;
      if (value && (DSH_PERMISSION_MODES as readonly string[]).includes(value)) {
        options.permissionMode = value as DshPermissionMode;
      } else if (value) {
        rejected.push(`${arg} ${value}`);
      } else {
        rejected.push(arg);
      }
      continue;
    }
    if (arg === '--approval-policy') {
      const value = take(i);
      i += 1;
      if (value && (DSH_APPROVAL_POLICIES as readonly string[]).includes(value)) {
        options.approvalPolicy = value as DshApprovalPolicy;
      } else if (value) {
        rejected.push(`${arg} ${value}`);
      } else {
        rejected.push(arg);
      }
      continue;
    }
    if (arg === '--add-dir') {
      const value = take(i);
      i += 1;
      if (value) options.addDirs = [...(options.addDirs ?? []), value];
      else rejected.push(arg);
      continue;
    }
    unknown.push(arg);
  }
  options.extraArgs = unknown;
  return { options, rejected, unknown };
}

/** mcp-client 插件的注册名；headless profile 默认只带 mcp-resources，不带该插件。 */
export const DSH_MCP_PLUGIN = '@deepseek-ai/dsh-mcp-client';
export const DSH_MCP_CONFIG_HINT =
  '$DSH_HOME/profiles/<profile>/cordis.patch.yml（或通过 --patch 指定覆盖文件）';

export interface DshMcpServerInput {
  /** `serverName`：工具名前缀 `mcp__<serverName>__*`，同一注册作用域内唯一。 */
  serverName?: string;
  url: string;
  /** Bearer 凭据的环境变量名；配置只引用变量，绝不写入明文密钥。 */
  tokenEnv?: string;
  /** 每次 tools/call 的超时（默认 60000）。 */
  toolCallTimeoutMs?: number;
  /** 启动握手 + 工具同步预算。 */
  startupTimeoutMs?: number;
  /** 初始连接或工具同步失败时拒绝插件激活（推荐用于验收）。 */
  failOnStartupError?: boolean;
  /** 断线自动重连（默认开启：500ms 起、指数退避到 30s、最多 10 次）。 */
  reconnectAttempts?: number;
}

/**
 * 生成 DSH 原生 MCP 覆盖配置（cordis patch YAML）。
 *
 * 实测：`dsh --profile headless --dump-config` 默认只有 `mcp-resources`；
 * 要调用外部 MCP 工具必须 insert `dsh-mcp-client`，且顶层必须是 `- insert:`，
 * 直接写 `- id:` 会报 `patch: entry "..." not found`。
 */
export function buildDshMcpPatch(input: DshMcpServerInput): string {
  const serverName = input.serverName ?? 'daxe';
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(serverName)) {
    throw new Error('serverName 必须是 1–32 位 [A-Za-z0-9_-]');
  }
  if (input.tokenEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(input.tokenEnv)) {
    throw new Error('tokenEnv 必须是合法的环境变量名');
  }
  const config: string[] = [
    `        serverName: ${yamlScalar(serverName)}`,
    '        transport: streamable-http',
    `        url: ${yamlScalar(input.url)}`,
  ];
  if (input.tokenEnv) {
    // !!js 是 dsh patch 的表达式标签：运行时读环境变量，配置里只留引用。
    config.push(
      `        headers:`,
      `          Authorization: !!js '\`Bearer \${process.env.${input.tokenEnv}}\`'`,
    );
  }
  if (input.toolCallTimeoutMs !== undefined) {
    config.push(
      `        toolCallTimeoutMs: ${positiveInt(input.toolCallTimeoutMs, 'toolCallTimeoutMs')}`,
    );
  }
  if (input.startupTimeoutMs !== undefined) {
    config.push(
      `        startupTimeoutMs: ${positiveInt(input.startupTimeoutMs, 'startupTimeoutMs')}`,
    );
  }
  if (input.failOnStartupError !== undefined) {
    config.push(`        failOnStartupError: ${input.failOnStartupError}`);
  }
  config.push('        reconnect:');
  config.push(`          enabled: ${input.reconnectAttempts === 0 ? false : true}`);
  if (input.reconnectAttempts !== undefined) {
    config.push(
      `          maxAttempts: ${positiveInt(input.reconnectAttempts, 'reconnectAttempts')}`,
    );
  }
  return [
    '- insert:',
    '    - id: mcp-daxe',
    `      name: ${yamlScalar(DSH_MCP_PLUGIN)}`,
    '      config:',
    ...config,
    '',
  ].join('\n');
}

function positiveInt(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${field} 必须是非负整数`);
  return value;
}

function yamlScalar(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export interface DshPlatformFact {
  key: string;
  value: string;
  evidence: string;
  verified: boolean;
}

/** 平台能力与核对证据；verified=false 的项必须在 UI/文档中照实展示。 */
export const DSH_PLATFORM_FACTS: readonly DshPlatformFact[] = [
  {
    key: 'cli.version',
    value: `dsh ${DSH_CLI_VERIFIED_VERSION}（@deepseek-ai/dsh）`,
    evidence: 'dsh --version',
    verified: true,
  },
  {
    key: 'cli.launcher',
    value: 'launcher 要求 --profile <name>；headless 是一次性任务 profile',
    evidence:
      'dsh --help / dsh headless --help；dsh --headless --json --prompt x 报 --profile required',
    verified: true,
  },
  {
    key: 'cli.taskStdin',
    value: '任务正文用位置参数或 stdin（单独的 `-`）；prompt 不进入命令行',
    evidence: 'dsh headless --help；echo ... | dsh --profile headless --json - 实测',
    verified: true,
  },
  {
    key: 'output.jsonl',
    value:
      '--json 输出 NDJSON：session / status / text / thinking / tool_call / tool_result / error / final',
    evidence: 'dsh --profile headless --json - 的 stdout 实测；dsh-headless/src/json-stream.ts',
    verified: true,
  },
  {
    key: 'output.fields',
    value:
      'tool_call 字段为 callId/tool/input；tool_result 为 callId/status/result；final 携带 sessionId/reason/text；step_end 内嵌 usage',
    evidence: 'dsh-headless/src/json-stream.ts 与 TAN-11064 真实事件行',
    verified: true,
  },
  {
    key: 'output.bounds',
    value: 'final 不截断；其它事件每字符串 8 KiB、每行 32 KiB 并有 truncated 标记',
    evidence: 'dsh-headless README「The event stream is a projection」',
    verified: true,
  },
  {
    key: 'resume',
    value: '续接用 --session-id <id>；未知 id 写 error 事件并退出 1',
    evidence: 'dsh --profile headless --json --session-id session-does-not-exist x 实测',
    verified: true,
  },
  {
    key: 'cwd',
    value: '没有 --cwd；工作目录取进程 cwd，并在首个 session 事件的 cwd 字段回显',
    evidence: 'dsh headless --help；session 事件实测 cwd 与启动目录一致',
    verified: true,
  },
  {
    key: 'permissions',
    value:
      '权限预设 read-only / workspace-write / danger-full-access；--approval-policy 仅 ask / never',
    evidence: 'dsh headless --help；dsh --profile headless --dump-config 的 permission.presets',
    verified: true,
  },
  {
    key: 'mcp.native',
    value:
      '原生 MCP 客户端是 @deepseek-ai/dsh-mcp-client；headless 默认不挂载，需要用 cordis patch insert',
    evidence:
      'dsh --profile headless --dump-config 默认只有 mcp-resources；patch 后 dump 出现 mcp-daxe',
    verified: true,
  },
  {
    key: 'mcp.transport',
    value: '支持 stdio 与 streamable-http；HTTP 用 url + headers，工具名为 mcp__<serverName>__*',
    evidence: '@deepseek-ai/dsh-mcp-client README「Minimal configuration」',
    verified: true,
  },
  {
    key: 'mcp.failure',
    value:
      'failOnStartupError=true 时握手/工具同步失败会输出 "entry did not activate" 诊断；重连默认指数退避',
    evidence: '指向不可达端口的 patch 实测 stderr；mcp-client README 的 reconnect 表',
    verified: true,
  },
  {
    key: 'exit.code',
    value: '完成退出 0；abort / error / 无 turn 退出 1（需结合 final.reason 判断任务结果）',
    evidence: 'dsh-headless README；本机失败运行实测 EXIT=1',
    verified: true,
  },
  {
    key: 'model.call',
    value:
      'DeepSeek 官方通道（provider=deepseek，model=deepseek-flash / Hy4 flash）真实调用与模型侧 tools/call 已验证',
    evidence:
      'TAN-11064：进程环境注入 DEEPSEEK_API_KEY，真实 final.reason.kind=completed，write/read 工具调用完成',
    verified: true,
  },
  {
    key: 'approval.headless',
    value:
      'headless 支持 --approval-policy ask/never，但进程内没有实时审批响应通道；交互批准/拒绝未验证',
    evidence:
      'TAN-11064：ask/never 两种策略均真实跑通且无 approval 事件；dsh-headless README 明确说明',
    verified: true,
  },
];

/** 明确「暂不支持」；UI 与文档必须照实展示，不编造字段或能力。 */
export const DSH_UNSUPPORTED: readonly string[] = [
  'dsh --headless --json --prompt <text> 不是真实 CLI 契约（0.2.2-rc.5 实测要求 --profile），历史配置会被转换后下发',
  '没有 --cwd：工作目录只能由启动进程指定（session 事件会回显实际 cwd）',
  '没有 --resume：续接会话用 --session-id <id>，未知 id 会失败而不是新建会话',
  '没有 dsh models --json：模型由 profile 的 provider 配置决定，Daxe 不提供虚构模型列表',
  '没有 --output-schema / --output-last-message：结构化结果只有 --json 事件流与 final.text',
  'DSH 没有原生 Honcho 插件：同一团队记忆只能通过 Daxe MCP 的 search_team_memory / save_team_memory 访问',
  '周期同步、目标分析、事项增删改查、跨平台派单与回写属于 Daxe 调度/MCP 工具能力，DSH 本身不提供这些命令',
  'headless 没有实时审批响应通道：--approval-policy 只能预设策略，不能在同一进程里交互式批准/拒绝',
  '本机 profile 目录只有 headless 与 web；ACP / SDK profile 未安装，相关能力未验证',
];

/** 平台默认运行参数（写进新建 Agent 的 args；不含工作目录与模型）。 */
export function dshDefaultRunArgs(): string[] {
  return buildDshRunArgs();
}
