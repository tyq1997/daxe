import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from 'react';
import { ApiError, createApiClient } from '../../lib/api.ts';
import { ACCESS_TOKEN_KEY, AUTH_CHANGED_EVENT, AUTH_EXPIRED_EVENT } from '../../lib/session-storage.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import { CURRENT_TEAM_KEY, readCurrentTeam, TEAM_CHANGED_EVENT } from '../teams/team-context.ts';
import { ChatAgentIcon } from './ChatAgentIcon.tsx';
import type { MyDeviceView } from '../agents/MyDevicesPanel.tsx';
import {
  closeSplitPane,
  createEmptyPane,
  focusSplitPane,
  loadSplitLayout,
  openInSplitPane,
  replaceSplitPane,
  saveSplitLayout,
  setSplitMode,
  setSplitRatios,
  SPLIT_LAYOUT_STORAGE_KEY,
  visiblePaneCount,
  type ChatStorage,
  type SplitLayoutMode,
  type SplitLayoutState,
} from './chatStore.ts';
import {
  defaultNativeRegistry,
  formatSessionAge,
  historyNeedsConfirmation,
  nativeTurnSlot,
  readChatDraft,
  writeChatDraft,
} from './native-state.ts';
import {
  NativeChatPane,
  type NativeSession,
  type NativeSessionCategory,
  type NativeSessionList,
  type NativeSettings,
} from './NativeChatPane.tsx';

const PATROL_SESSION_TITLE_PATTERN =
  /^(?:Daxe\s*(?:事项|自动解阻塞)|按事项难度(?:选择|和指令备注)|复核\s*Daxe\s*阻塞恢复|审核\s*Daxe\s*事项|修复\s*Daxe\s*事项|仓库当前\s*dev\s*基线|只读分析轮巡\s*Git\s*故障)/i;

export function classifyNativeSession(session: NativeSession): NativeSessionCategory {
  if (session.category === 'patrol' || session.category === 'manual') return session.category;
  return PATROL_SESSION_TITLE_PATTERN.test(session.title.trim()) ? 'patrol' : 'manual';
}

function sessionKey(agentId: string, sessionId: string): string {
  return `${agentId}\0${sessionId}`;
}

function syncNavChatIndicator(): void {
  if (typeof document === 'undefined' || typeof location === 'undefined') return;
  const nav = document.querySelector<HTMLElement>('[data-nav-scope="workspace"][data-nav-key="chat"]');
  if (!nav) return;
  const onChatPage = location.hash === '#/chat' || location.hash.startsWith('#/chat?');
  const hasThinking = defaultNativeRegistry.hasAnyRunning();
  const hasUnread = defaultNativeRegistry.hasAnyUnread();
  const existing = nav.querySelector<HTMLElement>('.chat-nav__dot');
  if (onChatPage || (!hasThinking && !hasUnread)) {
    existing?.remove();
    return;
  }
  const dot = existing ?? document.createElement('span');
  dot.className = `chat-nav__dot ${hasThinking ? 'is-thinking' : 'is-unread'}`;
  dot.setAttribute('aria-label', hasThinking ? '有会话正在思考' : '有已完成的未读会话');
  dot.title = hasThinking ? '有会话正在思考' : '有已完成的未读会话';
  if (!existing) nav.appendChild(dot);
}

function resetHistories(): void {
  defaultNativeRegistry.reset();
  syncNavChatIndicator();
}

if (typeof window !== 'undefined') {
  for (const event of [AUTH_CHANGED_EVENT, AUTH_EXPIRED_EVENT, TEAM_CHANGED_EVENT]) {
    window.addEventListener(event, resetHistories);
  }
  window.addEventListener('storage', ({ key }) => {
    if (!key || [ACCESS_TOKEN_KEY, CURRENT_TEAM_KEY, 'daex.token'].includes(key)) resetHistories();
  });
  window.addEventListener('hashchange', syncNavChatIndicator);
  defaultNativeRegistry.subscribeGlobal(syncNavChatIndicator);
}

function PinIcon({ filled = false, size = 13 }: { filled?: boolean; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.8 2.2 13.8 6.2 12.2 7.8 11.4 7 8.4 10 9.1 10.7 7.7 12.1 5.3 9.7 2.2 13.8 6.3 10.7 3.9 8.3 5.3 6.9 6 7.6 9 4.6 8.2 3.8Z" />
    </svg>
  );
}

function ArchiveIcon({ size = 13 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="2.5" width="12" height="3" rx="0.8" />
      <path d="M3 5.5v7a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-7" />
      <path d="M6.5 8.8h3" />
    </svg>
  );
}

function SplitPaneIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <path d="M8 2.5v11" />
    </svg>
  );
}

function copyTextToClipboard(text: string): void {
  const fallback = () => {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    } catch {
      // 剪贴板不可用时静默忽略
    }
  };
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(fallback);
  } else {
    fallback();
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : '会话加载失败';
}

function safeLocalStorage(): ChatStorage {
  try {
    return globalThis.localStorage;
  } catch {
    const map = new Map<string, string>();
    return {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => void map.set(key, value),
    };
  }
}

export type NativeSessionOrigin = 'local' | 'remote';

export function classifyNativeSessionOrigin(
  agent: Pick<AgentSummary, 'scope' | 'deviceId' | 'adapterType' | 'remotePlatform'>,
): NativeSessionOrigin {
  return agent.scope === 'remote' ||
    Boolean(agent.deviceId) ||
    Boolean(agent.remotePlatform) ||
    agent.adapterType === 'external'
    ? 'remote'
    : 'local';
}

export interface AgentSummary {
  id: string;
  name: string;
  adapterType?: string | null;
  platformId?: string | null;
  scope?: 'local' | 'remote' | null;
  deviceId?: string | null;
  remotePlatform?: string | null;
}

interface UnifiedSessionItem {
  agent: AgentSummary;
  session: NativeSession;
  origin: NativeSessionOrigin;
  orderIndex: number;
}

interface ChatProps {
  agentId: string;
  name: string;
  picker?: ReactElement;
  initialSession?: string | null;
  agents?: readonly AgentSummary[];
}

export function NativeChatPage(props: ChatProps): ReactElement {
  const scope = useSyncExternalStore(
    (notify) => defaultNativeRegistry.subscribeScope(notify),
    () => defaultNativeRegistry.getGeneration(),
  );
  const teamId = readCurrentTeam(safeLocalStorage());
  const scopePrefix = JSON.stringify([scope, teamId]);
  return <NativeWorkspace key={scopePrefix} {...props} scope={scope} teamId={teamId} />;
}

function initialLayoutForWorkspace(
  storage: ChatStorage,
  storageKey: string,
  agentId: string,
  initialSession: string | null | undefined,
): SplitLayoutState {
  const raw = storage.getItem(storageKey);
  if (raw) {
    const restored = loadSplitLayout(storage, agentId, storageKey);
    if (initialSession) {
      const next = openInSplitPane(
        restored,
        { agentId, sessionId: initialSession },
        restored.mode === '1' ? 0 : undefined,
      );
      saveSplitLayout(storage, next, storageKey);
      writeChatDraft(`daxe.native-chat.${agentId}.selection`, `thread:${initialSession}`);
      return next;
    }
    return restored;
  }
  const selectionKey = `daxe.native-chat.${agentId}.selection`;
  const storedSelection = initialSession ? 'thread:' + initialSession : readChatDraft(selectionKey);
  const sessionId = storedSelection.startsWith('thread:') ? storedSelection.slice(7) : null;
  const hasDraft = storedSelection === 'new';
  const pane = createEmptyPane(agentId, 0);
  const initial: SplitLayoutState = {
    mode: '1',
    focusedIndex: 0,
    colRatio: 50,
    rowRatio: 50,
    panes: [{ ...pane, agentId, sessionId, hasDraft }],
  };
  if (initialSession) {
    saveSplitLayout(storage, initial, storageKey);
    writeChatDraft(selectionKey, `thread:${initialSession}`);
  }
  return initial;
}

function NativeWorkspace({
  agentId,
  name,
  initialSession,
  agents: propAgents,
  scope,
  teamId,
}: ChatProps & { scope: number; teamId: string | null }): ReactElement {
  const api = useMemo(() => createApiClient({ onError: () => {} }), []);
  const localStore = useMemo(() => safeLocalStorage(), []);
  const splitStorageKey = teamId ? `${SPLIT_LAYOUT_STORAGE_KEY}.${teamId}` : SPLIT_LAYOUT_STORAGE_KEY;
  const teamDraftPrefix = `daxe.native-chat.team.${teamId ?? 'personal'}.`;
  const originKey = `${teamDraftPrefix}origin`;
  const archivedKey = `${teamDraftPrefix}showArchived`;

  const [layout, setLayout] = useState<SplitLayoutState>(() =>
    initialLayoutForWorkspace(localStore, splitStorageKey, agentId, initialSession),
  );
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const commitLayout = useCallback(
    (updater: SplitLayoutState | ((prev: SplitLayoutState) => SplitLayoutState)) => {
      const next = typeof updater === 'function' ? updater(layoutRef.current) : updater;
      layoutRef.current = next;
      saveSplitLayout(localStore, next, splitStorageKey);
      if (alive.current) setLayout(next);
    },
    [localStore, splitStorageKey],
  );

  const agents = useMemo<AgentSummary[]>(() => {
    if (propAgents && propAgents.length > 0) {
      return propAgents.some((a) => a.id === agentId) ? [...propAgents] : [{ id: agentId, name }, ...propAgents];
    }
    return [{ id: agentId, name }];
  }, [agentId, name, propAgents]);

  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const agentsKey = useMemo(() => agents.map((a) => a.id).join('\0'), [agents]);
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  useSyncExternalStore(
    (notify) => defaultNativeRegistry.subscribeGlobal(notify),
    () => defaultNativeRegistry.getGlobalVersion(),
  );

  const [origin, setOrigin] = useState<NativeSessionOrigin>(() =>
    readChatDraft(originKey) === 'remote' ? 'remote' : 'local',
  );
  const [infoByAgent, setInfoByAgent] = useState<Record<string, NativeSessionList>>({});
  const [errorByAgent, setErrorByAgent] = useState<Record<string, string>>({});
  const [checking, setChecking] = useState(false);
  const [showArchived, setShowArchived] = useState(() => readChatDraft(archivedKey) === '1');
  const [prefBusyKey, setPrefBusyKey] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    agentId: string;
    session: NativeSession;
    x: number;
    y: number;
  } | null>(null);
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [creatingSession, setCreatingSession] = useState(false);
  const [desktopHandoff, setDesktopHandoff] = useState<{
    agentId: string;
    baseline: Set<string> | null;
    error: string;
    ready: boolean;
  }>({ agentId, baseline: null, error: '', ready: false });
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [paneRefreshMap, setPaneRefreshMap] = useState<Record<string, number>>({});
  const [preparedSettings, setPreparedSettings] = useState<{
    agentId: string;
    sessionId: string | null;
    value: NativeSettings;
  }>();
  const [now, setNow] = useState(Date.now);

  const requestedGroupsRef = useRef<Record<string, string>>({});
  const latestInfoRef = useRef<Record<string, NativeSessionList>>({});
  const accessDeniedRef = useRef<Set<string>>(new Set());
  const sessionCreation = useRef<AbortController>();
  const alive = useRef(true);
  const alignedInitialSessionRef = useRef<string | null>(null);
  const splitGridRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const readAgentGroup = useCallback((targetAgentId: string): string => {
    if (!(targetAgentId in requestedGroupsRef.current)) {
      requestedGroupsRef.current[targetAgentId] = readChatDraft(`daxe.native-chat.${targetAgentId}.workspace`);
    }
    return requestedGroupsRef.current[targetAgentId] ?? '';
  }, []);

  // 路由指定会话（例如从轮巡或事项跳转）时打开该会话；单屏下切 agent 也同步到首窗格
  const prevRouteBinding = useRef({ agentId, initialSession });
  useLayoutEffect(() => {
    const previous = prevRouteBinding.current;
    if (previous.agentId === agentId && previous.initialSession === initialSession) return;
    prevRouteBinding.current = { agentId, initialSession };
    if (initialSession) {
      alignedInitialSessionRef.current = null;
      commitLayout((prev) =>
        openInSplitPane(prev, { agentId, sessionId: initialSession }, prev.mode === '1' ? 0 : undefined),
      );
      return;
    }
    if (previous.agentId !== agentId && layoutRef.current.mode === '1') {
      const stored = readChatDraft(`daxe.native-chat.${agentId}.selection`);
      const nextSession = stored.startsWith('thread:') ? stored.slice(7) : null;
      const hasDraft = stored === 'new';
      commitLayout((prev) =>
        replaceSplitPane(prev, 0, {
          agentId,
          sessionId: nextSession,
          hasDraft,
          worktreeCwd: null,
        }),
      );
    }
  }, [agentId, commitLayout, initialSession]);

  const focusedPane = layout.panes[layout.focusedIndex] ?? layout.panes[0];
  const focusedAgentId = focusedPane?.agentId ?? agentId;
  const focusedAgentInfo = infoByAgent[focusedAgentId];
  const [accountReadyFor, setAccountReadyFor] = useState('');
  const focusedProfile = useRef<string>();
  const onAccountBlocked = useCallback((id: string, blocked: boolean, profileId?: string) => {
    focusedProfile.current = blocked ? undefined : profileId;
    setAccountReadyFor(blocked ? '' : id);
  }, []);
  const accountBlocked = Boolean(focusedAgentInfo?.accountScope && accountReadyFor !== focusedAgentId);

  const fetchAgentSessions = useCallback(
    async (targetAgentId: string, signal?: AbortSignal, background = false) => {
      const targetBucket = defaultNativeRegistry.bucket(JSON.stringify([scope, teamId, targetAgentId]));
      const groupKey = `daxe.native-chat.${targetAgentId}.workspace`;
      const group = readAgentGroup(targetAgentId);
      const focused = layoutRef.current.panes[layoutRef.current.focusedIndex] ?? layoutRef.current.panes[0];
      const selected = focused?.agentId === targetAgentId ? focused.sessionId : null;
      const query = new URLSearchParams();
      if (selected) query.set('currentSessionId', selected);
      if (group) query.set('groupId', group);
      if (showArchived) query.set('includeArchived', '1');
      try {
        const next = await api.get<NativeSessionList>(
          `/api/chat/native/${encodeURIComponent(targetAgentId)}/sessions${query.size ? '?' + query : ''}`,
          { signal, headers: agentTeamHeaders(teamId), timeoutMs: 45_000, retries: 0 },
        );
        if (signal?.aborted || !alive.current || group !== readAgentGroup(targetAgentId)) return;
        if (group && next.groupId && group !== next.groupId) {
          requestedGroupsRef.current[targetAgentId] = '';
          writeChatDraft(groupKey, '');
        }
        if (next.mode === 'unavailable') {
          accessDeniedRef.current.add(targetAgentId);
          targetBucket.histories.clear();
        } else {
          accessDeniedRef.current.delete(targetAgentId);
        }
        const prevInfo = latestInfoRef.current[targetAgentId];
        const nextIds = new Set(next.items.map((item) => item.id));
        for (const item of prevInfo?.items ?? []) {
          const entry = targetBucket.histories.get(item.id);
          if (entry && prevInfo?.groupId === next.groupId && !nextIds.has(item.id)) entry.stale = true;
        }
        latestInfoRef.current = { ...latestInfoRef.current, [targetAgentId]: next };
        setInfoByAgent((prev) => ({ ...prev, [targetAgentId]: next }));
        setErrorByAgent((prev) => {
          if (!prev[targetAgentId]) return prev;
          const copy = { ...prev };
          delete copy[targetAgentId];
          return copy;
        });
      } catch (error) {
        if (signal?.aborted || !alive.current) return;
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          accessDeniedRef.current.add(targetAgentId);
          targetBucket.histories.clear();
          const nextLatest = { ...latestInfoRef.current };
          delete nextLatest[targetAgentId];
          latestInfoRef.current = nextLatest;
          setInfoByAgent((prev) => {
            if (!(targetAgentId in prev)) return prev;
            const copy = { ...prev };
            delete copy[targetAgentId];
            return copy;
          });
          setErrorByAgent((prev) => ({ ...prev, [targetAgentId]: message(error) }));
        } else if (!background) {
          setErrorByAgent((prev) => ({ ...prev, [targetAgentId]: message(error) }));
        }
      }
    },
    [api, readAgentGroup, scope, showArchived, teamId],
  );

  const listAll = useCallback(
    async (signal?: AbortSignal, background = false) => {
      if (!background) setChecking(true);
      try {
        await Promise.allSettled(
          agentsRef.current.map((item) => fetchAgentSessions(item.id, signal, background)),
        );
        if (!signal?.aborted && alive.current) setNow(Date.now());
      } finally {
        if (!background && !signal?.aborted && alive.current) setChecking(false);
      }
    },
    [fetchAgentSessions],
  );

  const listOne = useCallback(
    async (targetAgentId: string, signal?: AbortSignal, background = false) => {
      if (!background) setChecking(true);
      try {
        await fetchAgentSessions(targetAgentId, signal, background);
        if (!signal?.aborted && alive.current) setNow(Date.now());
      } finally {
        if (!background && !signal?.aborted && alive.current) setChecking(false);
      }
    },
    [fetchAgentSessions],
  );

  useEffect(() => {
    const controller = new AbortController();
    // 每个平台独立刷新，慢平台不会推迟其他平台的新会话。
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const inflight = new Set<string>();
    const refresh = async (id: string, initial = false) => {
      if (inflight.has(id) || controller.signal.aborted) return;
      clearTimeout(timers.get(id));
      if (initial || !document.hidden) {
        inflight.add(id);
        try { await fetchAgentSessions(id, controller.signal, !initial); }
        finally { inflight.delete(id); }
      }
      if (!controller.signal.aborted) {
        const visible = layoutRef.current.panes.some(p => p.agentId === id);
        timers.set(id, setTimeout(() => void refresh(id), visible ? 8000 : 30_000));
      }
    };
    let lastResumeAt = 0;
    const resume = () => {
      if (document.hidden) return;
      const nowMs = Date.now();
      if (nowMs - lastResumeAt < 3000) return;
      lastResumeAt = nowMs;
      const visibleIds = new Set(layoutRef.current.panes.map((p) => p.agentId));
      for (const item of agentsRef.current) {
        if (visibleIds.has(item.id)) void refresh(item.id);
      }
    };
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    setChecking(true);
    void Promise.allSettled(agentsRef.current.map(item => refresh(item.id, true))).then(() => {
      if (!controller.signal.aborted) setChecking(false);
    });
    return () => {
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
      for (const timer of timers.values()) clearTimeout(timer);
      controller.abort();
      sessionCreation.current?.abort();
    };
  }, [agentsKey, fetchAgentSessions]);

  const canWatchDesktop = infoByAgent[desktopHandoff.agentId]?.canOpenDesktopTask;
  useEffect(() => {
    const targetId = desktopHandoff.agentId;
    if (!desktopHandoff.baseline || !canWatchDesktop) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      await listOne(targetId, controller.signal, true);
      if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 2_500);
    };
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [desktopHandoff.agentId, desktopHandoff.baseline, canWatchDesktop, listOne]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [contextMenu]);

  // 快捷键 Alt + 1 / 2 / 4 切换单屏 / 双分屏 / 四宫格
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === '1' || event.key === '2' || event.key === '4') {
        event.preventDefault();
        const fallbackAgent = layoutRef.current.panes[layoutRef.current.focusedIndex]?.agentId ?? agentId;
        commitLayout((prev) => setSplitMode(prev, event.key as SplitLayoutMode, fallbackAgent));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [agentId, commitLayout]);

  // 离开会话页时及时同步全局未读/思考点
  useEffect(() => {
    syncNavChatIndicator();
    return () => {
      setTimeout(syncNavChatIndicator, 0);
    };
  }, []);

  // 合并所有智能体的人工会话，过滤轮巡会话，保留置顶优先与时间倒序，并按「本机会话 / 远程会话」分桶
  const manualSessions = useMemo<UnifiedSessionItem[]>(() => {
    const merged: UnifiedSessionItem[] = [];
    let orderIndex = 0;
    for (const agent of agents) {
      const agentInfo = infoByAgent[agent.id];
      if (!agentInfo) continue;
      const itemOrigin = classifyNativeSessionOrigin(agent);
      for (const session of agentInfo.items) {
        if (classifyNativeSession(session) !== 'manual') continue;
        merged.push({
          agent,
          session,
          origin: itemOrigin,
          orderIndex: orderIndex++,
        });
      }
    }
    return merged.sort((a, b) => {
      const aPinned = a.session.pinned ? a.session.pinnedAt || a.session.updatedAt : '';
      const bPinned = b.session.pinned ? b.session.pinnedAt || b.session.updatedAt : '';
      if (Boolean(aPinned) !== Boolean(bPinned)) return aPinned ? -1 : 1;
      if (aPinned && bPinned && aPinned !== bPinned) return bPinned.localeCompare(aPinned);
      const timeDiff = b.session.updatedAt.localeCompare(a.session.updatedAt);
      return timeDiff !== 0 ? timeDiff : a.orderIndex - b.orderIndex;
    });
  }, [agents, infoByAgent]);

  const localSessions = useMemo(
    () => manualSessions.filter((item) => item.origin === 'local'),
    [manualSessions],
  );
  const remoteSessions = useMemo(
    () => manualSessions.filter((item) => item.origin === 'remote'),
    [manualSessions],
  );
  const [myDevices, setMyDevices] = useState<MyDeviceView[]>([]);
  const [remoteDeviceFilter, setRemoteDeviceFilter] = useState<string>('');
  useEffect(() => {
    let activeFlag = true;
    void api
      .get<{ items: MyDeviceView[] }>('/api/agents/my-devices', { retries: 0 })
      .then((res) => {
        if (activeFlag) setMyDevices(Array.isArray(res?.items) ? res.items.filter(item => Array.isArray(item?.agents)) : []);
      })
      .catch(() => {
        // Non-blocking fallback when server is upgrading.
      });
    return () => {
      activeFlag = false;
    };
  }, [api, agents, refreshVersion]);
  const remoteDevices = useMemo(
    () => myDevices.filter((device) => !device.isLocal && device.agents.length > 0),
    [myDevices],
  );
  const remoteDeviceAgentIds = useMemo(() => {
    if (!remoteDeviceFilter) return null;
    const matched = remoteDevices.find((device) => device.key === remoteDeviceFilter);
    return matched ? new Set(matched.agents.map((ag) => ag.id)) : null;
  }, [remoteDeviceFilter, remoteDevices]);
  const filteredRemoteSessions = useMemo(() => {
    if (!remoteDeviceAgentIds) return remoteSessions;
    return remoteSessions.filter((item) => remoteDeviceAgentIds.has(item.agent.id));
  }, [remoteSessions, remoteDeviceAgentIds]);
  const visibleSessions = origin === 'remote' ? filteredRemoteSessions : localSessions;

  // 若通过 URL 指定打开了某个人工会话，自动切到对应的本机/远程分类以便侧栏高亮
  useEffect(() => {
    if (!initialSession) return;
    const token = sessionKey(agentId, initialSession);
    if (alignedInitialSessionRef.current === token) return;
    const matched = manualSessions.find(
      (item) => item.agent.id === agentId && item.session.id === initialSession,
    );
    if (!matched) return;
    alignedInitialSessionRef.current = token;
    if (matched.origin !== origin) {
      setOrigin(matched.origin);
      writeChatDraft(originKey, matched.origin);
    }
  }, [agentId, initialSession, manualSessions, origin, originKey]);

  const selectInFocusedPane = useCallback(
    (
      targetAgentId: string,
      id: string | null,
      newDraft = false,
      worktreeCwd: string | null = null,
    ) => {
      if (sessionCreation.current) return;
      const targetBucket = defaultNativeRegistry.bucket(JSON.stringify([scope, teamId, targetAgentId]));
      if (id && targetBucket.unreadSessions.delete(id)) defaultNativeRegistry.notifyGlobal();
      const targetIndex = layoutRef.current.focusedIndex;
      commitLayout((prev) =>
        replaceSplitPane(prev, targetIndex, {
          agentId: targetAgentId,
          sessionId: id,
          hasDraft: id === null ? newDraft : false,
          worktreeCwd,
        }),
      );
      if (targetIndex === 0) {
        writeChatDraft(
          `daxe.native-chat.${targetAgentId}.selection`,
          id ? `thread:${id}` : newDraft ? 'new' : '',
        );
        writeChatDraft('daxe.chat.agent.' + (teamId ?? 'personal'), targetAgentId);
      }
      void listOne(targetAgentId, undefined, false);
    },
    [commitLayout, listOne, scope, teamId],
  );

  const openSessionInSplit = useCallback(
    (sessionAgentId: string, sessionId: string) => {
      const targetBucket = defaultNativeRegistry.bucket(JSON.stringify([scope, teamId, sessionAgentId]));
      if (targetBucket.unreadSessions.delete(sessionId)) defaultNativeRegistry.notifyGlobal();
      commitLayout((prev) => openInSplitPane(prev, { agentId: sessionAgentId, sessionId }));
    },
    [commitLayout, scope, teamId],
  );

  const updateSessionPref = useCallback(
    async (
      targetAgentId: string,
      sessionId: string,
      action: 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete' | 'rename',
      title?: string,
    ) => {
      const busyToken = sessionKey(targetAgentId, sessionId);
      if (prefBusyKey === busyToken) return;
      setPrefBusyKey(busyToken);
      const previousInfo = latestInfoRef.current[targetAgentId];
      const nowIso = new Date().toISOString();
      setInfoByAgent((prevMap) => {
        const previous = prevMap[targetAgentId];
        if (!previous) return prevMap;
        let nextItems = previous.items.map((item) => {
          if (item.id !== sessionId) return item;
          if (action === 'pin') return { ...item, pinned: true, pinnedAt: nowIso };
          if (action === 'unpin') return { ...item, pinned: false, pinnedAt: undefined };
          if (action === 'archive') return { ...item, archived: true };
          if (action === 'unarchive') return { ...item, archived: false };
          if (action === 'rename' && title) return { ...item, title };
          return item;
        });
        if (action === 'delete' || (action === 'archive' && !showArchived)) {
          nextItems = nextItems.filter((item) => item.id !== sessionId);
        } else if (action === 'pin' || action === 'unpin') {
          nextItems = [...nextItems].sort((a, b) => {
            const ap = a.pinned ? a.pinnedAt || a.updatedAt : '';
            const bp = b.pinned ? b.pinnedAt || b.updatedAt : '';
            if (Boolean(ap) !== Boolean(bp)) return ap ? -1 : 1;
            if (ap && bp && ap !== bp) return bp.localeCompare(ap);
            return b.updatedAt.localeCompare(a.updatedAt);
          });
        }
        const nextInfo = { ...previous, items: nextItems };
        latestInfoRef.current = { ...latestInfoRef.current, [targetAgentId]: nextInfo };
        return { ...prevMap, [targetAgentId]: nextInfo };
      });
      const currentFocused = layoutRef.current.panes[layoutRef.current.focusedIndex] ?? layoutRef.current.panes[0];
      if (
        currentFocused?.agentId === targetAgentId &&
        currentFocused.sessionId === sessionId &&
        (action === 'delete' || (action === 'archive' && !showArchived))
      ) {
        const remaining = visibleSessions.find(
          (item) => !(item.agent.id === targetAgentId && item.session.id === sessionId),
        );
        if (remaining) {
          selectInFocusedPane(remaining.agent.id, remaining.session.id);
        } else {
          if (!readAgentGroup(targetAgentId) && previousInfo?.groupId) {
            requestedGroupsRef.current[targetAgentId] = previousInfo.groupId;
            writeChatDraft(`daxe.native-chat.${targetAgentId}.workspace`, previousInfo.groupId);
          }
          selectInFocusedPane(targetAgentId, null, false);
        }
      }
      try {
        await api.post(
          `/api/chat/native/${encodeURIComponent(targetAgentId)}/sessions/${encodeURIComponent(sessionId)}/preferences`,
          action === 'rename' ? { action, title: title ?? '' } : { action },
          { headers: agentTeamHeaders() },
        );
        void listOne(targetAgentId, undefined, true);
      } catch (error) {
        if (previousInfo && alive.current) {
          latestInfoRef.current = { ...latestInfoRef.current, [targetAgentId]: previousInfo };
          setInfoByAgent((prev) => ({ ...prev, [targetAgentId]: previousInfo }));
        }
        if (alive.current) {
          setErrorByAgent((prev) => ({ ...prev, [targetAgentId]: message(error) }));
        }
      } finally {
        if (alive.current) {
          setPrefBusyKey((current) => (current === busyToken ? null : current));
        }
      }
    },
    [api, listOne, prefBusyKey, readAgentGroup, selectInFocusedPane, showArchived, visibleSessions],
  );

  const openDesktopTask = async () => {
    if (sessionCreation.current) return;
    const targetAgentId = focusedAgentId;
    const controller = new AbortController();
    sessionCreation.current = controller;
    setCreatingSession(true);
    setDesktopHandoff({ agentId: targetAgentId, baseline: null, error: '', ready: false });
    try {
      const { existingIds, openedNewTask } = await api.post<{
        existingIds: string[];
        openedNewTask: boolean;
      }>(
        `/api/chat/native/${encodeURIComponent(targetAgentId)}/workbuddy-desktop`,
        {},
        { signal: controller.signal, headers: agentTeamHeaders(), retries: 0, timeoutMs: 20_000 },
      );
      if (alive.current && !controller.signal.aborted) {
        setDesktopHandoff({
          agentId: targetAgentId,
          baseline: new Set(existingIds),
          error: '',
          ready: openedNewTask === true,
        });
      }
    } catch (error) {
      if (alive.current && !controller.signal.aborted) {
        setDesktopHandoff({
          agentId: targetAgentId,
          baseline: null,
          error: message(error),
          ready: false,
        });
      }
    } finally {
      if (sessionCreation.current === controller) sessionCreation.current = undefined;
      if (alive.current && !controller.signal.aborted) setCreatingSession(false);
    }
  };

  const newSession = async () => {
    if (sessionCreation.current) return;
    const targetPane = layoutRef.current.panes[layoutRef.current.focusedIndex] ?? layoutRef.current.panes[0];
    const targetAgentId = targetPane?.agentId ?? agentId;
    const targetInfo = infoByAgent[targetAgentId];
    const targetCwd = targetPane?.worktreeCwd ?? undefined;
    const targetAgent = agentById.get(targetAgentId);
    const targetOrigin = targetAgent ? classifyNativeSessionOrigin(targetAgent) : 'local';
    if (origin !== targetOrigin) {
      setOrigin(targetOrigin);
      writeChatDraft(originKey, targetOrigin);
    }
    if (targetAgent?.adapterType === 'codex' || targetAgent?.adapterType === 'dsh' || !targetInfo?.preparesNewSession) {
      if (targetAgent?.adapterType === 'codex' && focusedProfile.current) {
        writeChatDraft(`daxe.native-chat.${targetAgentId}.accountProfile:new`, focusedProfile.current);
      }
      selectInFocusedPane(targetAgentId, null, true, targetCwd ?? null);
      return;
    }
    if (accountBlocked) return;
    const controller = new AbortController();
    sessionCreation.current = controller;
    setCreatingSession(true);
    try {
      const profileId = targetInfo.accountScope === 'local' ? focusedProfile.current : undefined;
      const { session, settings: options } = await api.post<{
        session: NativeSession;
        settings: NativeSettings;
      }>(
        `/api/chat/native/${encodeURIComponent(targetAgentId)}/sessions`,
        { ...(targetCwd ? { cwd: targetCwd } : {}), ...(profileId ? { accountProfileId: profileId } : {}) },
        { signal: controller.signal },
      );
      if (!alive.current || controller.signal.aborted) return;
      const targetStorage = `daxe.native-chat.${targetAgentId}.`;
      if (profileId) writeChatDraft(targetStorage + 'accountProfile:' + session.id, profileId);
      if (targetPane && !targetPane.sessionId) {
        const oldDraftKey = `${targetStorage}draft.new:${targetPane.paneId}`;
        const newDraftKey = `${targetStorage}draft.thread:${session.id}`;
        const oldDraft = readChatDraft(oldDraftKey);
        if (oldDraft) {
          writeChatDraft(newDraftKey, oldDraft);
          writeChatDraft(oldDraftKey, '');
        }
        for (const suffix of ['.model', '.effort', '.effortModel', '.permission']) {
          const saved = readChatDraft(oldDraftKey + suffix);
          if (saved) {
            writeChatDraft(newDraftKey + suffix, saved);
            writeChatDraft(oldDraftKey + suffix, '');
          }
        }
      }
      setPreparedSettings({ agentId: targetAgentId, sessionId: session.id, value: options });
      setInfoByAgent((prevMap) => {
        const previous = prevMap[targetAgentId];
        if (!previous) return prevMap;
        const nextInfo = {
          ...previous,
          items: [{ ...session, category: 'manual' as const }, ...previous.items.filter((item) => item.id !== session.id)],
        };
        latestInfoRef.current = { ...latestInfoRef.current, [targetAgentId]: nextInfo };
        return { ...prevMap, [targetAgentId]: nextInfo };
      });
      sessionCreation.current = undefined;
      selectInFocusedPane(targetAgentId, session.id);
    } catch (error) {
      if (!controller.signal.aborted && alive.current) {
        setErrorByAgent((prev) => ({ ...prev, [targetAgentId]: message(error) }));
      }
    } finally {
      if (sessionCreation.current === controller) sessionCreation.current = undefined;
      if (!controller.signal.aborted && alive.current) setCreatingSession(false);
    }
  };

  // 可拖拽分栏分隔条：支持鼠标/指针拖拽实时调整列/行比例并持久化到 localStorage
  const startResize = (axis: 'col' | 'row') => (event: React.PointerEvent<HTMLDivElement>) => {
    const grid = splitGridRef.current;
    if (!grid) return;
    event.preventDefault();
    const rect = grid.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const onMove = (moveEvent: PointerEvent) => {
      const ratio =
        axis === 'col'
          ? ((moveEvent.clientX - rect.left) / rect.width) * 100
          : ((moveEvent.clientY - rect.top) / rect.height) * 100;
      commitLayout((prev) => setSplitRatios(prev, axis === 'col' ? { colRatio: ratio } : { rowRatio: ratio }));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const count = visiblePaneCount(layout.mode);
  const visiblePanes = useMemo(() => layout.panes.slice(0, count), [layout.panes, count]);

  // 先让出连接给用户已打开的会话，空闲时再预取两条近期会话。
  useEffect(() => {
    if (!visibleSessions.length || document.hidden) return;
    if (visiblePanes.some(pane => pane.sessionId && !defaultNativeRegistry.bucket(
      JSON.stringify([scope, teamId, pane.agentId])).histories.has(pane.sessionId))) return;
    const activeKeys = new Set(
      visiblePanes.filter((pane) => pane.sessionId).map((pane) => sessionKey(pane.agentId, pane.sessionId!)),
    );
    const targets = visibleSessions.slice(0, 2).filter((item) => {
      if (accessDeniedRef.current.has(item.agent.id)) return false;
      const key = sessionKey(item.agent.id, item.session.id);
      if (activeKeys.has(key)) return false;
      const bucket = defaultNativeRegistry.bucket(JSON.stringify([scope, teamId, item.agent.id]));
      if (bucket.runningTurns.has(item.session.id) || bucket.unconfirmed.has(item.session.id)) return false;
      const entry = bucket.histories.get(item.session.id);
      return !entry || (!entry.olderMessages.length && (entry.stale || entry.updatedAt !== item.session.updatedAt));
    });
    if (!targets.length) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      for (const item of targets) {
        if (controller.signal.aborted || !alive.current) return;
        const bucket = defaultNativeRegistry.bucket(JSON.stringify([scope, teamId, item.agent.id]));
        if (bucket.runningTurns.has(item.session.id)) continue;
        const before = bucket.histories.get(item.session.id);
        try {
          const result = await api.get<{
            session: NativeSession;
            messages: Array<{
              id: string;
              role: 'user' | 'assistant' | 'tool';
              content: string;
              status: 'streaming' | 'done' | 'canceled' | 'error';
              createdAt: string;
            }>;
            busy: boolean;
            historyCursor?: string;
            hasQueuedMessages?: boolean;
            desktopSync?: boolean;
          }>(
            `/api/chat/native/${encodeURIComponent(item.agent.id)}/sessions/${encodeURIComponent(item.session.id)}`,
            { signal: controller.signal, headers: { ...agentTeamHeaders(teamId), 'x-daex-chat-page': 'recent' } },
          );
          if (controller.signal.aborted || !alive.current) return;
          const saved = result.messages.map((row) =>
            row.role === 'user'
              ? { ...row, content: row.content.replace(/\n*<project-memory\b[\s\S]*?<\/project-memory>\s*$/i, '').trim() }
              : row,
          );
          const paged = bucket.histories.get(item.session.id);
          // Background prefetch must not overwrite a newer foreground read or send.
          if (paged !== before || paged?.olderMessages.length || bucket.runningTurns.has(item.session.id) ||
              bucket.unconfirmed.has(item.session.id) ||
              accessDeniedRef.current.has(item.agent.id) || historyNeedsConfirmation(paged, saved)) continue;
          bucket.histories.set(item.session.id, {
            messages: saved,
            olderMessages: paged?.olderMessages ?? [],
            cursor: paged?.olderMessages.length ? paged.cursor : result.historyCursor ?? null,
            lastSavedId: saved.at(-1)?.id,
            updatedAt: item.session.updatedAt,
            busy: result.busy,
            queued: Boolean(result.hasQueuedMessages),
            desktopSync: result.desktopSync,
            stale: false,
          });
        } catch {
          // 预加载失败静默忽略
        }
        if (controller.signal.aborted) return;
        await new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 120);
        });
      }
    };
    timer = setTimeout(() => {
      void run();
    }, 1200);
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [api, scope, teamId, visiblePanes, visibleSessions]);

  const gridStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (layout.mode === '1') return undefined;
    const col = `${layout.colRatio}fr 4px ${Math.max(20, 100 - layout.colRatio)}fr`;
    if (layout.mode === '2') {
      return { gridTemplateColumns: col };
    }
    const row = `${layout.rowRatio}fr 4px ${Math.max(20, 100 - layout.rowRatio)}fr`;
    return { gridTemplateColumns: col, gridTemplateRows: row };
  }, [layout.colRatio, layout.mode, layout.rowRatio]);

  const isThinking = ({ agent, session }: Pick<UnifiedSessionItem, 'agent' | 'session'>) => {
    const bucket = defaultNativeRegistry.bucket(JSON.stringify([scope, teamId, agent.id]));
    const cached = bucket.histories.get(session.id);
    return bucket.runningTurns.has(nativeTurnSlot(session.id)) ||
      (session.busy ?? (!cached?.queued && Boolean(cached?.busy)));
  };

  const categoryBadge = (kind: NativeSessionOrigin, items: UnifiedSessionItem[]) =>
    kind !== origin && items.some(isThinking)
      ? <span className="chat-page__category-count is-thinking" title={`有会话正在思考（共 ${items.length} 条）`}>
          <span role="status" className="chat-page__thinking-dot" aria-label="有会话正在思考" />
        </span>
      : <span className="chat-page__category-count">{items.length}</span>;

  // Keep only the send/sync hooks alive for queued threads after the user
  // switches panes. The registry owns the files and arbitrates split-pane sends.
  const queuedPanes = agents.flatMap(agent => {
    const bucket = defaultNativeRegistry.bucket(JSON.stringify([scope, teamId, agent.id]));
    return Array.from(bucket.queue, ([sessionId, queue]) => ({ sessionId, queue }))
      .filter(({ sessionId, queue }) => !sessionId.startsWith('__new__') && queue.length && !queue[0]?.failed &&
        !visiblePanes.some(pane => pane.agentId === agent.id && pane.sessionId === sessionId))
      .map(({ sessionId }) => ({ paneId: 'queued:' + sessionKey(agent.id, sessionId), agentId: agent.id, sessionId }));
  });

  const switchOrigin = (next: NativeSessionOrigin) => {
    setOrigin(next);
    writeChatDraft(originKey, next);
  };

  return (
    <div className="chat-page" data-agent-id={focusedAgentId}>
      <aside className="chat-page__sessions" aria-label="会话列表">
        <div className="chat-page__category-tabs" role="tablist" aria-label="会话分类">
          <button
            type="button"
            role="tab"
            aria-selected={origin === 'local'}
            data-session-origin="local"
            className={`chat-page__category-tab${origin === 'local' ? ' is-active' : ''}`}
            onClick={() => switchOrigin('local')}
          >
            <span>本机会话</span>
            {categoryBadge('local', localSessions)}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={origin === 'remote'}
            data-session-origin="remote"
            className={`chat-page__category-tab${origin === 'remote' ? ' is-active' : ''}`}
            onClick={() => switchOrigin('remote')}
          >
            <span>远程会话</span>
            {categoryBadge('remote', remoteSessions)}
          </button>
        </div>

        {origin === 'remote' && remoteDevices.length > 0 && (
          <div
            className="chat-page__device-filter"
            role="group"
            aria-label="按设备筛选远程会话"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 6,
              padding: '0 2px 8px',
            }}
          >
            <button
              type="button"
              className={`chat-page__new${remoteDeviceFilter === '' ? ' is-active' : ''}`}
              onClick={() => setRemoteDeviceFilter('')}
              style={{ fontSize: 12, padding: '2px 8px' }}
            >
              全部设备 ({remoteSessions.length})
            </button>
            {remoteDevices.map((device) => {
              const idSet = new Set(device.agents.map((ag) => ag.id));
              const deviceCount = remoteSessions.filter((item) => idSet.has(item.agent.id)).length;
              const isSelected = remoteDeviceFilter === device.key;
              return (
                <button
                  key={device.key}
                  type="button"
                  className={`chat-page__new${isSelected ? ' is-active' : ''}`}
                  onClick={() => setRemoteDeviceFilter(isSelected ? '' : device.key)}
                  title={`${device.name}（${device.online ? '在线' : '离线'}）`}
                  style={{ fontSize: 12, padding: '2px 8px', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                >
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: device.online ? '#10b981' : '#94a3b8',
                    }}
                  />
                  <span>{device.name}</span>
                  <span>({deviceCount})</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="chat-page__sessions-head">
          <h2>会话</h2>
          <button
            className={`chat-page__new${showArchived ? ' is-active' : ''}`}
            type="button"
            title={showArchived ? '隐藏已归档会话' : '显示已归档会话'}
            onClick={() => {
              writeChatDraft(archivedKey, showArchived ? '' : '1');
              setShowArchived(!showArchived);
            }}
            disabled={checking}
          >
            {showArchived ? '隐藏归档' : '已归档'}
          </button>
          <button
            className="chat-page__new"
            type="button"
            onClick={() => {
              for (const pane of visiblePanes) {
                if (pane.sessionId) {
                  const b = defaultNativeRegistry.bucket(JSON.stringify([scope, teamId, pane.agentId]));
                  const entry = b.histories.get(pane.sessionId);
                  if (entry) entry.stale = true;
                }
              }
              setRefreshVersion((value) => value + 1);
              void listAll();
            }}
            disabled={checking}
          >
            刷新
          </button>
          {!focusedAgentInfo?.canOpenDesktopTask && (
            <button
              className="chat-page__new"
              type="button"
              onClick={() => void newSession()}
              disabled={creatingSession}
            >
              {creatingSession ? '正在新建…' : '＋ 新建'}
            </button>
          )}
        </div>

        {focusedAgentInfo?.canOpenDesktopTask && (
          <div className="chat-page__new-paths" aria-label="新建 WorkBuddy 会话">
            {focusedAgentInfo.canCreate && (
              <button
                className="chat-page__new"
                type="button"
                title="直接在 Daxe 会话"
                disabled={creatingSession}
                onClick={() => {
                  setDesktopHandoff({ agentId: focusedAgentId, baseline: null, error: '', ready: false });
                  void newSession();
                }}
              >
                新建会话
              </button>
            )}
            <button
              className="chat-page__new"
              type="button"
              title="从 WorkBuddy 开始，两个客户端共用"
              onClick={() => void openDesktopTask()}
              disabled={creatingSession || (desktopHandoff.agentId === focusedAgentId && desktopHandoff.baseline !== null)}
            >
              新建双向会话
            </button>
          </div>
        )}

        {focusedAgentInfo?.groups && (
          <label className="chat-page__workspace">
            工作区{' '}
            <select
              value={readAgentGroup(focusedAgentId) === '' ? '' : focusedAgentInfo.groupId}
              disabled={creatingSession || checking}
              onChange={(event) => {
                const group = event.target.value;
                requestedGroupsRef.current[focusedAgentId] = group;
                writeChatDraft(`daxe.native-chat.${focusedAgentId}.workspace`, group);
                setInfoByAgent((prev) => {
                  const current = prev[focusedAgentId];
                  return current ? { ...prev, [focusedAgentId]: { ...current, items: [], groupId: group } } : prev;
                });
                const focusedSessionId = focusedPane?.agentId === focusedAgentId ? focusedPane.sessionId : null;
                if (focusedSessionId && group && group !== focusedAgentInfo.groupId) {
                  selectInFocusedPane(focusedAgentId, null, false);
                } else {
                  void listOne(focusedAgentId);
                }
              }}
            >
              <option value="">自动选择工作区</option>
              {focusedAgentInfo.groups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.label}
                </option>
              ))}
            </select>
            {!readAgentGroup(focusedAgentId) && (
              <small title={focusedAgentInfo.groups.find((group) => group.id === focusedAgentInfo.groupId)?.label}>
                {focusedAgentInfo.groups.find((group) => group.id === focusedAgentInfo.groupId)?.label}
              </small>
            )}
          </label>
        )}

        <ul className="chat-page__session-list">
          {visibleSessions.length === 0 && !checking && (
            <li className="chat-page__session-empty">
              {origin === 'remote' ? '暂无远程会话' : '暂无本机会话'}
            </li>
          )}
          {visibleSessions.map(({ agent: sessionAgent, session, origin: itemOrigin }) => {
            const itemAgentId = sessionAgent.id;
            const itemKey = sessionKey(itemAgentId, session.id);
            const selected =
              focusedPane?.agentId === itemAgentId && focusedPane?.sessionId === session.id;
            const inOtherSplit =
              !selected &&
              visiblePanes.some((pane) => pane.agentId === itemAgentId && pane.sessionId === session.id);
            const bucket = defaultNativeRegistry.bucket(JSON.stringify([scope, teamId, itemAgentId]));
            const cached = bucket.histories.get(session.id);
            const queued = cached?.queued;
            const thinking = isThinking({ agent: sessionAgent, session });
            const isInterrupted =
              !thinking &&
              !queued &&
              Boolean(bucket.interruptedTurns.get(session.id) || cached?.interrupted);
            const unread = !thinking && !queued && (bucket.unreadSessions.has(session.id) || isInterrupted);
            const prefBusy = prefBusyKey === itemKey;
            const isRenaming = renamingKey === itemKey;
            return (
              <li
                key={itemKey}
                data-session-id={session.id}
                data-session-agent-id={itemAgentId}
                data-session-origin={itemOrigin}
                draggable={!isRenaming}
                onDragStart={(event) => {
                  if (isRenaming) return;
                  event.dataTransfer.setData(
                    'application/x-daex-session',
                    JSON.stringify({ agentId: itemAgentId, sessionId: session.id }),
                  );
                  event.dataTransfer.setData('text/plain', session.id);
                  event.dataTransfer.effectAllowed = 'copyMove';
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setContextMenu({ agentId: itemAgentId, session, x: event.clientX, y: event.clientY });
                }}
                className={`chat-page__session${selected ? ' is-active' : ''}${inOtherSplit ? ' is-in-split' : ''}${session.pinned ? ' is-pinned' : ''}${session.archived ? ' is-archived' : ''}`}
              >
                {isRenaming ? (
                  <div className="chat-page__session-main">
                    <input
                      type="text"
                      className="chat-page__session-rename-input"
                      autoFocus
                      maxLength={120}
                      value={renameValue}
                      onChange={(event) => setRenameValue(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          const next = renameValue.trim();
                          setRenamingKey(null);
                          if (next && next !== session.title) {
                            void updateSessionPref(itemAgentId, session.id, 'rename', next);
                          }
                        } else if (event.key === 'Escape') {
                          setRenamingKey(null);
                        }
                      }}
                      onBlur={() => {
                        const next = renameValue.trim();
                        setRenamingKey(null);
                        if (next && next !== session.title) {
                          void updateSessionPref(itemAgentId, session.id, 'rename', next);
                        }
                      }}
                    />
                  </div>
                ) : (
                  <button
                    className="chat-page__session-main"
                    type="button"
                    onClick={() => selectInFocusedPane(itemAgentId, session.id)}
                    disabled={creatingSession}
                  >
                    <ChatAgentIcon
                      agent={sessionAgent}
                      size={16}
                      className="chat-page__session-agent-icon"
                    />
                    <span className="chat-page__session-body">
                      <span className="chat-page__session-line">
                        {session.pinned && (
                          <span className="chat-page__session-pin-tag" title="已置顶">
                            <PinIcon filled size={11} />
                          </span>
                        )}
                        {session.archived && (
                          <span className="chat-page__session-archive-tag" title="已归档">
                            <ArchiveIcon size={11} />
                          </span>
                        )}
                        <span
                          className="chat-page__session-title"
                          title={`${sessionAgent.name}\n${session.cwd}\nID: ${session.id}`}
                        >
                          {session.title}
                        </span>
                        {queued && <small title="消息已排队，等待领取">排队中</small>}
                        {thinking && (
                          <span
                            className="chat-page__thinking-dot"
                            role="img"
                            aria-label="正在思考"
                            title="正在思考"
                          />
                        )}
                        {unread && (
                          <span
                            className="chat-page__unread-dot"
                            role="img"
                            aria-label={isInterrupted ? '会话已中断，点击继续' : '已完成，点击查看'}
                            title={isInterrupted ? '会话已中断，点击继续' : '已完成，点击查看'}
                          />
                        )}
                      </span>
                      <span className="chat-page__session-meta">
                        <span
                          className="chat-page__session-agent-name"
                          data-testid="chat-session-agent-name"
                          title={sessionAgent.name}
                        >
                          {sessionAgent.name}
                        </span>
                        <time
                          className="chat-page__session-time"
                          dateTime={session.updatedAt}
                          title={new Date(session.updatedAt).toLocaleString('zh-CN')}
                        >
                          {formatSessionAge(session.updatedAt, now)}
                        </time>
                        {session.workBuddySource && (
                          <span>{session.workBuddySource === 'desktop' ? '桌面任务' : 'CLI 会话'}</span>
                        )}
                      </span>
                    </span>
                  </button>
                )}
                <div className="chat-page__session-actions" aria-label="会话操作">
                  <button
                    type="button"
                    className="chat-page__session-action chat-page__session-split-btn"
                    title="在分屏中打开"
                    aria-label="在分屏中打开"
                    onClick={(event) => {
                      event.stopPropagation();
                      openSessionInSplit(itemAgentId, session.id);
                    }}
                  >
                    <SplitPaneIcon size={12} />
                  </button>
                  <button
                    type="button"
                    className={`chat-page__session-action${session.pinned ? ' is-active' : ''}`}
                    title={session.pinned ? '取消置顶' : '置顶会话'}
                    aria-label={session.pinned ? '取消置顶' : '置顶会话'}
                    disabled={prefBusy}
                    onClick={(event) => {
                      event.stopPropagation();
                      void updateSessionPref(itemAgentId, session.id, session.pinned ? 'unpin' : 'pin');
                    }}
                  >
                    <PinIcon filled={Boolean(session.pinned)} size={12} />
                  </button>
                  <button
                    type="button"
                    className={`chat-page__session-action${session.archived ? ' is-active' : ''}`}
                    title={session.archived ? '取消归档' : '归档会话'}
                    aria-label={session.archived ? '取消归档' : '归档会话'}
                    disabled={prefBusy}
                    onClick={(event) => {
                      event.stopPropagation();
                      void updateSessionPref(itemAgentId, session.id, session.archived ? 'unarchive' : 'archive');
                    }}
                  >
                    <ArchiveIcon size={12} />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
        {contextMenu && (
          <div
            className="chat-page__context-menu"
            role="menu"
            style={{ top: contextMenu.y, left: contextMenu.x }}
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const { agentId: targetAgentId, session: s } = contextMenu;
                setContextMenu(null);
                openSessionInSplit(targetAgentId, s.id);
              }}
            >
              在分屏中打开
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setRenamingKey(sessionKey(contextMenu.agentId, contextMenu.session.id));
                setRenameValue(contextMenu.session.title);
                setContextMenu(null);
              }}
            >
              重命名
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={(event) => {
                event.stopPropagation();
                const id = contextMenu.session.id;
                copyTextToClipboard(id);
                setContextMenu(null);
              }}
            >
              复制会话 ID
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const { agentId: targetAgentId, session: s } = contextMenu;
                setContextMenu(null);
                void updateSessionPref(targetAgentId, s.id, s.pinned ? 'unpin' : 'pin');
              }}
            >
              {contextMenu.session.pinned ? '取消置顶' : '置顶'}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const { agentId: targetAgentId, session: s } = contextMenu;
                setContextMenu(null);
                void updateSessionPref(targetAgentId, s.id, s.archived ? 'unarchive' : 'archive');
              }}
            >
              {contextMenu.session.archived ? '取消归档' : '归档'}
            </button>
            <button
              type="button"
              role="menuitem"
              className="is-danger"
              onClick={() => {
                const { agentId: targetAgentId, session: s } = contextMenu;
                setContextMenu(null);
                void updateSessionPref(targetAgentId, s.id, 'delete');
              }}
            >
              删除
            </button>
          </div>
        )}
      </aside>

      <div className="chat-page__stage">
        <div className="chat-split-toolbar" role="toolbar" aria-label="会话分屏工具栏">
          <span className="chat-split-toolbar__label">分屏布局：</span>
          <div className="chat-split-seg" role="group" aria-label="分屏模式">
            <button
              type="button"
              className={layout.mode === '1' ? 'is-active' : undefined}
              data-split-mode="1"
              title="单屏 (Alt+1)"
              aria-pressed={layout.mode === '1'}
              onClick={() => commitLayout((prev) => setSplitMode(prev, '1', focusedAgentId))}
            >
              单屏
            </button>
            <button
              type="button"
              className={layout.mode === '2' ? 'is-active' : undefined}
              data-split-mode="2"
              title="双分屏 1×2 (Alt+2)"
              aria-pressed={layout.mode === '2'}
              onClick={() => commitLayout((prev) => setSplitMode(prev, '2', focusedAgentId))}
            >
              双分屏 (1×2)
            </button>
            <button
              type="button"
              className={layout.mode === '4' ? 'is-active' : undefined}
              data-split-mode="4"
              title="四宫格 2×2 (Alt+4)"
              aria-pressed={layout.mode === '4'}
              onClick={() => commitLayout((prev) => setSplitMode(prev, '4', focusedAgentId))}
            >
              四宫格 (2×2)
            </button>
          </div>
          <span className="chat-split-toolbar__hint">
            拖拽左侧会话至任意窗格即可打开 · Alt+1/2/4 切换
          </span>
        </div>

        <div
          ref={splitGridRef}
          className={`chat-split-grid mode-${layout.mode}`}
          style={gridStyle}
        >
          {visiblePanes.concat(queuedPanes).map((pane, idx) => {
            const queueOnly = idx >= visiblePanes.length;
            const paneAgentKnown = agentById.has(pane.agentId);
            const paneInfo = infoByAgent[pane.agentId];
            const paneError = errorByAgent[pane.agentId] ?? '';
            const matchesHandoffAgent = desktopHandoff.agentId === pane.agentId;
            const paneStyle: React.CSSProperties | undefined =
              layout.mode === '4'
                ? {
                    gridColumn: idx % 2 === 0 ? '1' : '3',
                    gridRow: idx < 2 ? '1' : '3',
                  }
                : undefined;
            return (
              <div key={pane.paneId} className={queueOnly ? undefined : "chat-split-cell"} hidden={queueOnly} style={paneStyle}>
                <NativeChatPane
                  pane={pane}
                  paneIndex={idx}
                  queueOnly={queueOnly}
                  splitMode={layout.mode}
                  isFocused={layout.focusedIndex === idx}
                  agentName={agentById.get(pane.agentId)?.name ?? name}
                  agents={agents}
                  scope={scope}
                  teamId={teamId}
                  onAccountBlocked={onAccountBlocked}
                  sharedInfo={paneAgentKnown ? paneInfo : undefined}
                  usesSharedInfo={paneAgentKnown}
                  sharedChecking={paneAgentKnown ? checking : false}
                  sharedListError={paneAgentKnown ? paneError : ''}
                  sharedDesktopBaseline={matchesHandoffAgent ? desktopHandoff.baseline : null}
                  sharedDesktopLaunchError={matchesHandoffAgent ? desktopHandoff.error : ''}
                  sharedDesktopReady={matchesHandoffAgent ? desktopHandoff.ready : false}
                  refreshSignal={refreshVersion + (paneRefreshMap[pane.agentId] ?? 0)}
                  creatingSession={pane.agentId === focusedAgentId ? creatingSession : false}
                  preparedSettings={
                    preparedSettings &&
                    preparedSettings.agentId === pane.agentId &&
                    preparedSettings.sessionId === pane.sessionId
                      ? { sessionId: preparedSettings.sessionId, value: preparedSettings.value }
                      : undefined
                  }
                  onClearPreparedSettings={() => setPreparedSettings(undefined)}
                  onCloseDesktopHandoff={() => {
                    setDesktopHandoff({ agentId: focusedAgentId, baseline: null, error: '', ready: false });
                  }}
                  onFocusPane={() => commitLayout((prev) => focusSplitPane(prev, idx))}
                  onSelectSession={(sessionId, hasDraft = false, worktreeCwd = null) => {
                    commitLayout((prev) =>
                      replaceSplitPane(focusSplitPane(prev, idx), idx, {
                        sessionId,
                        hasDraft,
                        worktreeCwd,
                      }),
                    );
                    if (idx === 0) {
                      writeChatDraft(
                        `daxe.native-chat.${pane.agentId}.selection`,
                        sessionId ? `thread:${sessionId}` : hasDraft ? 'new' : '',
                      );
                    }
                  }}
                  onChangeAgent={(nextAgentId) => {
                    if (layoutRef.current.panes[idx]?.sessionId) return;
                    commitLayout((prev) => {
                      const keepDraft = Boolean(prev.panes[idx]?.hasDraft);
                      if (idx === 0) {
                        writeChatDraft(`daxe.native-chat.${nextAgentId}.selection`, keepDraft ? 'new' : '');
                      }
                      return replaceSplitPane(focusSplitPane(prev, idx), idx, {
                        agentId: nextAgentId,
                        sessionId: null,
                        hasDraft: keepDraft,
                        worktreeCwd: null,
                      });
                    });
                    if (idx === 0) {
                      writeChatDraft('daxe.chat.agent.' + (teamId ?? 'personal'), nextAgentId);
                    }
                  }}
                  onBindSession={(paneId, boundAgentId, session) => {
                    commitLayout((prev) => {
                      const targetIdx = prev.panes.findIndex((p) => p.paneId === paneId);
                      if (targetIdx < 0) return prev;
                      if (targetIdx === 0) {
                        writeChatDraft(`daxe.native-chat.${boundAgentId}.selection`, `thread:${session.id}`);
                      }
                      return replaceSplitPane(prev, targetIdx, {
                        agentId: boundAgentId,
                        sessionId: session.id,
                        hasDraft: false,
                        worktreeCwd: null,
                      });
                    });
                    setInfoByAgent((prevMap) => {
                      const previous = prevMap[boundAgentId];
                      if (!previous) return prevMap;
                      const nextInfo = {
                        ...previous,
                        items: [
                          { ...session, category: classifyNativeSession(session) },
                          ...previous.items.filter((item) => item.id !== session.id),
                        ],
                      };
                      latestInfoRef.current = { ...latestInfoRef.current, [boundAgentId]: nextInfo };
                      return { ...prevMap, [boundAgentId]: nextInfo };
                    });
                  }}
                  onCreatedIsolatedWorktree={(paneId, cwd) => {
                    commitLayout((prev) => {
                      const targetIdx = prev.panes.findIndex((p) => p.paneId === paneId);
                      if (targetIdx < 0) return prev;
                      return replaceSplitPane(focusSplitPane(prev, targetIdx), targetIdx, {
                        sessionId: null,
                        hasDraft: true,
                        worktreeCwd: cwd,
                      });
                    });
                  }}
                  onZoomPane={() => {
                    commitLayout((prev) => {
                      const zoomed = prev.panes[idx];
                      if (!zoomed) return prev;
                      const rest = prev.panes.filter((_, i) => i !== idx);
                      return {
                        ...prev,
                        mode: '1',
                        focusedIndex: 0,
                        panes: [zoomed, ...rest],
                      };
                    });
                  }}
                  onClosePane={() => commitLayout((prev) => closeSplitPane(prev, idx))}
                  onDropSession={(droppedAgentId, droppedSessionId) => {
                    const b = defaultNativeRegistry.bucket(JSON.stringify([scope, teamId, droppedAgentId]));
                    if (b.unreadSessions.delete(droppedSessionId)) defaultNativeRegistry.notifyGlobal();
                    commitLayout((prev) =>
                      openInSplitPane(prev, { agentId: droppedAgentId, sessionId: droppedSessionId }, idx),
                    );
                  }}
                  onRefreshList={(targetAgentId, background = true) => {
                    if (agentById.has(targetAgentId)) {
                      void listOne(targetAgentId, undefined, background);
                    } else {
                      setPaneRefreshMap((prev) => ({
                        ...prev,
                        [targetAgentId]: (prev[targetAgentId] ?? 0) + 1,
                      }));
                    }
                  }}
                />
              </div>
            );
          })}

          {layout.mode !== '1' && (
            <div
              className="chat-split-divider is-vertical"
              role="separator"
              aria-orientation="vertical"
              aria-label="拖拽调整左右分栏比例"
              title="拖拽调整分栏比例（双击恢复 50%）"
              style={{ gridColumn: '2', gridRow: '1 / -1' }}
              onPointerDown={startResize('col')}
              onDoubleClick={() => commitLayout((prev) => setSplitRatios(prev, { colRatio: 50 }))}
            />
          )}

          {layout.mode === '4' && (
            <div
              className="chat-split-divider is-horizontal"
              role="separator"
              aria-orientation="horizontal"
              aria-label="拖拽调整上下分栏比例"
              title="拖拽调整分栏比例（双击恢复 50%）"
              style={{ gridColumn: '1 / -1', gridRow: '2' }}
              onPointerDown={startResize('row')}
              onDoubleClick={() => commitLayout((prev) => setSplitRatios(prev, { rowRatio: 50 }))}
            />
          )}
        </div>
      </div>
    </div>
  );
}
