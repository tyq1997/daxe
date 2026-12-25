import type { ChatAttachment, ChatMessage, ChatTraceStep } from './chatStore.ts';

export function formatSessionAge(timestamp: string, now: number): string {
  const elapsed = (now - Date.parse(timestamp)) / 1000;
  if (!Number.isFinite(elapsed)) return '';
  if (elapsed < 60) return '刚刚';
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)} 分钟前`;
  if (elapsed < 86400) return `${Math.floor(elapsed / 3600)} 小时前`;
  if (elapsed < 30 * 86400) return `${Math.floor(elapsed / 86400)} 天前`;
  if (elapsed < 365 * 86400) return `${Math.floor(elapsed / (30 * 86400))} 个月前`;
  return `${Math.floor(elapsed / (365 * 86400))} 年前`;
}

export function readChatDraft(key: string): string {
  try { return sessionStorage.getItem(key) ?? ''; } catch { return ''; }
}

export function writeChatDraft(key: string, value: string): void {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch { /* 当前运行环境未提供本地会话存储。 */ }
}

export function readLocalPref(key: string): string {
  try { return localStorage.getItem(key) ?? ''; } catch { return ''; }
}

export function writeLocalPref(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch { /* 当前运行环境未提供持久化存储。 */ }
}

/**
 * Daxe 会把派单指引/项目交接资料追加到发出去的提示词末尾，DSH 会把它一起落盘。
 * 展示和「乐观消息 ↔ 已保存消息」对账时必须先剥掉，否则会重复一条用户消息和回复。
 */
export function visibleUserText(content: string): string {
  const stripped = content.replace(/\n*<project-memory\b[\s\S]*?<\/project-memory>\s*$/i, '');
  return stripped === content ? content : stripped.trim();
}

export interface NativeCachedHistory {
  historyGeneration?: string;
  historyWarning?: string;
  indexing?: boolean;
  messages: ChatMessage[];
  olderMessages: ChatMessage[];
  cursor: string | null;
  lastSavedId?: string;
  updatedAt: string;
  busy: boolean;
  serverActive?: boolean;
  interrupted?: boolean;
  queued: boolean;
  desktopSync?: boolean;
  stale: boolean;
}

// A provider may be rewriting its transcript or still persisting the last
// reply. Confirm a backwards move once, without pinning deleted history forever.
export function historyNeedsConfirmation(
  current: NativeCachedHistory | undefined,
  incoming: readonly Pick<ChatMessage, 'id' | 'content' | 'status'>[],
): boolean {
  if (!current || current.stale) return false;
  const previous = current.messages;
  const last = previous.at(-1);
  if (!last || last.status !== 'done') return false;
  const next = incoming.at(-1);
  if (!next) return true;
  if (last.id === next.id) return next.status === 'streaming' && last.content.length > next.content.length;
  return !incoming.some(row => row.id === last.id) && previous.some(row => row.id === next.id);
}

export interface UnconfirmedTurn {
  finishedAt?: string;
  afterId?: string;
  user: ChatMessage;
  answer: ChatMessage;
}

// Match repeated prompts one at a time. A later turn's reply must never
// acknowledge an earlier interrupted response.
export function reconcileTurns(saved: ChatMessage[], turns: UnconfirmedTurn[]) {
  const messages = [...saved];
  const remaining: UnconfirmedTurn[] = [];
  let from = 0;
  for (const turn of turns) {
    if (Date.now() - Date.parse(turn.finishedAt ?? turn.user.createdAt) > 10 * 60_000) continue;
    const anchor = turn.afterId ? messages.findIndex(m => m.id === turn.afterId) + 1 : 0;
    const index = messages.findIndex((m, i) => i >= Math.max(from, anchor) && m.role === 'user' &&
      visibleUserText(m.content).trim() === visibleUserText(turn.user.content).trim());
    if (index < 0) {
      remaining.push(turn);
      messages.push(turn.user);
      if (turn.answer.content || turn.answer.trace?.length || turn.answer.attachments?.length || turn.answer.error) messages.push(turn.answer);
      from = messages.length;
      continue;
    }
    from = index + 1;
    let end = from;
    while (end < messages.length && messages[end]!.role !== 'user') end++;
    const text = turn.answer.content.trim();
    const replies = messages.slice(from, end);
    // The server restored this failed turn, including its individual message
    // boundaries. Do not replay the combined streaming answer over those rows.
    if (turn.answer.status === 'error' && turn.answer.error &&
        replies.some(m => m.status === 'error' && m.error === turn.answer.error)) continue;
    const pendingOutputs = (turn.answer.attachments ?? []).filter(item =>
      !replies.some(reply => reply.attachments?.some(attachment => attachment.url === item.url)));
    if (pendingOutputs.length) {
      const last = replies.at(-1);
      remaining.push(turn);
      if (last) messages[end - 1] = { ...last, attachments: [...(last.attachments ?? []), ...pendingOutputs] };
      else messages.splice(end, 0, turn.answer);
      continue;
    }
    if (!text || replies.some(m => m.content.trim() === text) ||
        replies.map(m => m.content).join('').trim() === text) continue;
    if (replies.some(m => m.content && !text.startsWith(m.content)) && turn.answer.status === 'done') continue;
    const previousSaved = messages.slice(0, index).reverse().find(m => saved.includes(m));
    remaining.push({ ...turn, afterId: previousSaved?.id ?? turn.afterId });
    const partial = replies.findIndex(m => m.content && text.startsWith(m.content));
    if (partial < 0) messages.splice(end, 0, turn.answer);
    else messages[from + partial] = { ...turn.answer, id: replies[partial]!.id };
  }
  return { messages, remaining };
}

export interface NativeActiveTurnRecord {
  steerId?: string;
  submissions?: Map<string, { item: QueuedTurn; failed: boolean }>;
  additions?: ChatMessage[];
  controller: AbortController;
  user: ChatMessage;
  answer: ChatMessage;
  startedAt: number;
}

export interface QueuedTurn {
  steering?: boolean;
  priority?: boolean;
  triedSteer?: boolean;
  id: string;
  text: string;
  files: File[];
  failed?: boolean;
  memoryWrite: boolean;
  inheritSettings: boolean;
}

export interface NativeScopeBucket {
  queue: Map<string, QueuedTurn[]>;
  unconfirmed: Map<string, UnconfirmedTurn[]>;
  histories: Map<string, NativeCachedHistory>;
  attachmentDrafts: Map<string, File[]>;
  runningTurns: Map<string, NativeActiveTurnRecord>;
  interruptedTurns: Map<string, string>;
  unreadSessions: Set<string>;
}

export function nativeTurnSlot(sessionId: string | null, paneId?: string): string {
  if (sessionId) return sessionId;
  return paneId ? `__new__:${paneId}` : '__new__';
}

export function formatThinkingElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}分${String(rest).padStart(2, '0')}秒`;
}

/**
 * 原生多窗格流式状态仓库：
 * - 按 `(scopeKey, slot)` 隔离并发 SSE 增量、计时器起点、中断说明与未读标记；
 * - 支持窗格级精准订阅，避免多窗格并发流式输出时互相触发重渲染或状态覆盖。
 */
export class NativeStateRegistry {
  private buckets = new Map<string, NativeScopeBucket>();
  private touchedSessionTimestamps = new Map<string, string>();
  private generation = 0;
  private globalVersion = 0;
  private slotVersions = new Map<string, number>();
  private scopeListeners = new Set<() => void>();
  private globalListeners = new Set<() => void>();
  private slotListeners = new Map<string, Set<() => void>>();

  private slotKey(scopeKey: string, slot: string): string {
    return `${scopeKey}\0${slot}`;
  }

  getGeneration(): number {
    return this.generation;
  }

  getGlobalVersion(): number {
    return this.globalVersion;
  }

  getSlotVersion(scopeKey: string, slot: string): number {
    return this.slotVersions.get(this.slotKey(scopeKey, slot)) ?? 0;
  }

  bucket(scopeKey: string): NativeScopeBucket {
    let entry = this.buckets.get(scopeKey);
    if (!entry) {
      entry = {
        queue: new Map(),
        unconfirmed: new Map(),
        histories: new Map(),
        attachmentDrafts: new Map(),
        runningTurns: new Map(),
        interruptedTurns: new Map(),
        unreadSessions: new Set(),
      };
      this.buckets.set(scopeKey, entry);
    }
    return entry;
  }

  hasAnyRunning(): boolean {
    for (const entry of this.buckets.values()) {
      if (entry.runningTurns.size > 0) return true;
    }
    return false;
  }

  hasAnyUnread(): boolean {
    for (const entry of this.buckets.values()) {
      if (entry.unreadSessions.size > 0 || entry.interruptedTurns.size > 0) return true;
    }
    return false;
  }

  notifySlot(scopeKey: string, slot: string): void {
    const key = this.slotKey(scopeKey, slot);
    this.slotVersions.set(key, (this.slotVersions.get(key) ?? 0) + 1);
    this.globalVersion += 1;
    const listeners = this.slotListeners.get(key);
    if (listeners) {
      for (const listener of listeners) listener();
    }
    for (const listener of this.globalListeners) listener();
  }

  notifyGlobal(): void {
    this.globalVersion += 1;
    for (const listener of this.globalListeners) listener();
  }

  subscribeScope(listener: () => void): () => void {
    this.scopeListeners.add(listener);
    return () => { this.scopeListeners.delete(listener); };
  }

  subscribeGlobal(listener: () => void): () => void {
    this.globalListeners.add(listener);
    return () => { this.globalListeners.delete(listener); };
  }

  subscribeSlot(scopeKey: string, slot: string, listener: () => void): () => void {
    const key = this.slotKey(scopeKey, slot);
    let set = this.slotListeners.get(key);
    if (!set) {
      set = new Set();
      this.slotListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.slotListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.slotListeners.delete(key);
    };
  }

  startTurn(scopeKey: string, slot: string, record: NativeActiveTurnRecord): void {
    const b = this.bucket(scopeKey);
    b.interruptedTurns.delete(slot);
    b.runningTurns.set(slot, record);
    this.notifySlot(scopeKey, slot);
  }

  migrateTurn(scopeKey: string, oldSlot: string, newSlot: string): void {
    if (oldSlot === newSlot) return;
    const b = this.bucket(scopeKey);
    const record = b.runningTurns.get(oldSlot);
    if (!record) return;
    const pending = b.queue.get(oldSlot);
    if (pending) {
      b.queue.set(newSlot, [...(b.queue.get(newSlot) ?? []), ...pending]);
      b.queue.delete(oldSlot);
    }
    b.runningTurns.delete(oldSlot);
    b.runningTurns.set(newSlot, record);
    this.notifySlot(scopeKey, oldSlot);
    this.notifySlot(scopeKey, newSlot);
  }

  appendDelta(scopeKey: string, slot: string, delta: string): void {
    const record = this.bucket(scopeKey).runningTurns.get(slot);
    if (!record) return;
    if (record.answer.trace?.some((step) => step.kind === 'thinking' && step.status === 'running')) {
      record.answer.trace = record.answer.trace.map((step) =>
        step.kind === 'thinking' && step.status === 'running' ? { ...step, status: 'done' } : step,
      );
    }
    record.answer.content += delta;
    this.notifySlot(scopeKey, slot);
  }

  applyTrace(scopeKey: string, slot: string, incoming: ChatTraceStep, append = false): void {
    const record = this.bucket(scopeKey).runningTurns.get(slot);
    if (!record) return;
    const prev = record.answer.trace ? record.answer.trace.map((step) => ({ ...step })) : [];
    if (incoming.kind === 'tool') {
      for (const step of prev) {
        if (step.kind === 'thinking' && step.status === 'running') step.status = 'done';
      }
    }
    const idx = incoming.id ? prev.findIndex((step) => step.id === incoming.id) : -1;
    if (idx >= 0) {
      const current = prev[idx]!;
      const mergedDetail = append
        ? `${current.detail ?? ''}${incoming.detail ?? ''}`.slice(0, 2400)
        : incoming.detail !== undefined
          ? incoming.detail.slice(0, 2400)
          : current.detail;
      prev[idx] = {
        ...current,
        kind: incoming.kind,
        label: incoming.label || current.label,
        ...(mergedDetail ? { detail: mergedDetail } : {}),
        ...(incoming.toolName || current.toolName ? { toolName: incoming.toolName || current.toolName } : {}),
        status: incoming.status ?? current.status,
      };
    } else {
      prev.push({
        ...incoming,
        ...(incoming.detail ? { detail: incoming.detail.slice(0, 2400) } : {}),
      });
      if (prev.length > 80) prev.splice(0, prev.length - 80);
    }
    record.answer.trace = prev;
    this.notifySlot(scopeKey, slot);
  }

  attachToUser(scopeKey: string, slot: string, items: ChatAttachment[]): void {
    const record = this.bucket(scopeKey).runningTurns.get(slot);
    if (!record) return;
    record.user.attachments = items;
    this.notifySlot(scopeKey, slot);
  }

  finishTurn(
    scopeKey: string,
    slot: string,
    status: 'done' | 'canceled' | 'error',
    options?: { error?: string; interruptReason?: string; markUnreadForSessionId?: string | null },
  ): void {
    const b = this.bucket(scopeKey);
    const record = b.runningTurns.get(slot);
    if (record) {
      record.answer.status = status;
      if (record.answer.trace?.length) {
        const finalStepStatus = status === 'error' ? 'error' : 'done';
        record.answer.trace = record.answer.trace.map((step) =>
          step.status === 'running' ? { ...step, status: finalStepStatus } : step,
        );
      }
      if (options?.error) record.answer.error = options.error;
      b.runningTurns.delete(slot);
    }
    if (options?.interruptReason) {
      b.interruptedTurns.set(slot, options.interruptReason);
    }
    if (options?.markUnreadForSessionId) {
      b.unreadSessions.add(options.markUnreadForSessionId);
    }
    this.notifySlot(scopeKey, slot);
  }

  touchSessionTimestamp(agentId: string, sessionId: string, updatedAt: string): void {
    if (!agentId || !sessionId || !updatedAt) return;
    const key = `${agentId}\0${sessionId}`;
    const prev = this.touchedSessionTimestamps.get(key);
    const prevMs = prev ? Date.parse(prev) : NaN;
    const nextMs = Date.parse(updatedAt);
    if (!prev || (Number.isFinite(nextMs) && (!Number.isFinite(prevMs) || nextMs >= prevMs))) {
      this.touchedSessionTimestamps.set(key, updatedAt);
    }
  }

  reconcileSessionTimestamps<T extends { id: string; updatedAt: string }>(
    agentId: string,
    items: readonly T[],
  ): T[] {
    if (!this.touchedSessionTimestamps.size) return [...items];
    return items.map((item) => {
      const key = `${agentId}\0${item.id}`;
      const touched = this.touchedSessionTimestamps.get(key);
      if (!touched) return item;
      const serverMs = Date.parse(item.updatedAt);
      const touchedMs = Date.parse(touched);
      if (Number.isFinite(touchedMs) && (!Number.isFinite(serverMs) || touchedMs > serverMs)) {
        return { ...item, updatedAt: touched };
      }
      this.touchedSessionTimestamps.delete(key);
      return item;
    });
  }

  reset(): void {
    for (const entry of this.buckets.values()) {
      for (const turn of entry.runningTurns.values()) turn.controller.abort();
    }
    this.buckets = new Map();
    this.touchedSessionTimestamps.clear();
    this.slotVersions.clear();
    this.generation += 1;
    this.globalVersion += 1;
    for (const listener of this.scopeListeners) listener();
    for (const listeners of this.slotListeners.values()) {
      for (const listener of listeners) listener();
    }
    for (const listener of this.globalListeners) listener();
  }
}

export function touchSessionInList<
  T extends { id: string; updatedAt: string; pinned?: boolean; pinnedAt?: string },
>(items: readonly T[], sessionId: string, updatedAt: string): T[] {
  let changed = false;
  const next = items.map((item) => {
    if (item.id !== sessionId) return item;
    const prevMs = Date.parse(item.updatedAt);
    const nextMs = Date.parse(updatedAt);
    if (Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs <= prevMs) return item;
    changed = true;
    return { ...item, updatedAt };
  });
  if (!changed) return [...items];
  return next.sort((a, b) => {
    const ap = a.pinned ? a.pinnedAt || a.updatedAt : '';
    const bp = b.pinned ? b.pinnedAt || b.updatedAt : '';
    if (ap || bp) return bp.localeCompare(ap);
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export const defaultNativeRegistry = new NativeStateRegistry();
