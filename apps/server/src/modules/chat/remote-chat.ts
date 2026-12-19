import { createHash, randomUUID } from 'node:crypto';
import type { NativeChatMessage, NativeChatSettings, NativeChatSnapshot, NativeChatSummary, NativeChatTurn } from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import { runInBatches } from '../../lib/background-queue.ts';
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
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_outbox_options (
    outbox_id TEXT PRIMARY KEY,
    model TEXT,
    effort TEXT,
    remote_git TEXT
  )`);
  const optionCols = db.sqlite.prepare("PRAGMA table_info('remote_chat_outbox_options')").all() as Array<{ name: string }>;
  if (!optionCols.some((col) => col.name === 'remote_git')) {
    db.sqlite.exec('ALTER TABLE remote_chat_outbox_options ADD COLUMN remote_git TEXT');
  }
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_models (
    agent_id TEXT PRIMARY KEY,
    models_json TEXT NOT NULL,
    current_model TEXT,
    updated_at TEXT NOT NULL
  )`);
  db.sqlite.exec('CREATE INDEX IF NOT EXISTS idx_remote_chat_outbox_agent ON remote_chat_outbox (agent_id, status, created_at)');
}

export interface RemoteModelOption {
  id: string;
  label?: string;
  description?: string;
  group?: string;
  efforts?: Array<{ id: string; label: string; description?: string }>;
  defaultEffort?: string;
}

export function normalizeRemoteModels(
  input: ReadonlyArray<string | RemoteModelOption>,
): NativeChatSettings['models'] {
  const seen = new Map<string, NativeChatSettings['models'][number]>();
  for (const item of input) {
    if (typeof item === 'string') {
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.set(id, { id, label: id, efforts: [] });
      continue;
    }
    const id = item?.id?.trim();
    if (!id) continue;
    const efforts = Array.isArray(item.efforts)
      ? item.efforts
          .filter((e) => e && typeof e.id === 'string' && e.id.trim())
          .map((e) => ({
            id: e.id.trim(),
            label: (e.label?.trim() || e.id.trim()),
            ...(e.description?.trim() ? { description: e.description.trim() } : {}),
          }))
      : [];
    seen.set(id, {
      id,
      label: item.label?.trim() || id,
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      ...(item.group?.trim() ? { group: item.group.trim() } : {}),
      efforts,
      ...(item.defaultEffort?.trim() ? { defaultEffort: item.defaultEffort.trim() } : {}),
    });
  }
  return [...seen.values()];
}

export function saveRemoteChatModels(
  db: DbHandle,
  agentId: string,
  models: ReadonlyArray<string | RemoteModelOption>,
  currentModel?: string | null,
): NativeChatSettings['models'] {
  ensureRemoteChatTables(db);
  const normalized = normalizeRemoteModels(models);
  const now = new Date().toISOString();
  const cleanCurrent = currentModel?.trim() || null;
  if (normalized.length > 0 || cleanCurrent) {
    db.sqlite.prepare(`
      INSERT INTO remote_chat_models (agent_id, models_json, current_model, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        models_json = CASE WHEN excluded.models_json <> '[]' THEN excluded.models_json ELSE remote_chat_models.models_json END,
        current_model = COALESCE(excluded.current_model, remote_chat_models.current_model),
        updated_at = excluded.updated_at
    `).run(agentId, JSON.stringify(normalized), cleanCurrent, now);
  }
  if (normalized.length > 0) {
    const existing = db.sqlite.prepare('SELECT available_models, model_ref FROM agents WHERE id = ?')
      .get(agentId) as { available_models: string | null; model_ref: string | null } | undefined;
    if (existing) {
      let currentList: string[] = [];
      try {
        const parsed = JSON.parse(existing.available_models || '[]') as unknown;
        if (Array.isArray(parsed)) currentList = parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      } catch { /* ignore malformed JSON */ }
      const merged = [...new Set([...normalized.map((m) => m.id), ...currentList])].slice(0, 120);
      const nextModelRef = existing.model_ref?.trim() || cleanCurrent || normalized[0]?.id || null;
      db.sqlite.prepare('UPDATE agents SET available_models = ?, model_ref = COALESCE(NULLIF(model_ref, \'\'), ?), updated_at = ? WHERE id = ?')
        .run(JSON.stringify(merged), nextModelRef, now, agentId);
    }
  }
  return normalized;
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

export interface RemoteChatSyncOptions {
  /** 每批落库的写操作数（默认 40，限制在 1～50）；批次间让出事件循环。 */
  batchSize?: number;
  /** 批次间让步函数，默认 setImmediate；测试可注入计数替身。 */
  yieldFn?: () => Promise<void>;
}

export async function syncRemoteChatSessions(
  db: DbHandle,
  agentId: string,
  sessions: RemoteSyncSessionInput[],
  options: RemoteChatSyncOptions = {},
): Promise<{ sessions: number; messages: number }> {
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
  // TAN-11223：不再把所有会话/消息放进一个长事务；按 20～50 条写操作小批次提交，
  // 批次之间 setImmediate 让出事件循环，前台读接口可以在批次间隙被响应。
  const batchSize = Math.max(1, Math.min(50, Math.floor(options.batchSize ?? 40)));
  const pending: Array<() => void> = [];
  for (const s of sessions) {
    const link = db.sqlite.prepare('SELECT session_id FROM remote_chat_links WHERE agent_id=? AND native_id=?')
      .get(agentId, s.sessionId) as { session_id: string } | undefined;
    const sessionId = link?.session_id ?? s.sessionId;
    const title = s.title.slice(0, 120) || '远程会话';
    const cwd = (s.cwd ?? '').slice(0, 500);
    const updatedAt = s.updatedAt || now;
    pending.push(() => {
      upsertSession.run(agentId, sessionId, title, cwd, updatedAt);
    });
    for (const m of s.messages ?? []) {
      const id = messageKey(agentId, sessionId, m.id);
      const content = m.content.slice(0, 32_000);
      const createdAt = m.createdAt || now;
      pending.push(() => {
        msgCount += insertMsg.run(id, agentId, sessionId, m.role, content, createdAt).changes;
      });
    }
  }
  await runInBatches(pending, batchSize, (batch) => {
    db.sqlite.transaction(() => {
      for (const write of batch) write();
    })();
  }, options.yieldFn);
  return { sessions: sessions.length, messages: msgCount };
}

export interface RemoteGitContext {
  remoteUrl: string;
  base: string;
  branch: string;
}

export interface PolledRemoteChatMessage {
  nativeId?: string;
  id: string;
  sessionId: string;
  prompt: string;
  createdAt: string;
  imageIds: string[];
  model?: string;
  effort?: string;
  remoteGit?: RemoteGitContext;
}

export function renewRemoteChatOutbox(
  db: DbHandle,
  agentId: string,
  id: string,
): { ok: boolean } {
  ensureRemoteChatTables(db);
  const now = new Date().toISOString();
  const res = db.sqlite.prepare(
    `UPDATE remote_chat_outbox SET updated_at = ? WHERE id = ? AND agent_id = ? AND status = 'running'`,
  ).run(now, id, agentId);
  return { ok: res.changes > 0 };
}

export function pollRemoteChatOutboxBatch(
  db: DbHandle,
  agentId: string,
  bridgeV2 = false,
  busy = false,
  acceptsImages = false,
  options: { maxMessages?: number; activeSessionIds?: string[] } = {},
): PolledRemoteChatMessage[] {
  ensureRemoteChatTables(db);
  const now = new Date().toISOString();
  if (bridgeV2) {
    db.sqlite.prepare(`INSERT INTO remote_chat_presence(agent_id,first_poll,last_poll) VALUES(?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET first_poll=CASE WHEN last_poll < ? THEN excluded.first_poll ELSE first_poll END,
      last_poll=excluded.last_poll`).run(agentId, now, now, new Date(Date.now() - 45_000).toISOString());
  }
  const limit = Math.max(1, Math.min(100, Math.floor(options.maxMessages ?? 1)));
  if (busy || limit <= 0) return [];
  const activeSessions = new Set(options.activeSessionIds ?? []);
  // 超时 5 分钟仍未收到心跳的 running 消息允许重新领走
  const staleCutoff = new Date(Date.now() - 5 * 60_000).toISOString();
  const rows = db.sqlite.prepare(`
    SELECT id, session_id AS sessionId, prompt, created_at AS createdAt,
      (SELECT native_id FROM remote_chat_links l WHERE l.agent_id=remote_chat_outbox.agent_id
       AND l.session_id=remote_chat_outbox.session_id) AS nativeId,
      (SELECT images FROM remote_chat_outbox_images WHERE outbox_id=remote_chat_outbox.id) AS images,
      (SELECT model FROM remote_chat_outbox_options WHERE outbox_id=remote_chat_outbox.id) AS model,
      (SELECT effort FROM remote_chat_outbox_options WHERE outbox_id=remote_chat_outbox.id) AS effort,
      (SELECT remote_git FROM remote_chat_outbox_options WHERE outbox_id=remote_chat_outbox.id) AS remoteGit
    FROM remote_chat_outbox
    WHERE agent_id = ? AND (status = 'pending' OR (status = 'running' AND updated_at < ?))
    ORDER BY created_at ASC
    LIMIT ?
  `).all(agentId, staleCutoff, Math.max(limit * 4, 24)) as Array<{
    nativeId?: string;
    id: string;
    sessionId: string;
    prompt: string;
    createdAt: string;
    images: string | null;
    model: string | null;
    effort: string | null;
    remoteGit: string | null;
  }>;
  if (!rows.length) return [];
  const claimed: PolledRemoteChatMessage[] = [];
  const markRunning = db.sqlite.prepare(
    `UPDATE remote_chat_outbox SET status = 'running', updated_at = ? WHERE id = ?`,
  );
  db.sqlite.transaction(() => {
    for (const row of rows) {
      if (claimed.length >= limit) break;
      if (activeSessions.has(row.sessionId)) continue;
      if (row.images && !acceptsImages) continue;
      activeSessions.add(row.sessionId);
      markRunning.run(now, row.id);
      const { images, model, effort, remoteGit, ...message } = row;
      let parsedGit: RemoteGitContext | undefined;
      if (remoteGit) {
        try {
          const parsed = JSON.parse(remoteGit) as Partial<RemoteGitContext>;
          if (parsed?.remoteUrl && parsed?.base && parsed?.branch) {
            parsedGit = { remoteUrl: parsed.remoteUrl, base: parsed.base, branch: parsed.branch };
          }
        } catch { /* ignore malformed metadata */ }
      }
      claimed.push({
        ...message,
        imageIds: images ? JSON.parse(images) as string[] : [],
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(parsedGit ? { remoteGit: parsedGit } : {}),
      });
    }
  })();
  return claimed;
}

export function pollRemoteChatOutbox(
  db: DbHandle,
  agentId: string,
  bridgeV2 = false,
  busy = false,
  acceptsImages = false,
): PolledRemoteChatMessage | null {
  return pollRemoteChatOutboxBatch(db, agentId, bridgeV2, busy, acceptsImages, { maxMessages: 1 })[0] ?? null;
}

export async function waitForRemoteChatOutbox(
  db: DbHandle,
  agentId: string,
  outboxId: string,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    pollMs?: number;
    onAccepted?: () => void;
    onProgress?: (event: { kind: 'tool' | 'text' | 'status'; detail?: string }) => void;
  } = {},
): Promise<{ reply: string }> {
  const pollMs = Math.max(50, options.pollMs ?? 500);
  const deadline = options.timeoutMs && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Date.now() + options.timeoutMs
    : Number.POSITIVE_INFINITY;
  let accepted = false;
  let lastUpdatedAt = '';
  const stmt = db.sqlite.prepare(
    'SELECT status, reply, error, updated_at AS updatedAt FROM remote_chat_outbox WHERE id = ? AND agent_id = ?',
  );
  while (true) {
    if (options.signal?.aborted) {
      db.sqlite.prepare(
        `UPDATE remote_chat_outbox SET status = 'failed', error = '已取消', updated_at = ?
         WHERE id = ? AND agent_id = ? AND status = 'pending'`,
      ).run(new Date().toISOString(), outboxId, agentId);
      throw options.signal.reason instanceof Error ? options.signal.reason : new Error('已取消远程会话等待');
    }
    const row = stmt.get(outboxId, agentId) as
      { status: string; reply: string | null; error: string | null; updatedAt: string } | undefined;
    if (!row) throw new Error('远程会话队列记录不存在');
    if (row.status === 'running') {
      if (!accepted) {
        accepted = true;
        lastUpdatedAt = row.updatedAt;
        options.onAccepted?.();
        options.onProgress?.({ kind: 'tool', detail: 'remote-accepted' });
      } else if (row.updatedAt !== lastUpdatedAt) {
        lastUpdatedAt = row.updatedAt;
        options.onProgress?.({ kind: 'tool', detail: 'remote-running' });
      }
    } else if (row.status === 'done') {
      if (!accepted) options.onAccepted?.();
      return { reply: (row.reply ?? '').trim() };
    } else if (row.status === 'failed') {
      throw new Error(row.error?.trim() || '远程智能体执行失败');
    }
    if (Date.now() >= deadline) {
      throw new Error('等待远程智能体回复超时');
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, pollMs);
      timer.unref?.();
      if (options.signal) {
        const onAbort = () => { clearTimeout(timer); resolve(); };
        if (options.signal.aborted) { clearTimeout(timer); resolve(); return; }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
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
    db.sqlite.prepare('DELETE FROM remote_chat_outbox_options WHERE outbox_id=?').run(existing.id);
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
    const reported = this.db.sqlite.prepare(
      'SELECT models_json AS modelsJson, current_model AS currentModel FROM remote_chat_models WHERE agent_id = ?',
    ).get(this.agent.id) as { modelsJson: string; currentModel: string | null } | undefined;
    let models: NativeChatSettings['models'] = [];
    if (reported?.modelsJson) {
      try {
        const parsed = JSON.parse(reported.modelsJson) as unknown;
        if (Array.isArray(parsed)) models = normalizeRemoteModels(parsed as Array<string | RemoteModelOption>);
      } catch { /* ignore */ }
    }
    const agentRow = this.db.sqlite.prepare(
      'SELECT available_models AS availableModels, model_ref AS modelRef FROM agents WHERE id = ?',
    ).get(this.agent.id) as { availableModels: string | null; modelRef: string | null } | undefined;
    if (!models.length && agentRow?.availableModels) {
      try {
        const parsed = JSON.parse(agentRow.availableModels) as unknown;
        if (Array.isArray(parsed)) models = normalizeRemoteModels(parsed as Array<string | RemoteModelOption>);
      } catch { /* ignore */ }
    }
    const currentModel = reported?.currentModel?.trim() || agentRow?.modelRef?.trim() || this.agent.modelRef?.trim() || models[0]?.id;
    return {
      models,
      ...(currentModel ? { currentModel } : {}),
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
    const outboxId = `rout-${randomUUID()}`;
    this.db.sqlite.transaction(() => {
      this.db.sqlite.prepare(
        `INSERT INTO remote_chat_sessions (agent_id, session_id, title, cwd, updated_at)
         VALUES (?, ?, ?, '', ?)
         ON CONFLICT(agent_id, session_id) DO UPDATE SET
           title = CASE WHEN remote_chat_sessions.title = '新远程会话' THEN excluded.title ELSE remote_chat_sessions.title END,
           updated_at = excluded.updated_at`,
      ).run(this.agent.id, sessionId, title, now);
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
      if (input.model?.trim() || input.effort?.trim() || input.remoteGit) {
        this.db.sqlite.prepare('INSERT INTO remote_chat_outbox_options (outbox_id, model, effort, remote_git) VALUES (?, ?, ?, ?)')
          .run(outboxId, input.model?.trim() || null, input.effort?.trim() || null,
            input.remoteGit ? JSON.stringify(input.remoteGit) : null);
      }
    })();
    input.onSession({ id: sessionId, title, cwd: '', updatedAt: now });
    if (!input.waitForReply) {
      input.onQueued?.();
      return;
    }
    // 轮巡/同步调用方显式要求等待回执时，阻塞等待远端桥接执行完成并回传正文。
    const { reply } = await waitForRemoteChatOutbox(this.db, this.agent.id, outboxId, {
      signal: input.signal,
      timeoutMs: input.timeoutMs,
      onAccepted: input.onAccepted,
      onProgress: input.onProgress,
    });
    if (reply) {
      if (input.onFinalText) input.onFinalText(reply);
      else input.onDelta(reply);
    }
  }
}
