/**
 * TAN-11053 返修回归：设备归属/真实上游、设备隔离授权、坏响应结构化错误、能力后端回读。
 * 所有 HTTP 均为真实本机 TCP；设备隧道使用真实 TunnelRegistry + 假 socket 帧。
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { signToken } from '../auth/tokens.ts';
import { TunnelRegistry } from '../devices/tunnel.ts';
import {
  listUpstreamModels,
  probeProvider,
  type ProbeInput,
} from '../providers/probe.ts';
import { NO_KEY_CREDENTIAL } from '../../lib/self-hosted.ts';

const AUTH_SECRET = 'b07-rework-secret-0123456789abcdef';
const STATIC_TOKEN = 'b07-rework-static-token';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-b07-rework-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 句柄延迟 */
    }
  });
  return dir;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function seedUser(handle: DbHandle, id: string): string {
  const now = new Date().toISOString();
  handle.sqlite
    .prepare(
      `INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at)
       VALUES (?, ?, ?, 'unused', 1, ?, ?)`,
    )
    .run(id, `${id}@example.test`, id, now, now);
  const sessionId = `sess-${randomUUID()}`;
  handle.sqlite
    .prepare(
      `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionId, id, `refresh-${randomUUID()}`, now, now, new Date(Date.now() + 3_600_000).toISOString());
  return signToken({ userId: id, sessionId, type: 'access', ttlSeconds: 3600 }, AUTH_SECRET);
}

function seedDevice(handle: DbHandle, id: string, token: string, ownerId: string): void {
  const now = new Date().toISOString();
  handle.sqlite
    .prepare(
      `INSERT INTO devices (id, name, public_key, fingerprint, token_hash, status, owner_id, team_id, paired_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'online', ?, NULL, ?, ?)`,
    )
    .run(
      id,
      id,
      `public-key-${id}-0123456789abcdef`,
      sha256(`public-key-${id}`),
      sha256(token),
      ownerId,
      now,
      now,
    );
}

interface Fixture {
  app: Awaited<ReturnType<typeof buildApp>>;
  handle: DbHandle;
  headers: (userId: string, extra?: Record<string, string>) => Record<string, string>;
  tokens: { alice: string; bob: string };
  deviceTokens: { dev1: string; dev2: string };
}

function fixture(t: TestContext, registry: TunnelRegistry): Fixture {
  const dir = tempDir(t);
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const tokens = {
    alice: seedUser(handle, 'user-alice'),
    bob: seedUser(handle, 'user-bob'),
  };
  const deviceTokens = { dev1: `devtoken-${randomUUID()}`, dev2: `devtoken-${randomUUID()}` };
  seedDevice(handle, 'dev-1', deviceTokens.dev1, 'user-alice');
  seedDevice(handle, 'dev-2', deviceTokens.dev2, 'user-bob');
  closeDatabase(handle);

  const app = buildApp({
    env: {
      AUTH_TOKEN: STATIC_TOKEN,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_DB_PATH: dbPath,
      DAEX_MASTER_KEY_PATH: join(dir, 'master.key'),
      DAEX_RATE_LIMIT: 'off',
      LOG_LEVEL: 'silent',
    } as NodeJS.ProcessEnv,
    devices: { registry },
  });
  const reopened = openDatabase(dbPath);
  t.after(async () => {
    await app.close();
    closeDatabase(reopened);
  });
  return {
    app,
    handle: reopened,
    tokens,
    deviceTokens,
    headers: (userId, extra) => ({
      'x-daex-token': STATIC_TOKEN,
      authorization: `Bearer ${tokens[userId as 'alice' | 'bob'] ?? ''}`,
      ...(extra ?? {}),
    }),
  };
}

function view(body: string): Record<string, unknown> {
  return JSON.parse(body) as Record<string, unknown>;
}

const provider: ProbeInput['provider'] = {
  id: 'custom',
  name: 'stub',
  baseUrl: 'http://127.0.0.1:1/v1',
  authStyle: 'bearer',
  docsUrl: '',
  models: [],
  custom: true,
};

function jsonResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

function fetchOf(body: string): typeof fetch {
  return (async () => jsonResponse(body)) as unknown as typeof fetch;
}

test('TAN-11053 返修：非数组/空项/无效 JSON 返回结构化错误，不抛 500、不误报成功', async () => {
  const invalid = await listUpstreamModels(
    { provider, apiKey: NO_KEY_CREDENTIAL },
    { fetchImpl: fetchOf('not-json-at-all') },
  );
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error?.code, 'bad_response');
  assert.deepEqual(invalid.models, []);

  const nonArray = await listUpstreamModels(
    { provider, apiKey: NO_KEY_CREDENTIAL },
    { fetchImpl: fetchOf('{"data":{"id":"nope"}}') },
  );
  assert.equal(nonArray.ok, false);
  assert.equal(nonArray.error?.code, 'bad_response');

  const allEmpty = await listUpstreamModels(
    { provider, apiKey: NO_KEY_CREDENTIAL },
    { fetchImpl: fetchOf('{"data":[null,{},"x",{"id":"  "}]}') },
  );
  assert.equal(allEmpty.ok, false);
  assert.equal(allEmpty.error?.code, 'bad_response');
  assert.equal(allEmpty.skipped, 4);

  const partial = await listUpstreamModels(
    { provider, apiKey: NO_KEY_CREDENTIAL },
    { fetchImpl: fetchOf('{"data":[null,{"id":"ok-model"},{"id":"ok-model"}]}') },
  );
  assert.equal(partial.ok, true);
  assert.deepEqual(partial.models.map((item) => item.id), ['ok-model']);
  assert.equal(partial.skipped, 2);

  const probeBad = await probeProvider(
    { provider, apiKey: NO_KEY_CREDENTIAL },
    { fetchImpl: fetchOf('{"data":["bad"]}') },
  );
  assert.equal(probeBad.ok, false);
  assert.equal(probeBad.error?.code, 'bad_response');
});

/** 真实本机 HTTP 上游：/models 与 SSE 对话；假 registry 会代设备访问它。 */
async function deviceLocalUpstream(t: TestContext): Promise<{
  baseUrl: string;
  seen: string[];
  server: Server;
}> {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      seen.push(`${request.method} ${request.url ?? ''}`);
      if (request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'local-tiny' }] }));
        return;
      }
      if (request.url === '/api/show') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ capabilities: ['tools', 'thinking'] }));
        return;
      }
      if (request.url === '/v1/embeddings') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ index: 0, embedding: [0.5, 0.25] }] }));
        return;
      }
      if (request.url === '/v1/chat/completions') {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write('data: {"choices":[{"index":0,"delta":{"content":"设备"}}]}\n\n');
        setTimeout(() => {
          response.write('data: {"choices":[{"index":0,"delta":{"content":"本机"}}]}\n\n');
          response.end('data: [DONE]\n\n');
        }, 10);
        return;
      }
      response.writeHead(404);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('LISTEN_FAILED');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, seen, server };
}

/** 在隧道注册表里接入一台假设备：把 model.request 帧交给真实的设备本机 HTTP 上游。 */
function attachFakeDevice(registry: TunnelRegistry, deviceId: string, upstreamBase: string): void {
  const socket = {
    send(data: string): void {
      let message: { type?: string; requestId?: string; url?: string; method?: string; headers?: Record<string, string>; body?: string };
      try {
        message = JSON.parse(data) as typeof message;
      } catch {
        return;
      }
      if (message.type !== 'model.request' || !message.requestId) return;
      const target = new URL(message.url ?? '');
      target.port = new URL(upstreamBase).port;
      void fetch(target.href, {
        method: message.method ?? 'GET',
        headers: message.headers,
        ...(message.body ? { body: message.body } : {}),
      })
        .then(async (response) => {
          registry.notifyMessage(deviceId, {
            type: 'model.response',
            requestId: message.requestId,
            status: response.status,
            headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' },
          });
          if (!response.body) {
            registry.notifyMessage(deviceId, { type: 'model.end', requestId: message.requestId });
            return;
          }
          const reader = response.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
            registry.notifyMessage(deviceId, {
              type: 'model.chunk',
              requestId: message.requestId,
              data: Buffer.from(bytes).toString('base64'),
            });
          }
          registry.notifyMessage(deviceId, { type: 'model.end', requestId: message.requestId });
        })
        .catch((error: unknown) => {
          registry.notifyMessage(deviceId, {
            type: 'model.end',
            requestId: message.requestId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
    close(): void {
      /* noop */
    },
  };
  registry.add({ socket, deviceId, connectedAt: Date.now() });
}

test('TAN-11053 返修：设备绑定连接由真实上游响应，跨设备/无设备请求被拒绝', async (t) => {
  const registry = new TunnelRegistry();
  const f = fixture(t, registry);
  const upstream = await deviceLocalUpstream(t);
  attachFakeDevice(registry, 'dev-1', upstream.baseUrl);

  const created = await f.app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: f.headers('alice'),
    payload: {
      name: 'b07-device-bound',
      scope: 'personal',
      protocol: 'ollama',
      // 该端口服务端自己连不上：能成功只可能是设备隧道代发。
      baseUrl: 'http://127.0.0.1:1/v1',
      credential: '',
      deviceId: 'dev-1',
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(view(created.body)['deviceId'], 'dev-1');
  const connectionId = view(created.body)['id'] as string;

  const chat = (headers: Record<string, string>, stream = false) =>
    f.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { ...headers, 'x-daex-connection': connectionId },
      payload: {
        model: 'local-tiny',
        ...(stream ? { stream: true } : {}),
        messages: [{ role: 'user', content: '你好' }],
      },
    });

  const denied = await chat(f.headers('alice'));
  assert.equal(denied.statusCode, 403, denied.body);
  assert.match(denied.body, /绑定/);

  const wrongDevice = await chat(
    f.headers('alice', { 'x-daex-device-token': f.deviceTokens.dev2 }),
  );
  assert.equal(wrongDevice.statusCode, 403, wrongDevice.body);

  // 未绑定设备时服务端不应拿到别的设备的 localhost；必须返回 403 而不是连到自己。
  assert.equal(upstream.seen.length, 0, '鉴权失败不得触达设备本机上游');

  const allowed = await chat(
    f.headers('alice', { 'x-daex-device-token': f.deviceTokens.dev1 }),
    true,
  );
  assert.equal(allowed.statusCode, 200, allowed.body);
  assert.match(allowed.headers['content-type'] ?? '', /text\/event-stream/);
  assert.match(allowed.body, /"content":"设备"/);
  assert.match(allowed.body, /"content":"本机"/);
  assert.match(allowed.body, /\[DONE\]/);
  assert.ok(upstream.seen.includes('POST /v1/chat/completions'), upsteamSeen(upstream.seen));

  const embeddings = (deviceToken: string) =>
    f.app.inject({
      method: 'POST',
      url: '/v1/embeddings',
      headers: f.headers('alice', {
        'x-daex-connection': connectionId,
        'x-daex-device-token': deviceToken,
      }),
      payload: { model: 'local-tiny', input: 'test' },
    });
  const rejectedEmbedding = await embeddings(f.deviceTokens.dev2);
  assert.equal(rejectedEmbedding.statusCode, 403, rejectedEmbedding.body);
  assert.ok(!upstream.seen.includes('POST /v1/embeddings'));
  const acceptedEmbedding = await embeddings(f.deviceTokens.dev1);
  assert.equal(acceptedEmbedding.statusCode, 200, acceptedEmbedding.body);
  assert.deepEqual(acceptedEmbedding.json().data[0].embedding, [0.5, 0.25]);
  assert.ok(upstream.seen.includes('POST /v1/embeddings'));
});

function upsteamSeen(seen: string[]): string {
  return `设备本机上游未见对话请求：${JSON.stringify(seen)}`;
}

test('TAN-11053 返修：设备绑定连接的能力从后端回读，失败不冒充已探测', async (t) => {
  const registry = new TunnelRegistry();
  const f = fixture(t, registry);
  const upstream = await deviceLocalUpstream(t);
  attachFakeDevice(registry, 'dev-1', upstream.baseUrl);
  const created = await f.app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: f.headers('alice'),
    payload: {
      name: 'b07-capability',
      scope: 'personal',
      protocol: 'ollama',
      baseUrl: 'http://127.0.0.1:1/v1',
      credential: '',
      deviceId: 'dev-1',
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const id = view(created.body)['id'] as string;

  const discovered = await f.app.inject({
    method: 'POST',
    url: `/api/model-connections/${id}/models`,
    headers: f.headers('alice', { 'x-daex-device-token': f.deviceTokens.dev1 }),
    payload: {},
  });
  assert.equal(discovered.statusCode, 200, discovered.body);
  const body = view(discovered.body);
  assert.deepEqual((body['models'] as Array<{ id: string }>).map((item) => item.id), ['local-tiny']);
  const backend = body['backendCapabilities'] as { verified: string; tools: boolean; reasoning: boolean } | null;
  assert.equal(backend?.verified, 'backend');
  assert.equal(backend?.tools, true);
  assert.equal(backend?.reasoning, true);
  assert.ok(upstream.seen.includes('GET /v1/models'));
  assert.ok(upstream.seen.includes('POST /api/show'), upsteamSeen(upstream.seen));
});
