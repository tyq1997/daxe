import type { NativeChatMessage, NativeChatTraceStep } from '@daex/adapters';
import { detectAccountFault, resetAtFromText } from '@daex/core';
import type { DbHandle } from '../../db/client.ts';

type Sqlite = DbHandle['sqlite'];
export interface QuotaTurn {
  turnId: string;
  startedAt: string;
  error: string;
  prompts: { text: string; offset: number }[];
  text: string;
  trace: NativeChatTraceStep[];
}

export function quotaNotice(message: string): string | undefined {
  if (detectAccountFault(message) !== 'quota-exhausted') return;
  const reset = resetAtFromText(message);
  const time = reset && new Date(reset).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return '当前账号的使用额度已达上限。' + (time ? `可在 ${time} 后重试，或切换账号。` : '请切换账号或等待额度恢复后重试。');
}

function ensureTable(db: Sqlite) {
  db.exec(`CREATE TABLE IF NOT EXISTS native_chat_quota_turns (
    agent_id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
    started_at TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (agent_id, session_id, turn_id)
  )`);
}

export function saveQuotaTurn(db: Sqlite, agent: string, session: string, turn: QuotaTurn) {
  ensureTable(db);
  db.prepare('INSERT OR REPLACE INTO native_chat_quota_turns VALUES (?, ?, ?, ?, ?)')
    .run(agent, session, turn.turnId, turn.startedAt, JSON.stringify(turn));
}

export function deleteQuotaTurns(db: Sqlite, agent: string, session: string) {
  ensureTable(db);
  db.prepare('DELETE FROM native_chat_quota_turns WHERE agent_id = ? AND session_id = ?').run(agent, session);
}

// Native history can omit an entire failed turn or contain only its first items.
// Never use a repeated prompt (e.g. “继续”) as the identity of a turn.
export function recoverQuotaTurns(db: Sqlite, agent: string, session: string, saved: NativeChatMessage[],
  olderPage: boolean, hasOlder: boolean) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_chat_quota_turns'").get()) return saved;
  const rows = db.prepare(`SELECT payload FROM native_chat_quota_turns
    WHERE agent_id = ? AND session_id = ? ORDER BY started_at`).all(agent, session) as { payload: string }[];
  const messages = [...saved];
  for (const row of rows) {
    const turn = JSON.parse(row.payload) as QuotaTurn;
    const { turnId, startedAt, prompts, text, error } = turn;
    const first = messages.findIndex(m => m.turnId === turnId);
    if (first < 0 && (olderPage || (hasOlder && saved[0] && startedAt < saved[0].createdAt))) continue;
    const later = messages.findIndex(m => m.createdAt > startedAt);
    const index = first >= 0 ? first : later >= 0 ? later : messages.length;
    let end = index;
    while (messages[end]?.turnId === turnId) end++;
    const native = messages.slice(index, end);
    const restored: NativeChatMessage[] = [];
    const trace = turn.trace.map(step => step.status === 'running' ? { ...step, status: 'error' as const } : step);
    const base = { turnId, createdAt: startedAt, status: 'done' as const };
    let cursor = 0;
    for (const [i, prompt] of prompts.entries()) {
      const user = native[cursor];
      if (user?.role === 'user') {
        restored.push(user);
        cursor++;
      } else restored.push({ ...base, role: 'user', id: `quota-${turnId}-u${i}`, content: prompt.text });
      const replies: NativeChatMessage[] = [];
      while (native[cursor]?.role === 'assistant') replies.push(native[cursor++]!);
      const partial = text.slice(prompt.offset, prompts[i + 1]?.offset).trim();
      const known = replies.map(m => m.content.trim()).filter(Boolean).join('\n\n');
      restored.push(...replies);
      if (partial && partial.startsWith(known) && partial.length > known.length) {
        restored.push({ ...base, role: 'assistant', id: `quota-${turnId}-a${i}`, content: partial.slice(known.length).trim() });
      }
    }
    restored.push(...native.slice(cursor));
    if (restored.at(-1)?.role !== 'assistant') {
      restored.push({ ...base, role: 'assistant', id: `quota-${turnId}-error`, content: '' });
    }
    const seen = new Set(restored.flatMap(m => m.trace?.map(s => s.id) ?? []));
    const missing = trace.filter(s => !s.id || !seen.has(s.id));
    const last = restored.at(-1)!;
    restored[restored.length - 1] = { ...last, status: 'error', error,
      ...(missing.length ? { trace: [...(last.trace ?? []), ...missing] } : {}) };
    messages.splice(index, end - index, ...restored);
  }
  return messages;
}
