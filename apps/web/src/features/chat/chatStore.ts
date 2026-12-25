/**
 * 对话坞状态：会话/消息 + 流式生命周期，纯函数便于单测与持久化恢复。
 *
 * 消息状态：`streaming`（生成中）→ `done` / `canceled` / `error`。
 * 刷新恢复依赖 [ChatStorage]（localStorage 实现即可）。
 */

export type MessageRole = 'user' | 'assistant' | 'tool';

export interface ToolPayload {
  callId: string;
  name: string;
  arguments?: unknown;
  result?: unknown;
  ok?: boolean;
  error?: string;
}

export interface ChatTraceStep {
  id?: string;
  kind: 'thinking' | 'tool';
  label: string;
  detail?: string;
  toolName?: string;
  status?: 'running' | 'done' | 'error';
}

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: string;
  status: 'streaming' | 'done' | 'canceled' | 'error';
  createdAt: string;
  tool?: ToolPayload;
  error?: string;
  attachments?: ChatAttachment[];
  missingImages?: number;
  trace?: ChatTraceStep[];
}

export interface ChatAttachment {
  name: string;
  type: string;
  url: string;
  localPath?: string;
  output?: boolean;
  outputPath?: string;
  size?: number;
}

export interface ChatSession {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
}

export interface ChatState {
  sessions: ChatSession[];
  activeId: string | null;
}

export interface ChatStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const CHAT_STORAGE_KEY = 'daex.chat.dock.v1';

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

export function emptyChatState(): ChatState {
  return { sessions: [], activeId: null };
}

export function newSession(state: ChatState, title = '新会话', now = new Date().toISOString()): ChatState {
  const session: ChatSession = {
    id: nextId('s'),
    title,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  return { sessions: [session, ...state.sessions], activeId: session.id };
}

export function renameSession(state: ChatState, id: string, title: string): ChatState {
  const trimmed = title.trim();
  if (!trimmed) return state;
  return {
    ...state,
    sessions: state.sessions.map((session) =>
      session.id === id ? { ...session, title: trimmed, updatedAt: new Date().toISOString() } : session,
    ),
  };
}

export function deleteSession(state: ChatState, id: string): ChatState {
  const sessions = state.sessions.filter((session) => session.id !== id);
  const activeId = state.activeId === id ? (sessions[0]?.id ?? null) : state.activeId;
  return { sessions, activeId };
}

export function selectSession(state: ChatState, id: string): ChatState {
  return state.sessions.some((session) => session.id === id) ? { ...state, activeId: id } : state;
}

/** 会话搜索：标题 + 消息内容，大小写不敏感。 */
export function searchSessions(state: ChatState, query: string): ChatSession[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return state.sessions;
  return state.sessions.filter(
    (session) =>
      session.title.toLowerCase().includes(needle) ||
      session.messages.some((message) => message.content.toLowerCase().includes(needle)),
  );
}

function updateSession(
  state: ChatState,
  sessionId: string | null,
  updater: (session: ChatSession) => ChatSession,
): ChatState {
  if (!sessionId) return state;
  let changed = false;
  const sessions = state.sessions.map((session) => {
    if (session.id !== sessionId) return session;
    const updated = updater(session);
    if (updated !== session) changed = true;
    return updated;
  });
  return changed ? { ...state, sessions } : state;
}

export function appendUserMessageInSession(
  state: ChatState,
  sessionId: string | null,
  content: string,
  attachments?: ChatAttachment[],
): ChatState {
  return updateSession(state, sessionId, (session) => ({
    ...session,
    updatedAt: new Date().toISOString(),
    messages: [
      ...session.messages,
      {
        id: nextId('m'),
        role: 'user',
        content,
        status: 'done',
        createdAt: new Date().toISOString(),
        ...(attachments?.length ? { attachments } : {}),
      },
    ],
  }));
}

export function appendUserMessage(
  state: ChatState,
  content: string,
  attachments?: ChatAttachment[],
): ChatState {
  return appendUserMessageInSession(state, state.activeId, content, attachments);
}

/** 一轮提问：追加用户消息 + 打开 assistant 流式消息，返回新状态、助手消息 id 与用户消息 id。 */
export function beginExchangeInSession(
  state: ChatState,
  sessionId: string | null,
  prompt: string,
): { state: ChatState; messageId: string; userMessageId: string } {
  const withUser = appendUserMessageInSession(state, sessionId, prompt);
  const target = withUser.sessions.find((s) => s.id === sessionId);
  const userMessageId = target?.messages.at(-1)?.id ?? '';
  const started = startAssistantMessageInSession(withUser, sessionId);
  return { ...started, userMessageId };
}

export function beginExchange(
  state: ChatState,
  prompt: string,
): { state: ChatState; messageId: string; userMessageId: string } {
  return beginExchangeInSession(state, state.activeId, prompt);
}

/** 开始一条 assistant 流式消息，返回新状态与该消息 id（先自动收口历史残留 streaming 消息，杜绝同一会话出现多个「正在思考中」）。 */
export function startAssistantMessageInSession(
  state: ChatState,
  sessionId: string | null,
): { state: ChatState; messageId: string } {
  const messageId = nextId('m');
  const next = updateSession(state, sessionId, (session) => ({
    ...session,
    updatedAt: new Date().toISOString(),
    messages: [
      ...session.messages.map((message) =>
        message.status === 'streaming'
          ? {
              ...message,
              status: 'canceled' as const,
              ...(message.content ? {} : { error: message.error || '上次回复已中断' }),
            }
          : message,
      ),
      {
        id: messageId,
        role: 'assistant',
        content: '',
        status: 'streaming',
        createdAt: new Date().toISOString(),
      },
    ],
  }));
  return { state: next, messageId };
}

export function startAssistantMessage(state: ChatState): { state: ChatState; messageId: string } {
  return startAssistantMessageInSession(state, state.activeId);
}

function patchMessageInSession(
  state: ChatState,
  sessionId: string | null,
  messageId: string,
  patch: (message: ChatMessage) => ChatMessage,
): ChatState {
  return updateSession(state, sessionId, (session) => ({
    ...session,
    updatedAt: new Date().toISOString(),
    messages: session.messages.map((message) => (message.id === messageId ? patch(message) : message)),
  }));
}

export function appendDeltaInSession(
  state: ChatState,
  sessionId: string | null,
  messageId: string,
  delta: string,
): ChatState {
  return patchMessageInSession(state, sessionId, messageId, (message) => ({
    ...message,
    content: message.content + delta,
  }));
}

export function appendDelta(state: ChatState, messageId: string, delta: string): ChatState {
  return appendDeltaInSession(state, state.activeId, messageId, delta);
}

/** 增量写入或更新助手消息的思考/工具执行轨迹步骤（供 Studio 与原生会话流复用）。 */
export function applyTraceInSession(
  state: ChatState,
  sessionId: string | null,
  messageId: string,
  step: ChatTraceStep,
  append = false,
): ChatState {
  return patchMessageInSession(state, sessionId, messageId, (message) => {
    const prev = message.trace ?? [];
    const idx = step.id ? prev.findIndex((item) => item.id === step.id) : -1;
    let nextTrace: ChatTraceStep[];
    if (idx >= 0) {
      const existing = prev[idx]!;
      const merged: ChatTraceStep = {
        ...existing,
        ...step,
        detail:
          append && existing.detail && step.detail
            ? existing.detail + step.detail
            : (step.detail ?? existing.detail),
      };
      nextTrace = prev.map((item, i) => (i === idx ? merged : item));
    } else {
      nextTrace = [...prev, step];
    }
    return { ...message, trace: nextTrace };
  });
}

export function setMessageAttachmentsInSession(
  state: ChatState,
  sessionId: string | null,
  messageId: string,
  items: ChatAttachment[],
): ChatState {
  if (!messageId || !items.length) return state;
  return patchMessageInSession(state, sessionId, messageId, (message) => ({
    ...message,
    attachments: [...items],
  }));
}

export function appendMessageAttachmentsInSession(
  state: ChatState,
  sessionId: string | null,
  messageId: string,
  items: ChatAttachment[],
): ChatState {
  if (!messageId || !items.length) return state;
  return patchMessageInSession(state, sessionId, messageId, (message) => {
    const merged = [
      ...new Map([...(message.attachments ?? []), ...items].map((item) => [item.url, item])).values(),
    ];
    return { ...message, attachments: merged };
  });
}

export function applyTrace(
  state: ChatState,
  messageId: string,
  step: ChatTraceStep,
  append = false,
): ChatState {
  return applyTraceInSession(state, state.activeId, messageId, step, append);
}

export function finishMessageInSession(
  state: ChatState,
  sessionId: string | null,
  messageId: string,
  status: 'done' | 'canceled' | 'error',
  error?: string,
): ChatState {
  return patchMessageInSession(state, sessionId, messageId, (message) => ({
    ...message,
    status,
    ...(error ? { error } : {}),
  }));
}

export function finishMessage(
  state: ChatState,
  messageId: string,
  status: 'done' | 'canceled' | 'error',
  error?: string,
): ChatState {
  return finishMessageInSession(state, state.activeId, messageId, status, error);
}

/** 停止生成：把 streaming 消息标记 canceled（保留已生成内容）。 */
export function stopStreamingInSession(state: ChatState, sessionId: string | null): ChatState {
  return updateSession(state, sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.status === 'streaming' ? { ...message, status: 'canceled' } : message,
    ),
  }));
}

export function stopStreaming(state: ChatState): ChatState {
  return stopStreamingInSession(state, state.activeId);
}

/** 重试：把指定消息标记为 streaming 并清空错误，调用方随后重新发起请求。 */
export function retryMessageInSession(
  state: ChatState,
  sessionId: string | null,
  messageId: string,
): ChatState {
  return patchMessageInSession(state, sessionId, messageId, (message) => ({
    ...message,
    status: 'streaming',
    content: '',
    trace: undefined,
    error: undefined,
  }));
}

export function retryMessage(state: ChatState, messageId: string): ChatState {
  return retryMessageInSession(state, state.activeId, messageId);
}

/** 追加工具卡片消息。 */
export function appendToolMessageInSession(
  state: ChatState,
  sessionId: string | null,
  tool: ToolPayload,
): ChatState {
  return updateSession(state, sessionId, (session) => ({
    ...session,
    updatedAt: new Date().toISOString(),
    messages: [
      ...session.messages,
      {
        id: nextId('m'),
        role: 'tool',
        content: '',
        status: tool.ok === false ? 'error' : 'done',
        createdAt: new Date().toISOString(),
        tool,
      },
    ],
  }));
}

export function appendToolMessage(state: ChatState, tool: ToolPayload): ChatState {
  return appendToolMessageInSession(state, state.activeId, tool);
}

/**
 * 将服务端已返回（或仍在生成中）的最新助手消息同步回本地对话坞会话：
 * 解决用户切走页面后再切回工作台时，因本地未收到最终 SSE 帧而残留「正在思考中」的问题。
 */
export function syncAssistantMessageInSession(
  state: ChatState,
  sessionId: string | null,
  content: string,
  stillRunning: boolean,
  extra?: { attachments?: ChatAttachment[]; trace?: ChatTraceStep[] },
): ChatState {
  const clean = content.trim();
  const extraAttachments = extra?.attachments?.length ? extra.attachments : undefined;
  const extraTrace = extra?.trace?.length ? extra.trace : undefined;
  if (!sessionId || (!clean && !stillRunning && !extraAttachments)) return state;
  return updateSession(state, sessionId, (session) => {
    const messages = [...session.messages];
    const last = messages.at(-1);
    const nextStatus: ChatMessage['status'] = stillRunning ? 'streaming' : 'done';
    if (last && last.role === 'assistant') {
      const nextAttachments = extraAttachments
        ? [...new Map([...(last.attachments ?? []), ...extraAttachments].map((i) => [i.url, i])).values()]
        : last.attachments;
      const nextTrace = extraTrace ?? last.trace;
      const sameAttachments =
        (nextAttachments?.length ?? 0) === (last.attachments?.length ?? 0) &&
        (!nextAttachments || nextAttachments.every((item, idx) => item.url === last.attachments?.[idx]?.url));
      const sameTrace = (nextTrace?.length ?? 0) === (last.trace?.length ?? 0);
      if (
        last.status === nextStatus &&
        last.content === clean &&
        sameAttachments &&
        sameTrace &&
        (!last.error || stillRunning)
      ) {
        return session;
      }
      messages[messages.length - 1] = {
        ...last,
        content: clean || last.content,
        status: nextStatus,
        error: undefined,
        ...(nextAttachments?.length ? { attachments: nextAttachments } : {}),
        ...(nextTrace?.length ? { trace: nextTrace } : {}),
      };
      return { ...session, updatedAt: new Date().toISOString(), messages };
    }
    if (!clean && !extraAttachments) return session;
    messages.push({
      id: nextId('m'),
      role: 'assistant',
      content: clean,
      status: nextStatus,
      createdAt: new Date().toISOString(),
      ...(extraAttachments ? { attachments: extraAttachments } : {}),
      ...(extraTrace ? { trace: extraTrace } : {}),
    });
    return { ...session, updatedAt: new Date().toISOString(), messages };
  });
}

export function activeSession(state: ChatState): ChatSession | null {
  return state.sessions.find((session) => session.id === state.activeId) ?? null;
}

/** 刷新恢复：坏数据直接丢弃，并自动收口上次未完成/重启遗留的 streaming 消息。 */
export function loadChatState(storage: ChatStorage): ChatState {
  try {
    const raw = storage.getItem(CHAT_STORAGE_KEY);
    if (!raw) return emptyChatState();
    const parsed = JSON.parse(raw) as Partial<ChatState>;
    if (!Array.isArray(parsed.sessions)) return emptyChatState();
    const sessions = parsed.sessions
      .filter(
        (session): session is ChatSession =>
          typeof session?.id === 'string' &&
          typeof session?.title === 'string' &&
          Array.isArray(session?.messages),
      )
      .map((session) => ({
        ...session,
        messages: session.messages.map((message) =>
          message.status === 'streaming'
            ? {
                ...message,
                status: 'canceled' as const,
                ...(message.content ? {} : { error: message.error || '上次回复已中断' }),
              }
            : message,
        ),
      }));
    const activeId =
      typeof parsed.activeId === 'string' && sessions.some((s) => s.id === parsed.activeId)
        ? parsed.activeId
        : (sessions[0]?.id ?? null);
    return { sessions, activeId };
  } catch {
    return emptyChatState();
  }
}

export function saveChatState(storage: ChatStorage, state: ChatState): void {
  storage.setItem(CHAT_STORAGE_KEY, JSON.stringify(state));
}

/* ================= 多窗格分屏布局状态与持久化（TAN-11198） ================= */

export type SplitLayoutMode = '1' | '2' | '4';

export interface ChatPaneState {
  paneId: string;
  agentId: string;
  sessionId: string | null;
  hasDraft?: boolean;
  worktreeCwd?: string | null;
}

export interface SplitLayoutState {
  mode: SplitLayoutMode;
  focusedIndex: number;
  /** 双分屏或四宫格主列占比（20–80%，默认 50）。 */
  colRatio: number;
  /** 四宫格首行占比（20–80%，默认 50）。 */
  rowRatio: number;
  panes: ChatPaneState[];
}

export const SPLIT_LAYOUT_STORAGE_KEY = 'daex.chat.split.v1';

export function visiblePaneCount(mode: SplitLayoutMode): number {
  return mode === '1' ? 1 : mode === '2' ? 2 : 4;
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 50;
  return Math.min(80, Math.max(20, Math.round(ratio * 10) / 10));
}

export function createEmptyPane(agentId = '', index = 0): ChatPaneState {
  return {
    paneId: `pane-${index}-${nextId('p')}`,
    agentId,
    sessionId: null,
    hasDraft: false,
    worktreeCwd: null,
  };
}

export function defaultSplitLayout(defaultAgentId = ''): SplitLayoutState {
  return {
    mode: '1',
    focusedIndex: 0,
    colRatio: 50,
    rowRatio: 50,
    panes: [createEmptyPane(defaultAgentId, 0)],
  };
}

function ensurePaneSlots(panes: readonly ChatPaneState[], count: number, fallbackAgentId: string): ChatPaneState[] {
  const next = panes.map((pane) => ({ ...pane }));
  while (next.length < count) {
    next.push(createEmptyPane(fallbackAgentId || next[0]?.agentId || '', next.length));
  }
  return next;
}

export function setSplitMode(
  layout: SplitLayoutState,
  mode: SplitLayoutMode,
  fallbackAgentId = '',
): SplitLayoutState {
  const count = visiblePaneCount(mode);
  const panes = ensurePaneSlots(layout.panes, count, fallbackAgentId);
  const focusedIndex = Math.max(0, Math.min(count - 1, layout.focusedIndex));
  return { ...layout, mode, focusedIndex, panes };
}

export function focusSplitPane(layout: SplitLayoutState, index: number): SplitLayoutState {
  const count = visiblePaneCount(layout.mode);
  if (index < 0 || index >= count) return layout;
  if (layout.focusedIndex === index) return layout;
  return { ...layout, focusedIndex: index };
}

export function replaceSplitPane(
  layout: SplitLayoutState,
  index: number,
  patch: Partial<Omit<ChatPaneState, 'paneId'>>,
): SplitLayoutState {
  if (index < 0) return layout;
  const fallbackAgent = patch.agentId ?? layout.panes[0]?.agentId ?? '';
  const panes = ensurePaneSlots(layout.panes, Math.max(layout.panes.length, index + 1), fallbackAgent);
  panes[index] = { ...panes[index]!, ...patch };
  return { ...layout, panes };
}

export function openInSplitPane(
  layout: SplitLayoutState,
  target: {
    agentId: string;
    sessionId: string | null;
    hasDraft?: boolean;
    worktreeCwd?: string | null;
  },
  targetIndex?: number,
): SplitLayoutState {
  const nextMode: SplitLayoutMode = targetIndex === undefined && layout.mode === '1' ? '2' : layout.mode;
  const count = visiblePaneCount(nextMode);
  const panes = ensurePaneSlots(layout.panes, count, target.agentId);

  let dest: number;
  if (targetIndex !== undefined) {
    dest = Math.max(0, Math.min(count - 1, targetIndex));
  } else if (target.sessionId !== null) {
    const existing = panes
      .slice(0, count)
      .findIndex((pane) => pane.agentId === target.agentId && pane.sessionId === target.sessionId);
    if (existing >= 0) {
      return { ...layout, mode: nextMode, focusedIndex: existing, panes };
    }
    if (layout.mode === '1') {
      dest = 1;
    } else {
      const empty = panes.slice(0, count).findIndex((pane) => !pane.sessionId && !pane.hasDraft);
      dest = empty >= 0 ? empty : (layout.focusedIndex + 1) % count;
    }
  } else {
    const empty = panes.slice(0, count).findIndex((pane) => !pane.sessionId && !pane.hasDraft);
    dest = empty >= 0 ? empty : layout.mode === '1' ? 1 : (layout.focusedIndex + 1) % count;
  }

  panes[dest] = {
    ...panes[dest]!,
    agentId: target.agentId,
    sessionId: target.sessionId,
    hasDraft: Boolean(target.hasDraft),
    worktreeCwd: target.worktreeCwd ?? null,
  };
  return { ...layout, mode: nextMode, focusedIndex: dest, panes };
}

export function closeSplitPane(layout: SplitLayoutState, index: number): SplitLayoutState {
  const count = visiblePaneCount(layout.mode);
  if (index < 0 || index >= count) return layout;
  const panes = ensurePaneSlots(layout.panes, count, layout.panes[0]?.agentId ?? '');

  if (layout.mode === '1') {
    panes[0] = { ...panes[0]!, sessionId: null, hasDraft: false, worktreeCwd: null };
    return { ...layout, focusedIndex: 0, panes };
  }

  if (layout.mode === '2') {
    const survivor = panes[index === 0 ? 1 : 0]!;
    const rest = panes.slice(2);
    return {
      ...layout,
      mode: '1',
      focusedIndex: 0,
      panes: [survivor, ...rest],
    };
  }

  const visible = panes.slice(0, 4).filter((_, i) => i !== index);
  const trailing = panes.slice(4);
  const filled = ensurePaneSlots([...visible, ...trailing], 4, visible[0]?.agentId ?? '');
  const focusedIndex = Math.max(0, Math.min(3, layout.focusedIndex >= index ? layout.focusedIndex - 1 : layout.focusedIndex));
  return { ...layout, focusedIndex, panes: filled };
}

export function setSplitRatios(
  layout: SplitLayoutState,
  ratios: { colRatio?: number; rowRatio?: number },
): SplitLayoutState {
  return {
    ...layout,
    ...(ratios.colRatio !== undefined ? { colRatio: clampSplitRatio(ratios.colRatio) } : {}),
    ...(ratios.rowRatio !== undefined ? { rowRatio: clampSplitRatio(ratios.rowRatio) } : {}),
  };
}

export function loadSplitLayout(
  storage: ChatStorage,
  fallbackAgentId = '',
  key = SPLIT_LAYOUT_STORAGE_KEY,
): SplitLayoutState {
  try {
    const raw = storage.getItem(key);
    if (!raw) return defaultSplitLayout(fallbackAgentId);
    const parsed = JSON.parse(raw) as Partial<SplitLayoutState>;
    const mode: SplitLayoutMode = parsed.mode === '2' || parsed.mode === '4' ? parsed.mode : '1';
    const count = visiblePaneCount(mode);
    const rawPanes = Array.isArray(parsed.panes) ? parsed.panes : [];
    const panes: ChatPaneState[] = rawPanes
      .filter((pane): pane is ChatPaneState => Boolean(pane && typeof pane.paneId === 'string'))
      .map((pane) => ({
        paneId: pane.paneId,
        agentId: typeof pane.agentId === 'string' && pane.agentId ? pane.agentId : fallbackAgentId,
        sessionId: typeof pane.sessionId === 'string' && pane.sessionId ? pane.sessionId : null,
        hasDraft: Boolean(pane.hasDraft),
        worktreeCwd: typeof pane.worktreeCwd === 'string' && pane.worktreeCwd ? pane.worktreeCwd : null,
      }));
    const padded = ensurePaneSlots(panes, count, fallbackAgentId);
    const focusedRaw = typeof parsed.focusedIndex === 'number' ? parsed.focusedIndex : 0;
    const focusedIndex = Math.max(0, Math.min(count - 1, Math.floor(focusedRaw)));
    return {
      mode,
      focusedIndex,
      colRatio: clampSplitRatio(typeof parsed.colRatio === 'number' ? parsed.colRatio : 50),
      rowRatio: clampSplitRatio(typeof parsed.rowRatio === 'number' ? parsed.rowRatio : 50),
      panes: padded,
    };
  } catch {
    return defaultSplitLayout(fallbackAgentId);
  }
}

export function saveSplitLayout(
  storage: ChatStorage,
  layout: SplitLayoutState,
  key = SPLIT_LAYOUT_STORAGE_KEY,
): void {
  try {
    storage.setItem(key, JSON.stringify(layout));
  } catch {
    // 本地存储不可用或配额不足时静默忽略
  }
}
