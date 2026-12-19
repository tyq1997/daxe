import { createHash, randomUUID } from 'node:crypto';
import type { NativeChatMessage, NativeChatSettings, NativeChatSnapshot, NativeChatSummary, NativeChatTurn } from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import type { AgentRecord } from './native-sessions.ts';

export function ensureRemoteChatTables(db: DbHandle): void {
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_links (
    agent_id TEXT NOT NULL, session_id TEXT NOT NULL, native_id TEXT NOT NULL,
    PRIMARY KEY(agent_id, session_id), UNIQUE(agent_id, native_id)
  )`);
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_presence (
    agent_id TEXT PRIMARY KEY, first_poll TEXT NOT NULL, last_poll TEXT NOT NULL
  )`);
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_sessions (
    agent_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    title TEXT NOT NULL,
    cwd TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (agent_id, session_id)
  )`);
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_messages (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  db.sqlite.exec('CREATE INDEX IF NOT EXISTS idx_remote_chat_msgs_session ON remote_chat_messages (agent_id, session_id, created_at)');
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_outbox (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    reply TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_outbox_images (
    outbox_id TEXT PRIMARY KEY,
    images TEXT NOT NULL
  )`);
  db.sqlite.exec('CREATE INDEX IF NOT EXISTS idx_remote_chat_outbox_agent ON remote_chat_outbox (agent_id, status, created_at)');
}

// Only repeated authenticated bridge polls establish readiness, never a manual heartbeat.
export function chatBridgeReady(db: DbHandle, agentId: string): boolean {
  if (!db.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='remote_chat_presence'").get()) return false;
  return !!db.sqlite.prepare('SELECT 1 FROM remote_chat_presence WHERE agent_id=? AND first_poll<>last_poll AND last_poll>?')
    .get(agentId, new Date(Date.now() - 45_000).toISOString());
}

export function bindRemoteSession(db: DbHandle, agentId: string, id: string, nativeId: string): boolean {
  ensureRemoteChatTables(db);
  const row = db.sqlite.prepare("SELECT session_id FROM remote_chat_outbox WHERE agent_id=? AND id=? AND status='running'")
    .get(agentId, id) as { session_id: string } | undefined;
  if (!row || !row.session_id.startsWith('session-remote-')) return false;
  db.sqlite.prepare('INSERT OR IGNORE INTO remote_chat_links(agent_id,session_id,native_id) VALUES(?,?,?)')
    .run(agentId, row.session_id, nativeId);
  return !!db.sqlite.prepare('SELECT 1 FROM remote_chat_links WHERE agent_id=? AND session_id=? AND native_id=?')
    .get(agentId, row.session_id, nativeId);
}

function messageKey(agentId: string, sessionId: string, id: string) {
  return 'sync-' + createHash('sha256').update(JSON.stringify([agentId, sessionId, id])).digest('hex');
}

export interface RemoteSyncSessionInput {
  sessionId: string;
  title: string;
  cwd?: string;
  updatedAt?: string;
  messages?: Array<{
    id: string;
    role: 'user' | 'assistant';
    content: string;
    createdAt?: string;
  }>;
}

export function syncRemoteChatSessions(
  db: DbHandle,
  agentId: string,
  sessions: RemoteSyncSessionInput[],
): { sessions: number; messages: number } {
  ensureRemoteChatTables(db);
  const now = new Date().toISOString();
  const upsertSession = db.sqlite.prepare(`
    INSERT INTO remote_chat_sessions (agent_id, session_id, title, cwd, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(agent_id, session_id) DO UPDATE SET
      title = CASE WHEN length(excluded.title) > 0 THEN excluded.title ELSE remote_chat_sessions.title END,
      cwd = CASE WHEN length(excluded.cwd) > 0 THEN excluded.cwd ELSE remote_chat_sessions.cwd END,
      updated_at = CASE WHEN excluded.updated_at > remote_chat_sessions.updated_at THEN excluded.updated_at ELSE remote_chat_sessions.updated_at END
  `);
  const insertMsg = db.sqlite.prepare(`
    INSERT OR IGNORE INTO remote_chat_messages (id, agent_id, session_id, role, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  let msgCount = 0;
  db.sqlite.transaction(() => {
    for (const s of sessions) {
      const link = db.sqlite.prepare('SELECT session_id FROM remote_chat_links WHERE agent_id=? AND native_id=?')
        .get(agentId, s.sessionId) as { session_id: string } | undefined;
      const sessionId = link?.session_id ?? s.sessionId;
      upsertSession.run(agentId, sessionId, s.title.slice(0, 120) || '远程会话', (s.cwd ?? '').slice(0, 500), s.updatedAt || now);
      for (const m of s.messages ?? []) {
        const res = insertMsg.run(
          messageKey(agentId, sessionId, m.id),
          agentId,
          sessionId,
          m.role,
          m.content.slice(0, 32_000),
          m.createdAt || now,
        );
        msgCount += res.changes;
      }
    }
  })();
  return { sessions: sessions.length, messages: msgCount };
}

export function pollRemoteChatOutbox(
  db: DbHandle,
  agentId: string,
  bridgeV2 = false,
  busy = false,
  acceptsImages = false,
): { nativeId?: string; id: string; sessionId: string; prompt: string; createdAt: string; imageIds: string[] } | null {
  ensureRemoteChatTables(db);
  const now = new Date().toISOString();
  if (bridgeV2) {
    db.sqlite.prepare(`INSERT INTO remote_chat_presence(agent_id,first_poll,last_poll) VALUES(?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET first_poll=CASE WHEN last_poll < ? THEN excluded.first_poll ELSE first_poll END,
      last_poll=excluded.last_poll`).run(agentId, now, now, new Date(Date.now() - 45_000).toISOString());
  }
  if (busy) return null;
  // 超时 5 分钟仍处于 running 的消息允许重新领走
  const staleCutoff = new Date(Date.now() - 5 * 60_000).toISOString();
  const row = db.sqlite.prepare(`
    SELECT id, session_id AS sessionId, prompt, created_at AS createdAt,
      (SELECT native_id FROM remote_chat_links l WHERE l.agent_id=remote_chat_outbox.agent_id
       AND l.session_id=remote_chat_outbox.session_id) AS nativeId,
      (SELECT images FROM remote_chat_outbox_images WHERE outbox_id=remote_chat_outbox.id) AS images
    FROM remote_chat_outbox
    WHERE agent_id = ? AND (status = 'pending' OR (status = 'running' AND updated_at < ?))
    ORDER BY created_at ASC
    LIMIT 1
  `).get(agentId, staleCutoff) as { nativeId?: string; id: string; sessionId: string; prompt: string; createdAt: string; images: string | null } | undefined;
  if (!row || (row.images && !acceptsImages)) return null;
  const { images, ...message } = row;
  db.sqlite.prepare(
    `UPDATE remote_chat_outbox SET status = 'running', updated_at = ? WHERE id = ?`,
  ).run(now, row.id);
  return { ...message, imageIds: images ? JSON.parse(images) as string[] : [] };
}

export function completeRemoteChatOutbox(
  db: DbHandle,
  agentId: string,
  input: { id: string; sessionId?: string; replyId?: string; reply?: string; error?: string },
): { ok: boolean } {
  ensureRemoteChatTables(db);
  const now = new Date().toISOString();
  const existing = db.sqlite.prepare(
    'SELECT id, status, session_id AS sessionId FROM remote_chat_outbox WHERE id = ? AND agent_id = ?',
  ).get(input.id, agentId) as { id: string; sessionId: string; status: string } | undefined;
  if (!existing || (input.sessionId && input.sessionId !== existing.sessionId)) return { ok: false };
  if (existing.status !== 'running') return { ok: ['done', 'failed'].includes(existing.status) };
  const sessionId = existing.sessionId;
  const status = input.error ? 'failed' : 'done';
  db.sqlite.transaction(() => {
    db.sqlite.prepare(
      'UPDATE remote_chat_outbox SET status = ?, reply = ?, error = ?, updated_at = ? WHERE id = ?',
    ).run(status, input.reply ?? null, input.error ?? null, now, existing.id);
    db.sqlite.prepare('DELETE FROM remote_chat_outbox_images WHERE outbox_id=?').run(existing.id);
    const text = input.error ? `（远程执行失败：${input.error}）` : (input.reply ?? '').trim();
    if (text) {
      db.sqlite.prepare(
        `INSERT OR IGNORE INTO remote_chat_messages (id, agent_id, session_id, role, content, created_at)
         VALUES (?, ?, ?, 'assistant', ?, ?)`,
      ).run(input.replyId && !input.error ? messageKey(agentId, sessionId, input.replyId) : `rmsg-${existing.id}-reply`, agentId, sessionId, text.slice(0, 32_000), now);
      db.sqlite.prepare(
        'UPDATE remote_chat_sessions SET updated_at = ? WHERE agent_id = ? AND session_id = ?',
      ).run(now, agentId, sessionId);
    }
  })();
  return { ok: true };
}

export class RemoteWorkerChat {
  readonly mode = 'managed' as const;
  readonly canCreate = true;
  get detail() {
    return chatBridgeReady(this.db, this.agent.id) ? '远程会话桥接在线，已收到持续轮询。'
      : '未检测到远程会话的持续轮询。请检查桥接插件授权并重启远端 DSH，排队消息会保留。';
  }
  readonly settingsScope = 'agent' as const;
  private readonly db: DbHandle;
  private readonly agent: AgentRecord;

  constructor(db: DbHandle, agent: AgentRecord) {
    this.db = db;
    this.agent = agent;
    ensureRemoteChatTables(db);
  }

  private defaultSettings(): NativeChatSettings {
    return {
      models: [],
      ...(this.agent.modelRef ? { currentModel: this.agent.modelRef } : {}),
    };
  }

  async settings(): Promise<NativeChatSettings> {
    return this.defaultSettings();
  }

  async prepareNewSession(): Promise<{ session: NativeChatSummary; settings: NativeChatSettings }> {
    const id = `session-remote-${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    this.db.sqlite.prepare(
      `INSERT INTO remote_chat_sessions (agent_id, session_id, title, cwd, updated_at)
       VALUES (?, ?, '新远程会话', '', ?)`,
    ).run(this.agent.id, id, now);
    return {
      session: {
        id,
        title: '新远程会话',
        cwd: '',
        updatedAt: now,
      },
      settings: this.defaultSettings(),
    };
  }

  async list(): Promise<NativeChatSummary[]> {
    const rows = this.db.sqlite.prepare(
      `SELECT session_id AS id, title, cwd, updated_at AS updatedAt
       FROM remote_chat_sessions
       WHERE agent_id = ?
       ORDER BY updated_at DESC
       LIMIT 100`,
    ).all(this.agent.id) as Array<{ id: string; title: string; cwd: string; updatedAt: string }>;
    return rows.map((row) => ({
      id: row.id,
      title: row.title || '远程会话',
      cwd: row.cwd || '',
      updatedAt: row.updatedAt,
    }));
  }

  async read(id: string): Promise<NativeChatSnapshot> {
    const row = this.db.sqlite.prepare(
      `SELECT session_id AS id, title, cwd, updated_at AS updatedAt
       FROM remote_chat_sessions
       WHERE agent_id = ? AND session_id = ?`,
    ).get(this.agent.id, id) as { id: string; title: string; cwd: string; updatedAt: string } | undefined;
    const now = new Date().toISOString();
    const msgs = this.db.sqlite.prepare(
      `SELECT id, role, content, created_at AS createdAt
       FROM remote_chat_messages
       WHERE agent_id = ? AND session_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 200`,
    ).all(this.agent.id, id) as Array<{ id: string; role: string; content: string; createdAt: string }>;
    const pending = this.db.sqlite.prepare(
      `SELECT COUNT(*) AS n, SUM(status='pending') AS queued FROM remote_chat_outbox
       WHERE agent_id = ? AND session_id = ? AND status IN ('pending', 'running')`,
    ).get(this.agent.id, id) as { n: number; queued: number };
    const messages: NativeChatMessage[] = msgs.reverse().map((m) => ({
      id: m.id,
      role: m.role === 'user' ? 'user' : 'assistant',
      content: m.content,
      status: 'done',
      createdAt: m.createdAt,
    }));
    return {
      session: {
        id,
        title: row?.title || '远程会话',
        cwd: row?.cwd || '',
        updatedAt: row?.updatedAt || now,
      },
      messages,
      busy: pending.n > 0,
      hasQueuedMessages: pending.queued > 0,
    };
  }

  async send(input: NativeChatTurn): Promise<void> {
    const now = new Date().toISOString();
    const sessionId = input.sessionId || `session-remote-${randomUUID().slice(0, 12)}`;
    const title = input.prompt.trim().replace(/\s+/g, ' ').slice(0, 48) || '远程会话';
    this.db.sqlite.transaction(() => {
      this.db.sqlite.prepare(
        `INSERT INTO remote_chat_sessions (agent_id, session_id, title, cwd, updated_at)
         VALUES (?, ?, ?, '', ?)
         ON CONFLICT(agent_id, session_id) DO UPDATE SET
           title = CASE WHEN remote_chat_sessions.title = '新远程会话' THEN excluded.title ELSE remote_chat_sessions.title END,
           updated_at = excluded.updated_at`,
      ).run(this.agent.id, sessionId, title, now);
      const outboxId = `rout-${randomUUID()}`;
      this.db.sqlite.prepare(
        `INSERT INTO remote_chat_messages (id, agent_id, session_id, role, content, created_at)
         VALUES (?, ?, ?, 'user', ?, ?)`,
      ).run(`rmsg-${outboxId}-user`, this.agent.id, sessionId, input.prompt.trim(), now);
      this.db.sqlite.prepare(
        `INSERT INTO remote_chat_outbox (id, agent_id, session_id, prompt, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      ).run(outboxId, this.agent.id, sessionId, input.prompt.trim(), now, now);
      if (input.images?.length) {
        this.db.sqlite.prepare('INSERT INTO remote_chat_outbox_images (outbox_id, images) VALUES (?, ?)')
          .run(outboxId, JSON.stringify(input.images.map(image => image.id)));
      }
    })();
    input.onSession({ id: sessionId, title, cwd: '', updatedAt: now });
    input.onQueued?.();
  }
}
