import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';

export type RemoteSteerReady = { id: string; token: string };
type AttachmentRef = { id: string; name: string; type: string };
type SteerRow = {
  id: string; parentId: string; sessionId: string; token: string; text: string;
  filesJson: string; status: string; createdAt: string; expiresAt: number;
};

const FRESH_MS = 30_000;
const DELIVERY_MS = 120_000;

function ensure(db: DbHandle) {
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_steer_ready (
    agent_id TEXT NOT NULL, parent_id TEXT NOT NULL, token TEXT NOT NULL, seen_at INTEGER NOT NULL,
    PRIMARY KEY(agent_id,parent_id)
  );
  CREATE TABLE IF NOT EXISTS remote_steer_messages (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, parent_id TEXT NOT NULL, session_id TEXT NOT NULL,
    token TEXT NOT NULL, text TEXT NOT NULL, files_json TEXT NOT NULL,
    status TEXT NOT NULL, created_at TEXT NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_remote_steer_pending ON remote_steer_messages(agent_id,status,parent_id);`);
}

export function remoteSteerToken(db: DbHandle, agentId: string, parentId: string): string | undefined {
  ensure(db);
  const row = db.sqlite.prepare(`SELECT r.token FROM remote_steer_ready r
    JOIN remote_chat_outbox o ON o.id=r.parent_id AND o.agent_id=r.agent_id
    WHERE r.agent_id=? AND r.parent_id=? AND r.seen_at>? AND o.status='running' AND o.cancel_requested=0`)
    .get(agentId, parentId, Date.now() - FRESH_MS) as { token: string } | undefined;
  return row?.token;
}

// Readiness is bound to one native runner invocation, not merely a session id.
export function pollRemoteSteers(db: DbHandle, agentId: string, ready: RemoteSteerReady[]) {
  ensure(db);
  const now = Date.now();
  const running = db.sqlite.prepare("SELECT 1 FROM remote_chat_outbox WHERE id=? AND agent_id=? AND status='running' AND cancel_requested=0");
  const upsert = db.sqlite.prepare(`INSERT INTO remote_steer_ready VALUES (?,?,?,?)
    ON CONFLICT(agent_id,parent_id) DO UPDATE SET token=excluded.token, seen_at=excluded.seen_at`);
  return db.sqlite.transaction(() => {
    db.sqlite.prepare('DELETE FROM remote_steer_ready WHERE agent_id=?').run(agentId);
    for (const row of ready) if (running.get(row.id, agentId)) upsert.run(agentId, row.id, row.token, now);
    const rows = db.sqlite.prepare(`SELECT m.id,m.parent_id AS parentId,m.session_id AS sessionId,m.token,m.text,
      m.files_json AS filesJson,m.status,m.created_at AS createdAt,m.expires_at AS expiresAt
      FROM remote_steer_messages m JOIN remote_steer_ready r
      ON r.agent_id=m.agent_id AND r.parent_id=m.parent_id AND r.token=m.token
      WHERE m.agent_id=? AND m.status IN ('pending','delivering') AND m.expires_at>?
      ORDER BY m.created_at LIMIT 20`).all(agentId, now) as SteerRow[];
    for (const row of rows) db.sqlite.prepare("UPDATE remote_steer_messages SET status='delivering' WHERE id=? AND status='pending'").run(row.id);
    return rows.map(({ id, parentId, sessionId, token, text, filesJson }) =>
      ({ id, parentId, sessionId, token, text, files: JSON.parse(filesJson) as AttachmentRef[] }));
  })();
}

export async function sendRemoteSteer(db: DbHandle, agentId: string, sessionId: string, parentId: string, token: string,
  text: string, files: AttachmentRef[]): Promise<string | undefined> {
  ensure(db);
  const parent = db.sqlite.prepare("SELECT session_id AS sessionId FROM remote_chat_outbox WHERE id=? AND agent_id=? AND status='running' AND cancel_requested=0")
    .get(parentId, agentId) as { sessionId: string } | undefined;
  if (parent?.sessionId !== sessionId || remoteSteerToken(db, agentId, parentId) !== token) return undefined;
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const expiresAt = Date.now() + DELIVERY_MS;
  db.sqlite.prepare('INSERT INTO remote_steer_messages VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, agentId, parentId, sessionId, token, text, JSON.stringify(files), 'pending', createdAt, expiresAt);
  while (true) {
    const row = db.sqlite.prepare('SELECT status FROM remote_steer_messages WHERE id=?').get(id) as { status: string } | undefined;
    if (row?.status === 'accepted') return 'rsteer-' + id;
    if (row?.status === 'rejected') return undefined;
    if (row?.status === 'unknown') throw appError('CONFLICT', '远程插话回执未确认，请核对原会话');
    const active = remoteSteerToken(db, agentId, parentId) === token;
    if (!active || Date.now() >= expiresAt) {
      // A command that was never offered can be rejected safely. If a worker
      // already received it, a late acknowledgement must never lead to replay.
      if (row?.status === 'pending') {
        const changed = db.sqlite.prepare("UPDATE remote_steer_messages SET status='rejected' WHERE id=? AND status='pending'").run(id);
        if (changed.changes) return undefined;
      }
      if (Date.now() >= expiresAt) throw appError('CONFLICT', '远程插话回执超时，请核对原会话');
    }
    await new Promise<void>(resolve => setTimeout(resolve, 200));
  }
}

export function acceptRemoteSteer(db: DbHandle, agentId: string, id: string, token: string,
  outcome: 'accepted' | 'rejected' | 'unknown') {
  ensure(db);
  return db.sqlite.transaction(() => {
    const row = db.sqlite.prepare(`SELECT id,parent_id AS parentId,session_id AS sessionId,token,text,
      files_json AS filesJson,status,created_at AS createdAt,expires_at AS expiresAt FROM remote_steer_messages
      WHERE id=? AND agent_id=? AND token=?`).get(id, agentId, token) as SteerRow | undefined;
    if (!row) return { ok: false };
    if (row.status === outcome) return { ok: true };
    if (row.status !== 'delivering') return { ok: false };
    db.sqlite.prepare('UPDATE remote_steer_messages SET status=? WHERE id=?').run(outcome, id);
    if (outcome === 'accepted') {
      db.sqlite.prepare(`INSERT OR IGNORE INTO remote_chat_messages (id,agent_id,session_id,role,content,created_at)
        VALUES (?,?,?,'user',?,?)`).run('rsteer-' + id, agentId, row.sessionId, row.text, row.createdAt);
      db.sqlite.prepare('UPDATE remote_chat_sessions SET updated_at=MAX(updated_at,?) WHERE agent_id=? AND session_id=?')
        .run(row.createdAt, agentId, row.sessionId);
    }
    return { ok: true };
  })();
}

export function canReadRemoteSteerFile(db: DbHandle, agentId: string, id: string, token: string, fileId: string): boolean {
  ensure(db);
  const row = db.sqlite.prepare("SELECT files_json AS filesJson,parent_id AS parentId FROM remote_steer_messages WHERE id=? AND agent_id=? AND token=? AND status='delivering' AND expires_at>?")
    .get(id, agentId, token, Date.now()) as { filesJson: string; parentId: string } | undefined;
  return !!row && remoteSteerToken(db, agentId, row.parentId) === token &&
    (JSON.parse(row.filesJson) as AttachmentRef[]).some(file => file.id === fileId);
}
