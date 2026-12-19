/**
 * TAN-11038：DeepSeek SuperAgent 适配器。
 *
 * 真实接口来自本机 dsh-superagent 0.1.0 的 orchestrator 管理 API：
 * POST /orchestrator/api/intake 投递异步任务，GET /orchestrator/api/threads/:key
 * 与 GET /orchestrator/api/tickets/:id 读取执行结果与回传摘要。
 * 管理 API 只监听 loopback 且要求同源头 x-orchestrator-request:1，不冒充远端 SaaS。
 */
import { DEFAULT_SUPERAGENT_BASE_URL, isLoopbackUrl, parseSuperAgentArgs } from '@daex/core';
import type { AgentAdapter, AgentCapabilities, AgentRunInput, AgentRunResult } from './types.ts';

export interface SuperAgentProbe {
  reachable: boolean;
  status: 'ready' | 'setup-pending' | 'unreachable';
  detail: string;
  version: string | null;
}

export interface SuperAgentAdapterConfig {
  baseUrl?: string;
  chatId?: string;
  actorId?: string;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  timeoutMs?: number;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

interface SuperAgentState {
  setup?: { problem?: { code?: string; detail?: string } | null };
  health?: Record<string, { state?: string; detail?: string }>;
}

interface ThreadView {
  tickets?: Array<{ id?: string }>;
}

interface TicketView {
  id?: string;
  state?: 'open' | 'ended';
  stage?: { stage?: string; action?: string };
  summary?: string;
  outcome?: string;
}

const API_PREFIX = '/orchestrator/api';
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_POLL_MS = 1500;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 同源头管理请求；baseUrl 必须是 loopback，否则不发起请求。 */
export class SuperAgentAdapter implements AgentAdapter {
  readonly id = 'superagent';
  readonly name = 'DeepSeek SuperAgent';
  private readonly baseUrl: string;
  private readonly chatId: string;
  private readonly actorId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** runId → ticketId，仅用于 cancel；进程重启后不可恢复。 */
  private readonly tickets = new Map<string, string>();

  constructor(config: SuperAgentAdapterConfig = {}) {
    this.baseUrl = (config.baseUrl ?? DEFAULT_SUPERAGENT_BASE_URL).replace(/\/+$/, '');
    this.chatId = config.chatId ?? 'daxe-worker';
    this.actorId = config.actorId ?? 'daxe';
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.sleepImpl = config.sleepImpl ?? sleep;
  }

  /** 从注册表 args 构造适配器；未知参数由调用方通过 parseSuperAgentArgs 单独提示。 */
  static fromArgs(
    args: readonly string[],
    config: SuperAgentAdapterConfig = {},
  ): SuperAgentAdapter {
    const { options } = parseSuperAgentArgs(args);
    return new SuperAgentAdapter({
      ...config,
      baseUrl: options.baseUrl,
      chatId: options.chatId,
      actorId: options.actorId,
    });
  }

  capabilities(): AgentCapabilities {
    return { streaming: false, toolCalls: true, resumable: false };
  }

  private headers(): Record<string, string> {
    return {
      'x-orchestrator-request': '1',
      Origin: this.baseUrl,
      'Content-Type': 'application/json',
    };
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${API_PREFIX}${path}`, {
      method,
      headers: this.headers(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `SuperAgent ${method} ${path} → HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ''}`,
      );
    }
    return (await response.json()) as T;
  }

  async probe(): Promise<SuperAgentProbe> {
    if (!isLoopbackUrl(this.baseUrl)) {
      return {
        reachable: false,
        status: 'unreachable',
        detail: '管理 API 只支持本机回环地址， refusing non-loopback URL',
        version: null,
      };
    }
    try {
      const state = await this.request<SuperAgentState>('GET', '/state');
      const problem = state.setup?.problem;
      const runtime = state.health?.runtime;
      if (problem?.code || runtime?.state === 'paused') {
        const detail = problem?.detail || runtime?.detail || 'runtime paused';
        return {
          reachable: true,
          status: 'setup-pending',
          detail: `${problem?.code ?? 'runtime-paused'}: ${detail}`,
          version: null,
        };
      }
      return {
        reachable: true,
        status: 'ready',
        detail: runtime?.detail ?? 'ready',
        version: null,
      };
    } catch (error) {
      return {
        reachable: false,
        status: 'unreachable',
        detail: error instanceof Error ? error.message : String(error),
        version: null,
      };
    }
  }

  async detect(): Promise<boolean> {
    return (await this.probe()).reachable;
  }

  async start(input: AgentRunInput): Promise<AgentRunResult> {
    const { runId, prompt, signal, emit, heartbeat } = input;
    if (!isLoopbackUrl(this.baseUrl)) {
      emit({
        type: 'error',
        payload: {
          code: 'CONFIG',
          message: 'SuperAgent 管理 API 仅支持 http://127.0.0.1 回环地址',
        },
      });
      return { exitCode: 1 };
    }
    if (!this.chatId.trim() || !this.actorId.trim()) {
      emit({
        type: 'error',
        payload: {
          code: 'CONFIG',
          message: '缺少 chatId 或 actorId：请在添加 Agent 的 SuperAgent 可选配置中填写',
        },
      });
      return { exitCode: 1 };
    }

    emit({
      type: 'status',
      payload: { status: 'running', detail: '已提交 SuperAgent intake，等待 worker 回传' },
    });
    let thread = '';
    try {
      const intake = await this.request<{
        ok?: boolean;
        triggerId?: string;
        thread?: string;
        result?: string;
      }>(
        'POST',
        '/intake',
        {
          text: prompt,
          chatId: this.chatId,
          actorId: this.actorId,
          messageId: `daxe-${runId}`.slice(0, 120),
          addressed: 'direct',
        },
        signal,
      );
      if (!intake.ok || !intake.thread)
        throw new Error(`intake 未接受任务：${JSON.stringify(intake)}`);
      thread = intake.thread;
      emit({
        type: 'status',
        payload: {
          status: 'running',
          detail: `trigger=${intake.triggerId ?? 'unknown'} thread=${thread}`,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({ type: 'error', payload: { code: 'INTAKE_FAILED', message, retryable: true } });
      return { exitCode: 1 };
    }

    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      heartbeat();
      try {
        const detail = await this.request<ThreadView>(
          'GET',
          `/threads/${encodeURIComponent(`feishu:${thread}`)}`,
          undefined,
          signal,
        );
        const ticketId = detail.tickets?.find((item) => typeof item.id === 'string')?.id;
        if (ticketId) {
          this.tickets.set(runId, ticketId);
          const ticket = await this.request<TicketView>(
            'GET',
            `/tickets/${encodeURIComponent(ticketId)}`,
            undefined,
            signal,
          );
          const stage = ticket.stage;
          const failed =
            stage?.action === 'failed' ||
            stage?.action === 'blocked' ||
            ticket.outcome === 'failed';
          const terminal = ticket.state === 'ended' || stage?.stage === 'person' || failed;
          if (terminal) {
            if (ticket.summary) emit({ type: 'text', payload: { text: ticket.summary } });
            emit({
              type: 'done',
              payload: { status: failed ? 'failed' : 'succeeded', exitCode: failed ? 1 : 0 },
            });
            return { exitCode: failed ? 1 : 0 };
          }
        } else {
          // setup 未完成时 trigger 只入队、不会生成 ticket；不要伪造回传，也不要空等超时。
          const probe = await this.probe();
          if (probe.status === 'setup-pending') {
            emit({
              type: 'error',
              payload: {
                code: 'SUPERAGENT_SETUP_PENDING',
                message: `trigger 已入队但未执行：${probe.detail}`,
                retryable: true,
              },
            });
            emit({ type: 'done', payload: { status: 'failed', exitCode: 1 } });
            return { exitCode: 1 };
          }
          if (!probe.reachable) {
            emit({
              type: 'error',
              payload: { code: 'UNREACHABLE', message: probe.detail, retryable: true },
            });
            emit({ type: 'done', payload: { status: 'failed', exitCode: 1 } });
            return { exitCode: 1 };
          }
        }
      } catch (error) {
        if (signal.aborted) break;
        const message = error instanceof Error ? error.message : String(error);
        emit({ type: 'error', payload: { code: 'POLL_FAILED', message, retryable: true } });
        emit({ type: 'done', payload: { status: 'failed', exitCode: 1 } });
        return { exitCode: 1 };
      }
      try {
        await this.sleepImpl(this.pollIntervalMs, signal);
      } catch {
        break;
      }
    }
    const message = signal.aborted ? '任务已取消' : `等待 SuperAgent 回传超过 ${this.timeoutMs}ms`;
    emit({
      type: 'error',
      payload: {
        code: signal.aborted ? 'CANCELED' : 'TIMEOUT',
        message,
        retryable: !signal.aborted,
      },
    });
    emit({
      type: 'done',
      payload: { status: signal.aborted ? 'canceled' : 'timeout', exitCode: 1 },
    });
    return { exitCode: 1 };
  }

  async cancel(runId: string): Promise<void> {
    const ticketId = this.tickets.get(runId);
    if (!ticketId) return;
    this.tickets.delete(runId);
    await this.request('POST', `/tickets/${encodeURIComponent(ticketId)}/stop`);
  }

  /** SuperAgent 管理 API 没有会话恢复入口；显式报错，绝不假续跑。 */
  async resume(): Promise<AgentRunResult> {
    throw new Error('DeepSeek SuperAgent 暂不支持会话恢复（管理 API 无 resume 入口）');
  }
}
