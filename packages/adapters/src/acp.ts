/**
 * TAN-11067：标准 ACP（Agent Client Protocol）stdio 适配器。
 *
 * 只实现 ACP 的 JSON-RPC 2.0 换行分帧子集：initialize → session/new（或 session/load）
 * → session/prompt → session/update 通知 → session/cancel。协议版本缺省 1。
 * 不把 stdout/stderr 原文当证据输出，错误一律用结构化 code + 摘要。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { RunEventInput } from '@daex/protocol';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentRunInput,
  AgentRunResult,
  ProcessSpec,
} from './types.ts';
import { killProcessTree } from './supervisor.ts';
import { buildSpawnSpec, resolveBinPath } from './gemini.ts';
import { allowAcpToolOnce } from './native-acp.ts';

export interface AcpConfig {
  id: string;
  name: string;
  /** 实现了 ACP stdio 的可执行文件（绝对路径或 PATH 中的命令）。 */
  command: string;
  args?: string[];
  /** 探测参数，默认 `--version`；与运行 args 分开。 */
  detectArgs?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  protocolVersion?: number;
  authentication?: 'grok';
  autoApprove?: boolean;
  /** 传给 session/new 的 MCP server 声明；凭据仍由调用方以环境变量注入，不落日志。 */
  mcpServers?: unknown[];
  /** 续接时加载的 ACP 上游 sessionId；存在则走 session/load，不伪造新会话。 */
  sessionId?: string;
}

export interface AcpAdapterOptions {
  /** 测试注入的假子进程；生产路径用 node:child_process.spawn。 */
  spawnImpl?: (spec: ProcessSpec) => ChildProcess;
  /** 测试/无 CLI 环境注入探测结果，避免真的 spawn --version。 */
  detectImpl?: () => Promise<boolean>;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface ActiveRun {
  child: ChildProcess;
  sessionId?: string;
  stop: (code: string, reason: string) => void;
}

function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return undefined;
  const direct = (value as Record<string, unknown>)['text'];
  if (typeof direct === 'string') return direct;
  const content = (value as Record<string, unknown>)['content'];
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block && typeof block === 'object' ? (block as Record<string, unknown>)['text'] : ''))
      .filter((part): part is string => typeof part === 'string')
      .join('');
  }
  return undefined;
}

/** 把 ACP session/update 通知映射为 Daxe RunEvent，不猜测未出现的事件。 */
export function mapAcpUpdate(params: Record<string, unknown>): RunEventInput[] {
  const update = (params['update'] ?? {}) as Record<string, unknown>;
  const kind = String(update['sessionUpdate'] ?? update['type'] ?? '');
  const events: RunEventInput[] = [];
  if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
    const text = textOf(update['content']);
    if (text) events.push({ type: 'text', payload: { text } });
    return events;
  }
  if (kind === 'tool_call') {
    const callId = String(update['toolCallId'] ?? update['id'] ?? '');
    if (!callId) return events;
    events.push({
      type: 'tool_call',
      payload: {
        callId,
        name: String(update['title'] ?? update['kind'] ?? 'tool'),
        ...(update['rawInput'] !== undefined ? { arguments: update['rawInput'] } : {}),
      },
    });
    return events;
  }
  if (kind === 'tool_call_update') {
    const callId = String(update['toolCallId'] ?? update['id'] ?? '');
    const status = String(update['status'] ?? '');
    if (!callId || !['completed', 'failed', 'cancelled'].includes(status)) return events;
    const result = update['content'] ?? update['rawOutput'];
    events.push({
      type: 'tool_result',
      payload: {
        callId,
        ok: status === 'completed',
        ...(result !== undefined ? { result } : {}),
        ...(status === 'failed' ? { error: 'ACP 工具调用失败' } : {}),
      },
    });
    return events;
  }
  if (kind === 'plan' || kind === 'agent_message') {
    const text = textOf(update['content']);
    events.push({ type: 'status', payload: { status: 'running', detail: text ?? kind } });
  }
  return events;
}

export class AcpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcpConfigError';
  }
}

class AcpAuthenticationError extends Error {}

export class AcpAdapter implements AgentAdapter {
  readonly id: string;
  readonly name: string;
  private readonly config: AcpConfig;
  private readonly spawnImpl?: (spec: ProcessSpec) => ChildProcess;
  private readonly detectImpl?: () => Promise<boolean>;
  private readonly runs = new Map<string, ActiveRun>();
  private detectResult: boolean | null = null;

  constructor(config: AcpConfig, options: AcpAdapterOptions = {}) {
    if (!config.id?.trim()) throw new AcpConfigError('配置错误：id 不能为空');
    if (!config.command?.trim()) throw new AcpConfigError('配置错误：ACP command 不能为空');
    this.id = config.id;
    this.name = config.name;
    this.config = config;
    this.spawnImpl = options.spawnImpl;
    this.detectImpl = options.detectImpl;
  }

  capabilities(): AgentCapabilities {
    return { streaming: true, toolCalls: true, resumable: true };
  }

  detect(): Promise<boolean> {
    if (this.detectResult !== null) return Promise.resolve(this.detectResult);
    if (this.detectImpl) {
      return Promise.resolve(this.detectImpl()).then((ok) => {
        this.detectResult = ok;
        return ok;
      });
    }
    const resolved = resolveBinPath(this.config.command);
    const plan = buildSpawnSpec(resolved, this.config.detectArgs ?? ['--version']);
    const result = spawnSync(plan.command, plan.args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5_000,
      windowsVerbatimArguments: Boolean(plan.windowsVerbatimArguments),
    });
    this.detectResult = !result.error && result.status === 0;
    return Promise.resolve(this.detectResult);
  }

  start(input: AgentRunInput): Promise<AgentRunResult> {
    return this.run(input);
  }

  probeAuthentication(): Promise<AgentRunResult> {
    return this.run({ runId: randomUUID(), prompt: '', signal: new AbortController().signal, emit: () => {}, heartbeat: () => {} }, true);
  }

  private run(input: AgentRunInput, authOnly = false): Promise<AgentRunResult> {
    const spec: ProcessSpec = {
      command: this.config.command,
      args: this.config.args ?? [],
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      ...(this.config.env ? { env: this.config.env } : {}),
    };
    // Windows `.cmd/.bat` shim（如 traecli.cmd）不能直接 spawn，必须经
    // cmd.exe /d /s /c 并原样传递参数串；与 Codex/Gemini 的启动口径一致。
    const resolvedCommand = resolveBinPath(spec.command);
    const launch = buildSpawnSpec(resolvedCommand, spec.args ?? []);
    const spawnSpec: ProcessSpec = { ...spec, command: launch.command, args: launch.args };
    const child = this.spawnImpl
      ? this.spawnImpl(spawnSpec)
      : spawn(launch.command, launch.args, {
          cwd: spec.cwd,
          env: { ...process.env, ...spec.env },
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
          windowsVerbatimArguments: Boolean(launch.windowsVerbatimArguments),
        });

    const pending = new Map<number, PendingRequest>();
    const rejectPending = (error: Error): void => {
      for (const request of pending.values()) request.reject(error);
      pending.clear();
    };
    let nextId = 1;
    const send = (message: JsonRpcMessage): void => {
      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    };
    const request = (method: string, params: Record<string, unknown>): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        send({ id, method, params });
      });

    let settled = false;
    let finished!: (result: AgentRunResult) => void;
    const resultPromise = new Promise<AgentRunResult>((resolve) => {
      finished = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal.removeEventListener('abort', onAbort);
        rejectPending(new Error('ACP run 已结束'));
        this.runs.delete(input.runId);
        child.stdin?.end();
        if (child.exitCode === null && child.signalCode === null) killProcessTree(child);
        resolve(result);
      };
    });

    const emitError = (code: string, message: string, retryable = false): void => {
      input.emit({ type: 'error', payload: { code, message, retryable } });
    };

    let buffer = '';
    const handleMessage = (message: JsonRpcMessage): void => {
      if (typeof message.id === 'number' && (message.result !== undefined || message.error)) {
        const request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        if (message.error) {
          request.reject(new Error(message.error.message || `ACP 请求失败（${message.error.code ?? 'unknown'}）`));
        } else {
          request.resolve(message.result);
        }
        return;
      }
      if (message.method === 'session/update') {
        for (const event of mapAcpUpdate(message.params ?? {})) input.emit(event);
        return;
      }
      if (message.method === 'session/request_permission') {
        const result = this.config.autoApprove && allowAcpToolOnce(message.params, this.runs.get(input.runId)?.sessionId);
        if (typeof message.id === 'number' || typeof message.id === 'string') {
          send({ id: message.id, result: result || { outcome: { outcome: 'cancelled' } } });
        }
        if (!result) stop('ACP_PERMISSION_REQUIRED', '此授权无法自动完成，请在智能体客户端确认后重试');
        return;
      }
      if (message.method) {
        input.emit({
          type: 'status',
          payload: { status: 'running', detail: `ACP 通知：${message.method}` },
        });
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      input.heartbeat();
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          handleMessage(JSON.parse(line) as JsonRpcMessage);
        } catch {
          emitError('ACP_PROTOCOL_ERROR', 'ACP stdout 不是合法的 JSON-RPC 消息', false);
        }
      }
    });
    child.stderr?.on('data', () => input.heartbeat());
    child.stdin?.on('error', () => {});

    const stop = (code: string, reason: string): void => {
      const sessionId = this.runs.get(input.runId)?.sessionId;
      if (sessionId) {
        send({
          method: 'session/cancel',
          params: { sessionId },
        });
      }
      emitError(code, reason, code === 'ACP_TIMEOUT');
      finished({ exitCode: null, signal: code === 'ACP_TIMEOUT' ? 'SIGKILL' : 'SIGTERM', errorCode: code, errorMessage: reason });
    };
    const onAbort = (): void => stop('ACP_CANCELED', 'ACP 运行已取消');
    this.runs.set(input.runId, { child, stop });

    const timer = setTimeout(() => {
      stop('ACP_TIMEOUT', `ACP 超时（${this.config.timeoutMs ?? 10 * 60_000}ms）`);
    }, this.config.timeoutMs ?? 10 * 60_000);
    input.signal.addEventListener('abort', onAbort, { once: true });

    child.once('error', (error: Error) => {
      emitError('ACP_SPAWN_FAILED', error.message, false);
      rejectPending(error);
      finished({ exitCode: null, signal: null });
    });
    child.once('close', (exitCode, signal) => {
      if (!settled && exitCode !== 0 && exitCode !== null) {
        emitError('ACP_EXIT', `ACP 进程退出码 ${exitCode}`, true);
      }
      rejectPending(new Error('ACP 进程已退出'));
      finished({ exitCode, signal });
    });

    const run = async (): Promise<AgentRunResult> => {
      try {
        const init = (await request('initialize', {
          protocolVersion: this.config.protocolVersion ?? 1,
          clientInfo: { name: 'daxe', version: '0.1.0' },
          clientCapabilities: {},
        })) as Record<string, unknown> | undefined;
        const protocolVersion = Number(init?.['protocolVersion'] ?? this.config.protocolVersion ?? 1);
        if (!Number.isFinite(protocolVersion) || protocolVersion < 1) {
          throw new Error('ACP initialize 返回了非法的 protocolVersion');
        }
        if (this.config.authentication === 'grok') {
          const authMethods = Array.isArray(init?.['authMethods'])
            ? init['authMethods'] as Array<{ id?: string; methodId?: string }> : [];
          const ids = new Set(authMethods.map(({ id, methodId }) => methodId ?? id).filter(Boolean));
          const methodId = (this.config.env?.['XAI_API_KEY'] ?? process.env['XAI_API_KEY']) && ids.has('xai.api_key')
            ? 'xai.api_key' : ids.has('cached_token') ? 'cached_token'
              : (() => {
                  const preferred = (init?.['_meta'] as { defaultAuthMethodId?: unknown } | undefined)?.defaultAuthMethodId;
                  return typeof preferred === 'string' && preferred !== 'grok.com' && ids.has(preferred) ? preferred : null;
                })();
          if (!methodId) throw new AcpAuthenticationError('请先完成 Grok Build 登录');
          try {
            await request('authenticate', { methodId, _meta: { headless: true } });
          } catch (error) {
            if (!/credentials?|unauthenticated|unauthorized|auth required|not logged in|sign[ -]?in|log ?in|expired|401/i.test(String(error))) throw error;
            throw new AcpAuthenticationError('请先完成 Grok Build 登录');
          }
        }
        if (authOnly) {
          finished({ exitCode: 0, signal: null });
          return resultPromise;
        }
        const load = Boolean(this.config.sessionId);
        const session = (await request(load ? 'session/load' : 'session/new', {
          ...(load ? { sessionId: this.config.sessionId } : {}),
          cwd: this.config.cwd,
          mcpServers: this.config.mcpServers ?? [],
        })) as Record<string, unknown> | undefined;
        const sessionId = String(session?.['sessionId'] ?? this.config.sessionId ?? '');
        if (!sessionId) throw new Error('ACP 未返回 sessionId，不能伪造会话');
        if (load && sessionId !== this.config.sessionId) throw new Error('ACP 返回的会话与原会话不一致');
        const active = this.runs.get(input.runId);
        if (active) active.sessionId = sessionId;
        const prompt = (await request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: input.prompt }],
        })) as Record<string, unknown> | undefined;
        const stopReason = String(prompt?.['stopReason'] ?? 'end_turn');
        input.emit({
          type: 'status',
          payload: {
            status: stopReason === 'cancelled' ? 'canceled' : 'succeeded',
            detail: `ACP stopReason=${stopReason}`,
          },
        });
        finished({ exitCode: 0, signal: null });
      } catch (error) {
        if (!settled) {
          const code = error instanceof AcpAuthenticationError ? 'AUTH_REQUIRED' : 'ACP_PROTOCOL_ERROR';
          const message = error instanceof Error ? error.message : String(error);
          emitError(code, message, false);
          finished({ exitCode: 1, signal: null, errorCode: code, errorMessage: message });
        }
      }
      return resultPromise;
    };
    return run();
  }

  pid(runId: string): number | undefined {
    return this.runs.get(runId)?.child.pid;
  }

  async cancel(runId: string): Promise<void> {
    this.runs.get(runId)?.stop('ACP_CANCELED', 'ACP 运行已取消');
  }

  resume(runId: string, _lastEventId: number, input: AgentRunInput): Promise<AgentRunResult> {
    if (!this.config.sessionId) {
      return Promise.reject(new Error('ACP 续接缺少上游会话 ID，请重新绑定原会话'));
    }
    return this.start(input);
  }
}
