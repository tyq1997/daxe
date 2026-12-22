import { fetchWithSession } from '../../lib/session-fetch.ts';
import { currentTeam } from '../../lib/api.ts';
/** Run 编排前端 API：启动/查询/事件/取消/重试/列表/SSE（同源，带 x-daex-token）。 */

export type RunState = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

export interface RunView {
  id: string;
  issueId: string | null;
  agentId: string;
  state: RunState;
  branch: string | null;
  workdir: string | null;
  exitCode?: number | null;
  inputTokens?: number;
  outputTokens?: number;
  costMicroYuan?: number;
  errorCode: string | null;
  errorMessage: string | null;
  log?: string | null;
  diff?: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface RunEvent {
  seq: number;
  type: string;
  payload: unknown;
  at: string;
}

export interface StartRunPayload {
  agentId: string;
  repoPath?: string;
  branch?: string;
  timeoutMs?: number;
  prompt?: string;
}

export class RunApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'RunApiError';
    this.status = status;
    this.code = code;
  }
}

export interface RunApiOptions {
  teamId?: () => string | null;
  baseUrl?: string;
  token?: () => string | null;
  fetchImpl?: typeof fetch;
}

export interface RunStreamHandlers {
  onEvent: (event: RunEvent) => void;
  onDone?: (run: RunView) => void;
  onError?: (error: Error) => void;
}

export function createRunApi(options: RunApiOptions = {}) {
  const base = (options.baseUrl ?? '').replace(/\/$/, '');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const teamHeaders = (): Record<string, string> => {
    const team = (options.teamId ?? currentTeam)();
    return team ? { 'x-daex-team': team } : {};
  };

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...teamHeaders(),
      ...(init.headers as Record<string, string> | undefined),
    };
    const token = options.token?.();
    if (token) headers['x-daex-token'] = token;
    if (init.body) headers['content-type'] = 'application/json';

    const res = await fetchWithSession(`${base}${path}`, { ...init, headers }, { baseUrl: base, fetchImpl });
    const text = await res.text();
    const payload = text ? (JSON.parse(text) as unknown) : undefined;
    if (!res.ok) {
      const err = (payload as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new RunApiError(res.status, err?.code ?? 'HTTP_ERROR', err?.message ?? `HTTP ${res.status}`);
    }
    return payload as T;
  }

  return {
    start: (issueId: string, body: StartRunPayload) =>
      request<RunView>(`/api/issues/${encodeURIComponent(issueId)}/run`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    list: (limit = 50) =>
      request<{ items: RunView[] }>(`/api/runs?limit=${limit}`).then((payload) => payload.items),
    get: (runId: string) => request<RunView>(`/api/runs/${encodeURIComponent(runId)}`),
    events: (runId: string, after = 0) =>
      request<{ runId: string; events: RunEvent[]; lastSeq: number }>(
        `/api/runs/${encodeURIComponent(runId)}/events?after=${after}`,
      ),
    cancel: (runId: string) =>
      request<RunView>(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }),
    retry: (runId: string) =>
      request<RunView>(`/api/runs/${encodeURIComponent(runId)}/retry`, { method: 'POST' }),
    /** SSE：`log` 事件为 RunEvent，`done` 为最终 RunView；返回值用于中止。 */
    stream: (runId: string, handlers: RunStreamHandlers, after = 0) => {
      const token = options.token?.();
      return streamRun(
        `${base}/api/runs/${encodeURIComponent(runId)}/stream?after=${after}`,
        { ...teamHeaders(), ...(token ? { 'x-daex-token': token } : {}) },
        (url, init) => fetchWithSession(String(url), init, { baseUrl: base, fetchImpl }),
        handlers,
      );
    },
  };
}

/**
 * 解析 SSE：按 `event:`/`data:` 聚合，遇到空行派发。
 * 返回 AbortController，便于组件卸载/取消时中断。
 */
export function streamRun(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  handlers: RunStreamHandlers,
): AbortController {
  const controller = new AbortController();

  void (async () => {
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'text/event-stream', ...headers },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`SSE 连接失败：HTTP ${response.status}`);
      if (!response.body) throw new Error('SSE 响应无 body');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let eventName = 'message';
      let dataLines: string[] = [];

      const dispatch = (): void => {
        if (dataLines.length === 0) {
          eventName = 'message';
          return;
        }
        const raw = dataLines.join('\n');
        dataLines = [];
        const name = eventName;
        eventName = 'message';
        let payload: unknown;
        try {
          payload = JSON.parse(raw);
        } catch {
          return;
        }
        if (name === 'log') handlers.onEvent(payload as RunEvent);
        else if (name === 'done') handlers.onDone?.(payload as RunView);
        else if (name === 'error') {
          handlers.onError?.(new Error((payload as { message?: string }).message ?? 'stream error'));
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (line === '') {
            dispatch();
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
      }
      dispatch();
    } catch (error) {
      if (controller.signal.aborted) return;
      handlers.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  })();

  return controller;
}
