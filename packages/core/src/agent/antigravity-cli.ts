/**
 * TAN-11035：Google Antigravity（反重力）平台契约（纯函数，前后端共用一份事实来源）。
 *
 * 事实基线（全部来自官方文档 + 本机实测，记录见 docs/agent-integration/antigravity.md）：
 * - 官方安装器清单 `antigravity-cli/1.5.27-6126849739325440/windows-x64/cli_windows_x64.exe`
 *   → 当前 CLI 版本 1.5.27；可执行文件 `agy`（默认 ~/.local/bin/agy，Windows %LOCALAPPDATA%\agy\bin\agy.exe）。
 * - 运行入口：`agy` TUI、`agy -p/--print`（headless 单轮）、`agy --input-format stream-json`
 *   （stdin 持续会话）、`agy acp`（Agent Client Protocol stdio server）。
 * - 结构化输出：`--output-format text|json|stream-json`；stream-json 为 NDJSON，
 *   事件顺序 init → step_update* → result。
 * - MCP：`~/.gemini/config/mcp_config.json`（全局）或 `<workspace>/.agents/mcp_config.json`，
 *   远程服务器用 `serverUrl`/`url` + `headers`，可选 `timeoutSeconds` / `enabledTools`。
 *
 * 边界：
 * - 只登记「官方文档明确写着」或「本机实测跑通」的字段/参数；没有证据的一律进
 *   `ANTIGRAVITY_UNSUPPORTED`，不在配置生成里编造。
 * - 本文件不读文件系统、不 spawn 进程，因此 Web 端也能直接使用。
 */
import type { AgentFaultCode, RunEventInput } from '@daex/protocol';
import {
  detectAccountFault,
  hasExplicitAccountPermissionFault,
  resetAtFromText,
} from './faults.ts';

/** 核对时使用的真实 CLI 版本（官方安装清单 1.5.23）。 */
export const ANTIGRAVITY_VERIFIED_VERSION = '1.5.27';

/** 可执行文件名；Windows 安装器落在 %LOCALAPPDATA%\agy\bin\agy.exe。 */
export const ANTIGRAVITY_CLI_BIN = 'agy';

/** MCP 配置路径（官方 MCP 文档：全局 + 工作区两处）。 */
export const ANTIGRAVITY_MCP_CONFIG_GLOBAL = '~/.gemini/config/mcp_config.json';
export const ANTIGRAVITY_MCP_CONFIG_WORKSPACE = '<workspace>/.agents/mcp_config.json';
/**
 * 各 surface 的 app-data 目录（官方 MCP 文档「工具加载」一节）：
 * App/IDE 把工具 schema 缓存到 ~/.gemini/antigravity/mcp/，CLI 用 ~/.gemini/antigravity-cli/mcp/。
 */
export const ANTIGRAVITY_APP_DATA = '~/.gemini/antigravity/';
export const ANTIGRAVITY_CLI_APP_DATA = '~/.gemini/antigravity-cli/';
/** CLI 设置（`agentMode` / `modelProvider` / `enableTerminalSandbox` 等）落盘位置。 */
export const ANTIGRAVITY_CLI_SETTINGS = '~/.gemini/antigravity-cli/settings.json';

/** 官方文档里的四个 surface；本适配只接 CLI。 */
export const ANTIGRAVITY_SURFACES = ['app', 'cli', 'ide', 'sdk'] as const;
export type AntigravitySurface = (typeof ANTIGRAVITY_SURFACES)[number];

/**
 * `--mode` 的合法取值（官方 CLI 参考）。
 * 空字符串表示 default：需人工批准工具调用，headless 下拿不到批准会被「软拒绝」。
 */
export const AGY_MODES = ['default', 'accept-edits', 'auto', 'plan'] as const;
export type AgyMode = (typeof AGY_MODES)[number];

/** `--effort` 的取值（官方：low 到 max，取决于模型）。 */
export const AGY_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AgyEffort = (typeof AGY_EFFORT_LEVELS)[number];

export interface AgyRunOptions {
  mode?: AgyMode;
  model?: string;
  effort?: AgyEffort;
  /** 终端沙箱（v1.4.4+ 才有实际效果，机器不支持时无效）。 */
  sandbox?: boolean;
  /** 自动批准所有工具（含写文件/执行命令）；优先用 `permissions.allow` 缩小范围。 */
  skipPermissions?: boolean;
  /** `--print-timeout`：秒；0 表示不限（默认）。 */
  timeoutSeconds?: number;
  /** 额外工作区目录（可重复 --add-dir）。 */
  addDirs?: string[];
  /** 结构化输出 schema：inline JSON 字符串或文件路径。 */
  jsonSchema?: string;
  /** 按 ID 恢复会话。 */
  conversationId?: string;
  /** 恢复最近一次会话（与 conversationId 互斥）。 */
  continueLatest?: boolean;
  /** 透传参数，放在固定参数之后。 */
  extraArgs?: string[];
}

/**
 * 生成 `agy` 的持续会话参数：prompt 从 stdin 的 stream-json 消息进入，
 * 不进命令行（docs/cli/headless §4：流式模式只监听 stdin 上的 prompt）。
 *
 * `--input-format stream-json` 强制要求 `--output-format stream-json`，两者始终成对下发。
 */
export function buildAgyStreamArgs(options: AgyRunOptions = {}): string[] {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (options.mode && options.mode !== 'default') args.push('--mode', options.mode);
  if (options.model) args.push('--model', options.model);
  if (options.effort) args.push('--effort', options.effort);
  if (options.sandbox) args.push('--sandbox');
  if (options.skipPermissions) args.push('--dangerously-skip-permissions');
  if (typeof options.timeoutSeconds === 'number' && options.timeoutSeconds > 0) {
    args.push('--print-timeout', `${options.timeoutSeconds}s`);
  }
  for (const dir of options.addDirs ?? []) {
    if (dir.trim()) args.push('--add-dir', dir);
  }
  if (options.jsonSchema) args.push('--json-schema', options.jsonSchema);
  if (options.conversationId) args.push('--conversation', options.conversationId);
  else if (options.continueLatest) args.push('--continue');
  if (options.extraArgs?.length) args.push(...options.extraArgs);
  return args;
}

/** `agy --version`：探测/健康检查用（不触发模型调用）。 */
export function buildAgyVersionArgs(): string[] {
  return ['--version'];
}

/** `agy mcp list`：核对 MCP 服务器是否被真实加载（只读）。 */
export function buildAgyMcpListArgs(): string[] {
  return ['mcp', 'list'];
}

/** stdin 的一条用户消息（stream-json 协议：每行一个 JSON 对象）。 */
export function buildAgyUserMessageLine(prompt: string): string {
  return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
}

/** 关闭 stdin 的一条消息；CLI 在当轮结束后优雅退出（退出码 0）。 */
export function buildAgyEndMessageLine(): string {
  return '';
}

export interface ParsedAgyArgs {
  options: AgyRunOptions;
  /** 注册表里保存的、本平台不接受的参数（会被丢弃，不原样下发）。 */
  rejected: string[];
  /** 不认识的参数，原样透传。 */
  unknown: string[];
}

/**
 * 解析注册表里保存的 `args`。用于：
 * 1. 执行时把 args 映射成适配器选项；
 * 2. 表单编辑态回填。
 *
 * 历史/误配的 `-p`（print 单轮）不用于本适配器的持续会话，记入 `rejected` 而不是照搬。
 */
export function parseAgyArgs(args: readonly string[]): ParsedAgyArgs {
  const options: AgyRunOptions = {};
  const rejected: string[] = [];
  const unknown: string[] = [];
  const take = (index: number): string | undefined => args[index + 1];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--input-format' || arg === '--output-format') {
      i += 1;
      continue;
    }
    if (arg === '-p' || arg === '--print' || arg === '--prompt') {
      const value = take(i);
      rejected.push(value ? `${arg} ${value}` : arg);
      i += 1;
      continue;
    }
    if (arg === '--mode') {
      const value = take(i);
      if (value && (AGY_MODES as readonly string[]).includes(value)) {
        options.mode = value as AgyMode;
      } else if (value) {
        rejected.push(`${arg} ${value}`);
      }
      i += 1;
      continue;
    }
    if (arg === '--model') {
      const value = take(i);
      if (value) options.model = value;
      i += 1;
      continue;
    }
    if (arg === '--effort') {
      const value = take(i);
      if (value && (AGY_EFFORT_LEVELS as readonly string[]).includes(value)) {
        options.effort = value as AgyEffort;
      } else if (value) {
        rejected.push(`${arg} ${value}`);
      }
      i += 1;
      continue;
    }
    if (arg === '--sandbox') {
      options.sandbox = true;
      continue;
    }
    if (arg === '--dangerously-skip-permissions') {
      options.skipPermissions = true;
      continue;
    }
    if (arg === '--print-timeout') {
      const value = take(i);
      const parsed = value ? Number.parseInt(value.replace(/s$/, ''), 10) : Number.NaN;
      if (Number.isFinite(parsed) && parsed >= 0) options.timeoutSeconds = parsed;
      else if (value) rejected.push(`${arg} ${value}`);
      i += 1;
      continue;
    }
    if (arg === '--add-dir') {
      const value = take(i);
      if (value) options.addDirs = [...(options.addDirs ?? []), value];
      i += 1;
      continue;
    }
    if (arg === '--json-schema') {
      const value = take(i);
      if (value) options.jsonSchema = value;
      i += 1;
      continue;
    }
    if (arg === '--conversation') {
      const value = take(i);
      if (value) options.conversationId = value;
      i += 1;
      continue;
    }
    if (arg === '-c' || arg === '--continue') {
      options.continueLatest = true;
      continue;
    }
    if (arg === '--disable-slash-commands') {
      // 派单任务正文不该被当成斜杠命令/skill 展开。
      options.extraArgs = [...(options.extraArgs ?? []), arg];
      continue;
    }
    unknown.push(arg);
  }
  return { options, rejected, unknown };
}

/** Antigravity CLI 的状态取值（`result.status`，官方 headless 文档）。 */
export type AgyRunStatus =
  | 'SUCCESS'
  | 'ERROR'
  | 'CANCELED'
  | 'INTERRUPTED'
  | 'INVALID'
  | 'WAITING'
  | 'RUNNING';

export interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface AgyToolInfo {
  name?: string;
  parameters?: unknown;
  output?: unknown;
  error?: { type?: string; message?: string };
}

export interface AgyStepUpdate {
  conversation_id?: string;
  step_index?: number;
  state?: 'ACTIVE' | 'DONE';
  step_type?: string;
  tool_name?: string;
  text_delta?: string;
  duration_seconds?: number;
  usage?: AgyUsage;
  tool_info?: AgyToolInfo;
  subagent_info?: unknown;
}

/** stream-json 的一行事件（宽松类型：官方文档列出的字段 + 未知扩展）。 */
export type AgyStreamEvent =
  | {
      event: 'init';
      conversation_id?: string;
      init?: {
        conversation_id?: string;
        cwd?: string;
        tools?: string[];
        permission_mode?: string;
        model?: string;
        agent?: string;
        json_schema?: unknown;
      };
    }
  | { event: 'step_update'; step_update?: AgyStepUpdate }
  | {
      event: 'result';
      result?: {
        conversation_id?: string;
        status?: AgyRunStatus;
        response?: string;
        error?: string;
        duration_seconds?: number;
        num_turns?: number;
        usage?: AgyUsage;
        structured_output?: unknown;
        json_schema?: unknown;
      };
    }
  | { event: string; [key: string]: unknown };

export function agyConversationId(event: AgyStreamEvent): string | undefined {
  if (event.event === 'init') {
    const init = event as { conversation_id?: unknown; init?: { conversation_id?: unknown } };
    const id = init.conversation_id ?? init.init?.conversation_id;
    return typeof id === 'string' && id.trim() ? id : undefined;
  }
  if (event.event === 'step_update') {
    const ev = event as { conversation_id?: unknown; step_update?: { conversation_id?: unknown } };
    const id = ev.conversation_id ?? ev.step_update?.conversation_id;
    return typeof id === 'string' && id.trim() ? id : undefined;
  }
  if (event.event === 'result') {
    const ev = event as { conversation_id?: unknown; result?: { conversation_id?: unknown } };
    const id = ev.conversation_id ?? ev.result?.conversation_id;
    return typeof id === 'string' && id.trim() ? id : undefined;
  }
  const id = (event as { conversation_id?: unknown }).conversation_id;
  return typeof id === 'string' && id.trim() ? id : undefined;
}

function usageEvent(usage: AgyUsage | undefined): RunEventInput | null {
  if (!usage) return null;
  const inputTokens = usage.input_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? 0;
  if (inputTokens === 0 && outputTokens === 0) return null;
  return { type: 'usage', payload: { inputTokens, outputTokens } };
}

/**
 * stream-json 事件 → RunEventInput。
 *
 * 只产出协议里存在的八类事件；`subagent_info` 之类没有对应类型的字段不伪造事件，
 * 最多降级成 `status.detail`。
 */
export function mapAgyEvent(raw: AgyStreamEvent, now: Date = new Date()): RunEventInput[] {
  const out: RunEventInput[] = [];

  if (raw.event === 'init') {
    const init = (raw as { init?: Record<string, unknown> }).init ?? {};
    const tools = Array.isArray(init['tools']) ? (init['tools'] as string[]) : [];
    const permission = typeof init['permission_mode'] === 'string' ? init['permission_mode'] : '';
    const conversation = agyConversationId(raw);
    const detail = [
      conversation ? `conversation ${conversation}` : null,
      permission ? `permission_mode=${permission}` : null,
      tools.length > 0 ? `tools=${tools.length}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    out.push({ type: 'status', payload: { status: 'running', detail: detail || 'agy 已启动' } });
    return out;
  }

  if (raw.event === 'step_update') {
    const step = (raw as { step_update?: AgyStepUpdate }).step_update;
    if (!step) return out;
    const index = step.step_index ?? 0;
    const callId = `agy-step-${index}`;
    const usage = usageEvent(step.usage);
    if (usage) out.push(usage);

    if (step.step_type === 'tool') {
      const name = step.tool_name ?? step.tool_info?.name ?? 'tool';
      if (step.state === 'ACTIVE') {
        out.push({
          type: 'tool_call',
          payload: { callId, name, arguments: step.tool_info?.parameters ?? {} },
        });
      } else {
        const failure = step.tool_info?.error;
        out.push({
          type: 'tool_result',
          payload: {
            callId,
            ok: !failure,
            result: { name, output: step.tool_info?.output ?? null },
            ...(failure ? { error: failure.message ?? failure.type ?? '工具调用失败' } : {}),
          },
        });
      }
      return out;
    }

    if (step.step_type === 'agent_response') {
      const legacy = step as { text?: unknown; content?: unknown; delta?: unknown };
      const text =
        step.text_delta ??
        (typeof legacy.text === 'string'
          ? legacy.text
          : typeof legacy.delta === 'string'
            ? legacy.delta
            : typeof legacy.content === 'string'
              ? legacy.content
              : '');
      if (text) out.push({ type: 'text', payload: { text } });
      return out;
    }

    if (step.step_type === 'thought' || step.step_type === 'thinking' || step.step_type === 'reasoning' || step.step_type === 'planner_thought') {
      const legacy = step as { text?: unknown; content?: unknown };
      const thought =
        step.text_delta ??
        (typeof legacy.text === 'string' ? legacy.text : typeof legacy.content === 'string' ? legacy.content : '');
      out.push({
        type: 'status',
        payload: { status: 'running', detail: thought ? `thinking:${thought}` : 'thinking' },
      });
      return out;
    }

    if (step.step_type === 'checkpoint') {
      out.push({ type: 'status', payload: { status: 'running', detail: 'checkpoint' } });
      return out;
    }

    if (step.step_type === 'user_input') {
      return out;
    }

    if (step.subagent_info) {
      out.push({ type: 'status', payload: { status: 'running', detail: 'subagent' } });
      return out;
    }
    out.push({
      type: 'status',
      payload: { status: 'running', detail: step.step_type ?? 'step' },
    });
    return out;
  }

  if (raw.event === 'result') {
    const result = (raw as { result?: Record<string, unknown> }).result ?? {};
    const usage = usageEvent(result['usage'] as AgyUsage | undefined);
    if (usage) out.push(usage);
    const status = typeof result['status'] === 'string' ? (result['status'] as AgyRunStatus) : 'ERROR';
    if (status !== 'SUCCESS') {
      const rawError = result['error'];
      const message =
        (typeof rawError === 'string' && rawError) ||
        (rawError && typeof rawError === 'object' ? JSON.stringify(rawError) : '') ||
        `agy 以状态 ${status} 结束`;
      const resetHints = [
        'reset_at',
        'resetAt',
        'resets_at',
        'resetsAt',
        'quotaResetTimeStamp',
        'retry_after',
        'retryAfter',
      ]
        .filter((key) => result[key] !== undefined)
        .map((key) => `${key}: ${JSON.stringify(result[key])}`)
        .join('; ');
      const failure = classifyAgyFailure({
        stderr: [message, resetHints].filter(Boolean).join('; '),
        agyStatus: status,
        now,
      });
      out.push({
        type: 'error',
        payload: {
          code: failure.code,
          message: failure.message,
          retryable: failure.retryable,
          ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
          ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
        },
      });
    }
    return out;
  }

  // 未知事件（官方承诺旧版 CLI 会忽略未知输入；输出侧同理，不打断整轮）。
  out.push({ type: 'status', payload: { status: 'running', detail: raw.event } });
  return out;
}

/** 逐行解析 NDJSON；坏行忽略并计数，避免一条脏数据打断整轮。 */
export function parseAgyJsonl(chunk: string): { events: AgyStreamEvent[]; invalid: number } {
  const events: AgyStreamEvent[] = [];
  let invalid = 0;
  for (const line of chunk.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && typeof (parsed as { event?: unknown }).event === 'string') {
        events.push(parsed as AgyStreamEvent);
      } else {
        invalid += 1;
      }
    } catch {
      invalid += 1;
    }
  }
  return { events, invalid };
}

/** 失败分类：UI 据此提示「重新登录 / 配额 / 网络 / 沙箱 / 模型」。 */
export type AgyFailureCode =
  | 'AUTH'
  | 'QUOTA'
  | 'PERMISSION'
  | 'NETWORK'
  | 'SANDBOX'
  | 'MODEL'
  | 'ARGS'
  | 'CANCELED'
  | 'UNKNOWN';

export interface AgyFailure {
  code: AgyFailureCode;
  message: string;
  retryable: boolean;
  faultCode?: AgentFaultCode;
  resetAt?: string;
}

const AUTH_PATTERNS = [
  /authentication (required|failed)/i,
  /not logged in/i,
  /\bplease (run )?(sign|log)[ -]?in\b/i,
  /unauthori[sz]ed/i,
  /\b401\b/,
  /no credentials/i,
  /credential[s]? (were )?not found/i,
];
const QUOTA_PATTERNS = [
  /quota/i,
  /rate limit/i,
  /\b429\b/,
  /resource[_ ]exhausted/i,
  /out of credits/i,
  /credit balance/i,
];
const NETWORK_PATTERNS = [
  /ENOTFOUND/i,
  /ECONNREFUSED/i,
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /getaddrinfo/i,
  /socket hang up/i,
  /network (error|unreachable|is unreachable)/i,
  /proxy connection failed/i,
];
const SANDBOX_PATTERNS = [
  /sandbox/i,
  /operation not permitted/i,
  /permission denied/i,
  /read-only file system/i,
];
const MODEL_PATTERNS = [/invalid model selection/i, /model .* is not recognized/i];
const ARGS_PATTERNS = [/unexpected argument/i, /unknown (flag|option)/i, /invalid value/i];

/** 按 stderr / result.status 归类；只做文本匹配，不联网。 */
export function classifyAgyFailure(input: {
  stderr?: string;
  stdout?: string;
  exitCode?: number | null;
  error?: Error | null;
  agyStatus?: AgyRunStatus;
  now?: Date;
}): AgyFailure {
  const now = input.now ?? new Date();
  const text = `${input.error?.message ?? ''}\n${input.stderr ?? ''}\n${input.stdout ?? ''}`;
  const message = text.trim().split('\n').filter(Boolean).at(-1) ?? 'agy 执行失败';
  const explicitPermission = hasExplicitAccountPermissionFault(text);
  const detected = detectAccountFault(text);
  const resetAt =
    detected === 'quota-exhausted' || detected === 'rate-limited'
      ? resetAtFromText(text, now)
      : undefined;
  const failure = (
    code: AgyFailureCode,
    detail: string,
    retryable: boolean,
  ): AgyFailure => {
    // 泛化的沙箱 permission denied 不是账号级风控；只有明确的 403/ToS/风控/账号禁用才熔断。
    const faultCode =
      code === 'SANDBOX' && !explicitPermission ? undefined : detected;
    return {
      code,
      message: detail,
      retryable,
      ...(faultCode ? { faultCode } : {}),
      ...(resetAt && (faultCode === 'quota-exhausted' || faultCode === 'rate-limited')
        ? { resetAt }
        : {}),
    };
  };

  if (input.agyStatus === 'CANCELED' || input.agyStatus === 'INTERRUPTED') {
    return failure('CANCELED', `运行已取消：${message}`, false);
  }
  if (explicitPermission) {
    return failure('PERMISSION', `无权限或风控受限：${message}`, false);
  }
  if (AUTH_PATTERNS.some((pattern) => pattern.test(text)) || detected === 'credentials-missing') {
    return failure('AUTH', `未登录或凭据失效：${message}`, false);
  }
  if (
    detected === 'quota-exhausted' ||
    detected === 'rate-limited' ||
    QUOTA_PATTERNS.some((pattern) => pattern.test(text))
  ) {
    const label = detected === 'quota-exhausted' ? '额度已用尽' : '触发限流';
    return failure('QUOTA', `${label}：${message}`, true);
  }
  if (NETWORK_PATTERNS.some((pattern) => pattern.test(text))) {
    return failure('NETWORK', `网络不可达：${message}`, true);
  }
  if (MODEL_PATTERNS.some((pattern) => pattern.test(text))) {
    return failure('MODEL', `模型不可用：${message}`, false);
  }
  if (ARGS_PATTERNS.some((pattern) => pattern.test(text))) {
    return failure('ARGS', `参数被 CLI 拒绝：${message}`, false);
  }
  if (SANDBOX_PATTERNS.some((pattern) => pattern.test(text))) {
    return failure('SANDBOX', `沙箱/权限拒绝：${message}`, false);
  }
  return failure(
    'UNKNOWN',
    `agy 退出码 ${input.exitCode ?? 'null'}：${message}`,
    input.exitCode == null,
  );
}

/** 平台事实：key / 展示名 / 结论 / 证据来源。 */
export interface AntigravityPlatformFact {
  key: string;
  label: string;
  value: string;
  evidence: string;
}

export const ANTIGRAVITY_PLATFORM_FACTS: readonly AntigravityPlatformFact[] = [
  {
    key: 'version',
    label: '核对版本',
    value: `Antigravity CLI ${ANTIGRAVITY_VERIFIED_VERSION}（agy）`,
    evidence: '官方安装器清单 antigravity-cli/1.5.27-6126849739325440/windows-x64/cli_windows_x64.exe；本机 agy --version 见交付证据',
  },
  {
    key: 'surfaces',
    label: '产品面',
    value: 'Antigravity App / CLI（agy） / IDE 插件 / Python SDK',
    evidence: 'antigravity.google/docs/getting-started（Choose your surface）',
  },
  {
    key: 'run-entry',
    label: '运行入口',
    value: 'agy -p（单轮 headless）、agy --input-format stream-json（stdin 持续会话）、agy acp（ACP stdio）',
    evidence: 'docs/cli/reference 与 docs/cli/headless',
  },
  {
    key: 'stream',
    label: '结构化输出',
    value: 'text / json / stream-json（NDJSON：init → step_update* → result）',
    evidence: 'docs/cli/headless「--output-format」与事件表',
  },
  {
    key: 'structured-output',
    label: '结构化答复',
    value: '--json-schema（inline 或文件路径）；解析结果在 result.structured_output',
    evidence: 'docs/cli/headless §3',
  },
  {
    key: 'mcp-config',
    label: 'MCP 配置',
    value: `${ANTIGRAVITY_MCP_CONFIG_GLOBAL}（全局）或 ${ANTIGRAVITY_MCP_CONFIG_WORKSPACE}`,
    evidence: 'antigravity.google/docs/mcp「MCP 配置结构」',
  },
  {
    key: 'mcp-transport',
    label: 'MCP 传输',
    value: 'stdio（command/args/env）与 Streamable HTTP（serverUrl 或 url + headers）；不支持旧 HTTP+SSE',
    evidence: 'docs/mcp「MCP 配置属性」；第三方速查表同样标注 legacy SSE 不支持',
  },
  {
    key: 'mcp-subcommand',
    label: 'MCP 命令行',
    value: 'agy mcp add | remove | list | enable | disable',
    evidence: 'docs/cli/reference 子命令表；参数形状以 agy mcp add --help 实测为准',
  },
  {
    key: 'auth',
    label: '认证',
    value: '本机 keyring 静默登录 / Google OAuth / Gemini API key（modelProvider=gemini + GEMINI_API_KEY）/ ADC（AGY_ADC_AUTH=true）',
    evidence: 'antigravity.google/docs/install?tab=cli',
  },
  {
    key: 'permission',
    label: '权限模型',
    value: '--mode default|accept-edits|auto|plan、--sandbox、--dangerously-skip-permissions；init 事件回报 permission_mode',
    evidence: 'docs/cli/reference；headless 文档「权限」小节',
  },
  {
    key: 'timeout',
    label: '超时',
    value: '--print-timeout（默认 0 秒＝不限）；MCP 工具调用默认 180s、连接 300s，可用 timeoutSeconds 覆盖',
    evidence: 'docs/cli/reference；docs/mcp「MCP 服务器超时」',
  },
  {
    key: 'resume',
    label: '会话续接',
    value: '--conversation <id> 或 -c/--continue；每次恢复都新起进程',
    evidence: 'docs/cli/headless §5',
  },
];

/**
 * 明确「暂不支持 / 未验证」的能力。前端与档案页直接展示这份清单，
 * 不用「即将支持」之类的空话覆盖真实缺口。
 */
export const ANTIGRAVITY_UNSUPPORTED: readonly string[] = [
  '没有 HTTP / Webhook 运行入口：Antigravity 只能经本机 agy 进程执行，远程派单要求目标机装有 agy 且能访问 Daxe。',
  'Antigravity 自身没有周期计划/调度：周期同步与「目标分析」由 Daxe 调度循环（DAEX_DISPATCH_LOOP）驱动，Antigravity 侧不保存计划。',
  'headless 无法弹权限确认：default 模式下未获批准的工具会被软拒绝，进程仍以退出码 0 结束，只在 stderr 提示；要改文件必须用 accept-edits / auto / --dangerously-skip-permissions。',
  'auto 模式要求终端沙箱可用，且商业/企业账号不可用（官方文档），Windows 需 v1.4.4+；不可用时 CLI 静默回落到 default。',
  '没有逐 run 的权限白名单参数：只能用 settings.json 的 permissions.allow，或全局 --dangerously-skip-permissions。',
  'App/IDE 的 MCP 图形入口（Customizations → MCP Servers）未在本机验证：只核对了 CLI 与配置文件路径。',
  '不存在「执行结果回写」回调：结果由 Agent 调用 Daxe MCP 的 report_issue_result 主动上报，Antigravity 不推送事件。',
  '不提供跨平台派单 API：跨平台派单在 Daxe 侧完成，Antigravity 只是被派单的一端。',
];

/** Daxe 侧对 Antigravity 开放的 MCP 工具白名单（enabledTools 用它收敛工具面）。 */
export const ANTIGRAVITY_MCP_TOOL_ALLOWLIST: readonly string[] = [
  'list_runs', 'get_run', 'list_run_events', 'cancel_run', 'get_patrol_health', 'get_patrol_queue',
  'scan_patrol', 'rename_patrol', 'set_patrol_archived', 'run_patrol_blocker_action',
  'cancel_patrol_execution', 'stop_failed_patrol_review',
  'get_workspace_info',
  'get_daxe_mcp_guide',
  'search_common_memory',
  'release_issue_lease',
  'claim_issue',
  'renew_issue_lease',
  'report_issue_result',
  'search_team_memory',
  'save_team_memory',
  'search_issues',
  'get_issue',
  'create_issue',
  'update_issue',
  'set_issue_state',
  'list_agents',
  'list_agent_models',
  'list_agent_sessions',
  'read_agent_session',
  'get_dispatch_status', 'get_patrol_status', 'list_patrol_tasks', 'list_patrol_blockers', 'list_patrol_logs', 'resolve_patrol_blocker',
  'create_patrol_task', 'update_patrol_capacity', 'set_patrol_enabled', 'dispatch_issue_to_agent',
];

export interface AntigravityMcpConfigInput {
  /** Daxe MCP 端点（native=/api/mcp，bridge=/api/agent-worker/mcp）。 */
  endpoint: string;
  /** 存令牌的环境变量名；配置里只出现引用，不出现明文。 */
  tokenEnv: string;
  /** 单次工具调用超时；Daxe 的 claim/report 通常很快，默认沿用客户端 180s。 */
  timeoutSeconds?: number;
  /** 只暴露这些工具；空表示不限制。 */
  enabledTools?: readonly string[];
  /** 服务器标识，默认 daxe。 */
  serverName?: string;
}

/**
 * 生成 Antigravity 原生 `mcp_config.json` 片段。
 *
 * 与通用 mcpServers 的差异（官方 schema）：
 * - 远程服务器键是 `serverUrl`（`url` 亦可），不是 `type: 'http'`；
 * - 令牌放 `headers.Authorization`，模板使用 `${ENV}` 占位，注册时由调用方填入凭据；
 * - 可选 `timeoutSeconds` / `enabledTools` / `disabled`。
 */
export function buildAntigravityMcpConfig(input: AntigravityMcpConfigInput): Record<string, unknown> {
  const serverName = input.serverName ?? 'daxe';
  const server: Record<string, unknown> = {
    serverUrl: input.endpoint,
    headers: { Authorization: `Bearer \${${input.tokenEnv}}` },
  };
  if (typeof input.timeoutSeconds === 'number' && input.timeoutSeconds > 0) {
    server['timeoutSeconds'] = input.timeoutSeconds;
  }
  if (input.enabledTools && input.enabledTools.length > 0) {
    server['enabledTools'] = [...input.enabledTools];
  }
  return { mcpServers: { [serverName]: server } };
}

/** 可直接粘进 mcp_config.json 的文本。 */
export function buildAntigravityMcpConfigText(input: AntigravityMcpConfigInput): string {
  return JSON.stringify(buildAntigravityMcpConfig(input), null, 2);
}
