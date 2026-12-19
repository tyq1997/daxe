import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import type { MemoryBackend } from './backend.ts';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.toLowerCase().startsWith('bearer ')) return null;
  const token = header.slice(7).trim();
  return token.length >= 24 && token.length <= 256 ? token : null;
}

export function ensureMemoryRelayTables(db: DbHandle): void {
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS memory_relay_queue (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    agent_name TEXT,
    team_id TEXT,
    session_id TEXT,
    role TEXT NOT NULL DEFAULT 'summary',
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  db.sqlite.exec('CREATE INDEX IF NOT EXISTS idx_memory_relay_queue_token ON memory_relay_queue (token_hash, created_at)');
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS local_memory_relays (
    agent_id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    relay_origin TEXT NOT NULL,
    relay_token TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_synced_at TEXT,
    updated_at TEXT NOT NULL
  )`);
}

const PushItemSchema = z.object({
  role: z.enum(['user', 'assistant', 'summary']).default('summary'),
  content: z.string().trim().min(1).max(16_000),
  sessionId: z.string().trim().max(160).optional(),
});

const PushBodySchema = z.object({
  agentName: z.string().trim().max(120).optional(),
  teamId: z.string().trim().max(120).optional(),
  sessionId: z.string().trim().max(160).optional(),
  role: z.enum(['user', 'assistant', 'summary']).optional(),
  content: z.string().trim().min(1).max(16_000).optional(),
  messages: z.array(PushItemSchema).min(1).max(50).optional(),
}).strict().refine((data) => Boolean(data.content || data.messages?.length), {
  message: 'content 或 messages 至少提供一项',
});

const AckBodySchema = z.object({
  ids: z.array(z.string().trim().min(1).max(120)).min(1).max(200),
}).strict();

export function registerMemoryRelayRoutes(app: FastifyInstance, deps: {
  db: () => DbHandle;
}): void {
  app.post('/api/memory-relay/push', async (request, reply) => {
    const token = bearerToken(request);
    if (!token) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '缺少中转密钥' } });
    const parsed = PushBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: '消息格式不合法' } });
    }
    const db = deps.db();
    ensureMemoryRelayTables(db);
    const tokenHash = sha256(token);
    const now = new Date().toISOString();
    const entries = parsed.data.messages ?? [{
      role: parsed.data.role ?? 'summary',
      content: parsed.data.content!,
      sessionId: parsed.data.sessionId,
    }];
    const insert = db.sqlite.prepare(
      `INSERT INTO memory_relay_queue (id, token_hash, agent_name, team_id, session_id, role, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const ids: string[] = [];
    for (const item of entries) {
      const id = `mrel-${randomUUID()}`;
      ids.push(id);
      insert.run(
        id,
        tokenHash,
        parsed.data.agentName ?? null,
        parsed.data.teamId ?? null,
        item.sessionId ?? parsed.data.sessionId ?? null,
        item.role,
        item.content,
        now,
      );
    }
    return reply.send({ ok: true, queued: ids.length, ids });
  });

  app.get('/api/memory-relay/pull', async (request, reply) => {
    const token = bearerToken(request);
    if (!token) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '缺少中转密钥' } });
    const db = deps.db();
    ensureMemoryRelayTables(db);
    const tokenHash = sha256(token);
    const items = db.sqlite.prepare(
      `SELECT id, agent_name AS agentName, team_id AS teamId, session_id AS sessionId,
              role, content, created_at AS createdAt
       FROM memory_relay_queue
       WHERE token_hash = ?
       ORDER BY created_at ASC LIMIT 50`,
    ).all(tokenHash);
    return reply.header('cache-control', 'no-store').send({ items });
  });

  app.post('/api/memory-relay/ack', async (request, reply) => {
    const token = bearerToken(request);
    if (!token) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '缺少中转密钥' } });
    const parsed = AckBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: '无效 ack 列表' } });
    }
    const db = deps.db();
    ensureMemoryRelayTables(db);
    const tokenHash = sha256(token);
    const del = db.sqlite.prepare('DELETE FROM memory_relay_queue WHERE id = ? AND token_hash = ?');
    let removed = 0;
    for (const id of parsed.data.ids) {
      removed += del.run(id, tokenHash).changes;
    }
    return reply.send({ ok: true, removed });
  });
}

export function registerLocalMemoryRelay(db: DbHandle, input: {
  agentId: string;
  teamId: string;
  relayOrigin: string;
  relayToken: string;
}): void {
  ensureMemoryRelayTables(db);
  const now = new Date().toISOString();
  db.sqlite.prepare(
    `INSERT INTO local_memory_relays (agent_id, team_id, relay_origin, relay_token, enabled, updated_at)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(agent_id) DO UPDATE SET
       team_id = excluded.team_id,
       relay_origin = excluded.relay_origin,
       relay_token = excluded.relay_token,
       enabled = 1,
       updated_at = excluded.updated_at`,
  ).run(input.agentId, input.teamId, input.relayOrigin.replace(/\/+$/, ''), input.relayToken, now);
}

export async function syncLocalMemoryRelaysOnce(deps: {
  db: () => DbHandle;
  memory: () => MemoryBackend;
  fetchImpl?: typeof fetch;
}): Promise<number> {
  const db = deps.db();
  ensureMemoryRelayTables(db);
  const rows = db.sqlite.prepare(
    `SELECT r.agent_id AS agentId, r.team_id AS teamId, r.relay_origin AS relayOrigin,
            r.relay_token AS relayToken, a.name AS agentName
     FROM local_memory_relays r
     JOIN agents a ON a.id = r.agent_id
     WHERE r.enabled = 1 AND a.enabled = 1`,
  ).all() as Array<{
    agentId: string;
    teamId: string;
    relayOrigin: string;
    relayToken: string;
    agentName: string;
  }>;
  if (!rows.length) return 0;
  const fetchFn = deps.fetchImpl ?? fetch;
  const memory = deps.memory();
  let totalSynced = 0;
  for (const row of rows) {
    if (!memory.status(row.teamId).configured) continue;
    try {
      const res = await fetchFn(`${row.relayOrigin}/api/memory-relay/pull`, {
        headers: { Authorization: `Bearer ${row.relayToken}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as {
        items?: Array<{ id: string; agentName?: string | null; sessionId?: string | null; role: string; content: string }>;
      };
      const items = data.items ?? [];
      if (!items.length) continue;
      const ackIds: string[] = [];
      for (const item of items) {
        const prefix = item.role === 'user' ? '用户' : item.role === 'assistant' ? (item.agentName || row.agentName) : '摘要';
        const formatted = `[远程会话 · ${item.agentName || row.agentName}${item.sessionId ? ` · ${item.sessionId}` : ''}] ${prefix}: ${item.content}`;
        await memory.remember(row.teamId, row.agentId, formatted);
        ackIds.push(item.id);
        totalSynced++;
      }
      if (ackIds.length) {
        await fetchFn(`${row.relayOrigin}/api/memory-relay/ack`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Authorization: `Bearer ${row.relayToken}`,
          },
          body: JSON.stringify({ ids: ackIds }),
          signal: AbortSignal.timeout(5000),
        }).catch(() => {});
        db.sqlite.prepare('UPDATE local_memory_relays SET last_synced_at = ? WHERE agent_id = ?')
          .run(new Date().toISOString(), row.agentId);
      }
    } catch {
      // 忽略单次网络波动，下一周期重试
    }
  }
  return totalSynced;
}
