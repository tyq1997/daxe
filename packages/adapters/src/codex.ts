import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { extname, isAbsolute, join } from 'node:path';
import type { AgentFaultCode, RunEventInput } from '@daex/protocol';
import {
  buildCodexExecArgs,
  detectAccountFault,
  hasExplicitAccountPermissionFault,
  resetAtFromText,
} from '@daex/core';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentRunInput,
  AgentRunResult,
  ProcessSpec,
} from './types.ts';
import { killProcessTree } from './supervisor.ts';

export type CodexSandbox = 'read-only' | 'workspace-write' | 'danger-full-access';
export type CodexApproval = 'untrusted' | 'on-failure' | 'on-request' | 'never';

export interface CodexAdapterOptions {
  /** 可执行文件名或绝对路径，默认 `codex`。 */
  binary?: string;
  /** 工作目录；默认 process.cwd()。 */
  cwd?: string;
  model?: string;
  sandbox?: CodexSandbox;
  /**
   * 审批策略。`codex exec` 没有 `--ask-for-approval`（0.173.0 实测直接报
   * `unexpected argument`），适配器统一转成 `-c approval_policy=<policy>`。
   */
  approval?: CodexApproval;
  /** 结构化输出：最终答复的 JSON Schema 文件（`--output-schema`）。 */
  outputSchema?: string;
  /** 最后一条消息落盘（`-o/--output-last-message`）。 */
  lastMessageFile?: string;
  /** 关闭 JSONL 事件流（默认开启）。 */
  json?: boolean;
  /** 额外透传参数（放在固定参数之后）。 */
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  /** 测试注入：spawn 实现；第二参为实际传出的 options（含 shell）。 */
  spawnImpl?: (spec: ProcessSpec, options: Record<string, unknown>) => ChildProcess;
  /** 测试注入：探测实现（`codex --version`）。 */
  detectImpl?: () => { ok: boolean; version?: string; detail?: string };
  /** 测试注入：杀进程树实现。 */
  killImpl?: (child: ChildProcess) => void;
  /** 测试注入 / 自定义：把裸命令解析为真实路径（Windows 找 .cmd shim）。 */
  resolveCommand?: CommandResolver;
  /** TAN-11214：由本次 Run 选中的账号 Profile 注入的会话续接 ID（原生 `exec resume <UUID>`）。 */
  sessionId?: string;
  /** 可选：进程创建回调（供执行器做切号进程树清理）。 */
  onProcess?: (child: ChildProcess) => void;
  onSessionId?: (id: string) => void;
}

export interface CodexDetection {
  ok: boolean;
  version?: string;
  detail?: string;
}

/** 失败分类：UI 据此提示「重新登录 / 配额 / 网络 / 沙箱 / 参数不被 CLI 支持」。 */
export type CodexFailureCode =
  | 'AUTH'
  | 'QUOTA'
  | 'PERMISSION'
  | 'NETWORK'
  | 'SANDBOX'
  | 'ARGS'
  | 'UNKNOWN';

export interface CodexFailure {
  code: CodexFailureCode;
  message: string;
  retryable: boolean;
  faultCode?: AgentFaultCode;
  resetAt?: string;
}

const AUTH_PATTERNS = [
  /not logged in/i,
  /please run\s+codex login/i,
  /no codex credentials/i,
  /unauthorized/i,
  /\b401\b/,
  /invalid api key/i,
];
const QUOTA_PATTERNS = [/quota/i, /rate limit/i, /\b429\b/, /insufficient_quota/i, /usage limit/i];
const NETWORK_PATTERNS = [
  /ENOTFOUND/i,
  /ECONNREFUSED/i,
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /network error/i,
  /getaddrinfo/i,
  /socket hang up/i,
  // 0.173.0 实测：代理不可达时的真实文案
  /proxy connection failed/i,
  /http connect failed/i,
  /stream disconnected/i,
  /url error/i,
  /failed to connect to responses websocket/i,
];
const SANDBOX_PATTERNS = [
  /sandbox/i,
  /read-only file system/i,
  /operation not permitted/i,
  /permission denied/i,
  /cannot write/i,
];


/**
 * Windows 上 npm 安装的 CLI 是 `.cmd` shim，直接 spawn 会 EINVAL。
 * 这里不直接用 `shell:true`（args 会被拼进命令行，prompt 里的 & | " 可逃逸执行），
 * 而是解析到真实路径后，用 `cmd.exe /d /s /c` + 逐参数引号转义启动。
 */
export function needsShell(command: string): boolean {
  if (process.platform !== 'win32') return false;
  return /\.(cmd|bat)$/i.test(command.trim());
}

/** 仅用于测试注入：解析裸命令到真实可执行路径。 */
export type CommandResolver = (command: string) => string | null;

/**
 * 默认解析：优先扫描 PATH 找到真实可执行文件，避免 `where` 在中文目录下按 UTF-8
 * 解码产生替换字符后 spawnSync ENOENT。只接受 .exe/.cmd/.bat，跳过无扩展名 shim。
 */
export function defaultResolveCommand(command: string): string | null {
  if (process.platform !== 'win32') return null;
  const name = command.trim();
  if (!name || extname(name) || isAbsolute(name) || name.includes('/') || name.includes('\\')) return null;
  const pathValue = process.env.PATH ?? process.env.Path ?? '';
  const extensions = ['.exe', '.cmd', '.bat'];
  for (const entry of pathValue.split(';')) {
    const dir = entry.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = join(dir, `${name}${extension}`);
      if (!existsSync(candidate)) continue;
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch { /* PATH 中可能包含不可访问目录 */ }
    }
  }
  // PATH 扫描不到时仍用 where 兜底，但按原始字节读取并尝试 GBK 解码。
  const where = spawnSync('where', [name], {
    encoding: 'buffer',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    timeout: 5_000,
  });
  if (where.status !== 0 || !where.stdout) return null;
  const raw = Buffer.isBuffer(where.stdout) ? where.stdout : Buffer.from(String(where.stdout));
  const decoded = [new TextDecoder('utf-8', { fatal: true }), new TextDecoder('gbk')]
    .map((decoder) => {
      try { return decoder.decode(raw); } catch { return ''; }
    })
    .find((text) => text && !text.includes('\uFFFD'));
  const first = decoded?.split(/\r?\n/).map((line) => line.trim())
    .find((line) => extensions.includes(extname(line).toLowerCase()));
  return first ?? null;
}

/**
 * cmd.exe 参数转义：双引号包裹，内部双引号用 \" 转义，% 用 %% 断开变量展开。
 * 只用于 `cmd.exe /c` 的拼接（Codex 的 prompt 已改走 stdin，不进命令行）。
 */
export function quoteWindowsArg(arg: string): string {
  if (arg === '') return '""';
  if (!/[ \t"&|<>^%!()\r\n]/.test(arg)) return arg;
  const escaped = arg.replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${escaped}"`;
}

export interface LaunchPlan {
  command: string;
  args: string[];
  /** 走 cmd.exe 时不需要 shell 选项（命令本身已是 cmd.exe）。 */
  viaCmd: boolean;
}

/**
 * 生成安全启动方案：
 * - 非 Windows / .exe → 直接 spawn（args 原样传递，不经过 shell）
 * - Windows .cmd/.bat → `cmd.exe /d /s /c "<绝对路径> <转义参数>"`，shell=false
 */
export function planLaunch(
  command: string,
  args: string[],
  resolve: CommandResolver = defaultResolveCommand,
): LaunchPlan {
  const resolved = resolve(command) ?? command;
  if (!needsShell(resolved)) {
    return { command: resolved, args, viaCmd: false };
  }
  const line = [resolved, ...args].map(quoteWindowsArg).join(' ');
  return {
    command: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', line],
    viaCmd: true,
  };
}

/** 按 stderr/stdout/退出码归类失败原因；只做文本匹配，不联网。 */
export function classifyCodexFailure(input: {
  stderr?: string;
  stdout?: string;
  exitCode?: number | null;
  error?: Error | null;
  now?: Date;
}): CodexFailure {
  const now = input.now ?? new Date();
  const text = `${input.error?.message ?? ''}\n${input.stderr ?? ''}\n${input.stdout ?? ''}`;
  const message = text.trim().split('\n').filter(Boolean).at(-1) ?? 'codex 执行失败';
  const explicitPermission = hasExplicitAccountPermissionFault(text);
  const detected = detectAccountFault(text);
  const resetAt =
    detected === 'quota-exhausted' || detected === 'rate-limited'
      ? resetAtFromText(text, now)
      : undefined;
  const failure = (
    code: CodexFailureCode,
    detail: string,
    retryable: boolean,
  ): CodexFailure => {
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
  if (SANDBOX_PATTERNS.some((pattern) => pattern.test(text))) {
    return failure('SANDBOX', `沙箱拒绝写入：${message}`, false);
  }
  // 0.173.0 实测：参数不被子命令接受时，CLI 直接零工作退出。
  // 归成独立分类，避免被当成模型/网络问题反复重试。
  if (/unexpected argument|unknown option|unrecognized subcommand/i.test(text)) {
    return failure(
      'ARGS',
      `CLI 不接受当前启动参数（版本可能已变更）：${message}`,
      false,
    );
  }
  return failure(
    'UNKNOWN',
    `codex 退出码 ${input.exitCode ?? 'null'}：${message}`,
    input.exitCode == null,
  );
}

function errorPayloadOf(failure: CodexFailure): {
  code: CodexFailureCode;
  message: string;
  retryable: boolean;
  faultCode?: AgentFaultCode;
  resetAt?: string;
} {
  return {
    code: failure.code,
    message: failure.message,
    retryable: failure.retryable,
    ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
    ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
  };
}

/** Codex `--json` 输出的一行事件（宽松类型，真实 CLI 版本间有差异）。 */
export type CodexJsonEvent = {
  type?: string;
  msg?: { type?: string; message?: string; text?: string } | string;
  item?: {
    id?: string;
    type?: string;
    text?: string;
    message?: string;
    command?: string;
    aggregated_output?: string;
    exit_code?: number | null;
    changes?: Array<{ path?: string }>;
  };
  message?: string;
  error?: { message?: string } | string;
  usage?: { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number };
  thread_id?: string;
  [key: string]: unknown;
};

/**
 * JSONL → RunEventInput。
 * 兼容两种格式：`{"type":"item.completed","item":{...}}` 与旧版 `{"msg":{"type":"agent_message"}}`。
 */
export function mapCodexEvent(event: CodexJsonEvent, now: Date = new Date()): RunEventInput[] {
  const out: RunEventInput[] = [];
  const type = event.type ?? (typeof event.msg === 'object' ? event.msg?.type : undefined);
  const item = event.item;

  // 旧版 CLI：{"msg":{"type":"agent_message","message":"..."}}
  const legacy = typeof event.msg === 'object' ? event.msg : undefined;
  if (!event.type && legacy?.type) {
    if (legacy.type === 'agent_message') {
      const text = legacy.message ?? legacy.text ?? '';
      if (text.trim()) out.push({ type: 'text', payload: { text } });
      return out;
    }
    if (legacy.type === 'agent_reasoning') {
      const text = legacy.text ?? '';
      if (text.trim()) out.push({ type: 'text', payload: { text } });
      return out;
    }
    if (legacy.type === 'exec_command_begin') {
      out.push({
        type: 'tool_call',
        payload: { callId: String(event.call_id ?? 'cmd'), name: 'shell', arguments: {} },
      });
      return out;
    }
    if (legacy.type === 'exec_command_end') {
      out.push({
        type: 'tool_result',
        payload: { callId: String(event.call_id ?? 'cmd'), ok: true, result: {} },
      });
      return out;
    }
    if (legacy.type === 'token_count' && event.usage) {
      out.push({
        type: 'usage',
        payload: {
          inputTokens: event.usage.input_tokens ?? 0,
          outputTokens: event.usage.output_tokens ?? 0,
        },
      });
      return out;
    }
    out.push({ type: 'status', payload: { status: 'running', detail: legacy.type } });
    return out;
  }

  if (type === 'thread.started') {
    out.push({
      type: 'status',
      payload: { status: 'running', detail: `codex thread ${event.thread_id ?? ''}`.trim() },
    });
    return out;
  }

  if (type === 'turn.started' || type === 'item.started') {
    if (item?.type === 'command_execution') {
      const callId = item.id ?? `cmd-${Date.now()}`;
      out.push({
        type: 'tool_call',
        payload: { callId, name: 'shell', arguments: { command: item.command ?? '' } },
      });
      return out;
    }
    out.push({ type: 'status', payload: { status: 'running', detail: type } });
    return out;
  }

  if (type === 'item.completed') {
    if (item?.type === 'agent_message') {
      const text = item.text ?? '';
      if (text.trim()) out.push({ type: 'text', payload: { text } });
      return out;
    }
    if (item?.type === 'reasoning') {
      // RunEvent 没有独立 reasoning 类型；作为 text 输出，前端可折叠展示。
      const text = item.text ?? '';
      if (text.trim()) out.push({ type: 'text', payload: { text } });
      return out;
    }
    if (item?.type === 'command_execution') {
      const callId = item.id ?? `cmd-${Date.now()}`;
      out.push({
        type: 'tool_result',
        payload: {
          callId,
          ok: (item.exit_code ?? 0) === 0,
          result: { command: item.command ?? '', output: item.aggregated_output ?? '' },
        },
      });
      return out;
    }
    if (item?.type === 'file_change') {
      for (const change of item.changes ?? []) {
        if (change.path) out.push({ type: 'artifact', payload: { path: change.path } });
      }
      return out;
    }
    // 0.173.0 实测：连接失败等错误会以 item.completed + item.type=error 落到事件流里，
    // 之前落进通用 status 分支，导致「运行看起来成功、实际没跑」。
    if (item?.type === 'error') {
      const message = item.message ?? item.text ?? 'codex 报告错误';
      const failure = classifyCodexFailure({ stderr: message, now });
      out.push({
        type: 'error',
        payload: errorPayloadOf(failure),
      });
      return out;
    }
    out.push({ type: 'status', payload: { status: 'running', detail: `item ${item?.type ?? ''}` } });
    return out;
  }

  if (type === 'turn.completed') {
    if (event.usage) {
      out.push({
        type: 'usage',
        payload: {
          inputTokens: event.usage.input_tokens ?? 0,
          outputTokens: event.usage.output_tokens ?? 0,
        },
      });
    }
    return out;
  }

  if (type === 'turn.failed' || type === 'error') {
    const message =
      event.message ??
      (typeof event.error === 'string' ? event.error : event.error?.message) ??
      'codex 报告错误';
    const failure = classifyCodexFailure({ stderr: message, now });
    out.push({
      type: 'error',
      payload: errorPayloadOf(failure),
    });
    return out;
  }

  return out;
}

/** 逐行解析 JSONL；坏行忽略并计数，避免一条脏数据打断整轮。 */
export function parseCodexJsonl(chunk: string): { events: CodexJsonEvent[]; invalid: number } {
  const events: CodexJsonEvent[] = [];
  let invalid = 0;
  for (const line of chunk.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object') events.push(parsed as CodexJsonEvent);
      else invalid += 1;
    } catch {
      invalid += 1;
    }
  }
  return { events, invalid };
}

/**
 * Codex CLI 适配器。
 * 默认命令：`codex exec --json --skip-git-repo-check -C <cwd> [--model m] --sandbox <mode> --ask-for-approval <policy> <prompt>`
 */
export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex';
  readonly name = 'OpenAI Codex CLI';

  private readonly options: CodexAdapterOptions;
  private readonly children = new Map<string, ChildProcess>();
  private readonly sessions = new Map<string, string>();
  private detection: CodexDetection | null = null;
  private readonly output = new Map<string, { stdout: string; stderr: string }>();
  private readonly buffer = new Map<string, string>();

  constructor(options: CodexAdapterOptions = {}) {
    this.options = options;
  }

  capabilities(): AgentCapabilities {
    return { streaming: true, toolCalls: true, resumable: true };
  }

  /** 构建 spawn 参数（测试可直接断言）。参数顺序集中由 @daex/core 的 buildCodexExecArgs 决定。 */
  buildSpec(_prompt: string, resumeSessionId?: string): ProcessSpec {
    const args = buildCodexExecArgs({
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
      ...(this.options.model ? { model: this.options.model } : {}),
      // 非交互执行保持最小权限：默认只读沙箱 + 从不交互审批（走 -c approval_policy）。
      sandbox: this.options.sandbox ?? 'read-only',
      approval: this.options.approval ?? 'never',
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(this.options.outputSchema ? { outputSchema: this.options.outputSchema } : {}),
      ...(this.options.lastMessageFile ? { lastMessageFile: this.options.lastMessageFile } : {}),
      ...(this.options.json === false ? { json: false } : {}),
      ...(this.options.extraArgs?.length ? { extraArgs: this.options.extraArgs } : {}),
    });

    return {
      command: this.options.binary ?? 'codex',
      args,
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
      ...(this.options.env ? { env: this.options.env } : {}),
    };
  }

  /** `codex --version`：UI 的 connected 状态以此为准。 */
  detect(): Promise<boolean> {
    return Promise.resolve(this.detectDetailed().ok);
  }

  detectDetailed(): CodexDetection {
    if (this.detection) return this.detection;
    if (this.options.detectImpl) {
      this.detection = this.options.detectImpl();
      return this.detection;
    }
    const binary = this.options.binary ?? 'codex';
    const plan = planLaunch(binary, ['--version'], this.options.resolveCommand);
    const result = spawnSync(plan.command, plan.args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5_000,
    });
    const stdout = (result.stdout ?? '').trim();
    const stderr = (result.stderr ?? '').trim();
    if (result.error || result.status !== 0) {
      this.detection = {
        ok: false,
        detail: result.error?.message ?? stderr ?? `exit ${result.status}`,
      };
      return this.detection;
    }
    this.detection = { ok: true, version: stdout.split('\n')[0] ?? '', ...(stdout ? {} : {}) };
    return this.detection;
  }

  /** 最近一次 thread.started 捕获到的 thread/session UUID（供档案页/续接使用）。 */
  sessionId(runId: string): string | undefined {
    return this.sessions.get(runId);
  }

  start(input: AgentRunInput): Promise<AgentRunResult> {
    return this.launch(input);
  }

  private launch(input: AgentRunInput, resumeSessionId?: string): Promise<AgentRunResult> {
    const spec = this.buildSpec(input.prompt, resumeSessionId);
    const plan = planLaunch(spec.command, spec.args ?? [], this.options.resolveCommand);
    const spawnOptions = {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: ['pipe', 'pipe', 'pipe'] as Array<'pipe'>,
      detached: process.platform !== 'win32',
      windowsHide: true,
    };
    const child = this.options.spawnImpl
      ? this.options.spawnImpl(spec, spawnOptions)
      : spawn(plan.command, plan.args, spawnOptions);
    this.options.onProcess?.(child);

    // prompt 只经 stdin 传给 codex，不参与命令行拼装。
    // 子进程可能提前退出（EPIPE）：吞掉 stdin 错误，由 exit 码决定结果。
    child.stdin?.on('error', () => undefined);
    child.stdin?.write(input.prompt);
    child.stdin?.end();

    this.children.set(input.runId, child);
    this.output.set(input.runId, { stdout: '', stderr: '' });
    this.buffer.set(input.runId, '');

    const kill = this.options.killImpl ?? killProcessTree;
    const onAbort = (): void => {
      kill(child);
    };
    input.signal.addEventListener('abort', onAbort, { once: true });

    let terminalFailure: CodexFailure | undefined;
    const remember = (mapped: RunEventInput): void => {
      if (mapped.type === 'error') {
        terminalFailure = {
          code: mapped.payload.code as CodexFailureCode,
          message: mapped.payload.message,
          retryable: mapped.payload.retryable ?? false,
          ...(mapped.payload.faultCode ? { faultCode: mapped.payload.faultCode } : {}),
          ...(mapped.payload.resetAt ? { resetAt: mapped.payload.resetAt } : {}),
        };
      }
      input.emit(mapped);
    };
    const handleEvent = (event: CodexJsonEvent): void => {
      // 先收到可重试的连接 error、随后 turn.completed 的真实成功回执：以最终成功为准。
      if (event.type === 'turn.completed') terminalFailure = undefined;
      if (
        event.type === 'thread.started' &&
        typeof event.thread_id === 'string' &&
        event.thread_id.trim()
      ) {
        const id = event.thread_id.trim();
        if (this.sessions.get(input.runId) !== id) {
          this.sessions.set(input.runId, id);
          try {
            this.options.onSessionId?.(id);
          } catch {
            /* 会话 ID 只是回执，不能反向打断执行。 */
          }
        }
      }
      for (const mapped of mapCodexEvent(event)) remember(mapped);
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString();
      const state = this.output.get(input.runId);
      if (state) state.stdout += text;
      input.heartbeat();

      const buffer = (this.buffer.get(input.runId) ?? '') + text;
      const lines = buffer.split('\n');
      this.buffer.set(input.runId, lines.pop() ?? '');
      for (const event of parseCodexJsonl(lines.join('\n')).events) {
        handleEvent(event);
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const state = this.output.get(input.runId);
      if (state) state.stderr += chunk.toString();
      input.heartbeat();
    });

    return new Promise<AgentRunResult>((resolve) => {
      let settled = false;
      const finish = (result: AgentRunResult, error?: Error): void => {
        if (settled) return;
        settled = true;
        input.signal.removeEventListener('abort', onAbort);

        // 进程结束时最后一行可能没有换行：flush 缓冲区，避免丢掉收尾事件。
        const pending = this.buffer.get(input.runId) ?? '';
        if (pending.trim()) {
          for (const event of parseCodexJsonl(pending).events) {
            handleEvent(event);
          }
          this.buffer.delete(input.runId);
        }

        this.children.delete(input.runId);
        const state = this.output.get(input.runId) ?? { stdout: '', stderr: '' };
        this.output.delete(input.runId);
        this.buffer.delete(input.runId);

        if (error) {
          const failure = classifyCodexFailure({
            stderr: state.stderr,
            stdout: state.stdout,
            error,
          });
          const payload = errorPayloadOf(failure);
          input.emit({
            type: 'error',
            payload,
          });
          input.emit({
            type: 'done',
            payload: {
              status: 'failed',
              exitCode: null,
              ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
              ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
            },
          });
          resolve({
            exitCode: null,
            signal: null,
            status: 'failed',
            errorCode: failure.code,
            errorMessage: failure.message,
            ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
            ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
          });
          return;
        }

        let failure = terminalFailure;
        if (result.exitCode !== 0) {
          failure = classifyCodexFailure({
            stderr: state.stderr,
            stdout: state.stdout,
            exitCode: result.exitCode,
          });
          input.emit({
            type: 'error',
            payload: errorPayloadOf(failure),
          });
        }
        if (failure) {
          resolve({
            ...result,
            status: 'failed',
            errorCode: failure.code,
            errorMessage: failure.message,
            ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
            ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
          });
          return;
        }
        resolve(result);
      };

      child.once('error', (error: Error) => finish({ exitCode: null, signal: null }, error));
      child.once('close', (code: number | null, signal: string | null) =>
        finish({ exitCode: code, signal }),
      );
    });
  }

  /** 当前 run 的子进程 PID；取消后用于断言没有残留进程。 */
  pid(runId: string): number | undefined {
    return this.children.get(runId)?.pid;
  }

  async cancel(runId: string): Promise<void> {
    const child = this.children.get(runId);
    if (!child) return;
    const kill = this.options.killImpl ?? killProcessTree;
    kill(child);
    this.children.delete(runId);
  }

  /** 原生续接：`codex exec resume <SESSION_ID>`，prompt 继续经 stdin 传入。 */
  resume(runId: string, _lastEventId: number, input: AgentRunInput): Promise<AgentRunResult> {
    const sessionId = this.options.sessionId ?? this.sessions.get(runId);
    if (!sessionId) {
      return Promise.reject(
        new Error('codex 适配器缺少 sessionId，无法续接；请重新发起 run'),
      );
    }
    return this.launch(input, sessionId);
  }
}
