import { useEffect, useState } from 'react';
import { watchAgentRegistry } from '../lib/agent-registry-events.ts';
import { createApiClient, ApiError } from '../lib/api.ts';
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../features/auth/session.ts';
import type { AgentHealthMatrixData } from '../features/agents/AgentHealthMatrix.tsx';

export type AgentStatus = 'offline' | 'idle' | 'working' | 'error' | 'paused';

export interface AgentStatusItem {
  agentId: string;
  name: string;
  status: AgentStatus;
  enabled: boolean;
  activeRuns: number;
  queuedRuns: number;
  currentRunId: string | null;
  currentIssueId: string | null;
  currentIssueIdentifier?: string | null;
  lastHeartbeatAt: string | null;
  remoteLoad?: {
    pid?: number; heapLimitMiB?: number;
    cpu: number | null; availableMiB: number; totalMiB: number; rssMiB: number; heapPercent: number;
    active: number; slots: number; pressure: 'memory' | 'cpu' | 'recovering' | 'normal';
    at: string; stale: boolean; incident?: string;
  };
  localCliAvailable?: boolean;
  models?: string[];
  defaultModel?: string | null;
  lastError: string | null;
  progress: number | null;
  message: string | null;
  updatedAt: string;
  healthMatrix?: AgentHealthMatrixData;
}

export interface AgentStatusState {
  items: AgentStatusItem[];
  counts: Record<AgentStatus, number>;
  loading: boolean;
  error: string | null;
}

const EMPTY: Record<AgentStatus, number> = { offline: 0, idle: 0, working: 0, error: 0, paused: 0 };
const hasSession = () => Boolean(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY));

/** 初始拉取 + SSE 增量；侧栏/徽标/管理页共用这一份状态。 */
export function useAgentStatus(options: { enabled?: boolean; streamUrl?: string } = {}): AgentStatusState {
  const [state, setState] = useState<AgentStatusState>({ items: [], counts: { ...EMPTY }, loading: true, error: null });
  const [signedIn, setSignedIn] = useState(hasSession);
  useEffect(() => {
    const update = () => setSignedIn(hasSession());
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);

  useEffect(() => {
    if (options.enabled === false) return;
    const controller = new AbortController();
    const client = createApiClient({ onError: () => {} });
    const apply = (payload: { items?: AgentStatusItem[]; counts?: Partial<Record<AgentStatus, number>> }): void => {
      if (controller.signal.aborted) return;
      setState({
        items: payload.items ?? [],
        counts: { ...EMPTY, ...(payload.counts ?? {}) },
        loading: false,
        error: null,
      });
    };

    const refresh = () => void client
      .get<{ items?: AgentStatusItem[]; counts?: Partial<Record<AgentStatus, number>> }>('/api/agents/status', { signal: controller.signal })
      .then(apply)
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setState((previous) => ({
            ...previous,
            loading: false,
            error: error instanceof ApiError ? error.message : error instanceof Error ? error.message : '加载智能体状态失败',
          }));
        }
      });
    refresh();
    const unwatch = watchAgentRegistry(refresh);

    let source: EventSource | null = null;
    // 原生 SSE 无法发送 JWT。登录用户使用按成员关系过滤的状态快照；后台隐藏时跳过轮询。
    const timer = signedIn
      ? setInterval(() => {
          if (typeof document === 'undefined' || !document.hidden) refresh();
        }, 8000)
      : null;
    if (!signedIn && typeof EventSource !== 'undefined') {
      source = new EventSource(options.streamUrl ?? '/api/agents/stream');
      source.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data) as {
            type?: string;
            items?: AgentStatusItem[];
            counts?: Partial<Record<AgentStatus, number>>;
          };
          if (payload.type === 'agent_status') apply(payload);
        } catch {
          // 坏帧忽略，下一次全量推送会覆盖。
        }
      };
    }
    return () => {
      controller.abort();
      unwatch();
      if (timer !== null) clearInterval(timer);
      source?.close();
    };
  }, [options.enabled, options.streamUrl, signedIn]);

  return state;
}

