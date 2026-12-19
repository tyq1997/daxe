import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { SecretVault } from '../secrets/vault.ts';
import { signToken } from '../auth/tokens.ts';
import type { RoutingConfig } from '../routing/types.ts';
import { UsageService } from './service.ts';

const AUTH = 'tan11095-token';
const AUTH_SECRET = 'tan11095-auth-secret-at-least-32-bytes-long';
const PROMPT_MARKER = 'SECRET_USER_PROMPT_MARKER_9f3c';
const TOKEN_MARKER = 'SECRET_AUTH_TOKEN_MARKER_7b2e';
const KEY_SECRET = 'sk-SECRET_UPSTREAM_KEY_MARKER_4a1d';

const MIGRATIONS_DIR = join(import.meta.dirname, '../../../drizzle');

interface FetchCall {
  url: string;
  headers: Record<string, string>;
  body: string;
}

interface Fixture {
  handle: DbHandle;
  app: FastifyInstance;
  logs: string[];
  calls: FetchCall[];
  dir: string;
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-usage-core-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      // Windows SQLite WAL 句柄可能短暂占用，测试结束后由系统回收。
    }
  });
  return dir;
}

/**
 * 正常 HTTP 入口 + 真实 app/网关/usage/SQLite，只把上游网络层替换成构造响应。
 */
function fixture(
  t: TestContext,
  options: {
    respond: (url: string, init: RequestInit | undefined) => Response;
    provider?: boolean;
    connection?: { id: string; name: string; ownerKey: string; aliases: Record<string, string>; baseUrl: string };
    credentialRef?: string;
    logLevel?: string;
    routing?: RoutingConfig;
  },
): Fixture {
  const dir = tempDir(t);
  const dbPath = join(dir, 'daex.db');
  const masterKeyPath = join(dir, 'master.key');
  // 路由配置隔离到临时目录，避免读取当前用户 ~/.daex/routing.json。
  const routingPath = join(dir, 'routing.json');
  writeFileSync(routingPath, JSON.stringify(options.routing ?? { version: 1, rules: [] }));
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);

  const vault = new SecretVault(handle, { masterKeyPath });
  vault.create({ provider: 'openai', label: 'tan11095', secret: KEY_SECRET });
  if (options.provider !== false) {
    handle.sqlite
      .prepare(
        `INSERT INTO provider_settings (provider, base_url, model, note, is_default, status, updated_at)
         VALUES ('openai', 'https://openai.test/v1', 'gpt-4o', '', 1, 'ok', '2026-01-01T00:00:00.000Z')`,
      )
      .run();
  }
  if (options.connection) {
    // 连接凭据必须使用连接命名空间与 `${ownerKey}:${id}` 标签，否则会被归属校验拒绝。
    const connectionKey = vault.create({
      provider: 'model-connection',
      label: `${options.connection.ownerKey}:${options.connection.id}`,
      secret: KEY_SECRET,
    });
    handle.sqlite
      .prepare(
        `INSERT INTO model_connections
          (id, name, scope, owner_key, team_id, protocol, base_url, device_id, credential_ref,
           model_aliases, probe_status, enabled, created_at, updated_at)
         VALUES (?, ?, 'personal', ?, NULL, 'openai', ?, NULL, ?, ?, 'untested', 1,
                 '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(
        options.connection.id,
        options.connection.name,
        options.connection.ownerKey,
        options.connection.baseUrl,
        options.credentialRef ?? connectionKey.id,
        JSON.stringify(options.connection.aliases),
      );
  }

  const logs: string[] = [];
  const calls: FetchCall[] = [];
  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: options.logLevel ?? 'info',
      DAEX_DB_PATH: dbPath,
      DAEX_MASTER_KEY_PATH: masterKeyPath,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_ROUTING_PATH: routingPath,
    },
    dbHandle: handle,
    usage: { db: handle },
    gatewayFetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers) {
        for (const [name, value] of Object.entries(init.headers as Record<string, string>)) headers[name] = value;
      }
      calls.push({ url, headers, body: typeof init?.body === 'string' ? init.body : '' });
      return options.respond(url, init);
    }) as unknown as typeof fetch,
    loggerStream: { write: (message: string) => logs.push(message) },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
  });
  return { handle, app, logs, calls, dir };
}

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const successBody = (model: string, usage?: unknown): Record<string, unknown> => ({
  id: 'cmpl-tan11095',
  created: 1_700_000_000,
  model,
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  ...(usage === undefined ? {} : { usage }),
});

/** 上游既不回读模型也不给用量的响应：未知必须保持未知。 */
const NO_READBACK_BODY = {
  id: 'cmpl-tan11095-no-readback',
  created: 1_700_000_000,
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
};

const chatPayload = (model: string): Record<string, unknown> => ({
  model,
  messages: [{ role: 'user', content: PROMPT_MARKER }],
});

function usageRows(handle: DbHandle): Array<Record<string, unknown>> {
  return handle.sqlite.prepare('SELECT * FROM usage_records').all() as Array<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// 迁移：已有库升级 + 空库
// ---------------------------------------------------------------------------

test('空库迁移：新增列与 request_id 唯一索引一次建成', (t) => {
  const handle = openDatabase(join(tempDir(t), 'empty.db'));
  t.after(() => closeDatabase(handle));
  const applied = migrateDatabase(handle);
  assert.ok(applied.includes('0055_usage_gateway_contract.sql'));

  const columns = handle.sqlite.prepare('PRAGMA table_info(usage_records)').all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  for (const name of [
    'request_id',
    'model_alias',
    'resolved_model',
    'upstream_model',
    'connection_ref',
    'cached_tokens',
    'priced',
  ]) {
    assert.ok(names.has(name), `缺少列 ${name}`);
  }
  const indexes = handle.sqlite.prepare('PRAGMA index_list(usage_records)').all() as Array<{ name: string }>;
  assert.ok(indexes.some((index) => index.name === 'idx_usage_request_id'));
});

test('已有库升级：旧行原样保留，新列表示未知（NULL，不是 0）', (t) => {
  const dir = tempDir(t);
  const beforeDir = join(dir, 'before');
  mkdirSync(beforeDir);
  for (const file of readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql'))) {
    if (file === '0055_usage_gateway_contract.sql') continue;
    copyFileSync(join(MIGRATIONS_DIR, file), join(beforeDir, file));
  }
  const handle = openDatabase(join(dir, 'legacy.db'));
  t.after(() => closeDatabase(handle));
  migrateDatabase(handle, beforeDir);
  handle.sqlite
    .prepare(
      `INSERT INTO usage_records
        (id, provider, model, prompt_tokens, completion_tokens, total_tokens, cost_micro_usd, created_at)
       VALUES ('legacy-1', 'openai', 'gpt-4o', 100, 50, 150, 3750, '2026-01-01T00:00:00.000Z')`,
    )
    .run();

  migrateDatabase(handle);
  const row = handle.sqlite.prepare('SELECT * FROM usage_records WHERE id = ?').get('legacy-1') as Record<string, unknown>;
  assert.equal(row['provider'], 'openai');
  assert.equal(row['prompt_tokens'], 100);
  assert.equal(row['cost_micro_usd'], 3750);
  for (const key of [
    'request_id',
    'model_alias',
    'resolved_model',
    'upstream_model',
    'connection_ref',
    'cached_tokens',
    'priced',
  ]) {
    assert.equal(row[key], null, `${key} 旧行应为 NULL（未知）`);
  }
  // 升级后原有汇总仍可读取
  const summary = new UsageService(handle).summary({ groupBy: 'provider' } as never);
  assert.equal(summary.total.promptTokens, 100);
});

// ---------------------------------------------------------------------------
// 正常 HTTP 入口
// ---------------------------------------------------------------------------

test('别名 + 缓存用量：字段来自可信连接/上游回读，公开汇总不含连接标识', async (t) => {
  const connectionId = 'conn-tan11095-a08';
  const { app, handle, calls } = fixture(t, {
    respond: () =>
      jsonResponse(
        successBody('upstream-confirmed-a08', {
          prompt_tokens: 20,
          completion_tokens: 8,
          total_tokens: 28,
          prompt_tokens_details: { cached_tokens: 7 },
        }),
      ),
    connection: {
      id: connectionId,
      name: 'fast-conn',
      ownerKey: 'personal:local-user',
      aliases: { fast: 'resolved-a08' },
      baseUrl: 'https://alias.test/v1',
    },
  });

  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: {
      'x-daex-token': AUTH,
      'x-daex-connection': 'fast-conn',
      'x-daex-run-id': 'run-a08',
    },
    payload: chatPayload('fast'),
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.url.startsWith('https://alias.test/v1'), calls[0]?.url);
  const body = JSON.parse(calls[0]?.body ?? '{}') as { model?: string };
  assert.equal(body.model, 'resolved-a08', '发给上游的必须是别名解析后的模型');
  assert.ok(calls[0]?.headers['authorization']?.startsWith('Bearer sk-SECRET_'), '上游应收到 vault 凭据');

  const rows = usageRows(handle);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.ok(typeof res.headers['x-request-id'] === 'string' && res.headers['x-request-id'], '追踪 ID 仍由响应头保留');
  assert.match(String(row['request_id']), /^gw-/, '用量幂等键必须是服务端内部 ID');
  assert.notEqual(row['request_id'], res.headers['x-request-id'], '用量幂等键不得复用可追踪 ID');
  assert.equal(row['model_alias'], 'fast');
  assert.equal(row['resolved_model'], 'resolved-a08');
  assert.equal(row['upstream_model'], 'upstream-confirmed-a08');
  assert.equal(row['connection_ref'], connectionId);
  assert.equal(row['cached_tokens'], 7);
  assert.equal(row['prompt_tokens'], 20);
  assert.equal(row['completion_tokens'], 8);
  assert.equal(row['run_id'], 'run-a08');
  assert.ok(typeof row['latency_ms'] === 'number' && (row['latency_ms'] as number) >= 0);
  assert.ok(row['priced'] === 0 || row['priced'] === 1);

  const summaryRes = await app.inject({
    method: 'GET',
    url: '/api/usage/summary?groupBy=provider',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(summaryRes.statusCode, 200, summaryRes.body);
  assert.equal(summaryRes.json().total.promptTokens, 20, '原有汇总仍按旧列累计');
  assert.ok(!summaryRes.body.includes(connectionId), '公开汇总不得暴露连接标识');
  const topRes = await app.inject({ method: 'GET', url: '/api/usage/top?by=provider', headers: { 'x-daex-token': AUTH } });
  assert.ok(!topRes.body.includes(connectionId), '公开 top 不得暴露连接标识');
});

test('缺失用量/价格：0 与未知分开落库，不伪造回读模型', async (t) => {
  const { app, handle } = fixture(t, {
    respond: () => jsonResponse(NO_READBACK_BODY),
  });
  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'x-daex-token': AUTH },
    payload: chatPayload('never-priced-model-zz'),
  });
  assert.equal(res.statusCode, 200, res.body);
  const row = usageRows(handle)[0]!;
  assert.equal(row['prompt_tokens'], 0, '上游缺用量时按 0 记录（0 有独立含义）');
  assert.equal(row['completion_tokens'], 0);
  assert.equal(row['cached_tokens'], null, '未上报缓存 token 应为 NULL（未知）');
  assert.equal(row['upstream_model'], null, '没有回读时不能把已解析模型写成上游确认模型');
  assert.equal(row['resolved_model'], 'never-priced-model-zz');
  assert.equal(row['priced'], 0, '价格表无报价应明确记为未定价');
});

test('流式重复末帧 + 同一终态重复通知：只写一笔', async (t) => {
  const sse = [
    'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"你"},"finish_reason":null}]}',
    '',
    'data: {"id":"c1","model":"upstream-stream-m","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5,"prompt_tokens_details":{"cached_tokens":0}}}',
    '',
    'data: {"id":"c1","model":"upstream-stream-m","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5,"prompt_tokens_details":{"cached_tokens":0}}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');
  const { app, handle } = fixture(t, {
    respond: () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });

  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'x-daex-token': AUTH },
    payload: { ...chatPayload('gpt-4o'), stream: true },
  });
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  assert.match(res.body, /\[DONE\]/);
  const rows = usageRows(handle);
  assert.equal(rows.length, 1, '重复末帧不应制造两笔');
  assert.equal(rows[0]?.['cached_tokens'], 0, '上游明确 0 必须保留为 0，不能变成 NULL');
  assert.equal(rows[0]?.['upstream_model'], 'upstream-stream-m');

  const requestId = String(rows[0]?.['request_id']);
  const again = new UsageService(handle).record({
    provider: 'openai',
    model: 'gpt-4o',
    promptTokens: 3,
    completionTokens: 2,
    requestId,
  });
  assert.equal(again.inserted, false, '同一 request_id 的重复终态通知必须被幂等吞掉');
  assert.equal(usageRows(handle).length, 1);
});

test('追踪号复用的成组请求：每次实际网关请求各自产生用量，内部 ID 互不相同', async (t) => {
  const trace = 'shared-trace-tan11095';
  const { app, handle, calls } = fixture(t, {
    respond: () => jsonResponse(successBody('gpt-4o', { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 })),
  });

  for (let i = 0; i < 3; i += 1) {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'x-daex-token': AUTH, 'x-request-id': trace },
      payload: chatPayload('gpt-4o'),
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.headers['x-request-id'], trace, '追踪 ID 必须原样回写响应头');
  }
  assert.equal(calls.length, 3);
  const rows = usageRows(handle);
  assert.equal(rows.length, 3, '复用追踪号的三个请求必须各自落一笔');
  const ids = rows.map((row) => String(row['request_id']));
  assert.equal(new Set(ids).size, 3, '内部 ID 必须分别关联每次实际网关请求');
  assert.ok(ids.every((id) => id.startsWith('gw-') && id !== trace), '内部 ID 不能等于可复用的追踪号');
});

test('流式 fallback：流式事件与降级共用同一内部 ID，一次请求只写一笔', async (t) => {
  const trace = 'fallback-trace-tan11095';
  const sse = [
    'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}',
    '',
    'data: {"id":"c1","model":"fallback-confirmed","choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');
  const { app, handle, calls } = fixture(t, {
    respond: (url, init) => {
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      const body = JSON.parse(rawBody) as { model?: string };
      if (body.model === 'primary-model') {
        return new Response('{"error":{"message":"rate limit"}}', {
          status: 429,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    routing: {
      version: 1,
      rules: [
        {
          id: 'tan11095-fallback',
          target: {
            provider: 'openai',
            model: 'primary-model',
            contextWindow: 8_000,
            price: { inputPerMTok: 1, outputPerMTok: 1 },
          },
          fallback: [
            {
              provider: 'openai',
              model: 'fallback-model',
              contextWindow: 8_000,
              price: { inputPerMTok: 1, outputPerMTok: 1 },
            },
          ],
        },
      ],
    },
  });

  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'x-daex-token': AUTH, 'x-request-id': trace },
    payload: { ...chatPayload('primary-model'), stream: true },
  });
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  assert.match(res.body, /\[DONE\]/);
  assert.equal(res.headers['x-daex-fallback'], 'true', '应确实走了 fallback');
  // 流式 hijack 路径维持原有响应头边界：不新增追踪头，也不外泄内部 ID。
  assert.equal(res.headers['x-request-id'], undefined);
  assert.ok(!res.body.includes(trace), '追踪值不得写入流式响应正文');
  assert.equal(calls.length, 2, '主模型失败后应继续降级');
  const rows = usageRows(handle);
  assert.equal(rows.length, 1, '失败主模型不写，降级成功的流式终态只写一笔');
  assert.match(String(rows[0]?.['request_id']), /^gw-/);
  assert.notEqual(rows[0]?.['request_id'], trace);
});

test('部分流无终态：没有 usage 就不写 usage 行', async (t) => {
  const sse = [
    'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"半截"},"finish_reason":null}]}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');
  const { app, handle } = fixture(t, {
    respond: () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });
  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'x-daex-token': AUTH },
    payload: { ...chatPayload('gpt-4o'), stream: true },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(usageRows(handle).length, 0, '部分流没有终态 usage，不应凭空记账');
});

test('上游失败：错误归一，且不写 usage', async (t) => {
  const { app, handle, logs } = fixture(t, {
    respond: () => new Response('{"error":{"message":"upstream boom"}}', { status: 500 }),
  });
  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'x-daex-token': AUTH },
    payload: chatPayload('gpt-4o'),
  });
  assert.equal(res.statusCode, 502, res.body);
  assert.equal(res.json().error.code, 'upstream');
  assert.equal(usageRows(handle).length, 0);
  const text = logs.join('\n');
  assert.ok(!text.includes(PROMPT_MARKER));
  assert.ok(!text.includes(KEY_SECRET));
});

test('跨团队边界：另一团队不能使用本团队连接，也不产生带连接标识的用量', async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'daex.db');
  const masterKeyPath = join(dir, 'master.key');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const vault = new SecretVault(handle, { masterKeyPath });
  const key = vault.create({
    provider: 'model-connection',
    label: 'team:team-a:conn-team-a-secret',
    secret: KEY_SECRET,
  });

  const now = new Date().toISOString();
  for (const [userId, email] of [
    ['user-a', 'a@tan11095.test'],
    ['user-b', 'b@tan11095.test'],
  ]) {
    handle.sqlite
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
         VALUES (?, ?, ?, 'not-a-real-hash', ?, ?)`,
      )
      .run(userId, email, userId, now, now);
    handle.sqlite
      .prepare(
        `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(`session-${userId}`, userId, `refresh-hash-${userId}`, now, now, new Date(Date.now() + 86_400_000).toISOString());
  }
  for (const teamId of ['team-a', 'team-b']) {
    handle.sqlite
      .prepare('INSERT INTO teams (id, name, key, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(teamId, teamId, teamId.toUpperCase(), now, now);
  }
  handle.sqlite
    .prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('team-a', 'user-a', 'owner', now, now);
  handle.sqlite
    .prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('team-b', 'user-b', 'owner', now, now);

  const connectionId = 'conn-team-a-secret';
  handle.sqlite
    .prepare(
      `INSERT INTO model_connections
        (id, name, scope, owner_key, team_id, protocol, base_url, device_id, credential_ref,
         model_aliases, probe_status, enabled, created_at, updated_at)
       VALUES (?, 'team-fast', 'team', 'team:team-a', 'team-a', 'openai', 'https://team.test/v1',
               NULL, ?, '{"fast":"team-resolved"}', 'untested', 1, ?, ?)`,
    )
    .run(connectionId, key.id, now, now);

  const calls: FetchCall[] = [];
  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: dbPath,
      DAEX_MASTER_KEY_PATH: masterKeyPath,
      DAEX_AUTH_SECRET: AUTH_SECRET,
    },
    dbHandle: handle,
    usage: { db: handle },
    gatewayFetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls.push({ url: String(input), headers: {}, body: String(init?.body ?? '') });
      return jsonResponse(successBody('team-confirmed', { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }));
    }) as unknown as typeof fetch,
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
  });

  const tokenA = signToken({ userId: 'user-a', sessionId: 'session-user-a', type: 'access', ttlSeconds: 3600 }, AUTH_SECRET);
  const tokenB = signToken({ userId: 'user-b', sessionId: 'session-user-b', type: 'access', ttlSeconds: 3600 }, AUTH_SECRET);

  const allowed = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: {
      'x-daex-token': AUTH,
      authorization: `Bearer ${tokenA}`,
      'x-daex-team': 'team-a',
      'x-daex-connection': 'team-fast',
    },
    payload: chatPayload('fast'),
  });
  assert.equal(allowed.statusCode, 200, allowed.body);
  assert.equal(usageRows(handle).length, 1);
  assert.equal(usageRows(handle)[0]?.['connection_ref'], connectionId);

  const denied = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: {
      'x-daex-token': AUTH,
      authorization: `Bearer ${tokenB}`,
      'x-daex-team': 'team-b',
      'x-daex-connection': 'team-fast',
    },
    payload: chatPayload('fast'),
  });
  assert.notEqual(denied.statusCode, 200, denied.body);
  assert.equal(usageRows(handle).length, 1, '跨团队请求不能新增用量行');
  assert.ok(!denied.body.includes(connectionId));
});

test('日志保护：认证头、上游 Key 与用户文本均不外泄', async (t) => {
  const { app, logs, calls } = fixture(t, {
    respond: () => jsonResponse(successBody('gpt-4o', { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })),
  });
  await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: {
      // /v1 只认 x-daex-token；authorization 带标记值用于验证日志脱敏。
      'x-daex-token': AUTH,
      authorization: `Bearer ${TOKEN_MARKER}`,
    },
    payload: chatPayload('gpt-4o'),
  });
  const text = logs.join('\n');
  assert.ok(text.length > 0, '应捕获到真实 pino 日志用于断言');
  assert.ok(!text.includes(TOKEN_MARKER), '认证头不得出现在日志');
  assert.ok(!text.includes(PROMPT_MARKER), '请求正文/用户文本不得出现在日志');
  assert.ok(!text.includes(KEY_SECRET), '上游 Key 不得出现在日志');
  assert.ok(!text.includes('"messages"'), '请求正文结构不得出现在日志');
  assert.ok(calls.some((call) => call.body.includes(PROMPT_MARKER)), '上游请求体确实含用户文本（对照）');
});
