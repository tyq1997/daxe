import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDshRunArgs, type DshApprovalPolicy, type DshPermissionMode } from '@daex/core';
import type { RunEventInput } from '@daex/protocol';
import { DETECT_TIMEOUT_MS } from './detect.ts';
import { buildSpawnSpec, resolveBinPath } from './gemini.ts';
import { killProcessTree } from './supervisor.ts';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentRunInput,
  AgentRunResult,
  ProcessSpec,
} from './types.ts';

/**
 * DSH（DeepSeek Harness）无头适配器。
 *
 * 真实 CLI 契约（@deepseek-ai/dsh 0.2.2-rc.5 实测，TAN-11036）：
 *   dsh [--patch <file>] --profile headless --json [--session-id <id>]
 *       [--permission-mode <preset>] [--approval-policy <policy>] [--add-dir <dir>] -
 * prompt 从 stdin 传入；stdout 每行一个 JSON 事件；stderr 仅诊断。
 * 证据与「暂不支持」清单见 docs/agent-integration/dsh-platform.md。
 */

export interface DshOptions {
  /** 可执行文件；缺省读 `DAEX_DSH_BIN`，再缺省 `dsh`（Windows 可通过 dsh.cmd）。 */
  bin?: string;
  /** 运行参数透传（已由 core 契约生成的参数请勿重复传入）。 */
  args?: readonly string[];
  /** DSH profile；缺省 headless。 */
  profile?: string;
  /** 结构化 JSONL；缺省 true。 */
  json?: boolean;
  permissionMode?: DshPermissionMode;
  approvalPolicy?: DshApprovalPolicy;
  addDirs?: readonly string[];
  /** dsh-mcp-client 的 cordis patch 覆盖文件。 */
  patchFiles?: readonly string[];
  /**
   * 显式上游 Session ID。跨进程续接时由服务端从 agent_connections 恢复并注入；
   * 与进程内 sessions 映射不同，它不依赖同一个 adapter 实例。
   */
  sessionId?: string;
  /** 工作目录：DSH 没有 --cwd，只能由启动进程指定。 */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** 单轮超时；缺省 10 分钟。 */
  timeoutMs?: number;
  /** 可选：收到原生 thinking 块时的实时回调（不影响 RunEvent 协议与事项评论）。 */
  onThinking?: (text: string) => void;
  /** 测试注入：替换 child_process.spawn（受限沙箱无法创建管道时用假进程）。 */
  spawnImpl?: typeof spawn;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/** Windows `.cmd`/`.bat` 是批处理脚本，必须经 shell 启动（否则 spawn 报 EINVAL）。 */
export function isShellScript(bin: string): boolean {
  return /\.(cmd|bat)$/i.test(bin.trim());
}

/** 仅 Windows 需要 shell；POSIX 上 `.cmd` 只是普通文件名。 */
export function needsShell(bin: string): boolean {
  return process.platform === 'win32' && isShellScript(bin);
}

export function resolveDshBin(options: DshOptions = {}): string {
  return options.bin?.trim() || process.env['DAEX_DSH_BIN']?.trim() || 'dsh';
}

/** Apply overrides in registration order, folding Windows names before the child sees them. */
export function mergeDshEnv(overrides: NodeJS.ProcessEnv = {}, base = process.env): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return { ...base, ...overrides };
  return Object.fromEntries([...Object.entries(base), ...Object.entries(overrides)]
    .map(([name, value]) => [name.toUpperCase(), value]));
}

/**
 * 解析 DSH 的一行 JSONL（真实 headless 投影 + 历史简化写法）。
 *
 * 0.2.2-rc.5 事件：session / status{phase} / text / thinking /
 * tool_call{callId,tool,input} / tool_result{callId,status,result} / error{message} /
 * final{sessionId,reason,text}。未知/心跳行返回 null。
 */
export function parseDshEvent(line: string): RunEventInput | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  const type = typeof raw['type'] === 'string' ? raw['type'] : '';

  switch (type) {
    case 'text':
    case 'text_delta': {
      const text = typeof raw['text'] === 'string' ? raw['text'] : '';
      return text ? { type: 'text', payload: { text } } : null;
    }
    case 'content_block_delta': {
      const delta = raw['delta'] as { type?: string; text?: string } | undefined;
      if (delta?.type === 'text_delta' && delta.text) {
        return { type: 'text', payload: { text: delta.text } };
      }
      return null;
    }
    case 'thinking':
      // 推理内容不进入事项评论；保留在原始 JSONL 中即可。
      return null;
    case 'tool_call':
    case 'tool_use': {
      const callId = String(raw['callId'] ?? raw['id'] ?? '');
      const name = String(raw['tool'] ?? raw['name'] ?? '');
      if (!callId || !name) return null;
      return {
        type: 'tool_call',
        payload: {
          callId,
          name,
          ...(raw['input'] === undefined && raw['arguments'] === undefined
            ? {}
            : { arguments: raw['input'] ?? raw['arguments'] }),
        },
      };
    }
    case 'tool_result': {
      const callId = String(raw['callId'] ?? raw['tool_use_id'] ?? '');
      if (!callId) return null;
      const status = typeof raw['status'] === 'string' ? raw['status'] : '';
      const ok = status
        ? status !== 'error'
        : raw['ok'] === undefined
          ? raw['is_error'] !== true
          : raw['ok'] === true;
      return {
        type: 'tool_result',
        payload: {
          callId,
          ok,
          ...(status ? { status } : {}),
          ...(raw['result'] === undefined ? {} : { result: raw['result'] }),
          ...(typeof raw['error'] === 'string' ? { error: raw['error'] } : {}),
        },
      };
    }
    case 'usage': {
      const usage = (raw['usage'] ?? raw) as Record<string, unknown>;
      const inputTokens = numberOrUndefined(usage['input_tokens'] ?? usage['inputTokens']);
      const outputTokens = numberOrUndefined(usage['output_tokens'] ?? usage['outputTokens']);
      const costMicroYuan = numberOrUndefined(usage['cost_micro_yuan'] ?? usage['costMicroYuan']);
      if (inputTokens === undefined && outputTokens === undefined && costMicroYuan === undefined) {
        return null;
      }
      return {
        type: 'usage',
        payload: {
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
          ...(costMicroYuan === undefined ? {} : { costMicroYuan }),
        },
      };
    }
    case 'error': {
      const reason = typeof raw['reason'] === 'string' ? raw['reason'] : '';
      const message =
        typeof raw['message'] === 'string' ? raw['message'] : reason || 'DSH 运行失败';
      // 真实 CLI：未知 --session-id 只发 error + 退出 1，不会新建会话。
      const missingSession =
        /does not exist; omit --session-id|unknown.*session|session.*not found/i.test(message);
      return {
        type: 'error',
        payload: {
          code: missingSession ? 'DSH_SESSION_NOT_FOUND' : String(raw['code'] ?? 'DSH_ERROR'),
          message,
          ...(raw['retryable'] === true && !missingSession ? { retryable: true } : {}),
        },
      };
    }
    case 'final': {
      // final.reason 是 durable turn reason：只有 completed + 退出码 0 才算完成。
      // aborted/blocked/max-tokens/error 等都不是成功，不能只判断 kind==='error'。
      const reason = raw['reason'];
      const kind =
        reason && typeof reason === 'object'
          ? String((reason as { kind?: string }).kind ?? '')
          : '';
      const status =
        kind === 'completed' || kind === ''
          ? 'succeeded'
          : kind === 'aborted'
            ? 'canceled'
            : 'failed';
      const detail = (reason as { error?: { message?: unknown } } | null)?.error?.message;
      const keyMissing = typeof detail === 'string' &&
        /(?:missing|no|provide|requires?).{0,60}api[ _-]?key|api[ _-]?key.{0,60}(?:missing|set|not configured)/i.test(detail);
      return {
        type: 'done',
        payload: {
          status,
          ...(typeof raw['text'] === 'string' ? { text: raw['text'] } : {}),
          ...(typeof raw['sessionId'] === 'string' ? { sessionId: raw['sessionId'] } : {}),
          ...(keyMissing ? { errorMessage: 'DSH 模型缺少 API 凭据。请先在 DSH 中完成模型配置。' } : {}),
        },
      };
    }
    case 'done': {
      const status = raw['status'];
      return {
        type: 'done',
        payload: {
          status:
            status === 'failed' || status === 'canceled' || status === 'timeout'
              ? status
              : 'succeeded',
          ...(numberOrUndefined(raw['exitCode']) === undefined
            ? {}
            : { exitCode: numberOrUndefined(raw['exitCode']) }),
        },
      };
    }
    case 'status': {
      // 真实事件为 {type:'status', phase, ...}；历史写法为 {status:'running'}。
      if (typeof raw['phase'] === 'string') {
        // turn_end 只表示本轮事件结束，终态由随后的 final.reason + 退出码决定；
        // 旧实现把它直接映射为 succeeded，会把 error/aborted 误报为成功。
        if (raw['phase'] === 'turn_end') return null;
        return {
          type: 'status',
          payload: {
            status: 'running',
            detail: raw['phase'],
          },
        };
      }
      const status = raw['status'];
      if (
        status === 'queued' ||
        status === 'running' ||
        status === 'succeeded' ||
        status === 'failed' ||
        status === 'canceled' ||
        status === 'timeout'
      ) {
        return { type: 'status', payload: { status } };
      }
      return null;
    }
    default:
      return null;
  }
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * 真实 0.2.2-rc.5 的 step_end 把用量嵌在 status 事件里，而不是独立的 `usage` 事件：
 * `{"type":"status","phase":"step_end","usage":{"inputTokens":…,"outputTokens":…}}`。
 * 这里单独抽取，避免把 status 与 usage 两种语义混进一个 RunEvent。
 */
export function parseDshUsage(line: string): RunEventInput | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (raw['type'] !== 'status' || raw['phase'] !== 'step_end') return null;
  const usage = (raw['usage'] ?? {}) as Record<string, unknown>;
  const inputTokens = numberOrUndefined(usage['input_tokens'] ?? usage['inputTokens']);
  const outputTokens = numberOrUndefined(usage['output_tokens'] ?? usage['outputTokens']);
  const costMicroYuan = numberOrUndefined(usage['cost_micro_yuan'] ?? usage['costMicroYuan']);
  if (inputTokens === undefined && outputTokens === undefined && costMicroYuan === undefined) {
    return null;
  }
  return {
    type: 'usage',
    payload: {
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(costMicroYuan === undefined ? {} : { costMicroYuan }),
    },
  };
}

export interface DshProbe {
  available: boolean;
  bin: string;
  version?: string;
  error?: string;
}

function launchDshProbe(bin: string, flag: '--version' | '--help', env: NodeJS.ProcessEnv, timeout: number, cwd?: string) {
  const launch = buildSpawnSpec(bin, [flag]);
  return spawnSync(launch.command, launch.args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024,
    windowsHide: true,
    windowsVerbatimArguments: Boolean(launch.windowsVerbatimArguments),
  });
}

/** The launcher advertises the DSH command and profile flag without starting a profile. */
export function hasDshCliIdentity(bin: string, env: NodeJS.ProcessEnv, timeout = DETECT_TIMEOUT_MS): boolean {
  try {
    const result = launchDshProbe(bin, '--help', env, timeout);
    const help = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    return !result.error && result.status === 0 &&
      /^\s*Usage:\s*dsh(?=\s|$)/im.test(help) && /\s--profile(?=\s|[=<])/i.test(help);
  } catch {
    return false;
  }
}

export function canLaunchDsh(bin: string, env: NodeJS.ProcessEnv): boolean {
  try {
    // Each flag starts a new process. A slow version check must not consume
    // the help process's startup budget.
    const result = launchDshProbe(bin, '--version', env, DETECT_TIMEOUT_MS);
    const version = /^(?:(?:dsh|DeepSeek Harness)\s+)?v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/i;
    const validVersion = !result.error && result.status === 0 &&
      [result.stdout, result.stderr].some((output) => output?.split(/\r?\n/).some((line) => version.test(line.trim())));
    return validVersion && hasDshCliIdentity(bin, env);
  } catch {
    return false;
  }
}

export class DshAdapter implements AgentAdapter {
  readonly id = 'dsh';
  readonly name = 'DSH (DeepSeek Harness)';

  private readonly options: DshOptions;
  private readonly children = new Map<string, ReturnType<typeof spawn>>();
  private readonly sessions = new Map<string, string>();
  /** tool_result 去重：同一 callId 的重复行只向事项写一次，避免重试/压缩回放污染事件流。 */
  private readonly seenToolResults = new WeakMap<AgentRunInput, Set<string>>();

  constructor(options: DshOptions = {}) {
    this.options = options;
  }

  capabilities(): AgentCapabilities {
    return { streaming: true, toolCalls: true, resumable: true };
  }

  /** 版本探测：`dsh --version`。不执行模型任务。 */
  async detect(): Promise<boolean> {
    return (await this.probe()).available;
  }

  async probe(): Promise<DshProbe> {
    const env = mergeDshEnv(this.options.env);
    const bin = resolveBinPath(resolveDshBin(this.options), env);
    const first = launchDshProbe(bin, '--version', env, 5_000, this.options.cwd);

    // 受限沙箱禁止创建管道（EPERM）：退化为只判断退出码，拿不到版本号。
    let version = '';
    let result: { error?: Error; status: number | null } = first;
    if (first.error && (first.error as { code?: string }).code === 'EPERM') {
      const versionFile = join(tmpdir(), `daex-dsh-version-${process.pid}.txt`);
      const quoted = `"${bin}" --version`;
      result = spawnSync(`${quoted} > "${versionFile}" 2>&1`, {
        cwd: this.options.cwd,
        env,
        stdio: 'ignore',
        timeout: 5_000,
        windowsHide: true,
        shell: true,
      });
      try {
        version = readFileSync(versionFile, 'utf8').trim().split(/\r?\n/).at(-1) ?? '';
      } catch {
        /* 读不到就留空 */
      } finally {
        try {
          unlinkSync(versionFile);
        } catch {
          /* ignore */
        }
      }
    } else {
      version = (first.stdout ?? '').trim().split(/\r?\n/).at(-1) ?? '';
    }

    if (result.error || result.status !== 0) {
      return {
        available: false,
        bin,
        error: result.error?.message ?? `dsh --version 退出码 ${result.status ?? 'null'}`,
      };
    }
    return { available: true, bin, ...(version ? { version } : {}) };
  }

  start(input: AgentRunInput): Promise<AgentRunResult> {
    return this.spawnRun(input);
  }

  /**
   * resume：`--session-id <id>`。跨进程时由 options.sessionId 提供；同进程兜底查 sessions。
   * 两者都没有时明确失败，不退化成新会话，避免把丢失会话伪造成历史回放。
   */
  resume(runId: string, _lastEventId: number, input: AgentRunInput): Promise<AgentRunResult> {
    const sessionId = this.options.sessionId?.trim() || this.sessions.get(runId);
    if (!sessionId) {
      input.emit({
        type: 'error',
        payload: {
          code: 'DSH_SESSION_MISSING',
          message: '没有可用的上游 Session ID，不能续接；请重新绑定原会话',
        },
      });
      return Promise.resolve({ exitCode: 1, signal: null });
    }
    return this.spawnRun(input, sessionId);
  }

  async cancel(runId: string): Promise<void> {
    const child = this.children.get(runId);
    if (child) killProcessTree(child);
  }

  /** 当前 run 的子进程 PID（取消后用于断言无残留）。 */
  pid(runId: string): number | undefined {
    return this.children.get(runId)?.pid;
  }

  sessionIdOf(runId: string): string | undefined {
    return this.sessions.get(runId);
  }

  private buildSpec(sessionId?: string): ProcessSpec {
    const effectiveSessionId = sessionId?.trim() || this.options.sessionId?.trim();
    const args = buildDshRunArgs({
      ...(this.options.profile ? { profile: this.options.profile } : {}),
      ...(this.options.json === undefined ? {} : { json: this.options.json }),
      ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
      ...(this.options.permissionMode ? { permissionMode: this.options.permissionMode } : {}),
      ...(this.options.approvalPolicy ? { approvalPolicy: this.options.approvalPolicy } : {}),
      ...(this.options.addDirs?.length ? { addDirs: this.options.addDirs } : {}),
      ...(this.options.patchFiles?.length ? { patchFiles: this.options.patchFiles } : {}),
      ...(this.options.args?.length ? { extraArgs: this.options.args } : {}),
    });
    return {
      command: resolveDshBin(this.options),
      args,
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
      ...(this.options.env ? { env: this.options.env } : {}),
    };
  }

  private spawnRun(input: AgentRunInput, resumeSessionId?: string): Promise<AgentRunResult> {
    const spec = this.buildSpec(resumeSessionId);
    const env = mergeDshEnv(spec.env);
    const bin = resolveBinPath(spec.command, env);
    const launch = buildSpawnSpec(bin, spec.args ?? []);
    const configuredTimeout = Number(
      env['DAEX_DSH_TIMEOUT_MS'] ?? '',
    );
    const timeoutMs =
      this.options.timeoutMs ??
      (Number.isFinite(configuredTimeout) && configuredTimeout > 0
        ? configuredTimeout
        : DEFAULT_TIMEOUT_MS);

    return new Promise<AgentRunResult>((resolve, reject) => {
      const child = (this.options.spawnImpl ?? spawn)(launch.command, launch.args, {
        cwd: spec.cwd,
        env,
        // DSH 的任务正文只从 stdin 读取；prompt 不进入命令行。
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: Boolean(launch.windowsVerbatimArguments),
      });
      this.children.set(input.runId, child);

      // 进程提前退出时 write 会 EPIPE；错误由 close/error 事件承载。
      try {
        child.stdin?.end(`${input.prompt}\n`, 'utf8');
      } catch {
        /* ignore */
      }
      child.stdin?.on('error', () => undefined);

      let buffer = '';
      let settled = false;
      const finish = (result: AgentRunResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        input.signal.removeEventListener('abort', onAbort);
        this.children.delete(input.runId);
        resolve(result);
      };
      const timeout = setTimeout(() => {
        input.emit({
          type: 'error',
          payload: {
            code: 'DSH_TIMEOUT',
            message: `DSH 超过 ${timeoutMs}ms 未完成`,
            retryable: true,
          },
        });
        killProcessTree(child);
        // 真实进程被 kill 后会走 close；僵死或假进程用兜底计时结束。
        setTimeout(() => finish({ exitCode: null, signal: 'SIGKILL' }), 300);
      }, timeoutMs);
      // 不要 unref：超时 settle 依赖该定时器（否则 Linux 上事件循环提前退出）。

      const onAbort = (): void => killProcessTree(child);
      input.signal.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (chunk: Buffer) => {
        input.heartbeat();
        buffer += chunk.toString('utf8');
        let index = buffer.indexOf('\n');
        while (index >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          this.handleLine(input, line);
          index = buffer.indexOf('\n');
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        input.heartbeat();
        for (const line of chunk.toString('utf8').split(/\r?\n/)) {
          if (
            /entry did not activate|initial connection or tool synchronization failed/.test(line)
          ) {
            input.emit({
              type: 'error',
              payload: {
                code: 'DSH_MCP_STARTUP',
                message: `MCP 插件未激活：${line.trim()}`,
                retryable: true,
              },
            });
          }
        }
      });

      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        input.signal.removeEventListener('abort', onAbort);
        this.children.delete(input.runId);
        reject(error);
      });

      child.once('close', (code, signal) => {
        if (buffer.trim()) this.handleLine(input, buffer);
        finish({ exitCode: code, signal });
      });
    });
  }

  private handleLine(input: AgentRunInput, line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;

    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof raw['sessionId'] === 'string' && raw['sessionId']) {
      this.sessions.set(input.runId, raw['sessionId']);
    }
    if (raw['type'] === 'thinking' && this.options.onThinking) {
      const thinkingText = typeof raw['text'] === 'string'
        ? raw['text']
        : typeof raw['thinking'] === 'string'
          ? raw['thinking']
          : typeof raw['delta'] === 'string'
            ? raw['delta']
            : '';
      if (thinkingText) this.options.onThinking(thinkingText);
    }
    const event = parseDshEvent(trimmed);
    if (event) {
      if (event.type === 'tool_result') {
        let seen = this.seenToolResults.get(input);
        if (!seen) {
          seen = new Set();
          this.seenToolResults.set(input, seen);
        }
        const callId = (event.payload as { callId?: string }).callId ?? '';
        if (callId && seen.has(callId)) return;
        if (callId) seen.add(callId);
      }
      input.emit(event);
    }

    // 真实 step_end 的 usage 内嵌在 status 行里；单独投影为 usage 事件，供用量统计消费。
    const usage = parseDshUsage(trimmed);
    if (usage) input.emit(usage);
  }
}
