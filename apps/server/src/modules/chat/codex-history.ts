import { createHash, randomUUID } from 'node:crypto';
import { open, stat, type FileHandle } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import {
  codexPublicEvent, readCodexUserMessage, type CodexHistoryRequest, type CodexPublicEvent,
  type NativeChatMessage, type NativeChatSnapshot,
} from '@daex/adapters';
import { deleteQuotaTurns, recoverQuotaTurns } from './quota-turns.ts';
import type { DbHandle } from '../../db/client.ts';

type DB = DbHandle['sqlite'];
type Message = NativeChatMessage;
type Source = 'api' | 'log' | 'local';
type Turn = { tid: string; at: number; pos: number; state: string };
type Row = { n: number; item: string | null; body: string };
type State = { identity: string; offset: number; size: number; stamp: number; digest: string; turn?: string };
const PAGE = 50;
const setup = new WeakSet<DB>();
const jobs = new WeakMap<DB, Map<string, Promise<void>>>();
// Cache only paging metadata for idle, validated files. Never pin transcripts.
type Warm = { updated: string; checkpoint: string; generation: string; until: number; floor?: number; next?: string };
const warm = new WeakMap<DB, Map<string, Warm>>();
const streaming = new WeakMap<DB, Set<string>>();
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const keyFor = (agent: string, id: string, home: string) => hash(JSON.stringify([agent, id, resolve(home)]));

function ensure(db: DB) {
  if (setup.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS codex_history_files (
      k TEXT PRIMARY KEY, agent TEXT NOT NULL, thread TEXT NOT NULL, generation TEXT NOT NULL,
      checkpoint TEXT, dirty INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS codex_history_owner ON codex_history_files(agent,thread);
    CREATE TABLE IF NOT EXISTS codex_history_turns (
      k TEXT NOT NULL, tid TEXT NOT NULL, at INTEGER NOT NULL, pos INTEGER NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY(k,tid)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS codex_history_order ON codex_history_turns(k,at,pos,tid);
    CREATE TABLE IF NOT EXISTS codex_history_messages (
      k TEXT NOT NULL, tid TEXT NOT NULL, src TEXT NOT NULL, n INTEGER NOT NULL, item TEXT,
      body TEXT NOT NULL, chars INTEGER NOT NULL, PRIMARY KEY(k,tid,src,n)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS codex_history_sizes ON codex_history_messages(k,tid,src,chars);
    CREATE INDEX IF NOT EXISTS codex_history_items ON codex_history_messages(k,tid,src,item);
  `);
  setup.add(db);
}

function clear(db: DB, k: string) {
  warm.get(db)?.delete(k);
  streaming.get(db)?.delete(k);
  db.prepare('DELETE FROM codex_history_messages WHERE k=?').run(k);
  db.prepare('DELETE FROM codex_history_turns WHERE k=?').run(k);
  db.prepare('DELETE FROM codex_history_files WHERE k=?').run(k);
}

export function deleteCodexHistory(db: DB, agent: string, id: string) {
  ensure(db);
  db.transaction(() => {
    for (const { k } of db.prepare('SELECT k FROM codex_history_files WHERE agent=? AND thread=?').all(agent, id) as { k: string }[]) {
      clear(db, k);
    }
  })();
}

function fileRecord(db: DB, k: string, agent: string, id: string) {
  const query = db.prepare('SELECT generation, checkpoint, dirty FROM codex_history_files WHERE k=?');
  const current = query.get(k);
  if (!current) db.transaction(() => {
    db.prepare('INSERT OR IGNORE INTO codex_history_files(k,agent,thread,generation) VALUES(?,?,?,?)')
      .run(k, agent, id, randomUUID());
    // Claim legacy quota interruptions once, before replaying rollbacks.
    const legacy = recoverQuotaTurns(db, agent, id, [], false, false);
    if (legacy.length) {
      const out = writer(db, k);
      for (const [tid, rows] of groupTurns(legacy)) out.snapshot(tid, 'local', rows);
      deleteQuotaTurns(db, agent, id);
    }
  })();
  return (current ?? query.get(k)) as
    { generation: string; checkpoint: string | null; dirty: number };
}

function groupTurns(messages: Message[]) {
  const groups = new Map<string, Message[]>();
  for (const message of messages) {
    const tid = message.turnId!;
    if (!groups.has(tid)) groups.set(tid, []);
    groups.get(tid)!.push(message);
  }
  return groups;
}

// The account home is part of the key, even for two copies of the same thread.
// The index stores visible messages, attachment paths and public traces only.
function writer(db: DB, k: string) {
  const put = db.prepare(`INSERT INTO codex_history_messages(k,tid,src,n,item,body,chars)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(k,tid,src,n) DO UPDATE SET
    item=excluded.item,body=excluded.body,chars=excluded.chars WHERE body<>excluded.body`);
  const start = db.prepare(`INSERT INTO codex_history_turns VALUES(?,?,?,?,?)
    ON CONFLICT(k,tid) DO UPDATE SET pos=excluded.pos,at=excluded.at,state=excluded.state
    WHERE excluded.pos>=0 AND state!='removed'`);
  const find = db.prepare("SELECT n,item,body FROM codex_history_messages WHERE k=? AND tid=? AND src='log' AND item=?");
  const tail = db.prepare("SELECT n,item,body FROM codex_history_messages WHERE k=? AND tid=? AND src='log' ORDER BY n DESC LIMIT 1");
  function save(tid: string, src: Source, n: number, msg: Message, item?: string) {
    if (msg.role === 'user') msg = { ...msg, content: msg.content.replace(/\n*<project-memory\b[\s\S]*?<\/project-memory>\s*$/i, '') };
    put.run(k, tid, src, n, item ?? null, JSON.stringify(msg), msg.role === 'assistant' ? msg.content.length : 0);
  }
  function snapshot(tid: string, src: 'local' | 'api', messages: Message[]) {
    if (!messages.length) return;
    const at = Date.parse(messages[0]!.createdAt);
    start.run(k, tid, Number.isFinite(at) ? at : 0, -1, 'saved');
    if (db.prepare("SELECT 1 FROM codex_history_turns WHERE k=? AND tid=? AND state='removed'").get(k, tid)) return;
    // A partial refresh cannot supersede a more complete version of this turn.
    if (src === 'api') {
      const prior = db.prepare("SELECT COUNT(*) n, SUM(chars) chars FROM codex_history_messages WHERE k=? AND tid=? AND src='api'")
        .get(k, tid) as { n: number; chars: number };
      if (prior.n > messages.length || (prior.n === messages.length &&
          prior.chars > messages.reduce((n, m) => n + (m.role === 'assistant' ? m.content.length : 0), 0))) return;
    }
    messages.forEach((m, n) => save(tid, src, n, m, m.id));
    db.prepare('DELETE FROM codex_history_messages WHERE k=? AND tid=? AND src=? AND n>=?').run(k, tid, src, messages.length);
  }
  function append(tid: string, at: number, event: Extract<CodexPublicEvent, { message: unknown }>, final = false) {
    const m = event.message;
    const known = m.id ? find.get(k, tid, m.id) as Row | undefined : undefined;
    const last = known ?? tail.get(k, tid) as Row | undefined;
    const prev: Message | undefined = last && JSON.parse(last.body);
    const streaming = prev?.status === 'streaming';
    const same = prev?.role === m.role;
    // A legacy echo and an item_completed may arrive in either order. Two
    // distinct items with identical text are independent messages.
    const echo = same && (!m.id || !last?.item) && (streaming ||
      ((final || Boolean(m.id) !== Boolean(last?.item)) && prev.content.trim() === m.text.trim()));
    if (known && event.kind === 'delta' && !streaming) return;
    if (echo && !streaming && !m.id) return;
    const replace = Boolean(known || echo);
    const n = (last?.n ?? -1) + (replace ? 0 : 1);
    const item = m.id || (replace ? last?.item : undefined) || undefined;
    const text = event.kind === 'delta' && replace ? prev!.content + m.text : m.text;
    const content = m.role === 'user' ? readCodexUserMessage([{ text }]) : { content: text };
    save(tid, 'log', n, { id: item || 'rollout-' + tid + '-' + n, role: m.role, turnId: tid,
      createdAt: new Date(at).toISOString(), status: event.kind === 'delta' ? 'streaming' : 'done', ...content }, item);
  }
  return { start, snapshot, append };
}

export function saveCodexMessages(db: DB, agent: string, id: string, home: string, tid: string, messages: Message[]) {
  ensure(db);
  if (isDeleted(db, agent, id)) return;
  const k = keyFor(agent, id, home);
  db.transaction(() => {
    fileRecord(db, k, agent, id);
    writer(db, k).snapshot(tid, 'local', messages);
  })();
  warm.get(db)?.delete(k);
  const running = streaming.get(db) ?? new Set<string>();
  streaming.set(db, running);
  if (messages.at(-1)?.status === 'streaming') running.add(k);
  else running.delete(k);
}

// Constant-size fingerprint at both ends of the indexed prefix. Do not trust
// the filename alone: Codex may replace or truncate a rollout in place.
async function fingerprint(file: FileHandle, size: number) {
  const h = createHash('sha256');
  const buf = Buffer.alloc(Math.min(4096, size));
  for (const offset of new Set([0, size - buf.length])) {
    if (buf.length && (await file.read(buf, 0, buf.length, offset)).bytesRead !== buf.length) throw Error('会话文件已变化');
    h.update(buf);
  }
  return h.digest('hex');
}

type RecordAt = { event: CodexPublicEvent; pos: number };

// Fast path only for an unambiguous envelope. Other shapes go through the
// strict public-event parser after a complete line is available.
function skipPayload(header: Buffer) {
  const match = /^\s*\{\s*(?:"timestamp"\s*:\s*"[^"]*"\s*,\s*)?"type"\s*:\s*"(\w+)"\s*,\s*"payload"\s*:\s*\{\s*(?:"type"\s*:\s*"(\w+)")?/.exec(header.toString('utf8'));
  if (!match) return false;
  if (match[1] !== 'event_msg') return true;
  return /^(?:exec_command_end|token_count|agent_reasoning|agent_reasoning_delta|agent_reasoning_raw_content|mcp_tool_call_end|patch_apply_end)$/.test(match[2] ?? '');
}

// Keep at most a chunk plus a single public record in memory. In particular,
// never concatenate multi-megabyte base64 response_item or tool lines.
async function scan(file: FileHandle, state: State, thread: string, flush: (batch: RecordAt[]) => void) {
  const buf = Buffer.alloc(64 * 1024);
  let pos = state.offset;
  let pieces: Buffer[] = [];
  let skip = false;
  let batch: RecordAt[] = [];
  let bytes = 0;
  while (pos < state.size) {
    const { bytesRead } = await file.read(buf, 0, Math.min(buf.length, state.size - pos), pos);
    if (!bytesRead) throw Error('读取期间会话文件已截断');
    const chunk = buf.subarray(0, bytesRead);
    for (let start = 0; start < chunk.length;) {
      const nl = chunk.indexOf(10, start);
      const part = chunk.subarray(start, nl < 0 ? chunk.length : nl);
      if (!skip) {
        const header = pieces.length === 0 ? part.subarray(0, 256)
          : pieces.length === 1 && pieces[0]!.length < 256 ? Buffer.concat([pieces[0]!, part.subarray(0, 256)]) : undefined;
        if (header && skipPayload(header)) skip = true;
        else if (nl < 0) pieces.push(Buffer.from(part));
        else {
          const line = (pieces.length ? Buffer.concat([...pieces, part]) : part).toString('utf8');
          let event: CodexPublicEvent | undefined;
          try { event = codexPublicEvent(line, thread); } catch { /* invalid complete record */ }
          if (event) {
            const prev = batch.at(-1)?.event;
            if (event.kind === 'delta' && prev?.kind === 'delta' && event.turn === prev.turn &&
                event.message.id === prev.message.id && event.message.role === prev.message.role) {
              prev.message.text += event.message.text;
            } else batch.push({ event, pos: state.offset });
            bytes += line.length;
          }
        }
      }
      if (nl < 0) break; // do not advance the checkpoint over an incomplete UTF-8 line
      skip = false;
      pieces = [];
      start = nl + 1;
      state.offset = pos + start;
      if (batch.length >= 128 || bytes >= 512 * 1024) {
        flush(batch);
        batch = [];
        bytes = 0;
        await yieldToIO();
      }
    }
    pos += bytesRead;
  }
  if (batch.length) flush(batch);
}

async function syncFile(db: DB, k: string, agent: string, thread: string, path: string) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    const identity = hash(JSON.stringify([path, info.dev, info.ino, info.birthtimeMs]));
    if (isDeleted(db, agent, thread)) throw Error('会话已删除');
    const record = fileRecord(db, k, agent, thread);
    const old: State | undefined = record.checkpoint ? JSON.parse(record.checkpoint) : undefined;
    if (!record.dirty && old?.identity === identity && old.size === info.size && old.stamp === info.mtimeMs) return;
    const append = old && !record.dirty && old.identity === identity && info.size >= old.size &&
      old.digest === await fingerprint(file, old.size);
    const state: State = { identity, size: info.size, stamp: info.mtimeMs, digest: await fingerprint(file, info.size),
      offset: append ? old.offset : 0, turn: append ? old.turn : undefined };
    let rolledBack = false;
    const generation = !append && (old || record.dirty) ? randomUUID() : record.generation;
    db.transaction(() => {
      const result = db.prepare('UPDATE codex_history_files SET generation=?,dirty=1 WHERE k=? AND generation=?')
        .run(generation, k, record.generation);
      if (!result.changes) throw Error('会话已删除');
      if (generation !== record.generation) {
        // A crash during indexing only invalidates the derived rows. A real
        // rewrite also invalidates local copies belonging to the old file.
        db.prepare("DELETE FROM codex_history_messages WHERE k=? AND (src!='local' OR ?=0)").run(k, record.dirty);
        db.prepare(`DELETE FROM codex_history_turns WHERE k=? AND NOT EXISTS (
          SELECT 1 FROM codex_history_messages m WHERE m.k=? AND m.tid=codex_history_turns.tid)`).run(k, k);
      }
    })();
    const out = writer(db, k);
    const guard = db.prepare('SELECT 1 FROM codex_history_files WHERE k=? AND generation=?');
    let at = state.turn ? (db.prepare('SELECT at FROM codex_history_turns WHERE k=? AND tid=?')
      .get(k, state.turn) as { at: number } | undefined)?.at : undefined;
    const flush = db.transaction((batch: RecordAt[]) => {
      if (!guard.get(k, generation)) throw Error('会话索引已失效');
      for (const { event, pos } of batch) {
        if (event.kind === 'barrier') {
          state.turn = undefined;
          if (!Number.isSafeInteger(event.rollback) || !event.rollback || event.rollback < 1) continue;
          rolledBack = true;
          const removed = db.prepare(`SELECT tid FROM codex_history_turns WHERE k=? AND pos>=0 AND state!='removed'
            ORDER BY pos DESC LIMIT ?`).all(k, event.rollback) as { tid: string }[];
          for (const { tid } of removed) {
            db.prepare('DELETE FROM codex_history_messages WHERE k=? AND tid=?').run(k, tid);
            db.prepare("UPDATE codex_history_turns SET state='removed' WHERE k=? AND tid=?").run(k, tid);
          }
          continue;
        }
        if (event.kind === 'start') {
          state.turn = event.turn;
          at = event.at;
          out.start.run(k, event.turn, at, pos, 'active');
          continue;
        }
        const tid = state.turn;
        if (!tid || !at || (event.turn && event.turn !== tid)) continue;
        if (event.kind === 'end') {
          if (event.final) out.append(tid, at, { kind: 'message', message: { role: 'assistant', text: event.final } }, true);
          db.prepare('UPDATE codex_history_turns SET state=? WHERE k=? AND tid=?')
            .run(event.interrupted ? 'interrupted' : 'done', k, tid);
          state.turn = undefined;
        } else out.append(tid, at, event);
      }
    });
    await scan(file, state, thread, flush);
    const now = await stat(path);
    if (now.ino !== info.ino || now.size < info.size || (now.size === info.size && now.mtimeMs !== info.mtimeMs) ||
        await fingerprint(file, info.size) !== state.digest) throw Error('会话发生变化，稍后重新同步');
    db.prepare('UPDATE codex_history_files SET checkpoint=?, dirty=0, generation=? WHERE k=? AND generation=?')
      .run(JSON.stringify(state), rolledBack ? randomUUID() : generation, k, generation);
  } finally { await file.close(); }
}

type Edge = [number, number, string, number];
type Cursor = { generation: string; before?: Edge; next?: string; floor?: number };

function decode(cursor: string): Cursor {
  const invalid = new Error('历史分页位置已失效，请刷新会话');
  try {
    const c = JSON.parse(Buffer.from(cursor.slice(4), 'base64url').toString());
    if (typeof c?.generation !== 'string' || (c.next !== undefined && typeof c.next !== 'string') ||
        (c.floor !== undefined && !Number.isSafeInteger(c.floor)) ||
        (c.before && (!Array.isArray(c.before) || c.before.length !== 4 || typeof c.before[2] !== 'string' ||
          ![c.before[0], c.before[1], c.before[3]].every(Number.isSafeInteger)))) throw invalid;
    return c;
  } catch { throw invalid; }
}

function page(db: DB, k: string, cursor: Cursor, active: boolean) {
  const edge = cursor.before ?? [Number.MAX_SAFE_INTEGER, 0, '', 0];
  const turns = db.prepare(`SELECT tid,at,pos,state FROM codex_history_turns t WHERE k=? AND state!='removed'
    AND (at,pos,tid)<=(?,?,?) AND at>=? AND EXISTS
    (SELECT 1 FROM codex_history_messages m WHERE m.k=t.k AND m.tid=t.tid)
    ORDER BY at DESC,pos DESC,tid DESC LIMIT ?`)
    .all(k, edge[0], edge[1], edge[2], cursor.floor ?? 0, PAGE + 2) as Turn[];
  // Prefer complete native rows (attachments and traces). A longer public
  // transcript fills lagging native history. A local checkpoint is the fallback.
  const best = db.prepare(`SELECT src,COUNT(*) AS total,SUM(chars) AS length FROM codex_history_messages
    WHERE k=? AND tid=? GROUP BY src ORDER BY total DESC,length DESC,src ASC`);
  const read = db.prepare(`SELECT n,item,body FROM codex_history_messages
    WHERE k=? AND tid=? AND src=? AND n<? ORDER BY n DESC LIMIT ?`);
  const lastLocal = db.prepare("SELECT body FROM codex_history_messages WHERE k=? AND tid=? AND src='local' ORDER BY n DESC LIMIT 1");
  const messages: Message[] = [];
  let before: Edge | undefined;
  let more = false;
  let bytes = 0;
  for (const turn of turns) {
    const sources = best.all(k, turn.tid) as { src: Source; total: number; length: number }[];
    const native = sources.find(s => s.src === 'api');
    const log = sources.find(s => s.src === 'log');
    const local = sources.find(s => s.src === 'local');
    const primary = !native || (log && (log.total > native.total ||
      (log.total === native.total && log.length > native.length))) ? log : native;
    // A steer can be accepted just before quota runs out. In that case
    // the checkpoint adds a user message but no more assistant characters.
    const src = !primary || (local && (
      (local.length > primary.length && (local.total >= primary.total || !primary.length)) ||
      (local.total > primary.total && local.length >= primary.length)
    )) ? 'local' : primary.src;
    const until = turn.tid === edge[2] ? edge[3] : Number.MAX_SAFE_INTEGER;
    const rows = read.iterate(k, turn.tid, src, until, PAGE + 1 - messages.length) as Iterable<Row>;
    for (const row of rows) {
      if (messages.length === PAGE || bytes >= 2 * 1024 * 1024) { more = true; break; }
      const msg: Message = JSON.parse(row.body);
      if (msg.status === 'streaming' && !(turn === turns[0] && (src === 'local' ? streaming.get(db)?.has(k) : active))) {
        msg.status = src === 'local' ? 'canceled' : 'done';
        if (src === 'local') msg.error = '上次回复已中断，已保留收到的内容，可发送「继续」。';
      }
      if (src === 'log' && native && row.item) {
        const same = db.prepare("SELECT body FROM codex_history_messages WHERE k=? AND tid=? AND src='api' AND item=?")
          .get(k, turn.tid, row.item) as Row | undefined;
        if (same) {
          const saved: Message = JSON.parse(same.body);
          Object.assign(msg, saved, { content: msg.content, status: msg.status });
        }
      }
      if (src !== 'local' && local && row.n === primary!.total - 1 && msg.role === 'assistant') {
        const last = lastLocal.get(k, turn.tid) as Row;
        const checkpoint: Message = JSON.parse(last.body);
        if (!msg.trace?.length && checkpoint.trace) msg.trace = checkpoint.trace;
        if (!msg.outputPaths?.length && checkpoint.outputPaths) msg.outputPaths = checkpoint.outputPaths;
        if (checkpoint.error && checkpoint.status !== 'streaming') {
          msg.status = checkpoint.status;
          msg.error = checkpoint.error;
        }
      }
      messages.push(msg);
      bytes += row.body.length;
      before = [turn.at, turn.pos, turn.tid, row.n];
    }
    if (more) break;
  }
  const next = more || cursor.next ? { generation: cursor.generation, before: before ?? cursor.before,
    next: cursor.next, floor: more ? cursor.floor ?? 0 : undefined } : undefined;
  return { messages: messages.reverse(), historyCursor: next ? 'ci1:' + Buffer.from(JSON.stringify(next)).toString('base64url') : undefined,
    interrupted: turns[0]?.state === 'interrupted', active: active && turns[0]?.state === 'active' };
}

function isDeleted(db: DB, agent: string, thread: string) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_chat_preferences'").get() &&
    db.prepare('SELECT 1 FROM native_chat_preferences WHERE agent_id=? AND session_id=? AND deleted_at IS NOT NULL').get(agent, thread);
}

export async function readCodexHistory(db: DB, agent: string, input: CodexHistoryRequest): Promise<NativeChatSnapshot> {
  const { session, home, file, cursor, compact, load } = input;
  const id = session.id;
  if (isDeleted(db, agent, id)) throw Error('会话已删除');
  if (cursor && !cursor.startsWith('ci1:')) return load(cursor);
  const c = cursor ? decode(cursor) : undefined;
  const k = keyFor(agent, id, home);
  ensure(db);
  const record = fileRecord(db, k, agent, id);
  let sync: Promise<void> | undefined;
  if (file) {
    const pending = jobs.get(db) ?? new Map<string, Promise<void>>();
    jobs.set(db, pending);
    sync = pending.get(k);
    if (!sync) {
      sync = syncFile(db, k, agent, id, file).finally(() => pending.delete(k));
      pending.set(k, sync);
      void sync.catch(() => {}); // a background rebuild is retried on the next refresh
    }
  }
  const cached = compact && !cursor && file && !session.busy ? warm.get(db)?.get(k) : undefined;
  if (cached && cached.until > Date.now() && cached.updated === session.updatedAt && sync) {
    await sync;
    if (isDeleted(db, agent, id)) throw Error('会话已删除');
    const current = fileRecord(db, k, agent, id);
    if (current.generation === cached.generation && current.checkpoint === cached.checkpoint && !current.dirty &&
        warm.get(db)?.get(k) === cached) {
      const result = page(db, k, cached, false);
      const { messages, historyCursor } = result;
      return { session, messages, historyCursor, historyGeneration: cached.generation, busy: false, interrupted: false };
    }
    warm.get(db)?.delete(k);
  }
  let native: NativeChatSnapshot | undefined;
  let unavailable: unknown;
  if (c?.floor === undefined) {
    try { native = await load(c?.next); }
    catch (error) {
      // Metadata authorization already succeeded. Only a transient failure of
      // the turns endpoint may fall back to a verified local transcript.
      if (!file || !(error instanceof Error) ||
          !/timeout|timed out|ECONNRESET|EPIPE|connection closed|超时|连接已关闭/i.test(error.message)) throw error;
      unavailable = error;
    }
  }
  if (sync) {
    // First paint should not wait for a full import of an old, large thread.
    if (compact && !cursor && native && !record.checkpoint && !record.dirty && (await stat(file!)).size > 2 * 1024 * 1024) {
      if (isDeleted(db, agent, id)) throw Error('会话已删除');
      return { ...native, messages: native.messages.slice(-PAGE), historyCursor: undefined, indexing: true };
    }
    await sync;
  }
  if (isDeleted(db, agent, id)) throw Error('会话已删除');
  const meta = fileRecord(db, k, agent, id);
  if (c && c.generation !== meta.generation) throw Error('历史记录已变化，请重新加载');
  if (native?.messages.some(m => !m.turnId)) return native;
  let floor = c?.floor;
  if (native) {
    const groups = groupTurns(native.messages);
    const out = writer(db, k);
    db.transaction(() => {
      for (const [tid, messages] of groups) out.snapshot(tid, 'api', messages);
    })();
    if (native.historyCursor) {
      const first = native.messages[0];
      const row = first && db.prepare('SELECT at FROM codex_history_turns WHERE k=? AND tid=?').get(k, first.turnId) as { at: number } | undefined;
      floor = row?.at ?? Number.MAX_SAFE_INTEGER;
    }
  }
  const state: State | undefined = meta.checkpoint ? JSON.parse(meta.checkpoint) : undefined;
  const active = Boolean(state?.turn && Date.now() - state.stamp < 15 * 60_000);
  const result = page(db, k, { generation: meta.generation, before: c?.before,
    next: unavailable ? undefined : native ? native.historyCursor : c?.next, floor }, active || Boolean(native?.busy));
  if (unavailable && !result.messages.length) throw unavailable;
  const last = result.messages.at(-1);
  const interrupted = result.interrupted || last?.status === 'canceled' || last?.status === 'error';
  if (compact && !cursor && file && !session.busy && meta.checkpoint && !state?.turn && native && !native.busy &&
      !interrupted && !native.interrupted && !streaming.get(db)?.has(k)) {
    const cache = warm.get(db) ?? new Map<string, Warm>();
    warm.set(db, cache);
    cache.set(k, { generation: meta.generation, checkpoint: meta.checkpoint, updated: session.updatedAt,
      until: Date.now() + 30_000, floor, next: native.historyCursor });
    if (cache.size > 64) cache.delete(cache.keys().next().value!);
  }
  return { ...native, session, messages: result.messages, historyCursor: result.historyCursor,
    historyGeneration: meta.generation, interrupted: !cursor && Boolean(interrupted || native?.interrupted),
    busy: !cursor && !interrupted && Boolean(session.busy || native?.busy || result.active) };
}
