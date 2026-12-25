import { createApiClient, toast, toastAction, type ApiClient } from '../../lib/api.ts';
import { TEAM_CHANGED_EVENT, readCurrentTeam } from '../teams/team-context.ts';

export interface WatchedAgentItem {
  id: string;
  name: string;
  platformId?: string | null;
  adapterType?: string | null;
}

export interface AgentConnectWatcherOptions {
  client?: ApiClient;
  intervalMs?: number;
  getScopeKey?: () => string;
  isActive?: () => boolean;
  onNotify?: (message: string) => void;
  onAgentsDiscovered?: (agents: WatchedAgentItem[]) => void;
  checkWorkBuddyCli?: () => Promise<{ state?: string } | null>;
  onWorkBuddyAuthNeeded?: (agent: WatchedAgentItem) => void;
}

export function formatAgentConnectedToast(name: string): string {
  const trimmed = name.trim() || '新';
  return trimmed.endsWith('智能体')
    ? `${trimmed}已成功接入daxe`
    : `${trimmed}智能体已成功接入daxe`;
}

export function isWorkBuddyAgent(agent: Pick<WatchedAgentItem, 'name' | 'platformId' | 'adapterType'>): boolean {
  const platform = agent.platformId?.trim().toLowerCase();
  const adapter = agent.adapterType?.trim().toLowerCase();
  return platform === 'workbuddy' || adapter === 'workbuddy' || /workbuddy/i.test(agent.name);
}

function workBuddyNeedsCliAuth(state: string | undefined): boolean {
  return state === 'signed-out' || state === 'manual' || state === 'session-failed' || state === 'missing';
}

/**
 * 监听本机/当前作用域内新接入的智能体（包括外部 Harness 通过提示词调用 API 接入的场景），
 * 在右下角弹出「xxx智能体已成功接入daxe」提示并触发列表刷新；
 * 若新接入的是尚未完成网页登录的 WorkBuddy，则弹出带「立即授权」按钮的右下角提示。
 */
export function createAgentConnectWatcher(options: AgentConnectWatcherOptions = {}) {
  const client = options.client ?? createApiClient({ onError: () => {} });
  const intervalMs = options.intervalMs ?? 4_000;
  const getScopeKey = options.getScopeKey ?? (() => {
    try {
      return readCurrentTeam(localStorage) ?? '';
    } catch {
      return '';
    }
  });
  const isActive = options.isActive ?? (() => typeof document === 'undefined' || !document.hidden);
  const onNotify = options.onNotify ?? ((message: string) => toast(message, 'info', 6_000));
  const onAgentsDiscovered = options.onAgentsDiscovered ?? (() => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new window.Event('daex:agents-changed'));
    }
  });
  const checkWorkBuddyCli = options.checkWorkBuddyCli ?? (async () => {
    try {
      return await client.get<{ state?: string }>('/api/chat/workbuddy-cli', { retries: 0, timeoutMs: 15_000 });
    } catch {
      return null;
    }
  });
  const onWorkBuddyAuthNeeded = options.onWorkBuddyAuthNeeded ?? (() => {
    toastAction('WorkBuddy 还差最后一步授权即可使用', {
      actionLabel: '立即授权',
      onAction: () => {
        void import('./WorkBuddyAuthModal.tsx').then(({ openWorkBuddyAuthDialog }) => {
          openWorkBuddyAuthDialog();
        });
      },
    });
  });

  let running = false;
  let inFlight = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastScope: string | null = null;
  let knownIds: Set<string> | null = null;
  let windowBackground = false;
  let unbindWindowActivity: (() => void) | null = null;

  const notifyAddedAgent = async (agent: WatchedAgentItem): Promise<void> => {
    if (isWorkBuddyAgent(agent)) {
      const cli = await checkWorkBuddyCli();
      if (workBuddyNeedsCliAuth(cli?.state)) {
        onWorkBuddyAuthNeeded(agent);
        return;
      }
    }
    onNotify(formatAgentConnectedToast(agent.name));
  };

  const checkOnce = async (): Promise<void> => {
    if (!running || inFlight) return;
    if (windowBackground || !isActive()) return;
    const scope = getScopeKey();
    if (lastScope !== scope) {
      lastScope = scope;
      knownIds = null;
    }
    inFlight = true;
    try {
      const response = await client.get<{
        items?: Array<{ id?: string; name?: string; platformId?: string | null; adapterType?: string | null }>;
      }>('/api/agents');
      if (!running || lastScope !== scope) return;
      const items: WatchedAgentItem[] = (response.items ?? []).filter(
        (item): item is WatchedAgentItem => typeof item.id === 'string' && item.id.length > 0 && typeof item.name === 'string',
      );
      const nextIds = new Set(items.map((item) => item.id));
      if (knownIds === null) {
        knownIds = nextIds;
        return;
      }
      const added = items.filter((item) => !knownIds!.has(item.id));
      knownIds = nextIds;
      if (added.length > 0) {
        for (const agent of added) {
          await notifyAddedAgent(agent);
        }
        onAgentsDiscovered(added);
      }
    } catch {
      // 网络波动或未就绪时保留现有基线，不误报已有智能体。
    } finally {
      inFlight = false;
    }
  };

  const onFocus = (): void => {
    void checkOnce();
  };

  const onVisibility = (): void => {
    if (typeof document !== 'undefined' && !document.hidden) void checkOnce();
  };

  const onScopeReset = (): void => {
    knownIds = null;
    lastScope = null;
    void checkOnce();
  };

  const start = (): void => {
    if (running) return;
    running = true;
    knownIds = null;
    lastScope = null;
    void checkOnce();
    timer = setInterval(() => {
      void checkOnce();
    }, intervalMs);
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocus);
      window.addEventListener('daex:agents-changed', onFocus);
      window.addEventListener(TEAM_CHANGED_EVENT, onScopeReset);
      const desktop = (window as unknown as {
        daexDesktop?: { onWindowActivity?: (listener: (state: 'active' | 'background') => void) => () => void };
      }).daexDesktop;
      if (desktop?.onWindowActivity) {
        unbindWindowActivity = desktop.onWindowActivity((state) => {
          windowBackground = state === 'background';
          if (!windowBackground) void checkOnce();
        });
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
  };

  const stop = (): void => {
    if (!running) return;
    running = false;
    knownIds = null;
    lastScope = null;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('daex:agents-changed', onFocus);
      window.removeEventListener(TEAM_CHANGED_EVENT, onScopeReset);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
    unbindWindowActivity?.();
    unbindWindowActivity = null;
  };

  return { start, stop, checkOnce };
}
