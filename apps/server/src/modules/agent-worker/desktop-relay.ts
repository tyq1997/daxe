import { createHmac, createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import type { CloudTokenManager } from '../auth/cloud-session.ts';
import { openPacket, seal } from '../chat/dsh-remote-bridge.mjs';
import { platformForBridgePacket, readAgentRemotePlatform, readRemoteBridgeSource } from '../chat/remote-bridges.ts';
import { base, channelOf, exchange } from './relay-hub.ts';

const methods = ['heartbeat', 'claim', 'report', 'chat/sync', 'chat/poll', 'chat/bind', 'chat/reply',
  'chat/heartbeat', 'chat/steer-reply', 'chat/steer-file', 'git/credential', 'memory/search', 'memory/remember', 'auth/status', 'auth/poll', 'mcp', 'bridge/update'] as const;
const request = z.object({
  id: z.string().uuid(), agentId: z.string().min(1).max(160), at: z.number().int(),
  path: z.enum(methods), body: z.record(z.string(), z.unknown()),
}).strict();
const tables = (db: DbHandle) => {
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS local_worker_relays (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
    team_id TEXT NOT NULL, channel TEXT NOT NULL UNIQUE, token TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS worker_relay_receipts (
    channel TEXT NOT NULL, request_id TEXT NOT NULL, expires INTEGER NOT NULL,
    PRIMARY KEY(channel, request_id)
  )`);
};
const derive = (token: string, purpose: string) =>
  createHmac('sha256', token).update('daxe/relay/v4/' + purpose).digest('base64url');
export function setWorkerRelay(db: DbHandle, id: string, token?: string) {
  tables(db);
  db.sqlite.prepare('DELETE FROM local_worker_relays WHERE agent_id=?').run(id);
  if (!token) return;
  const channel = channelOf(derive(token, 'host'));
  db.sqlite.prepare(`INSERT INTO local_worker_relays(agent_id, team_id, channel, token)
    SELECT id, team_id, ?, ? FROM agents WHERE id=?`).run(channel, token, id);
  return { channel, key: derive(token, 'client'), mcpKey: derive(token, 'loopback') };
}
const select = `SELECT r.agent_id AS id, r.channel, r.token, k.token_hash AS hash
  FROM local_worker_relays r JOIN agents a ON a.id=r.agent_id AND r.team_id=a.team_id
  JOIN agent_worker_keys k ON k.agent_id=r.agent_id WHERE a.enabled=1 AND a.adapter_type='external'`;
type Row = { id: string; channel: string; token: string; hash: string };
const valid = (r: Row) => createHash('sha256').update(r.token).digest('hex') === r.hash;
type Entry = { until: number; result: Promise<string>; bytes: number };

// All business operations still traverse the desktop Worker API, including
// its team binding, credential revocation, MCP policy and lease checks.
export function registerDesktopRelay(app: FastifyInstance, db: () => DbHandle,
    session?: Pick<CloudTokenManager, 'requestWithAuth'>) {
  const cache = new Map<string, Entry>();
  let size = 0;
  let stopped = false;
  const prune = () => {
    const now = Date.now();
    for (const [key, entry] of cache) {
      if (entry.bytes && (entry.until <= now || size > 48 * 1024 * 1024)) {
        cache.delete(key);
        size -= entry.bytes;
      }
    }
  };
  const handle = async (channel: string, packet: string) => {
    const store = db();
    const row = store.sqlite.prepare(select + ' AND r.channel=?').get(channel) as Row | undefined;
    if (stopped || !row || !valid(row)) return '';
    // TAN-11237：4 类平台桥接包按 packet 表驱动分发；未知 packet 仍按加密请求解析。
    const bridgePlatform = platformForBridgePacket(packet);
    if (bridgePlatform) return readRemoteBridgeSource(bridgePlatform);
    const key = derive(row.token, 'client');
    let data;
    try { data = request.parse(openPacket(key, 'request', packet)); } catch { return ''; }
    const now = Date.now();
    if (data.agentId !== row.id || Math.abs(now - data.at) > 120000) return '';
    const wrap = (status: number, body: string, type = 'application/json') =>
      seal(key, 'response', { id: data.id, agentId: row.id, status, type, data: body });
    const index = channel + ':' + data.id;
    prune();
    const seen = cache.get(index);
    if (seen) return seen.result;
    if (cache.size >= 4096) return wrap(429, '');
    // Record before dispatch. A lost LAN response can be collected over HTTPS.
    // After restart or cache eviction a duplicate is refused, never re-executed.
    if (!store.sqlite.prepare(`INSERT OR IGNORE INTO worker_relay_receipts(channel,request_id,expires)
      VALUES(?,?,?)`).run(channel, data.id, data.at + 120001).changes) return wrap(409, '');
    const run = async () => {
      try {
        // Updates travel inside the authenticated, replay-protected envelope, never via the
        // unauthenticated bootstrap download. Only serve the platform paired to this worker.
        if (data.path === 'bridge/update') {
          // Early v4 DSH pairings used the worker-key default and have no marker.
          const platform = readAgentRemotePlatform(store, row.id) ?? 'dsh';
          if (platform !== data.body['platform']) return wrap(403, '');
          const current = data.body['revision'];
          const digest = data.body['sha256'];
          if (typeof current !== 'number' || !Number.isSafeInteger(current) || current < 1 ||
              typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return wrap(400, '');
          const source = readRemoteBridgeSource(platform);
          const header = '// Daxe-Bridge: ' + platform + ' ';
          if (!source.startsWith(header)) return wrap(500, '');
          const revision = Number(source.slice(header.length, source.indexOf('\n')));
          if (!Number.isSafeInteger(revision) || revision <= current) return wrap(204, '');
          // Repackaging an unchanged bridge should not restart it.
          const sameBuild = source.replace(header + revision, header + current);
          if (createHash('sha256').update(sameBuild).digest('hex') === digest) return wrap(204, '');
          const sha256 = createHash('sha256').update(source).digest('hex');
          return wrap(200, JSON.stringify({ platform, revision, sha256, source }));
        }
        const res = await app.inject({ method: 'POST', url: '/api/agent-worker/' + data.path,
          headers: { host: '127.0.0.1', authorization: 'Bearer ' + row.token,
            accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
          payload: data.body });
        return wrap(res.statusCode, res.body, String(res.headers['content-type'] ?? 'application/json'));
      } catch { return wrap(502, ''); }
    };
    const entry = { result: run(), bytes: 0, until: now + 60000 };
    cache.set(index, entry);
    const result = await entry.result;
    entry.bytes = result.length;
    size += result.length;
    prune();
    return result;
  };

  app.post(base + '/direct', { bodyLimit: 3 * 1024 * 1024 }, async (req, reply) => {
    if (process.env['DAEX_MCP_ALLOW_LAN_HTTP'] === '0') return reply.code(403).send();
    const parsed = exchange.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send();
    tables(db());
    const result = await handle(parsed.data.channel, parsed.data.packet);
    if (!result) return reply.code(403).send();
    return reply.header('cache-control', 'no-store').type('text/plain').send(result);
  });

  const running = new Map<string, AbortController>();
  // Outbound HTTPS only. Never accept a proxy destination or headers from a peer.
  async function connect(row: Row, signal: AbortSignal) {
    const host = derive(row.token, 'host');
    const call = (path: string, payload: object) => session!.requestWithAuth(base + path, {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(22000)]), body: JSON.stringify({ host, ...payload }),
    });
    const active = new Set<Promise<void>>();
    const answer = async (ticket: string, packet: string) => {
      const response = await handle(row.channel, packet);
      if (!signal.aborted) {
        const reply = await call('/answer', { ticket, packet: response });
        await reply.body?.cancel();
      }
    };
    let delay = 500;
    while (!signal.aborted) {
      try {
        if (active.size >= 6) { await Promise.race(active); continue; }
        const res = await call('/listen', {});
        if (!res.ok) { await res.body?.cancel(); throw Error('relay unavailable'); }
        delay = 500;
        if (res.status === 204) continue;
        const request = z.object({ ticket: z.string().uuid(), packet: z.string() }).parse(await res.json());
        if (signal.aborted) return;
        const pending = answer(request.ticket, request.packet).catch(() => {}).finally(() => active.delete(pending));
        active.add(pending);
      } catch {
        if (signal.aborted) return;
        if (delay === 500) app.log.debug('云端中继连接中断，等待重连');
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, delay).unref();
          signal.addEventListener('abort', done, { once: true });
        });
        delay = Math.min(15000, delay * 2);
      }
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastSweep = 0;
  const scan = () => {
    if (stopped) return;
    try {
      const store = db();
      if (Date.now() - lastSweep > 30000) {
        tables(store);
        store.sqlite.prepare('DELETE FROM worker_relay_receipts WHERE expires < ?').run(Date.now());
        lastSweep = Date.now();
        prune();
      }
      if (!session) return;
      const rows = (store.sqlite.prepare(select).all() as Row[]).filter(valid);
      for (const [channel, controller] of running) {
        if (!rows.some(r => r.channel === channel)) { controller.abort(); running.delete(channel); }
      }
      for (const row of rows) {
        if (running.has(row.channel)) continue;
        const controller = new AbortController();
        running.set(row.channel, controller);
        void connect(row, controller.signal).catch(() => running.delete(row.channel));
      }
    } catch { app.log.debug('等待远程桥接配置就绪'); }
  };
  app.addHook('onListen', async () => {
    scan();
    timer = setInterval(scan, 3000).unref();
  });
  app.addHook('preClose', async () => {
    stopped = true;
    clearInterval(timer);
    for (const controller of running.values()) controller.abort();
    running.clear();
    cache.clear();
  });
  return scan;
}
