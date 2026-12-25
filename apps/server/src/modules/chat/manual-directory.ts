import { desktopStreams, type DesktopStream } from './desktop-stream.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import type { ChatProvider } from './native-sessions.ts';
import { collectPatrolSessionIds, isPatrolSessionTitle, stripInjectedProjectMemory } from './native-routes.ts';
import { type CloudChatBridgeClient, type CloudBridgeSyncTurn } from './cloud-bridge-client.ts';

const digest = (id: string) => createHash('sha256').update(id).digest('hex');
type MirrorClient = Pick<CloudChatBridgeClient, 'agentId' | 'bindThread' | 'sync' | 'syncVisibility' | 'delta' | 'final' | 'failed'>;

// Keep an exact association between mobile prompts and their local echo, including
// when the native adapter assigns a new message ID. Never persist the prompt here.
export class ManualDirectory {
  private readonly seen = new Map<string, string>();
  private day = '';
  private running = false;
  private visibility = new Map<string, boolean>();
  private next = 0;
  private pending = new Map<string, { title: string; updatedAt: string; model?: string }>();

  constructor(private db: DbHandle, private localAgent: string, private team: string,
    private provider: ChatProvider, private client: MirrorClient, private signal: AbortSignal) {
    db.sqlite.exec(`CREATE TABLE IF NOT EXISTS desktop_chat_echoes (
        agent TEXT NOT NULL, session TEXT NOT NULL, turn TEXT NOT NULL, prompt_hash TEXT NOT NULL,
        message TEXT, PRIMARY KEY(agent, session, turn));
      CREATE TABLE IF NOT EXISTS desktop_chat_sent (
        agent TEXT, session TEXT, target TEXT, message TEXT, digest TEXT NOT NULL,
        PRIMARY KEY(agent,session,target,message)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS desktop_chat_live (
        agent TEXT, session TEXT, target TEXT, turn TEXT, prompt_hash TEXT, started INTEGER,
        message TEXT, finished INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(agent,session,target,turn)) WITHOUT ROWID;
      CREATE TEMP TABLE IF NOT EXISTS desktop_chat_stage (
        run TEXT, n INTEGER, message TEXT, prompt_hash TEXT, prompt TEXT, reply TEXT, stamp TEXT, asked TEXT,
        PRIMARY KEY(run,n)) WITHOUT ROWID;`);
  }

  async flushLive(now = Date.now()) {
    const active = desktopStreams(this.db, this.localAgent);
    if (!active?.size || this.signal.aborted) return;
    const sessions = new Set<string>();
    await Promise.all([...active].map(async turn => {
      const id = turn.sessionId;
      if (!id || sessions.has(id)) return;
      sessions.add(id);
      if (turn.flushing || turn.retryAt > now ||
          (turn.binding && turn.text.length === turn.offset && !turn.end)) return;
      turn.flushing = true;
      try {
        if (await this.pushLive(id, turn)) {
          active.delete(turn);
          this.seen.delete(id);
        }
      } catch (error) {
        const response = error as { retryAfterMs?: number; status?: number };
        turn.retryAt = now + Math.max(1_500, response?.retryAfterMs ?? 0);
        if (response?.status === 409 && turn.binding) {
          // Recheck whether the phone has already closed this turn.
          delete turn.binding;
        }
      } finally { turn.flushing = false; }
    }));
  }

  private async pushLive(id: string, turn: DesktopStream) {
    const db = this.db.sqlite;
    const target = digest(JSON.stringify([this.team, this.client.agentId]));
    if (!turn.binding) {
      if (isPatrolSessionTitle(turn.prompt) || isPatrolSessionTitle(turn.title) ||
          collectPatrolSessionIds(db, this.localAgent).has(id)) return true;
      const hasPrefs = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_chat_preferences'").get();
      const pref = !hasPrefs ? undefined : db.prepare("SELECT custom_title AS title, archived_at AS archived, deleted_at AS deleted FROM native_chat_preferences WHERE agent_id=? AND session_id=?")
        .get(this.localAgent, id) as { title?: string; archived?: string; deleted?: string } | undefined;
      if (pref?.archived || pref?.deleted || isPatrolSessionTitle(pref?.title)) return true;
      const bound = await this.client.bindThread({ teamId: this.team, nativeThreadId: id,
        title: (pref?.title || turn.title || turn.prompt).slice(0, 200),
        ...(turn.model ? { model: turn.model } : {}) });
      this.signal.throwIfAborted();
      if (bound.thread.teamId !== this.team || bound.native.agentId !== this.client.agentId ||
          bound.native.nativeThreadId !== id || bound.native.threadId !== bound.thread.id ||
          turn.sessionId !== id) return false;
      const result = await this.client.sync(bound.thread.id, id, [{ live: true,
        clientMessageId: turn.clientMessageId, prompt: turn.prompt, createdAt: turn.startedAt }]);
      this.signal.throwIfAborted();
      if (!result.liveTurnId) return true;
      db.prepare("INSERT OR IGNORE INTO desktop_chat_live(agent,session,target,turn,prompt_hash,started) VALUES(?,?,?,?,?,?)")
        .run(this.localAgent, id, target, turn.clientMessageId, digest(turn.prompt), Date.parse(turn.startedAt));
      turn.binding = { target, session: id, turn: result.liveTurnId };
    }
    if (turn.binding.target !== target) return true;
    const { session, turn: cloudId } = turn.binding;
    if (session !== id || turn.end === 'failed' || (turn.end && !turn.text.trim()) || turn.text.length > 200_000) {
      await this.client.failed(cloudId, session, 'DESKTOP_INTERRUPTED',
        turn.end === 'cancelled' ? '电脑端已停止回复' : '电脑端回复未完成或超过同步长度限制');
    } else if (turn.end) {
      await this.client.final(cloudId, session, turn.text, turn.end === 'cancelled' ? 'cancelled' : 'stop');
    } else {
      // Freeze an unacknowledged chunk. A lost HTTP response must replay exactly
      // the same bytes at the same index, even if more tokens have since arrived.
      if (!turn.pending) {
        let end = Math.min(turn.offset + 40_000, turn.text.length);
        if (/[\uD800-\uDBFF]/.test(turn.text.charAt(end - 1))) end--;
        if (end <= turn.offset) return false;
        turn.pending = turn.text.slice(turn.offset, end);
      }
      await this.client.delta(cloudId, session, turn.pending, turn.index);
      turn.offset += turn.pending.length;
      turn.index++;
      delete turn.pending;
      return false;
    }
    db.prepare('UPDATE desktop_chat_live SET finished=1 WHERE agent=? AND session=? AND target=? AND turn=?')
      .run(this.localAgent, session, target, turn.clientMessageId);
    return true;
  }

  rememberPhone(session: string, turn: string, prompt: string) {
    this.db.sqlite.prepare('INSERT OR IGNORE INTO desktop_chat_echoes(agent,session,turn,prompt_hash) VALUES(?,?,?,?)')
      .run(this.localAgent, session, turn, digest(prompt.trim()));
    this.seen.delete(session);
  }

  private throttled(error: unknown, now: number) {
    const response = error as { status?: number; retryAfterMs?: number } | null;
    if (response?.status !== 429) return false;
    const delay = Math.min(300_000, Math.max(5_000, response.retryAfterMs || 60_000));
    this.next = now + delay;
    return true;
  }

  async tick(now = Date.now()) {
    if (this.running || this.signal.aborted || now < this.next) return;
    this.running = true;
    this.next = now + 5_000;
    try {
      const today = new Date(now).toDateString();
      const full = today !== this.day;
      // Include the same sidebar as the desktop UI. Some adapters expose a separate
      // recent/grouped sidebar; the full list is still needed for the daily backfill.
      const sidebar = await this.provider.sidebar?.().catch(() => undefined);
      let partial = false;
      const native = await this.provider.list(full).catch(error => {
        if (!sidebar) throw error;
        partial = true;
        return [];
      });
      const unique = new Map(native.map(row => [row.id, row]));
      for (const summary of sidebar?.items ?? []) {
        const old = unique.get(summary.id);
        if (!old || old.updatedAt <= summary.updatedAt) unique.set(summary.id, summary);
      }
      const list = [...unique.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      if (this.signal.aborted) return;
      const patrol = collectPatrolSessionIds(this.db.sqlite, this.localAgent);
      const hasPrefs = this.db.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_chat_preferences'").get();
      const prefs = !hasPrefs ? [] : this.db.sqlite.prepare(`SELECT session_id AS id, custom_title AS title,
        archived_at AS archived, deleted_at AS deleted FROM native_chat_preferences WHERE agent_id=?`)
        .all(this.localAgent) as Array<{ id: string; title?: string; archived?: string; deleted?: string }>;
      const byId = new Map(prefs.map(row => [row.id, row]));
      if (full) this.pending.clear();
      const changes = prefs.filter(p => !patrol.has(p.id)).map(p => ({
        nativeThreadId: p.id, archived: Boolean(p.archived || p.deleted),
      })).filter(p => full || this.visibility.get(p.nativeThreadId) !== p.archived);
      for (let start = 0; start < changes.length; start += 200) {
        this.signal.throwIfAborted();
        const batch = changes.slice(start, start + 200);
        // Allow older servers to continue receiving message history during rolling updates.
        try { await this.client.syncVisibility(this.team, batch); }
        catch (error) {
          if (this.throttled(error, now)) return;
          if ((error as {status?: number}).status === 404) break;
          throw error;
        }
        for (const item of batch) this.visibility.set(item.nativeThreadId, item.archived);
      }
      for (const row of list) {
        const pref = byId.get(row.id);
        if (pref?.archived || pref?.deleted || patrol.has(row.id) || isPatrolSessionTitle(row.title) || row.busy) {
          this.pending.delete(row.id);
          continue;
        }
        const title = pref?.title || row.title;
        if (full || this.seen.get(row.id) !== row.updatedAt + title)
          this.pending.set(row.id, { ...row, title });
      }
      if (!partial) this.day = today;
      // Prioritise current changes even during a large initial import.
      const ids = [...this.pending.keys()];
      const changed = list.filter(row => this.seen.has(row.id) && this.pending.has(row.id)).slice(0, 4).map(row => row.id);
      for (const id of [...new Set([...changed, ...ids])].slice(0, 16)) {
        if (this.signal.aborted) return;
        const entry = this.pending.get(id)!;
        this.pending.delete(id);
        if (patrol.has(id) || byId.get(id)?.deleted || byId.get(id)?.archived) continue;
        try {
          if (await this.publish(id, entry)) this.seen.set(id, entry.updatedAt + entry.title);
          else this.seen.delete(id);
        } catch (error) {
          this.pending.set(id, entry);
          if (this.throttled(error, now)) return;
        }
      }
    } finally { this.running = false; }
  }

  private async publish(id: string, entry: { title: string; model?: string; updatedAt: string }) {
    // Read backwards and spool only uploadable text. Check the earliest prompt
    // for patrol origin before sending anything, even across a page boundary.
    const run = randomUUID();
    const db = this.db.sqlite;
    const stage = db.prepare('INSERT INTO desktop_chat_stage VALUES(?,?,?,?,?,?,?,?)');
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let first: string | undefined;
    let n = 0;
    let complete = true;
    let reply = '';
    let stamp = '';
    try {
      do {
        this.signal.throwIfAborted();
        const page = await this.provider.read(id, cursor);
        if (page.busy || page.indexing || page.session.id !== id) return false;
        // A gap can hide a patrol prompt or a turn boundary. Never publish a
        // reconstructed pair to the phone as if it were an intact exchange.
        if (page.historyWarning) return true;
        db.transaction(() => {
          for (let i = page.messages.length - 1; i >= 0; i--) {
            const m = page.messages[i]!;
            if (m.status !== 'done') continue;
            const text = stripInjectedProjectMemory(m.content).trim();
            if (m.role === 'assistant') {
              if (!stamp) stamp = m.createdAt;
              if (reply.length <= 200_000) reply = (text + (reply ? '\n' + reply : '')).slice(0, 200_001);
            } else if (m.role === 'user') {
              first = text;
              if (text && reply.trim() && !('cloudTurnId' in m && m.cloudTurnId)) {
                if (text.length > 40_000 || reply.length > 200_000) complete = false;
                else stage.run(run, ++n, m.id, digest(text), text, reply, stamp || entry.updatedAt, m.createdAt);
              }
              reply = stamp = '';
            }
          }
        })();
        cursor = page.historyCursor;
        if (cursor && cursors.has(cursor)) return false;
        if (cursor) cursors.add(cursor);
      } while (cursor);
      if (first === undefined || isPatrolSessionTitle(first) || collectPatrolSessionIds(db, this.localAgent).has(id)) return true;
      if (!n || [...(desktopStreams(this.db, this.localAgent) ?? [])].some(t => t.sessionId === id)) return false;
      const echoes = db.prepare('SELECT turn,prompt_hash,message FROM desktop_chat_echoes WHERE agent=? AND session=? ORDER BY rowid')
        .all(this.localAgent, id) as Array<{turn: string; prompt_hash: string; message: string | null}>;
      const skip = new Set(echoes.map(e => e.message).filter(Boolean));
      const candidates = db.prepare('SELECT message FROM desktop_chat_stage WHERE run=? AND prompt_hash=? ORDER BY n');
      for (const echo of echoes.filter(e => !e.message)) {
        const match = (candidates.all(run, echo.prompt_hash) as {message: string}[]).find(row => !skip.has(row.message));
        if (!match) continue;
        skip.add(match.message);
        db.prepare('UPDATE desktop_chat_echoes SET message=? WHERE agent=? AND session=? AND turn=?')
          .run(match.message, this.localAgent, id, echo.turn);
      }
      this.signal.throwIfAborted();
      const bound = await this.client.bindThread({ teamId: this.team, nativeThreadId: id,
        title: (entry.title.trim() || first || '新会话').slice(0, 200),
        ...(entry.model ? { model: entry.model } : {}) });
      if (bound.thread.teamId !== this.team || bound.native.agentId !== this.client.agentId ||
          bound.native.nativeThreadId !== id || bound.native.threadId !== bound.thread.id) return false;
      const target = digest(JSON.stringify([this.team, this.client.agentId, bound.thread.id]));
      // Native adapters assign their own message IDs after the turn is durable.
      // Reconcile by prompt + timestamp once, then keep the exact native ID.
      const liveTarget = digest(JSON.stringify([this.team, this.client.agentId]));
      const live = db.prepare('SELECT turn,prompt_hash,started,message,finished FROM desktop_chat_live WHERE agent=? AND session=? AND target=? ORDER BY started DESC')
        .all(this.localAgent, id, liveTarget) as Array<{turn: string; prompt_hash: string; started: number; message: string | null; finished: number}>;
      const resume = new Map<string, string>();
      const used = new Set(live.map(t => t.message).filter(Boolean));
      const byPrompt = db.prepare('SELECT message,asked FROM desktop_chat_stage WHERE run=? AND prompt_hash=? ORDER BY n');
      for (const t of live) {
        if (!t.message) {
          const match = (byPrompt.all(run, t.prompt_hash) as {message: string; asked: string}[])
            .filter(row => !used.has(row.message) && !skip.has(row.message) && Date.parse(row.asked) >= t.started - 2000)
            .sort((a, b) => Math.abs(Date.parse(a.asked) - t.started) - Math.abs(Date.parse(b.asked) - t.started))[0];
          if (!match) continue;
          t.message = match.message;
          used.add(t.message);
          db.prepare('UPDATE desktop_chat_live SET message=? WHERE agent=? AND session=? AND target=? AND turn=?')
            .run(t.message, this.localAgent, id, liveTarget, t.turn);
        }
        if (t.finished) skip.add(t.message);
        else resume.set(t.message, t.turn);
      }
      const sent = db.prepare('SELECT 1 FROM desktop_chat_sent WHERE agent=? AND session=? AND target=? AND message=? AND digest=?');
      const mark = db.prepare('INSERT OR REPLACE INTO desktop_chat_sent VALUES(?,?,?,?,?)');
      const signature = (item: CloudBridgeSyncTurn) => digest(JSON.stringify([item.prompt, item.reply]));
      let batch: CloudBridgeSyncTurn[] = [];
      let bytes = 0;
      const flush = async () => {
        const result = await this.client.sync(bound.thread.id, id, batch);
        if (result.accepted + result.duplicates === batch.length) {
          db.transaction(() => {
            for (const item of batch) mark.run(this.localAgent, id, target, item.clientMessageId, signature(item));
          })();
        }
        batch = [];
        bytes = 0;
      };
      const get = db.prepare('SELECT message,prompt,reply,stamp FROM desktop_chat_stage WHERE run=? AND n=?');
      while (n) {
        this.signal.throwIfAborted();
        const row = get.get(run, n--) as { message: string; prompt: string; reply: string; stamp: string };
        if (skip.has(row.message)) continue;
        const time = Date.parse(row.stamp);
        const item = { ...(Number.isFinite(time) ? { createdAt: new Date(time).toISOString() } : {}),
          clientMessageId: resume.get(row.message) ?? 'pc-' + digest(row.message), prompt: row.prompt, reply: row.reply };
        if (sent.get(this.localAgent, id, target, item.clientMessageId, signature(item))) continue;
        const size = Buffer.byteLength(JSON.stringify(item));
        if (size > 1_000_000) { complete = false; continue; }
        if (batch.length && (bytes + size > 750_000 || batch.length >= 100)) await flush();
        batch.push(item);
        bytes += size;
      }
      if (batch.length) await flush();
      return complete;
    } finally {
      if (db.open) db.prepare('DELETE FROM desktop_chat_stage WHERE run=?').run(run);
    }
  }
}
