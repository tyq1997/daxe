import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { signToken } from '../auth/tokens.ts';
import { DeviceService } from '../devices/service.ts';
import { McpDelegation } from '../local-mcp/delegation.ts';
import type { DispatcherService } from '../dispatcher/service.ts';
import type { McpIdentity } from '../mcp-auth/service.ts';
import { AppError } from '../../http/errors.ts';
import { PatrolService } from '../automation-patrol/service.ts';
import type { PatrolExecution } from '../automation-patrol/execution.ts';
import { Settings } from '../automation-patrol/contracts.ts';
import { SecretVault } from '../secrets/vault.ts';
import { BudgetService } from './budget.ts';
import { UsageService } from './service.ts';

/**
 * TAN-11096：真实 Fastify HTTP 监听 + 本机模拟上游。
 * 证据只记录状态码、合成预算、上游调用数与数据库行数；不写用户原文或凭据。
 */
const AUTH = 'tan11096-token';
const AUTH_SECRET = 'tan11096-auth-secret-at-least-32-bytes-long';
const PROMPT_MARKER = 'SECRET_USER_PROMPT_MARKER_tan11096';
const UPSTREAM_KEY = 'sk-TEST_UPSTREAM_MARKER_tan11096';
const MIGRATIONS_DIR = join(import.meta.dirname, '../../../drizzle');

type Recorded = Record<string, unknown>;

interface Upstream {
  url: string;
  calls: Recorded[];
  close: () => Promise<void>;
}

interface Fixture {
  handle: DbHandle;
  app: FastifyInstance;
  base: string;
  upstream: Upstream;
  logs: string[];
  token: (userId: string) => string;
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-team-budget-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      // Windows WAL 句柄可能短暂占用，由系统回收。
    }
  });
  return dir;
}

async function fakeUpstream(
  t: TestContext,
  respond: (body: Recorded) => { status: number; contentType: string; body: string },
): Promise<Upstream> {
  const calls: Recorded[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw || '{}') as Recorded;
      calls.push(body);
      const result = respond(body);
      res.writeHead(result.status, { 'content-type': result.contentType });
      res.end(result.body);
    })().catch(() => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"fake upstream failed"}}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = async (): Promise<void> => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.after(() => void close());
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    calls,
    close,
  };
}

const chatJson = (model: string): Record<string, unknown> => ({
  id: 'cmpl-tan11096',
  created: 1_700_000_000,
  model,
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
});

const sseTerminal = (model: string): string =>
  [
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] })}`,
    '',
    `data: ${JSON.stringify({ id: 'c1', model, choices: [], usage: { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 } })}`,
    '',
    'data: [DONE]',
    '',
  ].join('\n');

const jsonUpstream = (body: Recorded) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(chatJson(String(body.model ?? 'gpt-4o'))),
});

function seedUser(handle: DbHandle, userId: string, now: string): void {
  handle.sqlite
    .prepare(
      `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
       VALUES (?, ?, ?, 'not-a-real-hash', ?, ?)`,
    )
    .run(userId, `${userId}@tan11096.test`, userId, now, now);
  handle.sqlite
    .prepare(
      `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `session-${userId}`,
      userId,
      `refresh-${userId}`,
      now,
      now,
      new Date(Date.now() + 86_400_000).toISOString(),
    );
}

async function fixture(
  t: TestContext,
  options: {
    respond?: (body: Recorded) => { status: number; contentType: string; body: string };
    routing?: unknown;
  } = {},
): Promise<Fixture> {
  const dir = tempDir(t);
  const upstream = await fakeUpstream(t, options.respond ?? jsonUpstream);
  const dbPath = join(dir, 'daex.db');
  const masterKeyPath = join(dir, 'master.key');
  const routingPath = join(dir, 'routing.json');
  writeFileSync(routingPath, JSON.stringify(options.routing ?? { version: 1, rules: [] }));

  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const vault = new SecretVault(handle, { masterKeyPath });
  vault.create({ provider: 'openai', label: 'tan11096-upstream', secret: UPSTREAM_KEY });
  const now = new Date().toISOString();
  handle.sqlite
    .prepare(
      `INSERT INTO provider_settings (provider, base_url, model, note, is_default, status, updated_at)
       VALUES ('openai', ?, 'gpt-4o', '', 1, 'ok', ?)`,
    )
    .run(upstream.url, now);
  for (const userId of ['user-a', 'member-a', 'user-b']) seedUser(handle, userId, now);
  for (const [teamId, key] of [
    ['team-a', 'TMA'],
    ['team-b', 'TMB'],
  ]) {
    handle.sqlite
      .prepare('INSERT INTO teams (id, name, key, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(teamId, teamId, key, now, now);
  }
  for (const [teamId, userId, role] of [
    ['team-a', 'user-a', 'owner'],
    ['team-a', 'member-a', 'member'],
    ['team-b', 'user-b', 'owner'],
  ]) {
    handle.sqlite
      .prepare(
        'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(teamId, userId, role, now, now);
  }

  const logs: string[] = [];
  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: 'info',
      DAEX_DB_PATH: dbPath,
      DAEX_MASTER_KEY_PATH: masterKeyPath,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_ROUTING_PATH: routingPath,
      DAEX_CYCLE_LOOP: '0',
    },
    dbHandle: handle,
    usage: { db: handle },
    loggerStream: { write: (message: string) => logs.push(message) },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
  });
  return {
    handle,
    app,
    base: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`,
    upstream,
    logs,
    token: (userId: string) =>
      signToken(
        { userId, sessionId: `session-${userId}`, type: 'access', ttlSeconds: 3600 },
        AUTH_SECRET,
      ),
  };
}

const teamHeaders = (f: Fixture, userId: string, teamId: string): Record<string, string> => ({
  'x-daex-token': AUTH,
  authorization: `Bearer ${f.token(userId)}`,
  'x-daex-team': teamId,
  'content-type': 'application/json',
});

async function postJson(
  base: string,
  path: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

async function getJson(base: string, path: string, headers: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, { method: 'GET', headers });
}

async function putJson(
  base: string,
  path: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  });
}

async function textJson(res: Response): Promise<{ text: string; json: Record<string, unknown> }> {
  const text = await res.text();
  return { text, json: JSON.parse(text) as Record<string, unknown> };
}

function rows(handle: DbHandle): Array<Record<string, unknown>> {
  return handle.sqlite.prepare('SELECT * FROM usage_records').all() as Array<Record<string, unknown>>;
}

const chatBody = { model: 'gpt-4o', messages: [{ role: 'user', content: PROMPT_MARKER }] };
const responsesBody = { model: 'gpt-4o', store: false, input: PROMPT_MARKER };

// ---------------------------------------------------------------------------

test('0056 迁移：空库建列/索引，旧库升级保留旧行与全局预算', (t) => {
  const dir = tempDir(t);
  const empty = openDatabase(join(dir, 'empty.db'));
  t.after(() => closeDatabase(empty));
  const applied = migrateDatabase(empty);
  assert.ok(applied.includes('0056_usage_team_budget.sql'));
  for (const table of ['usage_records', 'usage_budgets']) {
    const columns = empty.sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === 'team_id'), `${table} 缺少 team_id`);
  }
  const indexes = empty.sqlite.prepare('PRAGMA index_list(usage_records)').all() as Array<{ name: string }>;
  assert.ok(indexes.some((index) => index.name === 'idx_usage_records_team_id'));

  const beforeDir = join(dir, 'before');
  mkdirSync(beforeDir);
  for (const file of readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql'))) {
    if (file === '0056_usage_team_budget.sql') continue;
    copyFileSync(join(MIGRATIONS_DIR, file), join(beforeDir, file));
  }
  const legacy = openDatabase(join(dir, 'legacy.db'));
  t.after(() => closeDatabase(legacy));
  migrateDatabase(legacy, beforeDir);
  legacy.sqlite
    .prepare(
      `INSERT INTO usage_records
        (id, provider, model, prompt_tokens, completion_tokens, total_tokens, cost_micro_usd, created_at)
       VALUES ('legacy-tan11096', 'openai', 'gpt-4o', 100, 50, 150, 3750, '2026-01-01T00:00:00.000Z')`,
    )
    .run();
  legacy.sqlite
    .prepare(
      `INSERT INTO usage_budgets (id, scope, limit_micro_usd, currency, updated_at)
       VALUES ('global', 'global', 9000, 'USD', '2026-01-01T00:00:00.000Z')`,
    )
    .run();

  migrateDatabase(legacy);
  const row = legacy.sqlite.prepare('SELECT * FROM usage_records WHERE id = ?').get('legacy-tan11096') as Record<string, unknown>;
  const budget = legacy.sqlite.prepare('SELECT * FROM usage_budgets WHERE id = ?').get('global') as Record<string, unknown>;
  assert.equal(row['team_id'], null, '旧用量行保持无归属');
  assert.equal(row['cost_micro_usd'], 3750);
  assert.equal(budget['team_id'], null, '旧全局预算保持无归属');
  assert.equal(budget['scope'], 'global');
  assert.equal(budget['limit_micro_usd'], 9000);
  assert.equal(new UsageService(legacy).getBudget().limitMicroUsd, 9000);
});

test('全局兼容与无预算：全局预算仍为提示语义，无团队归属行照常落账', async (t) => {
  const f = await fixture(t);
  new UsageService(f.handle).setBudget(1, 'USD');

  const res = await postJson(f.base, '/v1/chat/completions', chatBody, {
    'x-daex-token': AUTH,
    authorization: 'Bearer fixture-sdk-placeholder',
    'content-type': 'application/json',
  });
  assert.equal(res.status, 200, await res.text());
  assert.equal(f.upstream.calls.length, 1);
  assert.equal(rows(f.handle).length, 1);
  assert.equal(rows(f.handle)[0]?.['team_id'], null);
  const budget = await getJson(f.base, '/api/usage/budget', { 'x-daex-token': AUTH });
  assert.equal((await budget.json() as Record<string, unknown>)['limitMicroUsd'], 1);
  const text = f.logs.join('\n');
  assert.ok(!text.includes(PROMPT_MARKER), '用户文本不得进入日志');
  assert.ok(!text.includes(UPSTREAM_KEY), '上游 Key 不得进入日志');
});

test('团队 A 超限：两协议流式/非流式均 402 且零上游；团队 B 仍成功', async (t) => {
  const f = await fixture(t);
  const usage = new UsageService(f.handle);
  usage.record({
    provider: 'openai',
    model: 'gpt-4o',
    promptTokens: 0,
    completionTokens: 0,
    costMicroUsd: 1000,
    teamId: 'team-a',
  });
  usage.setBudget(500, 'USD', 'team-a');
  usage.setBudget(0, 'USD', 'team-b');
  const baselineCalls = f.upstream.calls.length;
  const baselineRows = rows(f.handle).length;

  const check = await getJson(
    f.base,
    '/api/usage/budget/check?teamId=team-a',
    teamHeaders(f, 'member-a', 'team-a'),
  );
  const checkResult = await textJson(check);
  assert.equal(check.status, 200, checkResult.text);
  const checkBody = checkResult.json;
  assert.equal(checkBody['allowed'], false);
  assert.equal((checkBody['budget'] as Record<string, unknown>)['teamId'], 'team-a');
  assert.match(String(checkBody['message']), /团队预算/);

  const deniedChat = await postJson(
    f.base,
    '/v1/chat/completions',
    chatBody,
    teamHeaders(f, 'user-a', 'team-a'),
  );
  const deniedChatResult = await textJson(deniedChat);
  assert.equal(deniedChat.status, 402, deniedChatResult.text);
  assert.equal((deniedChatResult.json['error'] as { code: string }).code, 'BUDGET_EXCEEDED');

  const deniedChatStream = await postJson(
    f.base,
    '/v1/chat/completions',
    { ...chatBody, stream: true },
    teamHeaders(f, 'user-a', 'team-a'),
  );
  assert.equal(deniedChatStream.status, 402, await deniedChatStream.text());

  const deniedResponses = await postJson(
    f.base,
    '/v1/responses',
    responsesBody,
    teamHeaders(f, 'user-a', 'team-a'),
  );
  const deniedResponsesResult = await textJson(deniedResponses);
  assert.equal(deniedResponses.status, 402, deniedResponsesResult.text);
  assert.equal((deniedResponsesResult.json['error'] as { code: string }).code, 'BUDGET_EXCEEDED');

  const deniedResponsesStream = await postJson(
    f.base,
    '/v1/responses',
    { ...responsesBody, stream: true },
    teamHeaders(f, 'user-a', 'team-a'),
  );
  assert.equal(deniedResponsesStream.status, 402, await deniedResponsesStream.text());

  assert.equal(f.upstream.calls.length, baselineCalls, '超限请求不得打上游');
  assert.equal(rows(f.handle).length, baselineRows, '超限请求不得新增用量行');

  const allowedB = await postJson(
    f.base,
    '/v1/chat/completions',
    chatBody,
    teamHeaders(f, 'user-b', 'team-b'),
  );
  assert.equal(allowedB.status, 200, await allowedB.text());
  const allowedResponses = await postJson(
    f.base,
    '/v1/responses',
    responsesBody,
    teamHeaders(f, 'user-b', 'team-b'),
  );
  assert.equal(allowedResponses.status, 200, await allowedResponses.text());
  assert.equal(f.upstream.calls.length, baselineCalls + 2);
  assert.equal(rows(f.handle).length, baselineRows + 2);
  assert.ok(rows(f.handle).slice(baselineRows).every((row) => row['team_id'] === 'team-b'));
});

test('权限：成员可读团队预算，更新需管理权限，跨团队拒绝', async (t) => {
  const f = await fixture(t);
  const read = await getJson(
    f.base,
    '/api/usage/budget?teamId=team-a',
    teamHeaders(f, 'member-a', 'team-a'),
  );
  const readResult = await textJson(read);
  assert.equal(read.status, 200, readResult.text);
  assert.equal(readResult.json['teamId'], 'team-a');

  const memberWrite = await putJson(
    f.base,
    '/api/usage/budget',
    { teamId: 'team-a', limitMicroUsd: 2000 },
    teamHeaders(f, 'member-a', 'team-a'),
  );
  assert.equal(memberWrite.status, 403, await memberWrite.text());

  const crossTeam = await getJson(
    f.base,
    '/api/usage/budget?teamId=team-a',
    teamHeaders(f, 'user-b', 'team-b'),
  );
  assert.ok([403, 404].includes(crossTeam.status), await crossTeam.text());

  const ownerWrite = await putJson(
    f.base,
    '/api/usage/budget',
    { limitMicroUsd: 2000 },
    { authorization: `Bearer ${f.token('user-a')}`, 'x-daex-team': 'team-a', 'content-type': 'application/json' },
  );
  const ownerWriteResult = await textJson(ownerWrite);
  assert.equal(ownerWrite.status, 200, ownerWriteResult.text);
  assert.equal(ownerWriteResult.json['limitMicroUsd'], 2000);
  const summary = await getJson(
    f.base,
    '/api/usage/summary?groupBy=day&teamId=team-a',
    teamHeaders(f, 'member-a', 'team-a'),
  );
  assert.equal(summary.status, 200, await summary.text());
});

test('汇总、排行和预算各自隔离两团队与历史无归属用量', async (t) => {
  const f = await fixture(t);
  const usage = new UsageService(f.handle);
  const admin = { 'x-daex-token': AUTH, 'content-type': 'application/json' };
  const scopes = [
    { teamId: 'team-a', user: 'member-a', agentId: 'agent-a', spent: 11, limit: 30 },
    { teamId: 'team-b', user: 'user-b', agentId: 'agent-b', spent: 22, limit: 40 },
    { teamId: undefined, user: undefined, agentId: 'legacy-agent', spent: 33, limit: 50 },
  ];
  for (const { teamId, agentId, spent, limit } of scopes) {
    usage.record({
      teamId, agentId, provider: 'openai', model: 'gpt-4o', promptTokens: 1,
      completionTokens: 0, costMicroUsd: spent,
    });
    usage.setBudget(limit, 'USD', teamId);
  }

  for (const { teamId, user, agentId, spent, limit } of scopes) {
    const headers = user ? { authorization: `Bearer ${f.token(user)}` } : admin;
    const query = teamId ? `&teamId=${teamId}` : '';
    const summary = await getJson(f.base, `/api/usage/summary?groupBy=agent${query}`, headers);
    const { json } = await textJson(summary);
    assert.equal(summary.status, 200);
    assert.deepEqual((json['buckets'] as Array<{ key: string }>).map(({ key }) => key), [agentId]);
    assert.equal((json['total'] as { costMicroUsd: number }).costMicroUsd, spent);

    const top = await getJson(f.base, `/api/usage/top?by=agent${query}`, headers);
    assert.equal(top.status, 200);
    assert.deepEqual((await textJson(top)).json['items'], json['buckets']);

    const budgetHeaders = teamId ? { ...headers, 'x-daex-team': teamId } : headers;
    for (const suffix of ['budget', 'budget/check']) {
      const budget = await getJson(f.base, `/api/usage/${suffix}`, budgetHeaders);
      assert.equal(budget.status, 200);
      const result = (await textJson(budget)).json;
      const view = (result['budget'] ?? result) as Record<string, unknown>;
      assert.equal(view['limitMicroUsd'], limit);
      assert.equal(view['spentMicroUsd'], spent);
      assert.equal(view['teamId'], teamId);
    }
  }

  for (const endpoint of ['summary', 'top', 'budget', 'budget/check']) {
    const path = `/api/usage/${endpoint}`;
    const actor = { ...admin, authorization: `Bearer ${f.token('member-a')}` };
    for (const [target, headers, status] of [
      [path, {}, 401],
      [path, { 'x-daex-token': 'invalid' }, 401],
      [path, { ...admin, authorization: 'Basic invalid' }, 401],
      [path, actor, 403],
      [`${path}?teamId=team-b`, actor, 403],
      [`${path}?teamId=team-a`, { ...actor, 'x-daex-team': 'team-b' }, 403],
    ] as const) {
      const denied = await getJson(f.base, target, headers);
      assert.equal(denied.status, status, await denied.text());
    }
  }

  const deniedWrite = await putJson(f.base, '/api/usage/budget', { limitMicroUsd: 1 }, {
    ...admin, authorization: `Bearer ${f.token('user-a')}`,
  });
  assert.equal(deniedWrite.status, 403, await deniedWrite.text());
  const adminWrite = await putJson(f.base, '/api/usage/budget', { limitMicroUsd: 60 }, admin);
  const result = await textJson(adminWrite);
  assert.equal(adminWrite.status, 200, result.text);
  assert.equal(result.json['spentMicroUsd'], 33);
  assert.equal(result.json['limitMicroUsd'], 60);
  assert.equal(usage.getBudget('team-a').limitMicroUsd, 30);
  assert.equal(usage.getBudget('team-b').limitMicroUsd, 40);
});

test('网关显式团队、设备和连接授权失败时不转发、不计量', async (t) => {
  const f = await fixture(t);
  const usage = new UsageService(f.handle);
  const devices = new DeviceService(f.handle);
  const pair = (ownerId: string, teamId: string, publicKey: string) =>
    devices.pair({ code: devices.createPairingCode({ ownerId, teamId }).code, name: 'fixture-device', publicKey });
  const keyA = 'fixture-public-key-team-a'.repeat(2);
  const deviceA = pair('user-a', 'team-a', keyA);
  const deviceB = pair('user-b', 'team-b', 'fixture-public-key-team-b'.repeat(2));
  const conn = async (name: string, deviceId?: string) => {
    const created = await postJson(f.base, '/api/model-connections', {
      name, deviceId, scope: 'team', protocol: 'openai-compatible', baseUrl: f.upstream.url,
      credential: UPSTREAM_KEY, modelAliases: { fixture: 'gpt-4o' },
    }, teamHeaders(f, 'user-a', 'team-a'));
    const result = await textJson(created);
    assert.equal(created.status, 201, result.text);
    return String(result.json['id']);
  };
  const connection = await conn('fixture-team-a');
  const boundConnection = await conn('fixture-bound-a', deviceA.device.id);
  const plain = { 'x-daex-token': AUTH, 'content-type': 'application/json' };
  const teamA = teamHeaders(f, 'user-a', 'team-a');
  const teamB = teamHeaders(f, 'user-b', 'team-b');
  const revokedJwt = f.token('member-a');
  f.handle.sqlite.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ?')
    .run(new Date().toISOString(), 'member-a');
  usage.setBudget(1, 'USD', 'team-a');
  usage.record({
    teamId: 'team-a', provider: 'openai', model: 'gpt-4o', promptTokens: 0,
    completionTokens: 0, costMicroUsd: 1,
  });

  for (const [endpoint, body] of [
    ['/v1/chat/completions', chatBody],
    ['/v1/responses', responsesBody],
  ] as const) {
    for (const stream of [false, true]) {
      for (const [headers, status, code] of [
        [{ ...plain, 'x-daex-team': 'team-a' }, 401, 'UNAUTHORIZED'],
        [{ ...teamA, authorization: `Bearer ${revokedJwt}` }, 401, 'UNAUTHORIZED'],
        [{ ...teamA, 'x-daex-team': 'team-b' }, 403, 'FORBIDDEN'],
        [{ ...teamA, 'x-daex-device-token': 'invalid' }, 401, 'UNAUTHORIZED'],
        [{ ...teamA, 'x-daex-device-token': deviceB.token }, 403, 'FORBIDDEN'],
        [{ ...teamA, 'x-daex-device-id': deviceB.device.id }, 403, 'FORBIDDEN'],
        [{ ...teamB, 'x-daex-connection': connection }, 403, 'auth'],
        [{ ...teamA, 'x-daex-connection': boundConnection }, 403, 'auth'],
        [{ ...plain, 'x-daex-device-token': deviceA.token, 'x-daex-connection': connection }, 402, 'BUDGET_EXCEEDED'],
      ] as const) {
        const response = await postJson(f.base, endpoint, { ...body, stream }, headers);
        const result = await textJson(response);
        assert.equal(response.status, status, result.text);
        assert.equal((result.json['error'] as { code: string }).code, code);
      }
    }
  }
  assert.equal(f.upstream.calls.length, 0);
  assert.equal(rows(f.handle).length, 1);

  const repaired = pair('user-b', 'team-b', keyA);
  assert.equal(repaired.device.id, deviceA.device.id);
  const stale = await postJson(f.base, '/v1/chat/completions', chatBody, {
    ...teamA, 'x-daex-device-token': repaired.token, 'x-daex-connection': boundConnection,
  });
  assert.equal(stale.status, 403, await stale.text());
  assert.equal(f.upstream.calls.length, 0);
  assert.equal(rows(f.handle).length, 1);

  usage.setBudget(0, 'USD', 'team-a');
  const allowed = await postJson(f.base, '/v1/chat/completions', chatBody, {
    ...teamA, 'x-daex-connection': connection,
  });
  assert.equal(allowed.status, 200, await allowed.text());
  const personal = await postJson(f.base, '/v1/responses', responsesBody, {
    ...plain, authorization: `Bearer ${f.token('user-b')}`,
  });
  assert.equal(personal.status, 200, await personal.text());
  assert.equal(f.upstream.calls.length, 2);
  const recorded = rows(f.handle);
  assert.equal(recorded.length, 3);
  assert.equal(recorded[1]?.['team_id'], 'team-a');
  assert.equal(recorded[1]?.['connection_ref'], connection);
  assert.equal(recorded[2]?.['team_id'], null);
});

test('流式降级：同一内部幂等键只落一笔带团队归属的用量', async (t) => {
  const f = await fixture(t, {
    respond: (body) =>
      body.model === 'primary-model'
        ? {
            status: 429,
            contentType: 'application/json',
            body: '{"error":{"message":"rate limited"}}',
          }
        : { status: 200, contentType: 'text/event-stream', body: sseTerminal('fallback-confirmed') },
    routing: {
      version: 1,
      rules: [
        {
          id: 'tan11096-fallback',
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
  new UsageService(f.handle).setBudget(100_000, 'USD', 'team-a');

  const res = await postJson(
    f.base,
    '/v1/chat/completions',
    { model: 'primary-model', messages: [{ role: 'user', content: PROMPT_MARKER }], stream: true },
    teamHeaders(f, 'user-a', 'team-a'),
  );
  const body = await res.text();
  assert.equal(res.status, 200, body.slice(0, 300));
  assert.equal(res.headers.get('x-daex-fallback'), 'true');
  assert.match(body, /\[DONE\]/);
  assert.ok(f.upstream.calls.length >= 2, '主模型失败后应走 fallback');
  const recorded = rows(f.handle);
  assert.equal(recorded.length, 1, '流式+降级只应落一笔');
  assert.equal(recorded[0]?.['team_id'], 'team-a');
  assert.match(String(recorded[0]?.['request_id']), /^gw-/);
  assert.ok(!body.includes(PROMPT_MARKER), '用户文本不得进入响应');
});


// ---------------------------------------------------------------------------
// TAN-11200：多作用域预算、80% 告警、100% 硬拦截、审批解锁与审计
// ---------------------------------------------------------------------------

interface BudgetFixture {
  handle: DbHandle;
  app: FastifyInstance;
  budget: BudgetService;
  ownerId: string;
}

/** 预算测试夹具：真实迁移 + HTTP 路由；团队/项目/智能体/负责人全部就位。 */
function budgetFixture(t: TestContext): BudgetFixture {
  const dir = tempDir(t);
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  const now = new Date().toISOString();
  const ownerId = 'budget-owner';
  seedUser(handle, ownerId, now);
  handle.sqlite.prepare("INSERT INTO teams (id, name, key, created_at, updated_at) VALUES ('team-b','预算团队','BUD',?,?)")
    .run(now, now);
  handle.sqlite
    .prepare("INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES ('team-b', ?, 'owner', ?, ?)")
    .run(ownerId, now, now);
  handle.sqlite
    .prepare("INSERT INTO projects (id, name, slug, team_id, created_at, updated_at) VALUES ('proj-b','预算项目','budget-project','team-b',?,?)")
    .run(now, now);
  handle.sqlite
    .prepare("INSERT INTO agents (id, name, adapter_type, team_id, status, created_at, updated_at) VALUES ('agent-b','预算智能体','external','team-b','offline',?,?)")
    .run(now, now);
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: join(dir, 'daex.db') },
    dbHandle: handle,
    usage: { db: handle },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
  });
  return { handle, app, budget: new BudgetService(handle), ownerId };
}

function spend(handle: DbHandle, costMicroUsd: number, projectId = 'proj-b', agentId = 'agent-b'): void {
  new UsageService(handle).record({
    provider: 'openai',
    model: 'gpt-4o',
    promptTokens: 0,
    completionTokens: 0,
    costMicroUsd,
    teamId: 'team-b',
    projectId,
    agentId,
  });
}

function auditEvents(handle: DbHandle): string[] {
  return (handle.sqlite.prepare('SELECT event FROM usage_budget_audit ORDER BY seq').all() as Array<{ event: string }>)
    .map((row) => row.event);
}

function notificationCount(handle: DbHandle, userId: string, kind?: string): number {
  const row = handle.sqlite
    .prepare(
      `SELECT COUNT(*) AS count FROM inbox_items WHERE user_id = ?${kind ? ' AND kind = ?' : ''}`,
    )
    .get(...(kind ? [userId, kind] : [userId])) as { count: number };
  return row.count;
}

test('预算 80%：触发站内通知与审计，但允许继续派单', async (t) => {
  const f = budgetFixture(t);
  const policy = f.budget.setPolicy({
    scope: 'team',
    scopeId: 'team-b',
    limitMicroUsd: 1000,
    currency: 'USD',
    period: 'monthly',
    thresholdRatio: 0.8,
  });
  assert.equal(policy.warning, false);
  spend(f.handle, 800);

  const decision = f.budget.checkDispatch({ teamId: 'team-b', projectId: 'proj-b', agentId: 'agent-b', source: 'manual' });
  assert.equal(decision.allowed, true, '80% 只告警，不阻断');
  assert.equal(decision.warnings.length, 1);
  assert.equal(decision.blockedBy.length, 0);
  assert.equal(decision.statuses[0]?.ratio, 0.8);
  assert.equal(decision.statuses[0]?.warning, true);
  assert.equal(decision.statuses[0]?.blocked, false);
  assert.match(decision.message, /80\.0%/);
  assert.equal(notificationCount(f.handle, f.ownerId, 'budget_warning'), 1);
  assert.deepEqual(auditEvents(f.handle).filter((event) => event === 'budget.warning'), ['budget.warning']);

  // 重复检查不应重复发通知/写告警审计。
  f.budget.checkDispatch({ teamId: 'team-b', projectId: 'proj-b', agentId: 'agent-b', source: 'manual' });
  assert.equal(notificationCount(f.handle, f.ownerId, 'budget_warning'), 1);
  assert.deepEqual(auditEvents(f.handle).filter((event) => event === 'budget.warning'), ['budget.warning']);

  const status = await f.app.inject({
    method: 'GET',
    url: '/api/usage/budgets/status?scope=team&scopeId=team-b',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(status.statusCode, 200, status.body);
  assert.equal((status.json() as Record<string, unknown>)['warning'], true);

  const put = await f.app.inject({
    method: 'PUT',
    url: '/api/usage/budgets',
    headers: { 'x-daex-token': AUTH, 'content-type': 'application/json' },
    payload: { scope: 'team', scopeId: 'team-b', limitMicroUsd: 1000, currency: 'USD' },
  });
  assert.equal(put.statusCode, 200, put.body);
  assert.equal((put.json() as Record<string, unknown>)['scope'], 'team');
  const list = await f.app.inject({
    method: 'GET',
    url: '/api/usage/budgets?teamId=team-b',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(list.statusCode, 200, list.body);
  assert.equal((list.json() as { items: unknown[] }).items.length, 1);
  const legacyCheck = await f.app.inject({
    method: 'GET',
    url: '/api/usage/budget/check?teamId=team-b&projectId=proj-b',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(legacyCheck.statusCode, 200, legacyCheck.body);
  const legacyBody = legacyCheck.json() as Record<string, unknown>;
  assert.equal(legacyBody['allowed'], true);
  assert.equal((legacyBody['warnings'] as unknown[]).length, 1);
  assert.equal((legacyBody['budget'] as Record<string, unknown>)['teamId'], 'team-b');
});

test('预算 100%：生成审批单并硬拦截；追加额度后立即恢复', async (t) => {
  const f = budgetFixture(t);
  f.budget.setPolicy({ scope: 'team', scopeId: 'team-b', limitMicroUsd: 1000, currency: 'USD', period: 'monthly' });
  spend(f.handle, 1000);

  const blocked = f.budget.checkDispatch({ teamId: 'team-b', projectId: 'proj-b', agentId: 'agent-b', source: 'automation-patrol' });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.blockedBy.length, 1);
  assert.equal(blocked.blockedBy[0]?.blocked, true);
  assert.equal(blocked.blockedBy[0]?.exhausted, true);
  assert.match(blocked.message, /审批/);
  const approvals = f.budget.listApprovals({ teamId: 'team-b', status: 'pending' });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]?.scope, 'team');
  assert.equal(approvals[0]?.status, 'pending');
  assert.equal(approvals[0]?.requestedExtraMicroUsd, 1000);
  assert.equal(notificationCount(f.handle, f.ownerId, 'budget_blocked'), 1);
  assert.ok(auditEvents(f.handle).includes('budget.blocked'));
  assert.ok(auditEvents(f.handle).includes('budget.approval_requested'));

  // 重复拦截不重复建单。
  const blockedAgain = f.budget.checkDispatch({ teamId: 'team-b', projectId: 'proj-b', agentId: 'agent-b', source: 'dispatch_issue_to_agent' });
  assert.equal(blockedAgain.allowed, false);
  const legacyBlocked = await f.app.inject({
    method: 'GET',
    url: '/api/usage/budget/check?teamId=team-b&projectId=proj-b',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(legacyBlocked.statusCode, 200, legacyBlocked.body);
  assert.equal((legacyBlocked.json() as Record<string, unknown>)['allowed'], false);
  assert.equal(((legacyBlocked.json() as Record<string, unknown>)['blockedBy'] as unknown[]).length, 1);
  assert.equal(f.budget.listApprovals({ teamId: 'team-b', status: 'pending' }).length, 1);
  assert.equal(auditEvents(f.handle).filter((event) => event === 'budget.blocked').length, 1);

  const approved = f.budget.decideApproval(approvals[0]!.id, {
    decision: 'approved',
    additionalLimitMicroUsd: 500,
    actorType: 'user',
    actorId: f.ownerId,
  });
  assert.ok(approved);
  assert.equal(approved.resumed, true);
  assert.equal(approved.applied, true);
  assert.equal(approved.budget.limitMicroUsd, 1500);
  assert.equal(approved.budget.blocked, false);
  assert.equal(f.budget.listApprovals({ teamId: 'team-b', status: 'pending' }).length, 0);
  assert.ok(auditEvents(f.handle).includes('budget.approval_approved'));
  assert.ok(auditEvents(f.handle).includes('budget.unlocked'));

  const resumed = f.budget.checkDispatch({ teamId: 'team-b', projectId: 'proj-b', agentId: 'agent-b', source: 'manual' });
  assert.equal(resumed.allowed, true, '审批追加额度后立即恢复派单');

  const verify = f.budget.verifyAudit();
  assert.equal(verify.ok, true, JSON.stringify(verify));
  const csv = f.budget.exportCsv({ teamId: 'team-b' });
  assert.match(csv, /^seq,id,created_at,event,/);
  assert.match(csv, /budget\.approval_approved/);
  assert.match(csv, /budget\.unlocked/);
  assert.equal(csv.split('\n').length, f.budget.listAudit({ teamId: 'team-b', limit: 500 }).length + 1);

  const verifyHttp = await f.app.inject({
    method: 'GET',
    url: '/api/usage/budget/audit/verify',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(verifyHttp.statusCode, 200, verifyHttp.body);
  assert.equal((verifyHttp.json() as Record<string, unknown>)['ok'], true);
  const csvHttp = await f.app.inject({
    method: 'GET',
    url: '/api/usage/budget/audit/export.csv?teamId=team-b',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(csvHttp.statusCode, 200, csvHttp.body);
  assert.match(String(csvHttp.headers['content-type']), /text\/csv/);
  assert.match(csvHttp.body, /budget\.approval_approved/);
  const approvalsHttp = await f.app.inject({
    method: 'GET',
    url: '/api/approvals/budget?teamId=team-b',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(approvalsHttp.statusCode, 200, approvalsHttp.body);
  assert.equal((approvalsHttp.json() as { total: number }).total, 1);

  // 审计账本追加式：UPDATE/DELETE 必须被触发器拒绝。
  assert.throws(
    () => f.handle.sqlite.prepare("UPDATE usage_budget_audit SET detail = 'tampered'").run(),
    /append-only/,
  );
  assert.throws(
    () => f.handle.sqlite.prepare('DELETE FROM usage_budget_audit').run(),
    /append-only/,
  );
});

test('项目 / 智能体双作用域：分别硬拦截，逐个审批后恢复', async (t) => {
  const f = budgetFixture(t);
  f.budget.setPolicy({ scope: 'project', scopeId: 'proj-b', limitMicroUsd: 500, currency: 'USD', period: 'monthly' });
  f.budget.setPolicy({ scope: 'agent', scopeId: 'agent-b', limitMicroUsd: 500, currency: 'USD', period: 'monthly' });
  spend(f.handle, 600);

  const blocked = f.budget.checkDispatch({ teamId: 'team-b', projectId: 'proj-b', agentId: 'agent-b', source: 'manual' });
  assert.equal(blocked.allowed, false);
  assert.deepEqual(blocked.blockedBy.map((entry) => entry.scope).sort(), ['agent', 'project']);
  const approvals = f.budget.listApprovals({ teamId: 'team-b', status: 'pending' });
  assert.equal(approvals.length, 2);

  const projectApproval = approvals.find((entry) => entry.scope === 'project')!;
  const agentApproval = approvals.find((entry) => entry.scope === 'agent')!;
  f.budget.decideApproval(projectApproval.id, {
    decision: 'approved',
    additionalLimitMicroUsd: 500,
    actorType: 'user',
    actorId: f.ownerId,
  });
  const stillBlocked = f.budget.checkDispatch({ teamId: 'team-b', projectId: 'proj-b', agentId: 'agent-b', source: 'manual' });
  assert.equal(stillBlocked.allowed, false, '智能体预算仍超限');
  assert.deepEqual(stillBlocked.blockedBy.map((entry) => entry.scope), ['agent']);

  f.budget.decideApproval(agentApproval.id, {
    decision: 'approved',
    releaseUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
    releaseReason: '联调临时放行',
    actorType: 'user',
    actorId: f.ownerId,
  });
  const resumed = f.budget.checkDispatch({ teamId: 'team-b', projectId: 'proj-b', agentId: 'agent-b', source: 'manual' });
  assert.equal(resumed.allowed, true);
  const agentStatus = f.budget.getPolicy('agent', 'agent-b');
  assert.equal(agentStatus?.temporaryRelease, true);
  assert.equal(agentStatus?.blocked, false);

  // 拒绝审批：保持拦截，并写入拒绝审计。
  f.budget.setPolicy({ scope: 'project', scopeId: 'proj-b', limitMicroUsd: 500, currency: 'USD', period: 'monthly' });
  f.budget.checkDispatch({ teamId: 'team-b', projectId: 'proj-b', agentId: 'agent-b', source: 'manual' });
  const rejectedCandidate = f.budget.listApprovals({ teamId: 'team-b', status: 'pending' })
    .find((entry) => entry.scope === 'project');
  assert.ok(rejectedCandidate, '降低项目限额后应重新生成待审批单');
  const rejected = f.budget.decideApproval(rejectedCandidate.id, {
    decision: 'rejected',
    actorType: 'user',
    actorId: f.ownerId,
  });
  assert.equal(rejected?.resumed, false);
  assert.equal(rejected?.budget.blocked, true);
  assert.ok(auditEvents(f.handle).includes('budget.approval_rejected'));
});

test('dispatch_issue_to_agent：80% 放行、100% 返回 BUDGET_EXCEEDED，审批后恢复', async (t) => {
  const f = budgetFixture(t);
  const now = new Date().toISOString();
  for (const [id, identifier] of [
    ['iss-b1', 'BUD-1'],
    ['iss-b2', 'BUD-2'],
  ]) {
    f.handle.sqlite
      .prepare(
        `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, project_id, created_at, updated_at)
         VALUES (?, ?, ?, 'todo', 'medium', 'user', ?, 'team-b', 'proj-b', ?, ?)`,
      )
      .run(id, identifier, identifier, f.ownerId, now, now);
  }
  f.handle.sqlite
    .prepare("UPDATE agents SET model_ref = 'model-b', available_models = '[\"model-b\"]', enabled = 1 WHERE id = 'agent-b'")
    .run();

  const calls: Array<{ issueId: string; agentId: string; model?: string }> = [];
  const dispatcher = {
    deliverToAgent: (issueId: string, agentId: string, _source: string, _configId?: string, model?: string) => {
      calls.push({ issueId, agentId, ...(model ? { model } : {}) });
      return { issueId, agentId, external: true, pending: false, runId: `run-${issueId}` };
    },
  } as unknown as DispatcherService;
  const delegation = new McpDelegation(f.handle, dispatcher, {});
  const identity: McpIdentity = {
    kind: 'user',
    id: f.ownerId,
    displayName: '预算负责人',
    authMethod: 'jwt',
    credentialId: null,
    scopes: ['write'],
    teamIds: ['team-b'],
    binding: 'local',
  };

  f.budget.setPolicy({ scope: 'project', scopeId: 'proj-b', limitMicroUsd: 1000, currency: 'USD', period: 'monthly' });
  spend(f.handle, 800);
  const atWarning = await delegation.dispatch(identity, { id: 'iss-b1', agentName: '预算智能体', model: 'model-b' });
  assert.equal(atWarning.model, 'model-b');
  assert.equal(calls.length, 1, '80% 允许手动派单');

  spend(f.handle, 200);
  await assert.rejects(
    () => delegation.dispatch(identity, { id: 'iss-b2', agentName: '预算智能体', model: 'model-b' }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'BUDGET_EXCEEDED');
      assert.equal(error.statusCode, 402);
      assert.match(error.message, /预算|审批/);
      return true;
    },
  );
  assert.equal(calls.length, 1, '100% 不得调用派单投递');
  const approval = f.budget.listApprovals({ teamId: 'team-b', status: 'pending' })[0]!;
  f.budget.decideApproval(approval.id, {
    decision: 'approved',
    additionalLimitMicroUsd: 1000,
    actorType: 'user',
    actorId: f.ownerId,
  });
  const resumed = await delegation.dispatch(identity, { id: 'iss-b2', agentName: '预算智能体', model: 'model-b' });
  assert.equal(resumed.model, 'model-b');
  assert.equal(calls.length, 2, '审批通过后派单恢复');
});

test('轮巡派单入口：项目预算 100% 时 gateDispatch 暂停新派单且不启动执行会话', async (t) => {
  const f = budgetFixture(t);
  const now = new Date();
  f.handle.sqlite
    .prepare(
      `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, project_id, created_at, updated_at)
       VALUES ('iss-patrol','BUD-P1','轮巡预算事项','todo','high','user',?, 'team-b','proj-b', ?, ?)`,
    )
    .run(f.ownerId, now.toISOString(), now.toISOString());

  let turns = 0;
  const agent = (id: string) => ({
    id,
    name: id,
    adapterType: 'external',
    adapterConfig: '{}',
    command: null,
    args: '[]',
    cwd: null,
    deviceId: null,
    teamId: 'team-b',
    env: '{}',
    enabled: 1,
    modelRef: null,
  });
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive'> = {
    agent: (id) => (['dispatcher-p', 'worker-p'].includes(id) ? agent(id) : undefined),
    models: async () => ({ models: [{ id: 'model-p', label: 'Model P', efforts: [{ id: 'low', label: 'Low' }] }] }),
    list: async () => [],
    archive: async () => undefined,
    turn: async () => {
      turns += 1;
      throw new Error('预算 100% 时不应创建执行会话');
    },
  };
  for (const id of ['dispatcher-p', 'worker-p']) {
    f.handle.sqlite
      .prepare("INSERT INTO agents (id, name, adapter_type, team_id, status, enabled, created_at, updated_at) VALUES (?,?, 'external','team-b','offline',1,?,?)")
      .run(id, id, now.toISOString(), now.toISOString());
  }
  const service = new PatrolService({
    db: f.handle,
    env: {},
    issues: () => ({
      get: () => undefined,
    }) as never,
    eligible: () => true,
    authorizeOwner: () => undefined,
    now: () => now,
    execution,
  });
  const settings = Settings.parse({
    enabled: true,
    dispatch: { agentId: 'dispatcher-p', model: 'model-p', effort: 'low' },
    executor: { agentId: 'worker-p', model: 'model-p' },
    projects: ['proj-b'],
    syncLinear: false,
  });
  service.save('team-b', f.ownerId, settings);

  f.budget.setPolicy({ scope: 'project', scopeId: 'proj-b', limitMicroUsd: 100, currency: 'USD', period: 'monthly' });
  spend(f.handle, 100);
  assert.equal(await service.tick('team-b'), true);

  const task = service.task('team-b', 'iss-patrol');
  assert.ok(task, '扫描应登记任务');
  assert.equal(task.phase, 'ready');
  assert.ok(task.budgetHold, '任务应记录预算暂停标识');
  assert.equal(turns, 0, '100% 时不得启动任何执行/调度会话');
  assert.equal(f.budget.listApprovals({ teamId: 'team-b', status: 'pending' }).length, 1);
  const logs = service.logs('team-b') as Array<{ action: string; detail: string }>;
  assert.ok(logs.some((entry) => entry.action.includes('预算')));
});
