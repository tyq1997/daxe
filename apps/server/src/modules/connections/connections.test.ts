import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { signToken } from '../auth/tokens.ts';
import { ChatGateway } from '../gateway/service.ts';
import { ProviderSettingsStore } from '../providers/settingsStore.ts';
import { SecretVault } from '../secrets/vault.ts';
import { validateUpstreamBaseUrl, joinUpstreamUrl } from '../../lib/upstream-url.ts';
import {
  capabilitiesFor,
  credentialForProtocol,
  isSelfHostedProtocol,
  NO_KEY_CREDENTIAL,
  SELF_HOSTED_PROFILES,
} from '../../lib/self-hosted.ts';
import { detectFamily } from '../gateway/types.ts';
import { ModelConnectionService, type CreateConnectionInput } from './service.ts';

const AUTH_SECRET = 'a02-test-secret-0123456789abcdef';
const STATIC_TOKEN = 'a02-static-token-placeholder';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-a02-connections-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 句柄延迟，忽略 */
    }
  });
  return dir;
}

function seedUser(handle: DbHandle, id: string, email: string): string {
  const now = new Date().toISOString();
  handle.sqlite
    .prepare(
      `INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at)
       VALUES (?, ?, ?, 'unused', 1, ?, ?)`,
    )
    .run(id, email, id, now, now);
  const sessionId = `sess-${randomUUID()}`;
  handle.sqlite
    .prepare(
      `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sessionId,
      id,
      `refresh-${randomUUID()}`,
      now,
      now,
      new Date(Date.now() + 3_600_000).toISOString(),
    );
  return signToken({ userId: id, sessionId, type: 'access', ttlSeconds: 3600 }, AUTH_SECRET);
}

function seedTeam(handle: DbHandle, id: string): void {
  const now = new Date().toISOString();
  handle.sqlite
    .prepare(
      `INSERT INTO teams (id, name, key, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, 1)`,
    )
    .run(id, id, id.toUpperCase().slice(0, 8), now, now);
}

function joinTeam(handle: DbHandle, teamId: string, userId: string): void {
  const now = new Date().toISOString();
  handle.sqlite
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at)
       VALUES (?, ?, 'member', ?, ?)`,
    )
    .run(teamId, userId, now, now);
}

interface Fixture {
  dir: string;
  app: Awaited<ReturnType<typeof buildApp>>;
  handle: DbHandle;
  masterPath: string;
  tokens: Record<string, string>;
  headers: (userId: string, team?: string) => Record<string, string>;
  localHeaders: () => Record<string, string>;
}

function fixture(t: TestContext, trustedHosts = ''): Fixture {
  const dir = tempDir(t);
  const dbPath = join(dir, 'daex.db');
  const masterPath = join(dir, 'master.key');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const tokens = {
    alice: seedUser(handle, 'user-alice', 'alice@example.test'),
    bob: seedUser(handle, 'user-bob', 'bob@example.test'),
    charlie: seedUser(handle, 'user-charlie', 'charlie@example.test'),
  };
  seedTeam(handle, 'team-a');
  seedTeam(handle, 'team-b');
  joinTeam(handle, 'team-a', 'user-alice');
  joinTeam(handle, 'team-a', 'user-bob');
  joinTeam(handle, 'team-b', 'user-charlie');
  closeDatabase(handle);

  const app = buildApp({
    env: {
      AUTH_TOKEN: STATIC_TOKEN,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_DB_PATH: dbPath,
      DAEX_MASTER_KEY_PATH: masterPath,
      DAEX_RATE_LIMIT: 'off',
      DAEX_MODEL_CONNECTION_TRUSTED_HOSTS: trustedHosts,
      LOG_LEVEL: 'silent',
    } as NodeJS.ProcessEnv,
  });
  const reopened = openDatabase(dbPath);
  t.after(async () => {
    await app.close();
    closeDatabase(reopened);
  });
  return {
    dir,
    app,
    handle: reopened,
    masterPath,
    tokens,
    headers: (userId, team) => ({
      'x-daex-token': STATIC_TOKEN,
      authorization: `Bearer ${(tokens as Record<string, string>)[userId] ?? ''}`,
      ...(team ? { 'x-daex-team': team } : {}),
    }),
    localHeaders: () => ({ 'x-daex-token': STATIC_TOKEN }),
  };
}

function secret(prefix = 'sk-a02'): string {
  return `${prefix}-${randomUUID().replace(/-/g, '')}`;
}

function view(body: string): Record<string, unknown> {
  return JSON.parse(body) as Record<string, unknown>;
}

test('TAN-11040 地址规则：尾部斜杠、本机/可信端点、凭据 URL 拒绝', () => {
  assert.equal(
    joinUpstreamUrl('http://127.0.0.1:1234/v1///', '/models'),
    'http://127.0.0.1:1234/v1/models',
  );
  assert.equal(validateUpstreamBaseUrl('http://127.0.0.1:11434/v1/').ok, true);
  assert.equal(validateUpstreamBaseUrl('https://api.example.test/v1').ok, true);
  assert.equal(validateUpstreamBaseUrl('http://relay.internal/v1').ok, false);
  assert.equal(validateUpstreamBaseUrl('http://relay.internal/v1', ['relay.internal']).ok, true);
  assert.equal(validateUpstreamBaseUrl('ftp://example.test').ok, false);
  assert.equal(validateUpstreamBaseUrl('http://u:p@127.0.0.1/v1').ok, false);
});

test('TAN-11040 生命周期：写后不可回读、更新、轮换、停用、删除', async (t) => {
  const f = fixture(t);
  const credential = secret();
  const created = await f.app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: f.localHeaders(),
    payload: {
      name: '本地 Ollama',
      scope: 'personal',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:11434/v1///',
      credential,
      modelAliases: { fast: 'qwen2.5:7b' },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const item = view(created.body);
  assert.equal(typeof item['credentialRef'], 'string');
  assert.ok(!created.body.includes(credential), '响应不得包含明文');
  assert.ok(!created.body.includes('ciphertext'), '响应不得包含密文字段');
  assert.equal((item['baseUrl'] as string).endsWith('/'), false, '尾部斜杠应归一化');
  const id = item['id'] as string;
  const credentialRef = item['credentialRef'] as string;

  const dbRow = f.handle.sqlite
    .prepare('SELECT ciphertext, masked FROM keys WHERE id = ?')
    .get(credentialRef) as { ciphertext: string; masked: string };
  assert.ok(!dbRow.ciphertext.includes(credential), '数据库不得存明文');
  assert.equal(dbRow.masked.endsWith(credential.slice(-4)), true);

  const list = await f.app.inject({ method: 'GET', url: '/api/model-connections', headers: f.localHeaders() });
  assert.equal(list.statusCode, 200);
  assert.equal(view(list.body)['items'] instanceof Array, true);
  assert.ok(!list.body.includes(credential));

  const patched = await f.app.inject({
    method: 'PATCH',
    url: `/api/model-connections/${id}`,
    headers: f.localHeaders(),
    payload: { name: '改名后', modelAliases: { fast: 'llama3:8b' }, protocol: 'dashscope' },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal((view(patched.body)['modelAliases'] as Record<string, string>)['fast'], 'llama3:8b');
  assert.equal((view(patched.body)['name'] as string), '改名后');

  const rotatedSecret = secret('sk-a02-rotated');
  const rotated = await f.app.inject({
    method: 'POST',
    url: `/api/model-connections/${id}/rotate`,
    headers: f.localHeaders(),
    payload: { credential: rotatedSecret },
  });
  assert.equal(rotated.statusCode, 200, rotated.body);
  assert.equal((view(rotated.body)['credentialRef'] as string), credentialRef, '轮换不改变 ref');
  assert.equal((view(rotated.body)['credential'] as { version: number })['version'], 2);
  assert.ok(!rotated.body.includes(rotatedSecret));
  const rotatedRow = f.handle.sqlite
    .prepare('SELECT ciphertext FROM keys WHERE id = ?')
    .get(credentialRef) as { ciphertext: string };
  assert.notEqual(rotatedRow.ciphertext, dbRow.ciphertext, '轮换必须替换密文');
  const vault = new SecretVault(f.handle, { masterKeyPath: f.masterPath });
  assert.equal(vault.resolve(credentialRef), rotatedSecret);

  const disabled = await f.app.inject({
    method: 'POST',
    url: `/api/model-connections/${id}/disable`,
    headers: f.localHeaders(),
  });
  assert.equal(disabled.statusCode, 200);
  assert.equal(view(disabled.body)['enabled'], false);

  const removed = await f.app.inject({
    method: 'DELETE',
    url: `/api/model-connections/${id}`,
    headers: f.localHeaders(),
  });
  assert.equal(removed.statusCode, 204, removed.body);
  assert.equal(
    f.handle.sqlite.prepare('SELECT 1 FROM keys WHERE id = ?').get(credentialRef),
    undefined,
    '删除连接必须同时删除 vault 凭据',
  );
  const after = await f.app.inject({ method: 'GET', url: `/api/model-connections/${id}`, headers: f.localHeaders() });
  assert.equal(after.statusCode, 404);
});

test('TAN-11040 隔离：个人/团队由服务端推导，跨用户与跨团队不可读写', async (t) => {
  const f = fixture(t);
  const create = async (user: string, name: string, scope: 'personal' | 'team', team?: string) => {
    const res = await f.app.inject({
      method: 'POST',
      url: '/api/model-connections',
      headers: f.headers(user, team),
      payload: {
        name,
        scope,
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.test/v1',
        credential: secret(),
      },
    });
    assert.equal(res.statusCode, 201, `${user}/${name}: ${res.body}`);
    return view(res.body);
  };

  const alicePersonal = await create('alice', 'alice-private', 'personal');
  const teamOne = await create('alice', 'team-one', 'team', 'team-a');
  const bobPersonal = await create('bob', 'bob-private', 'personal');
  await create('charlie', 'team-two', 'team', 'team-b');

  const aliceList = view(
    (await f.app.inject({ method: 'GET', url: '/api/model-connections', headers: f.headers('alice') })).body,
  )['items'] as Array<{ id: string }>;
  assert.deepEqual(
    new Set(aliceList.map((item) => item.id)),
    new Set([alicePersonal['id'], teamOne['id']]),
  );

  const bobList = view(
    (await f.app.inject({ method: 'GET', url: '/api/model-connections', headers: f.headers('bob') })).body,
  )['items'] as Array<{ id: string }>;
  assert.deepEqual(new Set(bobList.map((item) => item.id)), new Set([bobPersonal['id'], teamOne['id']]));

  const charlieList = view(
    (
      await f.app.inject({
        method: 'GET',
        url: '/api/model-connections',
        headers: f.headers('charlie', 'team-b'),
      })
    ).body,
  )['items'] as Array<{ name: string }>;
  assert.deepEqual(charlieList.map((item) => item.name), ['team-two']);

  const crossRotate = await f.app.inject({
    method: 'POST',
    url: `/api/model-connections/${alicePersonal['id'] as string}/rotate`,
    headers: f.headers('bob'),
    payload: { credential: secret() },
  });
  assert.equal(crossRotate.statusCode, 404, '不得跨用户轮换凭据');

  const aliceRef = alicePersonal['credentialRef'] as string;
  const bobKeys = await f.app.inject({
    method: 'GET',
    url: '/api/keys',
    headers: f.headers('bob', 'team-a'),
  });
  assert.equal(bobKeys.statusCode, 200);
  assert.ok(!bobKeys.body.includes(aliceRef), '/api/keys 不得列出他人连接凭据');
  const bobReadKey = await f.app.inject({
    method: 'GET',
    url: `/api/keys/${aliceRef}`,
    headers: f.headers('bob', 'team-a'),
  });
  assert.equal(bobReadKey.statusCode, 404, '/api/keys 不得跨用户读取连接凭据');

  const foreignTeam = await f.app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: f.headers('charlie', 'team-a'),
    payload: {
      name: 'intruder',
      scope: 'team',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.test/v1',
      credential: secret(),
    },
  });
  assert.equal(foreignTeam.statusCode, 403, '非成员不能往团队写连接');

  const spoof = await f.app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: f.headers('bob'),
    payload: {
      name: 'spoof',
      scope: 'personal',
      ownerKey: 'team:team-a',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.test/v1',
      credential: secret(),
    },
  });
  assert.equal(spoof.statusCode, 400, '不允许客户端自带 ownerKey');
});

test('TAN-11040 团队作用域必须显式带 x-daex-team：无团队头 400 且不落空 team_id', async (t) => {
  const f = fixture(t);
  const payload: CreateConnectionInput = {
    name: 'team-scope-regression',
    scope: 'team',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.test/v1',
    credential: secret(),
  };
  const send = (headers: Record<string, string>, name = payload.name) =>
    f.app.inject({
      method: 'POST',
      url: '/api/model-connections',
      headers,
      payload: { ...payload, name },
    });

  // alice 虽是 team-a 成员，但不带团队头时不允许隐式写团队作用域。
  const missing = await send(f.headers('alice'));
  assert.equal(missing.statusCode, 400, missing.body);
  assert.equal((view(missing.body)['error'] as { code: string })['code'], 'VALIDATION_ERROR');
  assert.ok(!missing.body.includes(payload.credential));

  const blank = await send({ ...f.headers('alice'), 'x-daex-team': '   ' }, 'blank-team-header');
  assert.equal(blank.statusCode, 400, '空白团队头等同缺失');

  const emptyTeamRows = f.handle.sqlite
    .prepare(
      "SELECT id FROM model_connections WHERE team_id = '' OR team_id IS NULL OR owner_key = 'team:'",
    )
    .all();
  assert.deepEqual(emptyTeamRows, [], '不得写入空 team_id 或 team: owner_key');
  const orphanKeys = f.handle.sqlite
    .prepare("SELECT id FROM keys WHERE provider = 'model-connection' AND label LIKE 'team::%'")
    .all();
  assert.deepEqual(orphanKeys, [], '失败请求不得留下孤立凭据');

  const nonMember = await send(f.headers('charlie', 'team-a'), 'non-member');
  assert.equal(nonMember.statusCode, 403, '非成员带团队头仍必须 403');

  const service = new ModelConnectionService({
    db: () => f.handle,
    vault: () => new SecretVault(f.handle, { masterKeyPath: f.masterPath }),
  });
  const rejects = (error: unknown) => (error as { code?: unknown })?.code === 'VALIDATION_ERROR';
  assert.throws(() => service.create('team:', payload), rejects, '服务层必须拒绝空团队 ID');
  assert.throws(() => service.create('team:   ', payload), rejects, '服务层必须拒绝纯空白团队 ID');

  const valid = await send(f.headers('alice', 'team-a'), 'valid-team');
  assert.equal(valid.statusCode, 201, valid.body);
  assert.equal(view(valid.body)['teamId'], 'team-a', '合法团队头仍可创建');
});

async function localUpstream(t: TestContext): Promise<{
  server: Server;
  baseUrl: string;
  requests: Array<{ url: string; authorization: string; body: unknown }>;
}> {
  const requests: Array<{ url: string; authorization: string; body: unknown }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({
        url: request.url ?? '',
        authorization: String(request.headers['authorization'] ?? ''),
        body: raw ? (JSON.parse(raw) as unknown) : undefined,
      });
      response.setHeader('content-type', 'application/json');
      if (request.url?.endsWith('/models')) {
        response.end(JSON.stringify({ data: [{ id: 'alias-target' }] }));
        return;
      }
      response.end(
        JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          created: 1,
          model: 'alias-target',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('LOCAL_SERVER_FAILED');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}

test('TAN-11040 本机端点 + 网关链路：探测拼接、轮换后使用新凭据、别名生效', async (t) => {
  const f = fixture(t);
  const upstream = await localUpstream(t);
  const first = secret();
  const created = await f.app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: f.headers('alice'),
    payload: {
      name: 'local-relay',
      scope: 'personal',
      protocol: 'openai-compatible',
      baseUrl: `${upstream.baseUrl}///`,
      credential: first,
      modelAliases: { fast: 'alias-target' },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const connection = view(created.body);
  const id = connection['id'] as string;

  const probed = await f.app.inject({
    method: 'POST',
    url: `/api/model-connections/${id}/test`,
    headers: f.headers('alice'),
    payload: {},
  });
  assert.equal(probed.statusCode, 200, probed.body);
  const probeBody = view(probed.body);
  assert.equal((probeBody['result'] as { ok: boolean })['ok'], true);
  assert.equal(upstream.requests[0]?.url, '/v1/models');
  assert.equal(upstream.requests[0]?.authorization, `Bearer ${first}`);
  assert.ok(!probed.body.includes(first));
  assert.equal(
    ((probeBody['connection'] as { probe: { status: string } })['probe']['status']),
    'ok',
  );

  const second = secret('sk-a02-after-rotate');
  const rotated = await f.app.inject({
    method: 'POST',
    url: `/api/model-connections/${id}/rotate`,
    headers: f.headers('alice'),
    payload: { credential: second },
  });
  assert.equal(rotated.statusCode, 200, rotated.body);

  const service = new ModelConnectionService({
    db: () => f.handle,
    vault: () => new SecretVault(f.handle, { masterKeyPath: f.masterPath }),
  });
  const gateway = new ChatGateway({
    settings: new ProviderSettingsStore(f.handle),
    vault: new SecretVault(f.handle, { masterKeyPath: f.masterPath }),
    connections: {
      list: (ownerKey) => service.forGateway(ownerKey),
      resolve: (ownerKey, item) => service.resolveGatewayCredential(ownerKey, item),
    },
  });
  const completed = await gateway.complete(
    { model: 'fast', messages: [{ role: 'user', content: 'hi' }] },
    id,
    { ownerKey: 'personal:user-alice' },
  );
  assert.equal(completed.response.model, 'alias-target');
  const chatRequest = upstream.requests.find((item) => item.url === '/v1/chat/completions');
  assert.ok(chatRequest, '应调用上游 chat/completions');
  assert.equal(chatRequest?.authorization, `Bearer ${second}`, '轮换后必须使用新凭据');
  assert.equal((chatRequest?.body as { model: string })?.model, 'alias-target', '别名应映射到上游模型');
  assert.ok(!JSON.stringify(completed.response).includes(first));
});

test('TAN-11040 旧配置兼容：provider_settings + vault 仍可直连网关', async (t) => {
  const f = fixture(t);
  const legacyKey = secret('sk-legacy');
  const saved = await f.app.inject({
    method: 'POST',
    url: '/api/keys',
    headers: f.localHeaders(),
    payload: { provider: 'deepseek', label: 'default', secret: legacyKey },
  });
  assert.equal(saved.statusCode, 201, saved.body);
  const patched = await f.app.inject({
    method: 'PATCH',
    url: '/api/providers/deepseek',
    headers: f.localHeaders(),
    payload: { model: 'deepseek-chat', isDefault: true },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  const providers = await f.app.inject({ method: 'GET', url: '/api/providers', headers: f.localHeaders() });
  assert.equal(providers.statusCode, 200);
  assert.ok(!providers.body.includes(legacyKey));

  const vault = new SecretVault(f.handle, { masterKeyPath: f.masterPath });
  const upstream = await localUpstream(t);
  let seenUrl = '';
  let seenAuth = '';
  const gateway = new ChatGateway({
    settings: new ProviderSettingsStore(f.handle),
    vault,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenAuth = String((init?.headers as Record<string, string>)?.['authorization'] ?? '');
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-legacy',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-chat',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch,
  });
  const legacyBase = await f.app.inject({
    method: 'PATCH',
    url: '/api/providers/deepseek',
    headers: f.localHeaders(),
    payload: { baseUrl: `${upstream.baseUrl}///` },
  });
  assert.equal(legacyBase.statusCode, 200, legacyBase.body);
  const result = await gateway.complete({ model: '', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(result.provider, 'deepseek');
  assert.equal(seenUrl, `${upstream.baseUrl}/chat/completions`, '旧配置地址拼接应去掉尾部斜杠');
  assert.equal(seenAuth, `Bearer ${legacyKey}`);
  assert.equal(result.response.model, 'deepseek-chat');
});

// ---------------------------------------------------------------------------
// TAN-11053：自托管 OpenAI 兼容 / Ollama / LM Studio
// ---------------------------------------------------------------------------

interface StubControl {
  modelsStatus: number;
  modelsBody: unknown;
  chatStatus: number;
  chatBody?: unknown;
  chatSse?: string[];
  chatError?: string;
}

interface StubRequest {
  url: string;
  method: string;
  authorization: string;
  body: unknown;
}

/** 本地 OpenAI 兼容 HTTP 桩：真实监听 127.0.0.1 随机端口，不模拟 TCP 栈。 */
async function selfHostedStub(
  t: TestContext,
  control: StubControl,
): Promise<{ baseUrl: string; requests: StubRequest[] }> {
  const requests: StubRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({
        url: request.url ?? '',
        method: request.method ?? '',
        authorization: String(request.headers['authorization'] ?? ''),
        body: raw ? (JSON.parse(raw) as unknown) : undefined,
      });
      if (request.url === '/v1/models') {
        response.writeHead(control.modelsStatus, { 'content-type': 'application/json' });
        response.end(JSON.stringify(control.modelsBody));
        return;
      }
      if (request.url === '/v1/chat/completions') {
        if (control.chatStatus !== 200) {
          response.writeHead(control.chatStatus, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({ error: { message: control.chatError ?? 'upstream error' } }),
          );
          return;
        }
        if (control.chatSse) {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          for (const line of control.chatSse) response.write(`data: ${line}\n\n`);
          response.end();
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(control.chatBody ?? {}));
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('STUB_LISTEN_FAILED');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}

test('TAN-11053 协议档案：端点、模型命名与能力差异已记录且复用 OpenAI translator', () => {
  assert.equal(SELF_HOSTED_PROFILES.ollama.defaultBaseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(SELF_HOSTED_PROFILES.lmstudio.defaultBaseUrl, 'http://127.0.0.1:1234/v1');
  assert.match(SELF_HOSTED_PROFILES.ollama.modelNaming, /qwen2\.5:7b/);
  assert.match(SELF_HOSTED_PROFILES.lmstudio.modelNaming, /openai\/gpt-oss-20b/);
  assert.match(capabilitiesFor('ollama')?.tools ?? '', /qwen3/);
  assert.match(capabilitiesFor('lmstudio')?.tools ?? '', /\/v1\/chat\/completions/);
  assert.notEqual(capabilitiesFor('ollama')?.reasoning, capabilitiesFor('lmstudio')?.reasoning);
  assert.equal(capabilitiesFor('openai-compatible'), null, '通用端点不做厂商能力假设');
  assert.equal(detectFamily('ollama'), 'openai');
  assert.equal(detectFamily('lmstudio'), 'openai');
  assert.equal(isSelfHostedProtocol('lmstudio'), true);
  assert.equal(credentialForProtocol('ollama', ''), NO_KEY_CREDENTIAL);
  assert.equal(credentialForProtocol('anthropic', ''), '', '需鉴权协议不接受空凭据');
});

test('TAN-11053 无 Key 创建连接 + /v1/models 完整发现（Ollama / LM Studio / 通用兼容）', async (t) => {
  const f = fixture(t);
  const ollama = await selfHostedStub(t, {
    modelsStatus: 200,
    modelsBody: {
      object: 'list',
      data: [
        { id: 'qwen2.5:7b', object: 'model', owned_by: 'library', created: 1 },
        { id: 'llama3.2:1b', object: 'model', owned_by: 'library', created: 2 },
        { id: 'qwen2.5:7b', object: 'model', owned_by: 'library', created: 3 },
      ],
    },
    chatStatus: 200,
  });
  const lmstudio = await selfHostedStub(t, {
    modelsStatus: 200,
    modelsBody: {
      object: 'list',
      data: [{ id: 'openai/gpt-oss-20b', object: 'model', owned_by: 'local', created: 4 }],
    },
    chatStatus: 200,
  });

  const create = async (name: string, protocol: string, baseUrl: string) => {
    const res = await f.app.inject({
      method: 'POST',
      url: '/api/model-connections',
      headers: f.headers('alice'),
      payload: { name, scope: 'personal', protocol, baseUrl, credential: '' },
    });
    assert.equal(res.statusCode, 201, `${name}: ${res.body}`);
    assert.ok(!res.body.includes(NO_KEY_CREDENTIAL), '响应不得出现占位凭据');
    return view(res.body);
  };
  const discover = async (id: string) => {
    const res = await f.app.inject({
      method: 'POST',
      url: `/api/model-connections/${id}/models`,
      headers: f.headers('alice'),
      payload: {},
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(!res.body.includes(NO_KEY_CREDENTIAL), '发现结果不得出现占位凭据');
    return view(res.body);
  };

  const ollamaItem = await create('b07-ollama', 'ollama', `${ollama.baseUrl}///`);
  const ollamaModels = await discover(ollamaItem['id'] as string);
  assert.equal(ollamaModels['ok'], true);
  assert.deepEqual(
    (ollamaModels['models'] as Array<{ id: string }>).map((item) => item.id),
    ['qwen2.5:7b', 'llama3.2:1b'],
    '应返回完整列表而不是探测到的第一个模型',
  );
  assert.equal((ollamaModels['models'] as Array<{ ownedBy?: string }>)[0]?.ownedBy, 'library');
  assert.equal(ollamaModels['protocol'], 'ollama');
  assert.equal(
    (ollamaModels['endpoints'] as { models: string }).models,
    `${ollama.baseUrl}/models`,
  );
  assert.match(ollamaModels['modelNaming'] as string, /qwen2\.5:7b/);
  assert.equal((ollamaModels['capabilities'] as { verification: string }).verification, 'documented');
  assert.equal(ollama.requests[0]?.url, '/v1/models');
  assert.equal(ollama.requests[0]?.authorization, '', '无 Key 端点不应收到 Authorization 头');

  const lmItem = await create('b07-lmstudio', 'lmstudio', lmstudio.baseUrl);
  const lmModels = await discover(lmItem['id'] as string);
  assert.deepEqual(
    (lmModels['models'] as Array<{ id: string }>).map((item) => item.id),
    ['openai/gpt-oss-20b'],
  );
  assert.match(lmModels['modelNaming'] as string, /openai\/gpt-oss-20b/);
  assert.notEqual(
    (lmModels['capabilities'] as { tools: string }).tools,
    (ollamaModels['capabilities'] as { tools: string }).tools,
    'LM Studio 与 Ollama 的工具能力说明应不同',
  );
  assert.equal(lmstudio.requests[0]?.authorization, '');

  const generic = await create('b07-generic', 'openai-compatible', ollama.baseUrl);
  await discover(generic['id'] as string);
  const vault = new SecretVault(f.handle, { masterKeyPath: f.masterPath });
  for (const item of [ollamaItem, lmItem, generic]) {
    const ref = item['credentialRef'] as string;
    assert.equal(vault.resolve(ref), NO_KEY_CREDENTIAL, '免密连接保存占位凭据而不是真实 Key');
  }
});

test('TAN-11053 真实本机 TCP 流式对话：x-daex-connection + SSE + 模型别名', async (t) => {
  const f = fixture(t);
  const frame = (content: string, finish: string | null) =>
    JSON.stringify({
      id: 'cmpl-b07',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'qwen2.5:7b',
      choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish }],
    });
  const stub = await selfHostedStub(t, {
    modelsStatus: 200,
    modelsBody: { object: 'list', data: [{ id: 'qwen2.5:7b' }] },
    chatStatus: 200,
    chatSse: [
      frame('你好', null),
      frame('，世界', null),
      frame('', 'stop'),
      JSON.stringify({
        id: 'cmpl-b07',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'qwen2.5:7b',
        choices: [],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
      '[DONE]',
    ],
  });
  const created = await f.app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: f.headers('alice'),
    payload: {
      name: 'b07-stream',
      scope: 'personal',
      protocol: 'ollama',
      baseUrl: stub.baseUrl,
      credential: '',
      modelAliases: { fast: 'qwen2.5:7b' },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const id = view(created.body)['id'] as string;

  await f.app.listen({ host: '127.0.0.1', port: 0 });
  const address = f.app.server.address();
  if (!address || typeof address === 'string') throw new Error('APP_LISTEN_FAILED');
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      ...f.headers('alice'),
      'content-type': 'application/json',
      'x-daex-connection': id,
    },
    body: JSON.stringify({
      model: 'fast',
      messages: [{ role: 'user', content: '说一句中文' }],
      stream: true,
    }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  // 显式连接模式下网关把连接标识写入 x-daex-provider，用于审计实际选中的连接。
  assert.equal(response.headers.get('x-daex-provider'), id);
  const text = await response.text();
  assert.ok(text.includes('data: [DONE]'), '流应以 [DONE] 结束');
  assert.ok(!text.includes(NO_KEY_CREDENTIAL), '流响应不得出现占位凭据');
  const contents = text
    .split('\n\n')
    .filter((part) => part.startsWith('data: ') && !part.includes('[DONE]'))
    .map((part) => JSON.parse(part.slice('data: '.length).trim()) as {
      choices?: Array<{ delta?: { content?: string } }>;
    })
    .flatMap((chunk) => chunk.choices?.[0]?.delta?.content ?? []);
  assert.equal(contents.join(''), '你好，世界', 'SSE 增量应按顺序还原为完整回复');
  const chatRequest = stub.requests.find((item) => item.url === '/v1/chat/completions');
  assert.ok(chatRequest, '上游必须收到 chat/completions');
  assert.equal(chatRequest?.authorization, '', '无 Key 自托管端点的上游请求不应带鉴权头');
  assert.equal((chatRequest?.body as { model: string })?.model, 'qwen2.5:7b', '别名应映射到上游模型');
  assert.equal((chatRequest?.body as { stream: boolean })?.stream, true);
});

test('TAN-11053 失败可解释：连不上、鉴权失败、模型不存在', async (t) => {
  const f = fixture(t);

  // 连不上：端口先监听后关闭，得到确定的空闲端口。
  const portServer = createServer();
  await new Promise<void>((resolve) => portServer.listen(0, '127.0.0.1', resolve));
  const deadAddress = portServer.address();
  if (!deadAddress || typeof deadAddress === 'string') throw new Error('PORT_FAILED');
  const deadPort = deadAddress.port;
  await new Promise<void>((resolve) => portServer.close(() => resolve()));
  const deadCreated = await f.app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: f.headers('alice'),
    payload: {
      name: 'b07-dead',
      scope: 'personal',
      protocol: 'ollama',
      baseUrl: `http://127.0.0.1:${deadPort}/v1`,
      credential: '',
    },
  });
  assert.equal(deadCreated.statusCode, 201, deadCreated.body);
  const deadId = view(deadCreated.body)['id'] as string;
  const deadResult = await f.app.inject({
    method: 'POST',
    url: `/api/model-connections/${deadId}/models`,
    headers: f.headers('alice'),
    payload: {},
  });
  assert.equal(deadResult.statusCode, 200, deadResult.body);
  const deadError = (view(deadResult.body)['error'] ?? {}) as { code: string; hint: string };
  assert.equal(deadError.code, 'network');
  assert.match(deadError.hint, /11434/, '应给出 Ollama 默认端点排障提示');
  assert.ok(!deadResult.body.includes(NO_KEY_CREDENTIAL));

  // 鉴权失败：上游 /models 返回 401，响应只含结构化错误，不含测试 Key。
  const badKey = 'sk-b07-invalid-placeholder';
  const authStub = await selfHostedStub(t, {
    modelsStatus: 401,
    modelsBody: { error: { message: 'invalid api key' } },
    chatStatus: 200,
  });
  const authCreated = await f.app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: f.headers('alice'),
    payload: {
      name: 'b07-auth',
      scope: 'personal',
      protocol: 'openai-compatible',
      baseUrl: authStub.baseUrl,
      credential: badKey,
    },
  });
  assert.equal(authCreated.statusCode, 201, authCreated.body);
  const authId = view(authCreated.body)['id'] as string;
  const authResult = await f.app.inject({
    method: 'POST',
    url: `/api/model-connections/${authId}/models`,
    headers: f.headers('alice'),
    payload: {},
  });
  assert.equal(authResult.statusCode, 200, authResult.body);
  const authError = (view(authResult.body)['error'] ?? {}) as { code: string };
  assert.equal(authError.code, 'unauthorized');
  assert.ok(!authResult.body.includes(badKey), '错误响应不得泄露 Key');
  assert.equal(authStub.requests[0]?.authorization, `Bearer ${badKey}`);

  // 模型不存在：上游 chat 返回 404，网关把错误原因透传到 OpenAI 形状的错误包络。
  const chatStub = await selfHostedStub(t, {
    modelsStatus: 200,
    modelsBody: { object: 'list', data: [{ id: 'known-model' }] },
    chatStatus: 404,
    chatError: 'model "nope" not found',
  });
  const chatCreated = await f.app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: f.headers('alice'),
    payload: {
      name: 'b07-not-found',
      scope: 'personal',
      protocol: 'lmstudio',
      baseUrl: chatStub.baseUrl,
      credential: '',
    },
  });
  assert.equal(chatCreated.statusCode, 201, chatCreated.body);
  const notFound = await f.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: {
      ...f.headers('alice'),
      'x-daex-connection': view(chatCreated.body)['id'] as string,
    },
    payload: { model: 'nope', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(notFound.statusCode, 502, notFound.body);
  const payload = view(notFound.body)['error'] as {
    code: string;
    message: string;
    provider: string;
  };
  assert.equal(payload.code, 'upstream');
  assert.match(payload.message, /not found/);
  assert.equal(payload.provider, 'lmstudio');
  assert.ok(!notFound.body.includes(NO_KEY_CREDENTIAL));
});
