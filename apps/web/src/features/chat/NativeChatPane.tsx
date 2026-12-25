import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from 'react';
import { LiveElapsed } from '../../components/LiveElapsed.tsx';
import { RemoteQuestionCard, type RemoteQuestion } from './RemoteQuestionCard.tsx';
import { ApiError, createApiClient, defaultToken, normalizeResponseError } from '../../lib/api.ts';
import { fetchWithSession } from '../../lib/session-fetch.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import { formatEffortLabel, formatModelDisplay, formatModelLabel } from '../agents/model-display.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import { DraftAttachmentItem, encodeChatFile, hasTransferredFiles, transferredChatFiles, useChatAttachments } from './ChatAttachments.tsx';
import { ChatAgentIcon } from './ChatAgentIcon.tsx';
import type { ChatAttachment, ChatMessage, ChatPaneState, ChatTraceStep } from './chatStore.ts';
import { MessageList } from './MessageList.tsx';
import {
  defaultNativeRegistry,
  formatThinkingElapsed,
  historyNeedsConfirmation,
  reconcileTurns,
  nativeTurnSlot,
  readChatDraft,
  visibleUserText,
  writeChatDraft,
  type NativeActiveTurnRecord,
  type NativeCachedHistory,
  type QueuedTurn,
} from './native-state.ts';
import { WorktreeControls } from './WorktreePopover.tsx';
import { ChatAccountBadge, useChatAccounts } from './ChatAccountBadge.tsx';

export type NativeSessionCategory = 'manual' | 'patrol';

export interface NativeSession {
  accountProfileId?: string;
  id: string;
  title: string;
  cwd: string;
  updatedAt: string;
  category?: NativeSessionCategory;
  busy?: boolean;
  pinned?: boolean;
  pinnedAt?: string;
  archived?: boolean;
  workBuddySource?: 'desktop' | 'cli';
  model?: string;
  effort?: string;
}

export interface NativeSessionList {
  items: NativeSession[];
  groups?: { id: string; label: string }[];
  groupId?: string;
  canCreate: boolean;
  canOpenDesktopTask?: boolean;
  accountScope?: 'local' | 'remote';
  preparesNewSession?: boolean;
  canSend: boolean;
  mode: 'native' | 'managed' | 'unavailable';
  detail: string;
  canFork?: boolean;
  canQueue?: boolean;
  settingsScope?: 'agent' | 'session';
  autoMcp?: boolean;
  memoryWriteTeam?: string | null;
  permissionModes?: ChatPermission[];
}

export const permissionLabels = {
  'read-only': '只读',
  'workspace-write': '工作区可写',
  'danger-full-access': '完全访问',
};
export type ChatPermission = keyof typeof permissionLabels;

type Choice = { id: string; label: string; description?: string; group?: string };
export interface NativeSettings {
  models: (Choice & { efforts: Choice[]; defaultEffort?: string })[];
  defaultModel?: string;
  currentModel?: string;
  currentEffort?: string;
  modelOverride?: string | null;
}

interface SessionSettings {
  sessionId: string | null;
  value: NativeSettings;
}

interface NativeSnapshot {
  historyGeneration?: string;
  historyWarning?: string;
  indexing?: boolean;
  revision?: string;
  session: NativeSession;
  messages: ChatMessage[];
  busy: boolean;
  serverActive?: boolean;
  activeSteerTurnId?: string;
  interrupted?: boolean;
  interruptedReason?: string;
  historyCursor?: string;
  hasQueuedMessages?: boolean;
  remoteTurnId?: string;
  remoteNotice?: string;
  remoteQuestion?: RemoteQuestion;
  remotePending?: boolean;
  remoteSteerToken?: string;
  stopping?: boolean;
  desktopSync?: boolean;
}

type ChatEvent =
  | { type: 'session'; session: NativeSession; continued?: boolean }
  | { type: 'delta'; text: string }
  | { type: 'trace'; step: ChatTraceStep; append?: boolean }
  | { type: 'attachments' | 'outputAttachments'; items: ChatAttachment[] }
  | { type: 'error'; message: string; code?: string }
  | { type: 'accepted' }
  | { type: 'steerReady'; turnId: string }
  | { type: 'steerFailed'; turnId: string; messageId: string }
  | { type: 'queued' }
  | { type: 'done' };

function errText(error: unknown): string {
  return error instanceof Error ? error.message : '会话加载失败';
}

async function streamTurn(
  url: string,
  prompt: string,
  files: File[],
  allowLocalVideo: boolean,
  id: string | null,
  cwd: string | null | undefined,
  fork: boolean,
  memoryWrite: boolean,
  selection: { model?: string; effort?: string; permission?: ChatPermission; accountProfileId?: string },
  signal: AbortSignal,
  onEvent: (event: ChatEvent) => void,
): Promise<void> {
  const token = defaultToken();
  const teamId = readCurrentTeam(localStorage);
  const attachments = await Promise.all(files.map(file => encodeChatFile(file, allowLocalVideo)));
  const response = await fetchWithSession(url, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      ...(token ? { 'x-daex-token': token } : {}),
      ...agentTeamHeaders(teamId),
    },
    body: JSON.stringify({
      prompt,
      attachments,
      memoryWrite: memoryWrite ? undefined : false,
      ...selection,
      ...(fork ? { fork: true } : {}),
      ...(id ? { sessionId: id } : {}),
      ...(!id && cwd ? { cwd } : {}),
      ...(teamId ? { teamId } : {}),
    }),
  });
  if (!response.ok) throw await normalizeResponseError(response);
  if (!response.body) throw new Error('会话服务没有返回消息流');
  const stream = response.body.pipeThrough(new TextDecoderStream());
  const reader = stream.getReader();
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('连接已中断，未收到本轮完成回执');
      buffer += chunk.value;
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        if (!frame.startsWith('data: ')) continue;
        const event = JSON.parse(frame.slice(6)) as ChatEvent;
        if (event.type === 'error') throw new Error(event.message, { cause: event.code });
        if (event.type === 'done') return;
        onEvent(event);
        if (event.type === 'queued') return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export interface NativeChatPaneProps {
  pane: ChatPaneState;
  paneIndex: number;
  queueOnly?: boolean;
  splitMode: '1' | '2' | '4';
  isFocused: boolean;
  agentName: string;
  agents: ReadonlyArray<{ id: string; name: string; adapterType?: string | null; platformId?: string | null; remotePlatform?: string | null; scope?: 'local' | 'remote' | null; deviceId?: string | null }>;
  scope: number;
  teamId: string | null;
  onAccountBlocked?: (agentId: string, blocked: boolean, profileId?: string) => void;
  sharedInfo?: NativeSessionList;
  usesSharedInfo?: boolean;
  sharedChecking?: boolean;
  sharedListError?: string;
  sharedDesktopBaseline?: Set<string> | null;
  sharedDesktopLaunchError?: string;
  sharedDesktopReady?: boolean;
  refreshSignal?: number;
  creatingSession?: boolean;
  preparedSettings?: SessionSettings;
  onClearPreparedSettings?: () => void;
  onCloseDesktopHandoff?: () => void;
  onFocusPane: () => void;
  onSelectSession: (sessionId: string | null, hasDraft?: boolean, worktreeCwd?: string | null) => void;
  onChangeAgent: (agentId: string) => void;
  onBindSession: (paneId: string, agentId: string, session: NativeSession) => void;
  onTouchSession?: (agentId: string, sessionId: string, updatedAt: string) => void;
  onCreatedIsolatedWorktree: (paneId: string, cwd: string) => void;
  onZoomPane?: () => void;
  onClosePane?: () => void;
  onDropSession: (agentId: string, sessionId: string) => void;
  onRefreshList: (agentId: string, background?: boolean) => void;
}

function ThinkingElapsed({
  startedAt,
  prefix = '',
  minMs = 0,
  className,
  role,
}: {
  startedAt: number;
  prefix?: string;
  minMs?: number;
  className: string;
  role?: string;
}): ReactElement | null {
  const format = useCallback(
    (elapsed: number) => (elapsed < minMs ? '' : `${prefix}${formatThinkingElapsed(elapsed)}`),
    [minMs, prefix],
  );
  return <LiveElapsed startedAt={startedAt} format={format} className={className} role={role} />;
}

export function NativeChatPane({
  pane,
  paneIndex,
  queueOnly = false,
  splitMode,
  isFocused,
  agentName,
  agents,
  scope,
  teamId,
  sharedInfo,
  onAccountBlocked,
  usesSharedInfo = false,
  sharedChecking = false,
  sharedListError = '',
  sharedDesktopBaseline = null,
  sharedDesktopLaunchError = '',
  sharedDesktopReady = false,
  refreshSignal = 0,
  creatingSession = false,
  preparedSettings: injectedPrepared,
  onClearPreparedSettings,
  onCloseDesktopHandoff,
  onFocusPane,
  onSelectSession,
  onChangeAgent,
  onBindSession,
  onTouchSession,
  onCreatedIsolatedWorktree,
  onZoomPane,
  onClosePane,
  onDropSession,
  onRefreshList,
}: NativeChatPaneProps): ReactElement {
  const api = useMemo(() => createApiClient({ onError: () => {} }), []);
  const agentId = pane.agentId;
  const active = pane.sessionId;
  const hasDraftSession = Boolean(pane.hasDraft);
  const base = `/api/chat/native/${encodeURIComponent(agentId)}`;
  const scopeKey = useMemo(() => JSON.stringify([scope, teamId, agentId]), [scope, teamId, agentId]);
  const bucket = defaultNativeRegistry.bucket(scopeKey);
  const cache: Map<string, NativeCachedHistory> = bucket.histories;
  const fileDrafts: Map<string, File[]> = bucket.attachmentDrafts;
  const activeTurnsMap: Map<string, NativeActiveTurnRecord> = bucket.runningTurns;
  const interruptedMap: Map<string, string> = bucket.interruptedTurns;
  const unreadSet: Set<string> = bucket.unreadSessions;

  const storage = `daxe.native-chat.${agentId}.`;
  const slot = nativeTurnSlot(active, pane.paneId);
  const dismissedKey = 'daxe.dismissed-turn.' + JSON.stringify([scopeKey, slot]);
  const slotRef = useRef(slot);
  slotRef.current = slot;

  useSyncExternalStore(
    useCallback((notify) => defaultNativeRegistry.subscribeSlot(scopeKey, slot, notify), [scopeKey, slot]),
    () => defaultNativeRegistry.getSlotVersion(scopeKey, slot),
  );

  const [ownInfo, setOwnInfo] = useState<NativeSessionList>();
  const [ownChecking, setOwnChecking] = useState(false);
  const [ownListError, setOwnListError] = useState('');

  useEffect(() => {
    if (usesSharedInfo || sharedInfo || !agentId) return;
    const controller = new AbortController();
    setOwnChecking(true);
    void api
      .get<NativeSessionList>(`${base}/sessions`, { signal: controller.signal, headers: agentTeamHeaders(teamId), timeoutMs: 45_000 })
      .then((next) => {
        if (!controller.signal.aborted) {
          setOwnInfo(next);
          setOwnListError('');
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setOwnListError(errText(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setOwnChecking(false);
      });
    return () => controller.abort();
  }, [agentId, api, base, refreshSignal, sharedInfo, teamId, usesSharedInfo]);

  const info = sharedInfo ?? ownInfo;
  const checking = sharedInfo ? sharedChecking : ownChecking;
  const listError = sharedInfo ? sharedListError : ownListError;
  const latestListRef = useRef<NativeSessionList | undefined>(info);
  latestListRef.current = info;

  const currentSelection = useRef(active);
  currentSelection.current = active;
  const initialEntry = active ? cache.get(active) : undefined;
  const [history, setHistory] = useState<ChatMessage[]>(() => initialEntry?.messages ?? []);
  const [queueReady, setQueueReady] = useState(!queueOnly);
  const [opening, setOpening] = useState(() => Boolean(active && !initialEntry && !activeTurnsMap.has(slot)));
  const [olderHistory, setOlderHistory] = useState<ChatMessage[]>(() => initialEntry?.olderMessages ?? []);
  const [olderCursor, setOlderCursor] = useState<string | null>(() => initialEntry?.cursor ?? null);
  const [olderError, setOlderError] = useState('');
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [continuedId, setContinuedId] = useState<string>();
  const [serverActive, setServerActive] = useState(() => initialEntry?.serverActive ?? false);
  const [serverSteerId, setServerSteerId] = useState<string | undefined>(undefined);
  const [otherClientBusy, setOtherClientBusy] = useState(() => initialEntry?.busy ?? false);
  const [hasQueuedMessages, setHasQueuedMessages] = useState(() => initialEntry?.queued ?? false);
  const [desktopSync, setDesktopSync] = useState(() => initialEntry?.desktopSync ?? false);
  const [remoteTurn, setRemoteTurn] = useState<{ slot: string; id: string; stopping: boolean; steerToken?: string; notice?: string; pending?: boolean; question?: RemoteQuestion }>();
  const [stopRequest, setStopRequest] = useState('');
  const [stopRevision, refreshAfterStop] = useState(0);
  const [sessionError, setSessionError] = useState('');
  const [historyWarning, setHistoryWarning] = useState(initialEntry?.historyWarning);
  const [sendError, setSendError] = useState('');
  const [conflict, setConflict] = useState<'running' | 'writer' | 'dsh-writer' | 'settings' | null>(null);
  const [loadedSettings, setLoadedSettings] = useState<SessionSettings>();
  const [settingsError, setSettingsError] = useState('');
  const [settingsVersion, setSettingsVersion] = useState(0);
  const [pendingModel, setPendingModel] = useState<string>();
  const updatingModel = pendingModel !== undefined;
  const settingsRead = useRef<AbortController>();
  const modelUpdate = useRef<AbortController>();
  const olderRequest = useRef<AbortController>();
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const lastSavedId = useRef<string | undefined>(initialEntry?.lastSavedId);
  const alive = useRef(true);
  const [wtOpen, setWtOpen] = useState(false);
  const [wtRefreshKey, setWtRefreshKey] = useState(0);
  const originAgent = agents.find((a) => a.id === agentId);
  const allowLocalVideo = Boolean(originAgent && originAgent.scope !== 'remote' && !originAgent.deviceId && !originAgent.remotePlatform && originAgent.adapterType !== 'external');
  const fallbackScope = originAgent?.adapterType === 'external'
    ? (['codex', 'antigravity'].includes(originAgent.remotePlatform ?? '') ? 'remote' : undefined)
    : ['codex', 'antigravity', 'anti-gravity', 'grok', 'claude'].includes(originAgent?.platformId || originAgent?.adapterType || '') ? 'local' : undefined;
  const isAgy = ['antigravity', 'anti-gravity'].includes(originAgent?.platformId || originAgent?.adapterType || '');
  const accountProfileKey = `${storage}accountProfile:${active || 'new'}`;
  const boundAccount = info?.items.find((s) => s.id === active)?.accountProfileId;
  const [selection, setSelection] = useState<{ key: string; id: string }>();
  // Resolve during render. An effect would paint the previous thread's quota first.
  const preferred = useMemo(() => isAgy ? '' : selection?.key === accountProfileKey ? selection.id
    : readChatDraft(accountProfileKey) || boundAccount || '', [isAgy, selection, accountProfileKey, boundAccount]);
  const accountState = useChatAccounts(agentId, info ? info.accountScope : fallbackScope, teamId, active, preferred, isAgy);
  const accounts = !info && active && !preferred && accountState.scope === 'local' && !listError
    ? { ...accountState, profiles: [], loading: true } : accountState;
  const managedLogin = accounts.scope === 'local' && (isAgy || accounts.profiles.some(p => p.usage.activeInSystem !== undefined));
  const activeProfile = accounts.profiles.find(p => p.usage.activeInSystem);
  const accountBlocked = Boolean(accounts.scope && (managedLogin ? !activeProfile : !accounts.profiles.length));
  const selectedAccountProfileId = managedLogin ? activeProfile?.id ?? '' : accounts.scope === 'local' && !accounts.profiles.some((p) => p.id === preferred)
    ? accounts.profiles[0]?.id ?? '' : preferred;
  useEffect(() => {
    if (isFocused && info) onAccountBlocked?.(agentId, accountBlocked, selectedAccountProfileId);
  }, [accountBlocked, agentId, info, isFocused, onAccountBlocked, selectedAccountProfileId]);
  const handleSelectAccountProfile = useCallback((profileId: string) => {
    setSelection({ key: accountProfileKey, id: profileId });
    writeChatDraft(accountProfileKey, profileId);
  }, [accountProfileKey]);
  const [dragState, setDragState] = useState<'none' | 'files' | 'session'>('none');

  const draftKey = storage + 'draft.' + (active ? `thread:${active}` : `new:${pane.paneId}`);
  const attachments = useChatAttachments(draftKey, fileDrafts, allowLocalVideo, Boolean(remoteTurn?.slot === slot && remoteTurn.steerToken));
  const [draft, setDraft] = useState(() => readChatDraft(draftKey));
  const [modelChoice, setModelChoice] = useState(() => readChatDraft(draftKey + '.model'));
  const [effortChoice, setEffortChoice] = useState(() => readChatDraft(draftKey + '.effort'));
  const [effortModel, setEffortModel] = useState(() => readChatDraft(draftKey + '.effortModel'));
  const [permissionChoice, setPermissionChoice] = useState(() => readChatDraft(draftKey + '.permission'));
  const [memoryWrite, setMemoryWrite] = useState(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      modelUpdate.current?.abort();
      olderRequest.current?.abort();
      settingsRead.current?.abort();
    };
  }, []);

  // 切换窗格绑定的会话或智能体时，重置局部视图状态并从独立槽位/缓存水合
  const prevBindingRef = useRef(`${agentId}::${active ?? ''}`);
  useEffect(() => {
    const nextBinding = `${agentId}::${active ?? ''}`;
    if (prevBindingRef.current === nextBinding) return;
    prevBindingRef.current = nextBinding;
    const entry = active ? cache.get(active) : undefined;
    const running = activeTurnsMap.get(nativeTurnSlot(active, pane.paneId));
    olderRequest.current?.abort();
    olderRequest.current = undefined;
    setOpening(active !== null && !entry && !running);
    setOlderHistory(entry?.olderMessages ?? []);
    setOlderCursor(entry?.cursor ?? null);
    setOlderError('');
    setLoadingOlder(false);
    lastSavedId.current = entry?.lastSavedId;
    const baseMessages = entry?.messages ?? [];
    if (running) {
      const merged = new Map(baseMessages.map((row) => [row.id, row]));
      merged.set(running.user.id, running.user);
      merged.delete(running.answer.id);
      for (const addition of running.additions ?? []) merged.set(addition.id, addition);
      merged.set(running.answer.id, { ...running.answer });
      setHistory([...merged.values()]);
    } else {
      setHistory(baseMessages);
    }
    setDraft(readChatDraft(draftKey));
    setModelChoice(readChatDraft(draftKey + '.model'));
    setEffortChoice(readChatDraft(draftKey + '.effort'));
    setEffortModel(readChatDraft(draftKey + '.effortModel'));
    setPermissionChoice(readChatDraft(draftKey + '.permission'));
    setConflict(null);
    setMemoryWrite(true);
    setSendError('');
    setSessionError('');
    setHistoryWarning(entry?.historyWarning);
    setRemoteTurn(undefined);
    setServerActive(entry?.serverActive ?? false);
    setServerSteerId(undefined);
    setOtherClientBusy(entry?.busy ?? false);
    setHasQueuedMessages(entry?.queued ?? false);
    setDesktopSync(entry?.desktopSync ?? false);
    setWtOpen(false);
  }, [active, activeTurnsMap, agentId, cache, draftKey, pane.paneId]);

  const settingsScope = info?.settingsScope;
  const settingsSession = settingsScope === 'session' ? active : null;
  const settings = loadedSettings?.sessionId === settingsSession ? loadedSettings.value : undefined;

  const injectedPreparedRef = useRef(injectedPrepared);
  injectedPreparedRef.current = injectedPrepared;
  const onClearPreparedRef = useRef(onClearPreparedSettings);
  onClearPreparedRef.current = onClearPreparedSettings;

  useEffect(() => {
    setSettingsError('');
    const prepared = injectedPreparedRef.current;
    if (prepared && prepared.sessionId === settingsSession) {
      setLoadedSettings(prepared);
      onClearPreparedRef.current?.();
      return;
    }
    if (!settingsScope) {
      setLoadedSettings(undefined);
      return;
    }
    const controller = new AbortController();
    settingsRead.current = controller;
    const query = settingsSession ? `?sessionId=${encodeURIComponent(settingsSession)}` : '';
    void api
      .get<NativeSettings>(`${base}/settings${query}`, {
        signal: controller.signal,
        timeoutMs: 30_000,
        retries: 0,
      })
      .then((value) => {
        if (!controller.signal.aborted) setLoadedSettings({ sessionId: settingsSession, value });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setSettingsError(
            error instanceof ApiError && error.code === 'DSH_WRITER_LOCKED'
              ? error.message
              : '暂时无法读取模型目录，可沿用当前设置。',
          );
        }
      })
      .finally(() => {
        if (settingsRead.current === controller) settingsRead.current = undefined;
      });
    return () => controller.abort();
  }, [api, base, settingsScope, settingsSession, settingsVersion]);

  const currentTurnRecord = activeTurnsMap.get(slot);
  const busy = Boolean(currentTurnRecord);
  const remoteNotice = remoteTurn?.slot === slot && !busy ? remoteTurn.notice : undefined;
  const question = remoteTurn?.slot === slot && !busy ? remoteTurn.question : undefined;
  const externalThinking = !busy && otherClientBusy && !hasQueuedMessages && !remoteNotice && !question;
  const [externalBusySince, setExternalBusySince] = useState<number | null>(null);
  useEffect(() => {
    setExternalBusySince((current) => (externalThinking ? current ?? Date.now() : null));
  }, [externalThinking, active]);
  const thinkingStartedAt = currentTurnRecord?.startedAt ?? externalBusySince;

  const interruptedNotice = !busy && !otherClientBusy
    ? interruptedMap.get(slot) ??
      (active && cache.get(active)?.interrupted
        ? '上一轮回复已中断，可发送「继续」让智能体接着执行。'
        : '')
    : '';

  const dismissInterruption = () => {
    const current = cache.get(slot);
    if (current) {
      current.interrupted = false;
      const last = current.messages.at(-1);
      localStorage.setItem(dismissedKey, JSON.stringify([last?.id, last?.createdAt ?? current.updatedAt]));
    }
    interruptedMap.delete(slot);
    defaultNativeRegistry.notifySlot(scopeKey, slot);
  };

  const readPage = useCallback(
    (id: string, signal: AbortSignal, cursor?: string, revision?: string) =>
      api.get<NativeSnapshot>(
        `${base}/sessions/${encodeURIComponent(id)}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : revision ? '?revision=' + encodeURIComponent(revision) : ''}`,
        { signal, headers: { ...agentTeamHeaders(teamId), 'x-daex-chat-page': 'recent' }, timeoutMs: 45_000, retries: 0 },
      ),
    [api, base, teamId],
  );

  useEffect(() => {
    if (!active || busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let revision: string | undefined;
    let lastFullRead = 0;
    let confirmingHistory = false;
    let backoffMs = 0;
    const schedule = () => {
      if (controller.signal.aborted) return;
      const entry = cache.get(active);
      const listed = latestListRef.current?.items.find(item => item.id === active);
      const normalInterval = confirmingHistory
        ? 1000
        : entry?.indexing || entry?.desktopSync || entry?.busy || entry?.queued || listed?.busy
          ? 2000
          : 8000;
      timer = setTimeout(() => void sync(), Math.max(backoffMs, normalInterval));
    };
    const sync = async (first = false) => {
      if (reading || controller.signal.aborted) return;
      clearTimeout(timer);
      const listed = latestListRef.current?.items.find((item) => item.id === active);
      // 外部客户端追加消息时列表时间戳可能不变，已打开的会话独立核对最新一页。
      if ((first || !document.hidden) && !activeTurnsMap.has(active)) {
        reading = true;
        try {
          const recheck = bucket.unconfirmed.has(active) || cache.get(active)?.stale || Date.now() - lastFullRead >= 120_000;
          const result = await readPage(active, controller.signal, undefined, recheck ? undefined : revision);
          if (controller.signal.aborted || activeTurnsMap.has(active)) return;
          if (!result) {
            // HTTP 204：服务端已核对过实际内容。
            backoffMs = 0;
            setSessionError('');
            return;
          }
          backoffMs = 0;
          const previousGeneration = cache.get(active)?.historyGeneration;
          if (previousGeneration && result.historyGeneration && previousGeneration !== result.historyGeneration) {
            bucket.unconfirmed.delete(active);
          }
          if (!confirmingHistory && !bucket.unconfirmed.has(active) && historyNeedsConfirmation(cache.get(active), result.messages)) {
            confirmingHistory = true;
            revision = undefined;
            return;
          }
          confirmingHistory = false;
          revision = result.revision;
          lastFullRead = Date.now();
          const saved = result.messages.map((item) =>
            item.role === 'user' ? { ...item, content: visibleUserText(item.content) } : item,
          );
          lastSavedId.current = saved.at(-1)?.id;
          const awaiting = bucket.unconfirmed.get(active) ?? [];
          const { messages: nextHistory, remaining } = reconcileTurns(saved, awaiting);
          if (remaining.length) bucket.unconfirmed.set(active, remaining);
          else bucket.unconfirmed.delete(active);
          const paged = cache.get(active);
          let older = paged?.olderMessages ?? [];
          let cursor = result.historyCursor ?? null;
          if (paged && paged.historyGeneration !== result.historyGeneration) {
            older = [];
          } else if (paged && saved.length && result.historyCursor) {
            const overlap = paged.messages.findIndex(item => item.id === saved[0]!.id);
            if (overlap >= 0) {
              if (overlap) {
                const localIds = new Set(awaiting.flatMap(t => [t.user.id, t.answer.id]));
                older = [...older, ...paged.messages.slice(0, overlap).filter(m => !localIds.has(m.id))];
              }
              cursor = paged.cursor;
            } else {
              // 相隔超过一页时从最新游标重新衔接，避免跳过中间记录。
              older = [];
            }
          } else if (!result.historyCursor) older = [];
          if (older !== paged?.olderMessages) setOlderHistory(older);
          const last = nextHistory.at(-1);
          const interrupted = Boolean(result.interrupted) && localStorage.getItem(dismissedKey) !==
            JSON.stringify([last?.id, last?.createdAt ?? result.session.updatedAt]);
          const activityChanged = Boolean(paged?.interrupted) !== interrupted || Boolean(paged?.busy) !== result.busy ||
            Boolean(paged?.queued) !== Boolean(result.hasQueuedMessages);
          cache.set(active, {
            messages: nextHistory,
            indexing: result.indexing,
            historyGeneration: result.historyGeneration,
            historyWarning: result.historyWarning,
            olderMessages: older,
            cursor,
            lastSavedId: lastSavedId.current,
            updatedAt: listed?.updatedAt ?? result.session.updatedAt,
            busy: result.busy,
            serverActive: result.serverActive,
            interrupted,
            queued: Boolean(result.hasQueuedMessages),
            desktopSync: result.desktopSync,
            stale: remaining.length > 0,
          });
          // Older pages are reloadable. Keep the live transcript and pending turns pinned.
          if (cache.size > 24) for (const key of cache.keys()) {
            if (cache.size <= 24) break;
            if (key !== active && !activeTurnsMap.has(key) && !bucket.unconfirmed.has(key) && !cache.get(key)?.busy) cache.delete(key);
          }
          if (activityChanged) defaultNativeRegistry.notifyGlobal();
          if (interrupted) {
            interruptedMap.set(active, result.interruptedReason || '上一轮回复已中断，可发送「继续」让智能体接着执行。');
          } else {
            interruptedMap.delete(active);
          }
          setHistory((previous) =>
            JSON.stringify(previous) === JSON.stringify(nextHistory) ? previous : nextHistory,
          );
          setOlderCursor(cursor);
          setHistoryWarning(result.historyWarning);
          setSessionError('');
          const latestSaved = saved.at(-1);
          if (latestSaved?.role === 'assistant' && latestSaved.status === 'done' && !result.busy && !result.interrupted) {
            setSendError((current) => (/已取消|连接.*关闭|aborted|canceled/i.test(current) ? '' : current));
          }
          setRemoteTurn(result.remoteTurnId ? { slot: active, id: result.remoteTurnId, stopping: !!result.stopping,
            notice: result.remoteNotice, pending: result.remotePending, question: result.remoteQuestion, steerToken: result.remoteSteerToken } : undefined);
          setQueueReady(true);
          setServerActive(Boolean(result.serverActive));
          setServerSteerId(result.busy ? result.activeSteerTurnId : undefined);
          setOtherClientBusy(result.busy);
          setHasQueuedMessages(Boolean(result.hasQueuedMessages));
          setDesktopSync(Boolean(result.desktopSync));
        } catch (error) {
          revision = undefined;
          if (!controller.signal.aborted && !activeTurnsMap.has(active)) {
            if (error instanceof ApiError && error.status === 429) {
              backoffMs = Math.max(5_000, Math.min(60_000, ((error.retryAfterSec ?? 10) + 1) * 1000));
            } else if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
              cache.delete(active);
              setHistory([]);
              setOlderHistory([]);
              setOlderCursor(null);
            }
            setSessionError(errText(error));
          }
        } finally {
          reading = false;
          if (!controller.signal.aborted) setOpening(false);
          schedule();
        }
      } else schedule();
    };
    const resume = () => { if (!document.hidden) void sync(); };
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    void sync(true);
    return () => {
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [active, activeTurnsMap, busy, cache, dismissedKey, interruptedMap, readPage, refreshSignal, stopRevision]);

  const stopRemote = async () => {
    if (!active || remoteTurn?.slot !== active || stopRequest || remoteTurn.stopping) return;
    setStopRequest(remoteTurn.id);
    try {
      await api.post(`${base}/sessions/${encodeURIComponent(active)}/stop`, { turnId: remoteTurn.id },
        { headers: agentTeamHeaders(teamId), retries: 0 });
      if (currentSelection.current === active) {
        setRemoteTurn({ ...remoteTurn, stopping: true });
        refreshAfterStop(n => n + 1);
        onRefreshList(agentId, true);
      }
    } catch (error) {
      if (currentSelection.current === active) setSendError(errText(error));
    } finally { setStopRequest(''); }
  };

  const loadOlder = useCallback(async () => {
    if (!active || !olderCursor || olderRequest.current) return;
    const controller = new AbortController();
    olderRequest.current = controller;
    setOlderError('');
    setLoadingOlder(true);
    try {
      const result = await readPage(active, controller.signal, olderCursor);
      if (controller.signal.aborted) return;
      const entry = cache.get(active);
      if (!entry || entry.cursor !== olderCursor || entry.historyGeneration !== result.historyGeneration) return;
      entry.olderMessages = [...result.messages, ...entry.olderMessages];
      entry.cursor = result.historyCursor || null;
      setOlderHistory(entry.olderMessages);
      setOlderCursor(result.historyCursor || null);
    } catch (error) {
      if (!controller.signal.aborted) setOlderError(errText(error));
    } finally {
      if (olderRequest.current === controller) {
        olderRequest.current = undefined;
        setLoadingOlder(false);
      }
    }
  }, [active, olderCursor, cache, readPage]);

  useEffect(() => {
    if (!queueOnly && active && unreadSet.delete(active)) {
      defaultNativeRegistry.notifyGlobal();
    }
  }, [active, unreadSet, queueOnly]);

  // 合并本窗格独占的流式消息（按 slot 隔离，切页回来自动衔接）
  useEffect(() => {
    const running = activeTurnsMap.get(slot);
    if (!running) return;
    setHistory((previous) => {
      const merged = new Map(previous.map((row) => [row.id, row]));
      merged.set(running.user.id, running.user);
      merged.delete(running.answer.id);
      for (const addition of running.additions ?? []) merged.set(addition.id, addition);
      merged.set(running.answer.id, { ...running.answer });
      return [...merged.values()];
    });
  }, [activeTurnsMap, slot, currentTurnRecord?.additions?.length, currentTurnRecord?.answer.content, currentTurnRecord?.answer.status]);

  const messages = useMemo(() => {
    if (!olderHistory.length) return history;
    const byId = new Map([...olderHistory, ...history].map((item) => [item.id, item]));
    return [...byId.values()];
  }, [olderHistory, history]);

  const olderAction = useMemo(
    () =>
      olderCursor ? (
        <div className="chat-page__earlier">
          <button
            className="chat-page__new"
            type="button"
            disabled={loadingOlder}
            onClick={() => void loadOlder()}
          >
            {loadingOlder ? '正在读取…' : '加载更早的消息'}
          </button>
          {olderError && (
            <p className="chat-native-error" role="alert">
              {olderError}
            </p>
          )}
        </div>
      ) : undefined,
    [olderCursor, loadingOlder, loadOlder, olderError],
  );

  const scrollKey =
    splitMode === '1' ? draftKey + '.scroll' : `${storage}scroll.${pane.paneId}.${active ?? 'draft'}`;

  const messageList = useMemo(
    () => (
      <MessageList
        key={`${pane.paneId}:${active ?? 'draft'}`}
        messages={messages}
        beforeMessages={olderAction}
        scrollKey={scrollKey}
        hasOlder={Boolean(olderCursor)}
        loadingOlder={loadingOlder}
        onLoadOlder={() => void loadOlder()}
        splitMode={splitMode}
      />
    ),
    [pane.paneId, active, messages, olderAction, scrollKey, olderCursor, loadingOlder, loadOlder, splitMode],
  );

  const selectedTeam = readCurrentTeam(localStorage);
  const canWriteMemory = Boolean(
    !desktopSync && info?.memoryWriteTeam && (!selectedTeam || info.memoryWriteTeam === selectedTeam),
  );
  const currentSession = info?.items.find((row) => row.id === active);
  const missingEmptyThread = originAgent?.adapterType === 'codex' && active && !messages.length &&
    /thread not loaded|no rollout found/i.test(sessionError);
  const recoverDraft = () => {
    const target = storage + 'draft.new:' + pane.paneId;
    const existing = readChatDraft(target);
    if (draft && existing !== draft) writeChatDraft(target, [existing, draft].filter(Boolean).join('\n'));
    if (attachments.files.length) {
      const files = [...(fileDrafts.get(target) ?? []), ...attachments.files];
      fileDrafts.set(target, [...new Set(files)]);
    }
    for (const suffix of ['.model', '.effort', '.effortModel', '.permission']) {
      const value = readChatDraft(draftKey + suffix);
      if (value) writeChatDraft(target + suffix, value);
    }
    if (selectedAccountProfileId) writeChatDraft(storage + 'accountProfile:new', selectedAccountProfileId);
    onSelectSession(null, true, pane.worktreeCwd ?? currentSession?.cwd ?? null);
  };
  const permissionModes = info?.permissionModes ?? [];
  const permission = permissionModes.find((mode) => mode === permissionChoice);
  const inheritedModel =
    settings?.currentModel || currentSession?.model || (!active ? settings?.defaultModel : undefined);
  const inheritedEffort = settings?.currentEffort || currentSession?.effort;
  const models = useMemo(
    () =>
      (settings?.models ?? []).map((item) => {
        const display = formatModelDisplay(item.id, item.label, item.group);
        return {
          ...item,
          label: display.label,
          ...(display.group ? { group: display.group } : {}),
          efforts: (item.efforts ?? []).map((effort) => ({
            ...effort,
            label: formatEffortLabel(effort.id, effort.label),
          })),
        };
      }),
    [settings?.models],
  );
  const modelOverride = settings?.modelOverride;
  const managesModel = modelOverride !== undefined;
  const selectedModel = models.find(
    ({ id }) =>
      id === (managesModel ? modelOverride : modelChoice) &&
      (settingsScope !== 'session' || busy || id === settings?.currentModel || Boolean(modelChoice)),
  );
  const unavailableModel = Boolean(modelOverride && !selectedModel);
  // Another Daxe pane holds the server lock. Its native queue cannot accept a second /turns request.
  const canQueue = !serverActive && (desktopSync || Boolean(info?.canQueue));
  const canCompose = Boolean(
    info?.canSend && !accountBlocked &&
      (active || hasDraftSession || info?.canCreate) &&
      !opening &&
      !updatingModel &&
      !creatingSession &&
      !unavailableModel,
  );
  const canSend = Boolean(canCompose && (!otherClientBusy || canQueue));
  // An external owner may accept text in its native queue, but a second attachment
  // upload can race the active session lock. Keep these files in this pane until idle.
  const slotQueue = bucket.queue.get(slot);
  const remoteSteer = remoteTurn?.slot === slot && !remoteTurn.stopping && remoteTurn.steerToken ? remoteTurn : undefined;
  const canQueueLocally = Boolean(info?.canSend && !accountBlocked &&
    (busy || slotQueue?.length || (otherClientBusy && (!canQueue || attachments.files.length > 0))));
  const setLocalQueue = (change: (items: QueuedTurn[]) => QueuedTurn[], key = slot) => {
    const next = change(bucket.queue.get(key) ?? []);
    if (next.length) bucket.queue.set(key, next);
    else bucket.queue.delete(key);
    defaultNativeRegistry.notifySlot(scopeKey, key);
  };
  const interject = async (item: QueuedTurn) => {
    const current = activeTurnsMap.get(slot);
    const pending = bucket.queue.get(slot);
    if (!pending?.includes(item) || pending.some(q => q.steering)) return;
    const promote = (next: QueuedTurn) =>
      setLocalQueue(items => [next, ...items.filter(q => q.id !== item.id)], slot);
    const liveSteerId = current?.steerId ?? (!current ? serverSteerId : undefined);
    const externalSteer = desktopSync && !current && canSend && otherClientBusy;
    if (remoteTurn?.slot === slot && !remoteSteer) {
      promote({ ...item, failed: true, steering: false });
      setSendError('远端当前回合尚未开放实时插话，请确认远程桥接已更新后重试。');
      return;
    }
    if (!active || (!liveSteerId && !externalSteer && !remoteSteer) || item.failed || current?.controller.signal.aborted) {
      promote({ ...item, priority: true });
      return;
    }
    // Hold the item across split panes until the exact live turn acknowledges it.
    promote({ ...item, steering: true });
    try {
      const uploads = await Promise.all(item.files.map(file => encodeChatFile(file, allowLocalVideo)));
      if (activeTurnsMap.get(slot) !== current || current?.controller.signal.aborted) {
        promote({ ...item, priority: true, steering: false, triedSteer: true });
        return;
      }
      const submission = isAgy && liveSteerId && !remoteSteer ? { item, failed: false } : undefined;
      if (submission && current) (current.submissions ??= new Map()).set(item.id, submission);
      const result = await api.post<{ accepted?: boolean; submitted?: boolean; messageId?: string; items?: ChatAttachment[] }>(
        `${base}/sessions/${encodeURIComponent(active)}/steer`,
        { ...(submission ? { submissionId: item.id } : {}),
          ...(remoteSteer ? { turnId: remoteSteer.id, remoteToken: remoteSteer.steerToken } : liveSteerId ? { turnId: liveSteerId } : { external: true }), text: item.text, ...(uploads.length ? { attachments: uploads } : {}) },
        { headers: agentTeamHeaders(teamId), retries: 0, timeoutMs: remoteSteer ? 150_000 : uploads.length ? 90_000 : 30_000 },
      );
      // A fast native rejection may arrive over SSE before the HTTP response.
      if (submission?.failed) return;
      if (!result.submitted) current?.submissions?.delete(item.id);
      if (result.accepted === false) {
        if (remoteSteer) {
          promote({ ...item, failed: true, steering: false });
          setSendError('远端原回合已结束或拒绝插话，附件已保留。');
          return;
        }
        promote({ ...item, priority: true, triedSteer: true, steering: false });
        return;
      }
      if (!result.accepted && !(submission && result.submitted && result.messageId === item.id)) throw new Error('未收到插话回执');
      const addition: ChatMessage = {
        id: result.messageId ?? item.id, role: 'user', content: item.text || '请读取我附上的文件或图片。',
        attachments: result.items, status: 'done', createdAt: new Date().toISOString(),
      };
      if (current) current.additions = [...(current.additions ?? []), addition];
      else setHistory(previous => previous.some(message => message.id === addition.id) ? previous : [...previous, addition]);
      setLocalQueue(items => items.filter(q => q.id !== item.id), slot);
      if (!activeTurnsMap.has(slot)) onRefreshList(agentId, true);
    } catch (error) {
      current?.submissions?.delete(item.id);
      // A lost acknowledgement may still mean delivery. Never replay it automatically.
      promote({ ...item, failed: true, steering: false });
      if (slotRef.current === slot) setSendError(error instanceof ApiError ? errText(error) :
        '插话未确认，已保留消息和附件，请核对会话记录后再重试。');
    }
  };

  const interjectRef = useRef(interject);
  interjectRef.current = interject;
  useEffect(() => {
    const item = slotQueue?.find(row => row.priority && !row.failed && !row.steering && !row.triedSteer);
    const liveSteerId = currentTurnRecord?.steerId ?? (!busy ? serverSteerId : undefined);
    if (item && liveSteerId) void interjectRef.current(item);
  }, [slotQueue, currentTurnRecord?.steerId, busy, serverSteerId]);

  const acceptFilesRef = useRef<(files: File[]) => void>(() => {});
  acceptFilesRef.current = (files: File[]) => {
    if (!files.length) return;
    if (!info?.canSend) {
      attachments.fail('当前智能体暂不支持发送消息或附件。');
      return;
    }
    if (!active && !hasDraftSession) {
      if (info.canCreate) {
        onSelectSession(null, true);
        attachments.choose(files);
        return;
      }
      attachments.fail('请先选择或新建一个会话后再添加附件。');
      return;
    }
    attachments.choose(files);
  };

  // 仅当前聚焦窗格响应全局粘贴图片事件，避免分屏时把附件同时塞入多个窗格
  useEffect(() => {
    if (!isFocused) return;
    const onWindowPaste = (event: ClipboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') &&
        !target.classList.contains('chat-page__input')
      ) {
        return;
      }
      const files = transferredChatFiles(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      acceptFilesRef.current(files);
    };
    window.addEventListener('paste', onWindowPaste);
    return () => window.removeEventListener('paste', onWindowPaste);
  }, [isFocused]);

  const effectiveModel = selectedModel ?? models.find(({ id }) => id === inheritedModel);
  const availableEfforts = effectiveModel?.efforts ?? [];
  const selectedEffort =
    effectiveModel?.id === (effortModel || selectedModel?.id)
      ? availableEfforts.find(({ id }) => id === effortChoice)
      : undefined;
  const autoEffort =
    selectedModel && selectedModel.id !== inheritedModel
      ? selectedModel.defaultEffort
      : inheritedEffort ?? effectiveModel?.defaultEffort;
  const defaultEffort = availableEfforts.find(({ id }) => id === autoEffort);

  const applyModelChoice = (value: string) => {
    setModelChoice(value);
    setEffortChoice('');
    setEffortModel('');
    writeChatDraft(draftKey + '.model', value);
    writeChatDraft(draftKey + '.effort', '');
    writeChatDraft(draftKey + '.effortModel', '');
  };

  const chooseModel = async (value: string) => {
    if (modelUpdate.current || creatingSession) return;
    if (managesModel && value === (modelOverride ?? '')) return;
    if (busy || !settingsSession || (!managesModel && (!value || value === inheritedModel))) {
      applyModelChoice(value);
      return;
    }
    settingsRead.current?.abort();
    const controller = new AbortController();
    modelUpdate.current = controller;
    setPendingModel(value);
    setSettingsError('');
    try {
      const updated = await api.patch<NativeSettings>(
        `${base}/settings`,
        { sessionId: settingsSession, model: value || null },
        { signal: controller.signal, timeoutMs: 30_000 },
      );
      if (controller.signal.aborted) return;
      if (value ? updated.currentModel !== value : updated.modelOverride !== null) {
        throw new Error('智能体未确认所选模型。');
      }
      setLoadedSettings({ sessionId: settingsSession, value: updated });
      applyModelChoice(value);
    } catch (error) {
      if (!controller.signal.aborted) setSettingsError(errText(error));
    } finally {
      if (modelUpdate.current === controller) {
        modelUpdate.current = undefined;
        if (!controller.signal.aborted) setPendingModel(undefined);
      }
    }
  };

  const send = async (
    fork = false,
    inheritSettings = false,
    overridePrompt?: string,
    overrideFiles?: typeof attachments.files,
    fromQueue?: QueuedTurn,
    interjectNow = false,
  ) => {
    const isManualSubmit = overridePrompt === undefined && overrideFiles === undefined;
    const text = (overridePrompt ?? draft).trim();
    const files = overrideFiles !== undefined ? overrideFiles : overridePrompt !== undefined ? [] : attachments.files;
    const startSession = active;
    const startSlot = nativeTurnSlot(startSession, pane.paneId);
    if (!text && !files.length) return;
    if (isManualSubmit && !fork && (canQueueLocally || interjectNow)) {
      setSendError('');
      const item: QueuedTurn = {
        id: crypto.randomUUID(), text, files: [...files], memoryWrite: canWriteMemory && memoryWrite,
        // Keep an explicit interjection live while an earlier upload is being submitted.
        priority: interjectNow && Boolean(bucket.queue.get(startSlot)?.some(q => q.steering)),
        inheritSettings: inheritSettings || (otherClientBusy && canQueue),
      };
      setLocalQueue((prev) => [...prev, item], startSlot);
      if (startSession) {
        onTouchSession?.(agentId, startSession, new Date().toISOString());
      }
      if (interjectNow) void interject(item);
      setDraft('');
      writeChatDraft(draftKey, '');
      if (files.length) attachments.reset();
      return;
    }
    if (
      accountBlocked ||
      (!canSend && !(fork && info?.canFork && startSession)) ||
      activeTurnsMap.has(startSlot) ||
      modelUpdate.current ||
      creatingSession
    ) {
      return;
    }
    // Claim only after send gates pass. Another split pane may already have taken this item.
    if (fromQueue) {
      if (!bucket.queue.get(startSlot)?.some(item => item.id === fromQueue.id)) return;
      setLocalQueue(items => items.filter(item => item.id !== fromQueue.id), startSlot);
    }
    let upstream = startSession;
    let activeSlot = startSlot;
    let queued = false;
    let accepted = false;
    const controller = new AbortController();
    const original = startSession ? cache.get(startSession) : undefined;
    localStorage.removeItem(dismissedKey);
    if (original) {
      original.stale = true;
      original.interrupted = false;
    }
    const createdAt = new Date().toISOString();
    if (original) {
      original.updatedAt = createdAt;
    }
    if (startSession) {
      onTouchSession?.(agentId, startSession, createdAt);
    }
    const id = crypto.randomUUID();
    const user: ChatMessage = {
      id: id + '-user',
      role: 'user',
      content: text || '请读取我附上的文件或图片。',
      status: 'done',
      createdAt,
    };
    const answer: ChatMessage = { id, role: 'assistant', content: '', status: 'streaming', createdAt };
    const turnRecord: NativeActiveTurnRecord = { controller, user, answer, startedAt: Date.now() };
    defaultNativeRegistry.startTurn(scopeKey, activeSlot, turnRecord);
    setSendError('');
    setConflict(null);
    const afterId = lastSavedId.current;
    const originalDraft = overridePrompt !== undefined ? '' : draft;
    const originalFiles = [...files];
    const turnDraftKey = draftKey;
    if (overridePrompt === undefined) setDraft('');
    if (overrideFiles === undefined && originalFiles.length) attachments.reset();
    const accept = () => {
      if (accepted) return;
      accepted = true;
      if (readChatDraft(turnDraftKey) === originalDraft) writeChatDraft(turnDraftKey, '');
    };
    const isViewingTurn = () =>
      alive.current && nativeTurnSlot(currentSelection.current, pane.paneId) === activeSlot;

    setHistory((previous) => [...previous, user, answer]);
    try {
      await streamTurn(
        `${base}/turns`,
        text,
        files,
        allowLocalVideo,
        startSession,
        pane.worktreeCwd,
        fork,
        canWriteMemory && (fromQueue?.memoryWrite ?? memoryWrite),
        inheritSettings || desktopSync
          ? (accounts.scope !== 'remote' && selectedAccountProfileId ? { accountProfileId: selectedAccountProfileId } : {})
          : {
              model: selectedModel?.id,
              effort: selectedEffort?.id,
              permission,
              ...(accounts.scope !== 'remote' && selectedAccountProfileId ? { accountProfileId: selectedAccountProfileId } : {}),
            },
        controller.signal,
        (event) => {
          if (event.type === 'session') {
            const wasViewing = isViewingTurn();
            upstream = event.session.id;
            if (event.continued) setContinuedId(upstream);
            if (activeSlot !== upstream) {
              const oldSlot = activeSlot;
              activeSlot = upstream;
              defaultNativeRegistry.migrateTurn(scopeKey, oldSlot, activeSlot);
            }
            const entry = cache.get(upstream);
            if (entry) entry.stale = true;
            if (upstream !== startSession) {
              if (startSession) {
                const prevEntry = cache.get(startSession);
                if (prevEntry) prevEntry.busy = false;
              }
              if (accounts.scope === 'local' && !managedLogin && selectedAccountProfileId) {
                writeChatDraft(storage + 'accountProfile:' + upstream, selectedAccountProfileId);
              }
              const target = storage + 'draft.thread:' + upstream;
              // The user may already be drafting the next message during session creation.
              if (!startSession) {
                const nextFiles = fileDrafts.get(turnDraftKey);
                if (nextFiles) {
                  fileDrafts.set(target, nextFiles);
                  fileDrafts.delete(turnDraftKey);
                }
                const nextText = readChatDraft(turnDraftKey);
                if (nextText && (accepted || nextText !== originalDraft)) {
                  writeChatDraft(target, nextText);
                  writeChatDraft(turnDraftKey, '');
                }
              }
              writeChatDraft(target + '.model', modelChoice);
              writeChatDraft(target + '.effort', effortChoice);
              writeChatDraft(target + '.effortModel', effortModel);
              writeChatDraft(target + '.permission', permissionChoice);
              onBindSession(pane.paneId, agentId, event.session);
            }
            if (wasViewing) {
              currentSelection.current = upstream;
            }
          }
          if (event.type === 'steerFailed' && turnRecord.steerId === event.turnId) {
            const submission = turnRecord.submissions?.get(event.messageId);
            if (!submission || submission.failed) return;
            submission.failed = true;
            turnRecord.additions = turnRecord.additions?.filter(message => message.id !== event.messageId);
            setLocalQueue(items => [{ ...submission.item, steering: false, failed: true },
              ...items.filter(item => item.id !== event.messageId)], activeSlot);
            if (isViewingTurn()) {
              setHistory(previous => previous.filter(message => message.id !== event.messageId));
              setSendError('AntiGravity 未确认本次插话，消息和附件已保留，请核对后重试。');
            }
            return;
          }
          if (event.type === 'steerReady') {
            turnRecord.steerId = event.turnId;
            defaultNativeRegistry.notifySlot(scopeKey, activeSlot);
          }
          if (event.type === 'accepted' || event.type === 'queued' || event.type === 'delta' || event.type === 'trace' || event.type === 'outputAttachments') accept();
          if (event.type === 'queued') queued = true;
          if (event.type === 'delta') {
            defaultNativeRegistry.appendDelta(scopeKey, activeSlot, event.text);
            if (isViewingTurn()) {
              setHistory((previous) => previous.map((row) => (row.id === id ? { ...answer } : row)));
            }
          }
          if (event.type === 'trace') {
            defaultNativeRegistry.applyTrace(scopeKey, activeSlot, event.step, Boolean(event.append));
            if (isViewingTurn()) {
              setHistory((previous) => previous.map((row) => (row.id === id ? { ...answer } : row)));
            }
          }
          if (event.type === 'outputAttachments') {
            answer.attachments = [...new Map([...(answer.attachments ?? []), ...event.items].map(item => [item.url, item])).values()];
            defaultNativeRegistry.notifySlot(scopeKey, activeSlot);
            if (isViewingTurn()) setHistory(previous => previous.map(row => row.id === id ? { ...answer } : row));
          }
          if (event.type === 'attachments') {
            defaultNativeRegistry.attachToUser(scopeKey, activeSlot, event.items);
            if (isViewingTurn()) {
              setHistory((previous) => previous.map((row) => (row.id === user.id ? { ...user } : row)));
            }
          }
        },
      );
      accept();
      const completedId = upstream ?? (activeSlot !== startSlot ? activeSlot : startSession);
      defaultNativeRegistry.finishTurn(scopeKey, activeSlot, 'done', {
        markUnreadForSessionId: completedId && !isViewingTurn() ? completedId : null,
      });
      if (isViewingTurn()) {
        if (queued) setHasQueuedMessages(true);
        if (!managesModel && settingsScope === 'session' && (selectedModel || selectedEffort || settingsError)) {
          setSettingsVersion((version) => version + 1);
        }
      }
    } catch (error) {
      const status = controller.signal.aborted ? 'canceled' : 'error';
      const rawMsg = errText(error);
      const isTimeout = /timed?\s*out|timeout|超时/i.test(rawMsg);
      const interruptReason = controller.signal.aborted
        ? '本轮回复已手动停止，可发送「继续」让智能体接着执行。'
        : isTimeout
          ? `中断原因：单轮超时（${rawMsg}），可发送「继续」让智能体接着执行。`
          : `中断原因：${rawMsg}，可发送「继续」让智能体接着执行。`;
      defaultNativeRegistry.finishTurn(scopeKey, activeSlot, status, {
        ...(accepted || controller.signal.aborted ? { interruptReason } : {}),
        markUnreadForSessionId: upstream && !isViewingTurn() ? upstream : null,
      });
      if (!accepted && fromQueue) {
        // Never replay an unconfirmed upload. Keep the text and files together for an explicit retry.
        setLocalQueue(items => [{ ...fromQueue, failed: true }, ...items], activeSlot);
      } else if (!accepted) {
        const target =
          upstream && upstream !== startSession
            ? storage + 'draft.thread:' + upstream
            : turnDraftKey;
        if (target !== turnDraftKey && readChatDraft(turnDraftKey) === originalDraft) {
          writeChatDraft(turnDraftKey, '');
        }
        const restoredDraft = readChatDraft(target) || originalDraft;
        writeChatDraft(target, restoredDraft);
        if (isViewingTurn()) setDraft(restoredDraft);
        if (originalFiles.length && !fileDrafts.get(target)?.length) {
          if (isViewingTurn() && target === draftKey) attachments.choose(originalFiles);
          else fileDrafts.set(target, originalFiles);
        }
      }
      if (!controller.signal.aborted && isViewingTurn()) {
        const code = error instanceof Error ? error.cause : undefined;
        const kind =
          code === 'DSH_WRITER_LOCKED'
            ? 'dsh-writer'
            : code === 'CODEX_QUEUE_SETTINGS'
              ? 'settings'
              : code === 'CODEX_TURN_ACTIVE'
                ? 'running'
                : code === 'CODEX_WRITER_LOCKED'
                  ? 'writer'
                  : code === 'CODEX_WRITER_BUSY'
                    ? otherClientBusy
                      ? 'running'
                      : 'writer'
                    : null;
        answer.error =
          kind === 'writer'
            ? 'Codex 客户端仍持有原会话的写入权，空闲时也可能保留。草稿已保存。'
            : kind === 'running'
              ? 'Codex 正在执行这条会话的当前回合。草稿已保留。'
              : kind === 'dsh-writer'
                ? `${errText(error)} 草稿已保留。`
                : errText(error);
        setSendError(answer.error);
        const isQuotaError = /额度|usage limit|quota/i.test(answer.error);
        if (accounts.scope && isQuotaError) {
          window.dispatchEvent(
            new CustomEvent('daex:account-usage-dirty', {
              detail: { agentId, reason: 'quota-error' },
            }),
          );
        }
        setConflict(kind);
        if (kind) {
          setHistory((previous) => previous.filter((row) => row.id !== user.id && row.id !== answer.id));
        }
      }
    } finally {
      if (upstream) {
        const cached = cache.get(upstream);
        if (cached) cached.stale = true;
        if (!queued && (accepted || answer.content || answer.trace?.length || answer.attachments?.length)) {
          const turns = bucket.unconfirmed.get(upstream) ?? [];
          const users = [user, ...(turnRecord.additions ?? [])];
          for (const message of users) {
            turns.push({ afterId, finishedAt: new Date().toISOString(), user: message, answer: message === users.at(-1)
              ? { ...answer } : { ...answer, content: '', attachments: undefined, trace: undefined, error: undefined } });
          }
          bucket.unconfirmed.set(upstream, turns.slice(-40));
          if (cached) cached.messages = [...cached.messages, ...users, { ...answer }];
        }
      }
      if (alive.current) {
        if (isViewingTurn()) {
          if (accepted) setMemoryWrite(true);
          setHistory((previous) =>
            queued
              ? previous.filter((row) => row.id !== user.id && row.id !== answer.id)
              : previous.map((row) => (row.id === id ? { ...answer } : row)),
          );
        }
        setWtRefreshKey((k) => k + 1);
        onRefreshList(agentId, true);
        if (accounts.scope) {
          window.dispatchEvent(
            new CustomEvent('daex:account-usage-dirty', {
              detail: { agentId, reason: 'turn-complete' },
            }),
          );
        }
      }
    }
  };

  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    if (!queueReady || busy || !canSend || !slotQueue?.length || slotQueue[0]?.failed || slotQueue[0]?.steering) return;
    const next = slotQueue[0]!;
    if (next.files.length && (otherClientBusy || hasQueuedMessages)) return;
    if (slotRef.current !== slot || bucket.queue.get(slot)?.[0] !== next) return;
    void sendRef.current(false, next.inheritSettings, next.text, next.files, next);
  }, [queueReady, busy, canSend, otherClientBusy, hasQueuedMessages, slotQueue, bucket, slot]);

  const newDesktopTasks = sharedDesktopBaseline
    ? info?.items.filter((session) => session.workBuddySource === 'desktop' && !sharedDesktopBaseline.has(session.id)) ??
      []
    : [];

  const isSessionDrag = (data: DataTransfer | null): boolean =>
    Boolean(data && Array.from(data.types ?? []).includes('application/x-daex-session'));

  const handleDragEnter = (event: React.DragEvent<HTMLElement>) => {
    if (isSessionDrag(event.dataTransfer)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      setDragState('session');
      return;
    }
    if (hasTransferredFiles(event.dataTransfer)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      setDragState('files');
    }
  };

  const handleDragOver = (event: React.DragEvent<HTMLElement>) => {
    if (isSessionDrag(event.dataTransfer)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      if (dragState !== 'session') setDragState('session');
      return;
    }
    if (hasTransferredFiles(event.dataTransfer)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      if (dragState !== 'files') setDragState('files');
    }
  };

  const handleDragLeave = (event: React.DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragState('none');
  };

  const handleDrop = (event: React.DragEvent<HTMLElement>) => {
    const mode = dragState;
    setDragState('none');
    if (isSessionDrag(event.dataTransfer) || mode === 'session') {
      const raw = event.dataTransfer.getData('application/x-daex-session');
      if (raw) {
        event.preventDefault();
        event.stopPropagation();
        try {
          const parsed = JSON.parse(raw) as { agentId?: string; sessionId?: string };
          if (parsed.agentId && parsed.sessionId) {
            onDropSession(parsed.agentId, parsed.sessionId);
          }
        } catch {
          // 忽略非法的拖拽载荷
        }
        return;
      }
    }
    const files = transferredChatFiles(event.dataTransfer);
    if (!files.length) return;
    event.preventDefault();
    acceptFilesRef.current(files);
  };

  const activeWorktreeCwd = pane.worktreeCwd || currentSession?.cwd || undefined;
  const headerModelLabel =
    effectiveModel?.label ||
    formatModelLabel(currentSession?.model || settings?.defaultModel) ||
    '';
  const currentAgentMeta = useMemo(
    () => agents.find((item) => item.id === agentId) ?? { id: agentId, name: agentName },
    [agentId, agentName, agents],
  );

  if (queueOnly) return <></>;
  return (
    <section
      className={`chat-pane chat-page__main${isFocused ? ' is-focused' : ''}${dragState === 'files' ? ' is-dragging' : ''}${dragState === 'session' ? ' is-session-drop' : ''}`}
      data-pane-index={paneIndex}
      data-pane-id={pane.paneId}
      data-pane-agent-id={agentId}
      data-pane-session-id={active ?? ''}
      data-pane-focused={isFocused ? 'true' : 'false'}
      aria-label={`会话窗格 ${paneIndex + 1} · ${agentName}`}
      aria-busy={checking || busy}
      onMouseDown={onFocusPane}
      onFocusCapture={onFocusPane}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {dragState === 'session' && (
        <div className="chat-pane__drop-mask" aria-hidden="true">
          <span>松开在此窗格打开</span>
        </div>
      )}

      <header className="chat-page__head chat-pane__head">
        <div className="chat-pane__head-row">
          <div className="chat-pane__identity">
            <div className="chat-pane__agent-select-wrap">
              <ChatAgentIcon agent={currentAgentMeta} size={15} className="chat-pane__agent-icon" />
              <span className={`chat-pane__agent-dot${busy ? ' is-busy' : ''}`} aria-hidden="true" />
              <select
                aria-label={`窗格 ${paneIndex + 1} 智能体`}
                className="chat-pane__agent-select"
                title={active ? agentName + ' · 已绑定此会话' : agentName}
                value={agentId}
                disabled={busy || creatingSession || Boolean(active)}
                onChange={(event) => { if (!active && !busy && !creatingSession) onChangeAgent(event.currentTarget.value); }}
              >
                {agents.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
              {headerModelLabel && <span className="chat-pane__model-badge">{headerModelLabel}</span>}
            </div>
            <WorktreeControls
              agentId={agentId}
              sessionId={active}
              cwd={activeWorktreeCwd}
              canCreateSession={Boolean(info?.canCreate)}
              open={wtOpen}
              refreshKey={wtRefreshKey}
              onToggle={() => setWtOpen((value) => !value)}
              onClose={() => setWtOpen(false)}
              onCreatedIsolatedWorktree={(created) => {
                onCreatedIsolatedWorktree(pane.paneId, created.path);
              }}
            />
            {(info || accounts.scope) && <ChatAccountBadge
              key={JSON.stringify([scopeKey, active, accounts.scope])}
              accounts={accounts}
              agentId={agentId}
              managedLogin={managedLogin}
              selectedProfileId={selectedAccountProfileId}
              onSelectProfile={handleSelectAccountProfile}
              disabled={busy}
            />}
          </div>
          <div className="chat-pane__head-actions">
            {splitMode !== '1' && isFocused && (
              <span className="chat-pane__focus-badge" data-testid="chat-pane-focus-badge">
                <span className="chat-pane__focus-dot" aria-hidden="true" />
                当前焦点
              </span>
            )}
            {busy && thinkingStartedAt !== null && (
              <ThinkingElapsed
                startedAt={thinkingStartedAt}
                prefix="思考中 "
                className="chat-pane__live-status"
                role="status"
              />
            )}
            {splitMode !== '1' && onZoomPane && (
              <button
                type="button"
                className="chat-pane__icon-btn"
                title="放大此窗格为单屏"
                aria-label="放大此窗格"
                onClick={(event) => {
                  event.stopPropagation();
                  onZoomPane();
                }}
              >
                放大
              </button>
            )}
            {splitMode !== '1' && onClosePane && (
              <button
                type="button"
                className="chat-pane__icon-btn"
                title="关闭此窗格"
                aria-label="关闭窗格"
                onClick={(event) => {
                  event.stopPropagation();
                  onClosePane();
                }}
              >
                ×
              </button>
            )}
          </div>
        </div>
      </header>

      {isFocused && (sharedDesktopBaseline || sharedDesktopLaunchError) && info?.canOpenDesktopTask && (
        <section className="chat-page__desktop-handoff" aria-label="WorkBuddy 桌面任务">
          <div className="chat-page__desktop-handoff-head">
            <strong>新建双向会话</strong>
            <button type="button" className="chat-page__new" onClick={onCloseDesktopHandoff}>
              关闭
            </button>
          </div>
          {sharedDesktopLaunchError && (
            <p className="chat-native-error" role="alert">
              {sharedDesktopLaunchError}
            </p>
          )}
          {!sharedDesktopLaunchError &&
            (newDesktopTasks.length ? (
              <div className="chat-page__desktop-task-list" aria-live="polite">
                {newDesktopTasks.map((session) => (
                  <button
                    key={session.id}
                    type="button"
                    className="chat-page__new"
                    disabled={busy || creatingSession || updatingModel}
                    onClick={() => {
                      onCloseDesktopHandoff?.();
                      onSelectSession(session.id);
                    }}
                  >
                    打开 {session.title}
                  </button>
                ))}
              </div>
            ) : (
              <p role="status">
                {sharedDesktopReady
                  ? '请在 WorkBuddy 输入并发送首条消息。'
                  : '请在 WorkBuddy 点击「新建任务」，输入并发送首条消息。'}{' '}
                发送后，回到这里打开该会话。
              </p>
            ))}
        </section>
      )}

      <div className="chat-page__messages">
        {listError && (
          <p className="chat-native-error" role="alert">
            {listError}
          </p>
        )}
        {historyWarning && !sessionError && (
          <p className="px-4 py-2 text-xs text-amber-700 dark:text-amber-400" role="status">{historyWarning}</p>
        )}
        {sessionError && (
          <p className="chat-native-error" role="alert">
            {missingEmptyThread ? <>
              Codex 找不到此会话的历史。可以将当前输入和附件带到新草稿，原记录会保留。
              <button type="button" className="chat-page__new" onClick={recoverDraft}>转到新草稿</button>
            </> : sessionError}
          </p>
        )}
        {active && cache.get(active)?.indexing && messages.length > 0 && (
          <p className="text-xs text-muted-foreground" role="status">正在整理更早的会话记录…</p>
        )}
        {messages.length > 0 ? (
          messageList
        ) : (
          <>
            {olderAction}
            <div className="chat-page__empty" role="status">
              <strong>
                {creatingSession
                  ? '正在准备新会话…'
                  : opening
                    ? '正在读取会话记录…'
                    : active
                      ? sessionError
                        ? '暂时无法读取会话记录'
                        : historyWarning
                          ? '未找到可显示的完整消息'
                          : cache.get(active)?.indexing ? '正在整理会话记录…' : '这个会话还没有已保存的文本消息'
                      : hasDraftSession
                        ? '输入消息开始对话'
                        : '选择一个会话'}
              </strong>
            </div>
          </>
        )}
      </div>

      {(busy || externalThinking) && (
        <div className="chat-page__thinking" role="status">
          正在思考中
          <span aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          {thinkingStartedAt !== null && (
            <ThinkingElapsed
              startedAt={thinkingStartedAt}
              minMs={1000}
              className="chat-page__thinking-elapsed"
            />
          )}
        </div>
      )}

      {question && active && <RemoteQuestionCard key={question.id} question={question} submit={async answer => {
        await api.post(`${base}/sessions/${encodeURIComponent(active)}/answer`, answer,
          { headers: agentTeamHeaders(teamId), retries: 0 });
        refreshAfterStop(n => n + 1);
      }} />}

      {interruptedNotice && !busy && (
        <div className="chat-page__interrupted" role="status">
          <span>{interruptedNotice}</span>
          <button type="button" className="chat-page__new" onClick={dismissInterruption}>取消</button>
          {canSend && (
            <button
              type="button"
              className="chat-page__new"
              onClick={() => void send(false, false, '继续')}
            >
              继续
            </button>
          )}
        </div>
      )}

      <footer className={`chat-page__composer${hasDraftSession && !active ? ' is-new' : ''}`}>
        {continuedId && continuedId === active && (
          <p className="chat-page__hint" role="status">已读取原会话的近期文字记录，在新会话中继续。原会话仍可查看。</p>
        )}
        {sendError && (
          <p className="chat-native-error" role="alert">
            {sendError}
          </p>
        )}
        {attachments.error && (
          <p className="chat-native-error" role="alert">
            {attachments.error}
          </p>
        )}
        {remoteNotice && <p className="chat-native-error" role="alert">{remoteNotice}</p>}
        {hasQueuedMessages && !remoteNotice && (
          <p className="chat-page__hint" role="status">
            {info?.mode === 'managed' && !canQueue
              ? '消息已保存在 Daxe，远端尚未领取。'
              : `有消息已排队，等待 ${desktopSync ? 'DSH' : agentName || '智能体'} 处理。`}
          </p>
        )}
        {otherClientBusy && canQueue && !conflict && !remoteNotice && (
          <p className="chat-page__hint" role="status">
            {desktopSync ? 'DSH' : agentName || '智能体'} 正在处理当前回合。排队消息沿用原会话的模型、档位和权限。
          </p>
        )}
        {((otherClientBusy && !canQueue && Boolean(info?.canFork)) || conflict) && (
          <div className="chat-page__options">
            {conflict === 'writer' && (
              <span className="chat-page__hint">要续接原会话，请完全退出 Codex 桌面客户端后重试。</span>
            )}
            {conflict === 'settings' && (
              <button
                type="button"
                className="chat-page__new"
                disabled={busy || (!draft.trim() && !attachments.files.length)}
                onClick={() => void send(false, true)}
              >
                沿用原会话设置发送
              </button>
            )}
            {info?.canFork && conflict !== 'settings' && (
              <button
                type="button"
                className="chat-page__new"
                disabled={busy || (!draft.trim() && !attachments.files.length)}
                onClick={() => void send(true)}
              >
                在分支会话中发送
              </button>
            )}
          </div>
        )}
        {attachments.files.length > 0 && (
          <ul className="chat-attachment-drafts" aria-label="待发送附件">
            {attachments.files.map((file, index) => (
              <DraftAttachmentItem
                key={`${file.name}-${file.size}-${index}`}
                file={file}
                onRemove={() => attachments.remove(index)}
              />
            ))}
          </ul>
        )}
        {slotQueue && slotQueue.length > 0 && (
          <div className="chat-page__local-queue" role="status">
            {slotQueue.map((item) => (
              <div key={item.id} className="chat-queue-item" data-queue-item-id={item.id}>
                <span className="chat-queue-item__badge">{item.steering ? '插话中' : item.failed ? '待重试' : item.priority ? '优先发送 · 等待当前回复结束' : '排队中'}</span>
                {item.failed && <button type="button" className="chat-queue-item__btn"
                  onClick={() => setLocalQueue(prev => prev.map(q => q.id === item.id ? { ...q, failed: false } : q))}>重试</button>}
                <span
                  className="chat-queue-item__text"
                  title={item.text || `附件（${item.files.length} 个）`}
                >
                  {item.text || `附件（${item.files.length} 个）`}
                  {item.text && item.files.length > 0 ? ` · ${item.files.length} 个附件` : ''}
                </span>
                <div className="chat-queue-item__actions" aria-label="排队消息操作">
                  <button
                    type="button"
                    className="chat-queue-item__btn"
                    disabled={item.steering}
                    title="编辑（放回输入框修改）"
                    aria-label="编辑排队消息"
                    onClick={() => {
                      if (item.files.length && !attachments.choose(item.files)) return;
                      const nextDraft = draft.trim()
                        ? item.text
                          ? `${draft}\n\n${item.text}`
                          : draft
                        : item.text;
                      setDraft(nextDraft);
                      writeChatDraft(draftKey, nextDraft);
                      setLocalQueue((prev) => prev.filter((q) => q.id !== item.id));
                      setTimeout(() => composerInputRef.current?.focus(), 0);
                    }}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M11.6 2.2a1.6 1.6 0 0 1 2.2 2.2L5.5 12.7 2.4 13.6l.9-3.1 8.3-8.3Z" />
                      <path d="M10.2 3.6 12.4 5.8" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="chat-queue-item__btn is-interject"
                    disabled={item.failed || slotQueue.some(q => q.steering)}
                    title={remoteSteer || (busy && currentTurnRecord?.steerId) || (!busy && serverSteerId) || (desktopSync && canSend && otherClientBusy && !busy)
                      ? '插话，当前回复不会中断' : '优先排队，当前回复结束后发送'}
                    aria-label={remoteSteer || (busy && currentTurnRecord?.steerId) || (!busy && serverSteerId) || (desktopSync && canSend && otherClientBusy && !busy)
                      ? '插话，当前回复不会中断' : '优先排队，当前回复结束后发送'}
                    onClick={() => void interject(item)}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M9.1 1.8 3.6 9h4.1l-.8 5.2L12.4 7H8.3l.8-5.2Z" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="chat-queue-item__btn is-danger"
                    disabled={item.steering}
                    title="取消排队"
                    aria-label="取消排队"
                    onClick={() => setLocalQueue((prev) => prev.filter((q) => q.id !== item.id))}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                      <path d="M4 4l8 8M12 4l-8 8" />
                    </svg>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        {accountBlocked && (
          <div role="status" className="chat-account-notice" aria-busy={accounts.loading}>
            <span>{accounts.loading ? '正在检查账号登录状态…' : accounts.failed ? '暂时无法读取账号状态，请重试。'
              : accounts.scope === 'remote' ? '请先在远程电脑上登录此智能体，并确保远程桥接在线。'
              : '请先在账号池中添加并登录此智能体的账号。'}</span>
            {!accounts.loading && accounts.scope === 'local' && (
              <a className="chat-account-notice__login" href={'#/account-usage?agentId=' + encodeURIComponent(agentId)}>去添加或登录账号</a>
            )}
            {!accounts.loading && <button type="button" className="btn" disabled={accounts.refreshing}
              onClick={() => void accounts.refresh(true)}>刷新账号状态</button>}
          </div>
        )}
        <div className="chat-page__composer-box">
          <textarea
            ref={composerInputRef}
            className="chat-page__input"
            rows={splitMode === '4' ? 2 : 4}
            placeholder={
              pane.worktreeCwd
                ? `向 ${agentName}（隔离 Worktree）发送消息…`
                : currentSession
                  ? `向 ${agentName} 发送消息…`
                  : '输入消息…'
            }
            aria-label="输入消息"
            value={draft}
            maxLength={40_000}
            onChange={(event) => {
              const value = event.target.value;
              setDraft(value);
              writeChatDraft(draftKey, value);
            }}
            onPaste={(event) => {
              const files = transferredChatFiles(event.clipboardData);
              if (!files.length) return;
              event.preventDefault();
              acceptFilesRef.current(files);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <div className="chat-page__composer-toolbar">
            {desktopSync && <span className="chat-page__hint">沿用 DSH 桌面端的模型和权限</span>}
            {!desktopSync && info?.canSend && (active || hasDraftSession || info?.canCreate) && (
              <div className="chat-page__model-settings">
                <label>
                  <span>模型</span>
                  <select
                    aria-label="模型"
                    title={
                      effectiveModel
                        ? effectiveModel.group
                          ? `${effectiveModel.group} · ${effectiveModel.label}`
                          : effectiveModel.label
                        : undefined
                    }
                    value={pendingModel ?? modelOverride ?? selectedModel?.id ?? ''}
                    disabled={creatingSession || updatingModel || (models.length === 0 && !unavailableModel)}
                    onChange={(event) => void chooseModel(event.currentTarget.value)}
                  >
                    <option value="">
                      {managesModel
                        ? '沿用 WorkBuddy 默认模型'
                        : !settingsScope
                          ? '沿用智能体配置'
                          : inheritedModel
                            ? `${formatModelLabel(inheritedModel, models.find(({ id }) => id === inheritedModel)?.label)}（默认）`
                            : '沿用当前设置'}
                    </option>
                    {unavailableModel && !models.some(({ id }) => id === modelOverride) && (
                      <option value={modelOverride!} disabled>
                        {formatModelLabel(modelOverride)}（不可用）
                      </option>
                    )}
                    {(() => {
                      const hasGroups = models.some((model) => Boolean(model.group));
                      if (!hasGroups) {
                        return models.map(({ id, label }) => (
                          <option value={id} key={id}>
                            {label}
                          </option>
                        ));
                      }
                      const grouped = new Map<string, typeof models>();
                      const ungrouped: typeof models = [];
                      for (const model of models) {
                        if (model.group) {
                          const list = grouped.get(model.group) ?? [];
                          list.push(model);
                          grouped.set(model.group, list);
                        } else {
                          ungrouped.push(model);
                        }
                      }
                      return (
                        <>
                          {ungrouped.map(({ id, label }) => (
                            <option value={id} key={id}>
                              {label}
                            </option>
                          ))}
                          {[...grouped.entries()].map(([group, groupModels]) => (
                            <optgroup key={group} label={group}>
                              {groupModels.map(({ id, label }) => (
                                <option value={id} key={id}>
                                  {label}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </>
                      );
                    })()}
                  </select>
                </label>
                <label>
                  <span>档位</span>
                  <select
                    aria-label="推理档位"
                    value={selectedEffort?.id ?? ''}
                    disabled={creatingSession || updatingModel || availableEfforts.length === 0}
                    onChange={(event) => {
                      setEffortChoice(event.currentTarget.value);
                      setEffortModel(effectiveModel?.id ?? '');
                      writeChatDraft(draftKey + '.effort', event.currentTarget.value);
                      writeChatDraft(draftKey + '.effortModel', effectiveModel?.id ?? '');
                    }}
                  >
                    <option value="">{defaultEffort?.label ?? '沿用配置'}</option>
                    {availableEfforts.map(({ id, label, description }) => (
                      <option value={id} key={id} title={description}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                {permissionModes.length > 0 && (
                  <label title="控制本轮的文件访问权限">
                    <span>权限</span>
                    <select
                      aria-label="权限"
                      value={permission ?? ''}
                      disabled={creatingSession || otherClientBusy}
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        setPermissionChoice(value);
                        writeChatDraft(draftKey + '.permission', value);
                      }}
                    >
                      <option value="">默认权限</option>
                      {permissionModes.map((mode) => (
                        <option key={mode} value={mode}>
                          {permissionLabels[mode]}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            )}
            <div className="chat-page__composer-actions">
              {attachments.picker}
              <button
                type="button"
                className="chat-page__add-file"
                disabled={!info?.canSend || (!active && !hasDraftSession && !info?.canCreate) || creatingSession}
                onClick={attachments.open}
              >
                添加附件
              </button>
              {!busy && remoteTurn?.slot === slot && (
                <button type="button" className="chat-page__send is-stop" onClick={() => void stopRemote()}
                  disabled={!!stopRequest || remoteTurn.stopping}
                  title="仅停止当前远程消息，保留后续排队消息">
                  {stopRequest || remoteTurn.stopping ? '等待远端停止…' : remoteTurn.pending ? '取消排队' : '停止'}
                </button>
              )}
              {busy ? (
                <>
                  {(draft.trim() || attachments.files.length > 0) && canQueueLocally && (
                    <button
                      className="chat-page__send"
                      type="button"
                      onClick={() => void send()}
                    >
                      排队发送
                    </button>
                  )}
                  <button
                    className="chat-page__send is-stop"
                    type="button"
                    onClick={() => activeTurnsMap.get(slotRef.current)?.controller.abort()}
                  >
                    停止
                  </button>
                </>
              ) : (
                <button
                  className="chat-page__send"
                  type="button"
                  onClick={() => void send()}
                  disabled={(!canSend && !canQueueLocally) || (!draft.trim() && !attachments.files.length)}
                >
                  {conflict === 'writer' || conflict === 'dsh-writer'
                    ? '重试原会话'
                    : canQueueLocally
                      ? '排队发送'
                      : '发送'}
                </button>
              )}
              {(draft.trim() || attachments.files.length > 0) &&
                (remoteSteer || (busy && currentTurnRecord?.steerId) || (!busy && serverSteerId) || (desktopSync && otherClientBusy && !serverActive)) && (
                  <button type="button" className="chat-page__send"
                    onClick={() => void send(false, true, undefined, undefined, undefined, true)}>
                    插话发送
                  </button>
              )}
            </div>
          </div>
          {!desktopSync && (updatingModel || (settingsError && conflict !== 'dsh-writer') || unavailableModel) && (
            <p className="chat-page__hint" role="status">
              {updatingModel
                ? '正在切换模型，可以继续输入草稿…'
                : settingsError || '所选模型当前不可用，请重新选择。'}
            </p>
          )}
        </div>
        {canWriteMemory && (
          <div className="chat-page__hint chat-page__options" style={{ justifyContent: 'flex-end' }}>
            <label>
              <input
                type="checkbox"
                checked={memoryWrite}
                disabled={!canSend || busy}
                onChange={(event) => setMemoryWrite(event.target.checked)}
              />{' '}
              允许本轮写入团队共享记忆
            </label>
          </div>
        )}
      </footer>
    </section>
  );
}
