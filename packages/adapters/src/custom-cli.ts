import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import type { RunEventInput, RunEventType } from '@daex/protocol';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentRunInput,
  AgentRunResult,
  ProcessSpec,
} from './types.ts';
import { killProcessTree } from './supervisor.ts';

export type OutputMode = 'text' | 'jsonl';

export const MAPPABLE_EVENT_TYPES: RunEventType[] = [
  'status',
  'text',
  'tool_call',
  'tool_result',
  'usage',
  'artifact',
  'error',
  'done',
];

/** 字段映射：JSONL 点路径 → RunEvent 类型（如 `"message.content": "text"`）。 */
export type OutputMapping = Record<string, RunEventType>;

export interface CustomCliConfig {
  id: string;
  name: string;
  /** 可执行文件；win32 裸命令会按 PATHEXT 解析（.cmd/.bat）。 */
  command: string;
  /** 参数模板：支持 `{{prompt}}`；不含占位符时 prompt 走 stdin。 */
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  output?: OutputMode;
  /** JSONL 字段映射；缺省按内置启发式（text/usage/error）。 */
  mapping?: OutputMapping;
  /** 探测参数，默认 `--version`。 */
  detectArgs?: string[];
  /** prompt 是否走 stdin（默认：args 里没有 {{prompt}} 时 true）。 */
  promptViaStdin?: boolean;
  capabilities?: Partial<AgentCapabilities>;
}

export class CustomCliConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CustomCliConfigError';
  }
}

/** 读取点路径（a.b.c / a.0.b），缺失返回 undefined。 */
export function readPath(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const segment of path.split('.')) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * 校验映射配置：未知事件类型或空路径直接抛可读错误（验收 2）。
 */
export function validateMapping(mapping: OutputMapping | undefined): OutputMapping {
  if (!mapping) return {};
  const entries = Object.entries(mapping);
  if (entries.length === 0) return {};
  for (const [path, type] of entries) {
    if (!path.trim()) {
      throw new CustomCliConfigError('映射配置错误：字段路径不能为空');
    }
    if (!MAPPABLE_EVENT_TYPES.includes(type)) {
      throw new CustomCliConfigError(
        `映射配置错误：字段 "${path}" 的事件类型 "${String(type)}" 不受支持；可选：${MAPPABLE_EVENT_TYPES.join(' / ')}`,
      );
    }
  }
  return mapping;
}

/** 把一条 JSONL 记录按映射转成 RunEventInput。 */
export function mapLine(
  record: unknown,
  mapping: OutputMapping,
): { events: RunEventInput[]; unmatched: number } {
  const events: RunEventInput[] = [];
  let unmatched = 0;
  for (const [path, type] of Object.entries(mapping)) {
    const raw = readPath(record, path);
    if (raw === undefined || raw === null || raw === '') continue;
    events.push(toEvent(type, raw, record));
  }
  if (events.length === 0) unmatched += 1;
  return { events, unmatched };
}

function toEvent(type: RunEventType, raw: unknown, record: unknown): RunEventInput {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  switch (type) {
    case 'text':
      return { type: 'text', payload: { text } };
    case 'status':
      return { type: 'status', payload: { status: 'running', detail: text } };
    case 'tool_call': {
      const name = typeof raw === 'string' ? raw : String(readPath(raw, 'name') ?? 'tool');
      return {
        type: 'tool_call',
        payload: {
          callId: String(readPath(raw, 'id') ?? name),
          name,
          arguments: readPath(raw, 'arguments') ?? raw,
        },
      };
    }
    case 'tool_result': {
      const callId = String(readPath(raw, 'id') ?? 'tool');
      return {
        type: 'tool_result',
        payload: { callId, ok: readPath(raw, 'ok') !== false, result: raw },
      };
    }
    case 'usage': {
      if (typeof raw === 'number') {
        return { type: 'usage', payload: { inputTokens: raw, outputTokens: 0 } };
      }
      const inputTokens = Number(readPath(raw, 'inputTokens') ?? readPath(raw, 'input_tokens') ?? 0);
      const outputTokens = Number(
        readPath(raw, 'outputTokens') ?? readPath(raw, 'output_tokens') ?? 0,
      );
      return { type: 'usage', payload: { inputTokens, outputTokens } };
    }
    case 'artifact':
      return { type: 'artifact', payload: { path: typeof raw === 'string' ? raw : text } };
    case 'error': {
      const message = typeof raw === 'string' ? raw : String(readPath(raw, 'message') ?? text);
      const code = String(readPath(raw, 'code') ?? 'CUSTOM_CLI_ERROR');
      return { type: 'error', payload: { code, message, retryable: false } };
    }
    case 'done':
      return { type: 'done', payload: { status: 'succeeded' } };
    default:
      void record;
      return { type: 'status', payload: { status: 'running', detail: text } };
  }
}

/** 无映射时的启发式：常见字段名直接认。 */
const HEURISTIC_MAPPING: OutputMapping = {
  'message.content': 'text',
  content: 'text',
  text: 'text',
  'usage.input_tokens': 'usage',
  error: 'error',
};

/** win32 上 npm shim 是 .cmd：解析真实路径并决定是否需要 cmd.exe 包装。 */
export function resolveCommand(command: string): string {
  if (process.platform !== 'win32') return command;
  if (/\.[a-z0-9]+$/i.test(command)) return command;
  const where = spawnSync('where', [command], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    timeout: 5_000,
  });
  if (where.status !== 0 || !where.stdout) return command;
  return where.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? command;
}

export function quoteWindowsArg(arg: string): string {
  if (arg === '') return '""';
  if (!/[ \t"&|<>^%!()\r\n]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

/** .cmd/.bat 用 cmd.exe /d /s /c（不用 shell:true），其余直接 spawn。 */
export function launchPlan(command: string, args: string[]): { command: string; args: string[] } {
  const resolved = resolveCommand(command);
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(resolved)) {
    return { command: resolved, args };
  }
  const line = [resolved, ...args].map(quoteWindowsArg).join(' ');
  return { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', line] };
}

/** 由配置构建实际命令：prompt 要么替换 {{prompt}}，要么走 stdin。 */
export function buildCommand(
  config: CustomCliConfig,
  prompt: string,
): { spec: ProcessSpec; stdin?: string } {
  const template = config.args ?? [];
  const usesPlaceholder = template.some((arg) => arg.includes('{{prompt}}'));
  const args = template.map((arg) => arg.replaceAll('{{prompt}}', prompt));
  const viaStdin = config.promptViaStdin ?? !usesPlaceholder;

  // 安全检查：命令行里出现 prompt 时，Windows 的 cmd.exe 转义无法覆盖所有元字符，
  // 直接拒绝（要求走 stdin），从根上消除注入面。
  const promptInArgs = args.some((arg) => arg.includes(prompt));
  if (process.platform === 'win32' && promptInArgs && /[&|<>^"%!()\r\n]/.test(prompt)) {
    throw new CustomCliConfigError(
      '配置错误：prompt 含 Windows 命令元字符，禁止拼进命令行；请去掉 args 里的 {{prompt}} 改用 stdin',
    );
  }

  const finalArgs = viaStdin ? [...args, '-'] : args;
  const plan = launchPlan(config.command, finalArgs);

  return {
    spec: {
      command: plan.command,
      args: plan.args,
      ...(config.cwd ? { cwd: config.cwd } : {}),
      ...(config.env ? { env: config.env } : {}),
    },
    ...(viaStdin ? { stdin: prompt } : {}),
  };
}

/** 可配置 CLI 适配器：WorkBuddy 与任意未知 CLI 都走这里。 */
export class CustomCliAdapter implements AgentAdapter {
  readonly id: string;
  readonly name: string;
  private readonly config: CustomCliConfig;
  private readonly mapping: OutputMapping;
  private readonly children = new Map<string, ChildProcess>();
  private readonly settlers = new Map<string, (result: AgentRunResult) => void>();
  private detectResult: { ok: boolean; detail?: string } | null = null;

  constructor(config: CustomCliConfig, options: { spawnImpl?: (spec: ProcessSpec) => ChildProcess } = {}) {
    if (!config.id.trim()) throw new CustomCliConfigError('配置错误：id 不能为空');
    if (!config.command.trim()) throw new CustomCliConfigError('配置错误：command 不能为空');
    this.id = config.id;
    this.name = config.name;
    this.config = config;
    this.mapping = validateMapping(config.mapping) ?? {};
    const args = config.args ?? [];
    if (config.promptViaStdin === false && !args.some((arg) => arg.includes('{{prompt}}'))) {
      throw new CustomCliConfigError(
        '配置错误：promptViaStdin=false 时 args 必须包含 {{prompt}} 占位符，否则 prompt 会被丢弃',
      );
    }
    this.spawnImpl = options.spawnImpl;
  }

  private readonly spawnImpl?: (spec: ProcessSpec) => ChildProcess;

  capabilities(): AgentCapabilities {
    return {
      streaming: (this.config.output ?? 'text') === 'jsonl' || true,
      toolCalls: Object.values(this.mapping).some((type) => type === 'tool_call'),
      resumable: false,
      ...this.config.capabilities,
    };
  }

  detect(): Promise<boolean> {
    if (this.detectResult) return Promise.resolve(this.detectResult.ok);
    const plan = launchPlan(this.config.command, this.config.detectArgs ?? ['--version']);
    const result = spawnSync(plan.command, plan.args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5_000,
    });
    const ok = !result.error && result.status === 0;
    this.detectResult = {
      ok,
      detail: ok ? (result.stdout ?? '').trim() : (result.error?.message ?? result.stderr ?? '').trim(),
    };
    return Promise.resolve(ok);
  }

  start(input: AgentRunInput): Promise<AgentRunResult> {
    const { spec, stdin } = buildCommand(this.config, input.prompt);
    const child = this.spawnImpl
      ? this.spawnImpl(spec)
      : spawn(spec.command, spec.args ?? [], {
          cwd: spec.cwd,
          env: { ...process.env, ...spec.env },
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
    this.children.set(input.runId, child);

    if (stdin !== undefined) {
      child.stdin?.write(stdin);
    }
    child.stdin?.end();

    let buffer = '';
    const flushLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if ((this.config.output ?? 'text') === 'text') {
        input.emit({ type: 'text', payload: { text: line } });
        return;
      }
      let record: unknown;
      try {
        record = JSON.parse(trimmed);
      } catch {
        input.emit({ type: 'status', payload: { status: 'running', detail: trimmed } });
        return;
      }
      const mapping = Object.keys(this.mapping).length > 0 ? this.mapping : HEURISTIC_MAPPING;
      for (const event of mapLine(record, mapping).events) input.emit(event);
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      input.heartbeat();
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) flushLine(line);
    });
    child.stderr?.on('data', () => input.heartbeat());

    return new Promise<AgentRunResult>((resolve) => {
      let settled = false;
      let fallback: NodeJS.Timeout | undefined;

      const finish = (result: AgentRunResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (fallback) clearTimeout(fallback);
        if (buffer.trim()) flushLine(buffer);
        buffer = '';
        this.children.delete(input.runId);
        this.settlers.delete(input.runId);
        resolve(result);
      };
      this.settlers.set(input.runId, finish);

      /** 杀进程后 300ms 仍未 close（假 child / kill 失败）就兜底结束，避免 Promise 永久挂起。 */
      const settleAfterKill = (): void => {
        if (fallback) return;
        fallback = setTimeout(() => finish({ exitCode: null, signal: 'SIGKILL' }), 300);
        // 不要 unref：兜底 settle 必须让事件循环保持到 resolve（Linux CI 会提前退出）。
      };

      const timer = setTimeout(() => {
        killProcessTree(child);
        input.emit({
          type: 'error',
          payload: {
            code: 'TIMEOUT',
            message: `自定义 CLI 超时（${this.config.timeoutMs ?? 0}ms）`,
            retryable: true,
          },
        });
        settleAfterKill();
      }, this.config.timeoutMs ?? 5 * 60_000);
      // 不要 unref：超时 settle 依赖该定时器。

      child.once('error', (error: Error) => {
        input.emit({
          type: 'error',
          payload: { code: 'SPAWN_FAILED', message: error.message, retryable: false },
        });
        finish({ exitCode: null, signal: null });
      });
      child.once('close', (code, signal) => {
        if (code !== 0 && code !== null) {
          input.emit({
            type: 'error',
            payload: { code: 'CUSTOM_CLI_EXIT', message: `命令退出码 ${code}`, retryable: true },
          });
        }
        finish({ exitCode: code, signal });
      });
    });
  }

  /** 当前 run 的子进程 PID；取消后用于断言没有残留。 */
  pid(runId: string): number | undefined {
    return this.children.get(runId)?.pid;
  }

  async cancel(runId: string): Promise<void> {
    const child = this.children.get(runId);
    const settle = this.settlers.get(runId);
    if (!child) {
      settle?.({ exitCode: null, signal: 'SIGKILL' });
      return;
    }
    killProcessTree(child);
    // kill 可能失败或子进程不响应：300ms 后兜底 settle，保证调用方不会永久挂起。
    setTimeout(() => settle?.({ exitCode: null, signal: 'SIGKILL' }), 300);
    this.children.delete(runId);
  }

  resume(_runId: string, _lastEventId: number, _input: AgentRunInput): Promise<AgentRunResult> {
    return Promise.reject(new Error('自定义 CLI 不支持 resume'));
  }
}