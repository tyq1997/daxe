import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { appError } from '../../http/errors.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { buildApp } from '../../app.ts';
import { registerAccountRelayRoutes } from './account-relay-routes.ts';

interface RouteFixture {
  app: FastifyInstance;
  root: string;
  sqlite: ReturnType<typeof openDatabase>['sqlite'];
  state: {
    visible: string[] | undefined;
    deny: Set<string>;
    authCalls: Array<{ teamId: string; permission: string }>;
  };
}

function setup(t: TestContext): RouteFixture {
  const base = mkdtempSync(join(tmpdir(), 'daex-account-relay-routes-'));
  const root = join(base, 'profiles');
  mkdirSync(root, { recursive: true });
  const handle = openDatabase(join(base, 'daex.db'));
  migrateDatabase(handle);
  handle.sqlite
    .prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)')
    .run('team-1', 'Team One', 'T1');
  handle.sqlite
    .prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)')
    .run('team-2', 'Team Two', 'T2');
  for (const [id, name, team] of [
    ['agent-1', 'Codex One', 'team-1'],
    ['agent-2', 'Claude One', 'team-1'],
    ['agent-3', 'Other Agent', 'team-2'],
  ] as const) {
    handle.sqlite
      .prepare('INSERT INTO agents (id, name, team_id, adapter_type) VALUES (?, ?, ?, ?)')
      .run(id, name, team, 'codex');
  }
  const state: RouteFixture['state'] = {
    visible: undefined,
    deny: new Set<string>(),
    authCalls: [],
  };
  const app = Fastify({ logger: false });
  registerAccountRelayRoutes(app, {
    db: () => handle,
    profilesRoot: () => root,
    authorizeTeam: (request, teamId, permission) => {
      state.authCalls.push({ teamId, permission });
      if (state.deny.has(teamId)) throw appError('FORBIDDEN', '无权限');
      if (teamId === 'ghost-team') throw appError('NOT_FOUND', '团队不存在');
    },
    visibleTeamIds: () => state.visible,
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { app, root, sqlite: handle.sqlite, state };
}

function body<T = Record<string, unknown>>(response: { json: () => unknown }): T {
  return response.json() as T;
}

test('TAN-11213 REST：Profile 全流程 + Zod/路径错误码 + 目录接口', async (t) => {
  const f = setup(t);
  const create = await f.app.inject({
    method: 'POST',
    url: '/api/account-profiles',
    payload: {
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'codex',
      label: 'Codex 主号',
      profileDir: 'codex/primary',
      sessionShareMode: 'shared',
    },
  });
  assert.equal(create.statusCode, 201, create.body);
  const profile = body<{ id: string; state: string; sessionShareMode: string }>(create);
  assert.equal(profile.state, 'healthy');
  assert.equal(profile.sessionShareMode, 'shared');
  assert.ok(
    f.state.authCalls.some(
      (call) => call.teamId === 'team-1' && call.permission === 'settings.update',
    ),
  );

  const duplicate = await f.app.inject({
    method: 'POST',
    url: '/api/account-profiles',
    payload: {
      teamId: 'team-1',
      agentId: 'agent-2',
      provider: 'codex',
      label: '重复',
      profileDir: 'codex/primary',
    },
  });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(body<{ error: { code: string } }>(duplicate).error.code, 'CONFLICT');

  // 写接口 Zod 全量校验：缺字段、非法枚举、多余凭据字段一律 400。
  for (const payload of [
    { teamId: 'team-1', agentId: 'agent-1', provider: 'codex', label: '缺目录' },
    {
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'bad-provider',
      label: 'x',
      profileDir: 'codex/x',
    },
    {
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'codex',
      label: 'x',
      profileDir: 'codex/x',
      accessToken: 'route-secret-must-not-echo',
      refreshToken: 'route-refresh-must-not-echo',
    },
  ]) {
    const response = await f.app.inject({ method: 'POST', url: '/api/account-profiles', payload });
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(body<{ error: { code: string } }>(response).error.code, 'VALIDATION_ERROR');
    assert.equal(response.body.includes('route-secret-must-not-echo'), false);
    assert.equal(response.body.includes('route-refresh-must-not-echo'), false);
  }

  const traversal = await f.app.inject({
    method: 'POST',
    url: '/api/account-profiles',
    payload: {
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'codex',
      label: 'x',
      profileDir: '../escape',
    },
  });
  assert.equal(traversal.statusCode, 400, traversal.body);
  assert.equal(body<{ error: { code: string } }>(traversal).error.code, 'VALIDATION_ERROR');

  const outside = await f.app.inject({
    method: 'POST',
    url: '/api/account-profiles',
    payload: {
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'codex',
      label: 'x',
      profileDir: join(f.root, '..', 'outside'),
    },
  });
  assert.equal(outside.statusCode, 400, outside.body);
  assert.equal(body<{ error: { code: string } }>(outside).error.code, 'PATH_ESCAPE');

  const list = await f.app.inject({ method: 'GET', url: '/api/account-profiles?teamId=team-1' });
  assert.equal(list.statusCode, 200);
  assert.equal(body<{ items: unknown[] }>(list).items.length, 1);

  const detail = await f.app.inject({ method: 'GET', url: `/api/account-profiles/${profile.id}` });
  assert.equal(detail.statusCode, 200);
  assert.equal(body<{ id: string }>(detail).id, profile.id);

  const patched = await f.app.inject({
    method: 'PATCH',
    url: `/api/account-profiles/${profile.id}`,
    payload: { label: '新名字', priority: 7 },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal(body<{ label: string; priority: number }>(patched).label, '新名字');
  assert.equal(body<{ priority: number }>(patched).priority, 7);

  for (const payload of [{}, { state: 'healthy' }, { priority: -1 }]) {
    const response = await f.app.inject({
      method: 'PATCH',
      url: `/api/account-profiles/${profile.id}`,
      payload,
    });
    assert.equal(response.statusCode, 400, response.body);
  }

  const disabled = await f.app.inject({
    method: 'POST',
    url: `/api/account-profiles/${profile.id}/disable`,
  });
  assert.equal(disabled.statusCode, 200);
  assert.equal(body<{ enabled: boolean }>(disabled).enabled, false);
  const enabled = await f.app.inject({
    method: 'POST',
    url: `/api/account-profiles/${profile.id}/enable`,
  });
  assert.equal(body<{ enabled: boolean }>(enabled).enabled, true);

  // 模拟熔断后通过 REST 手动重置。
  f.sqlite
    .prepare(
      "UPDATE agent_account_profiles SET state = 'circuit_open', cooldown_until = ?, last_fault_code = ? WHERE id = ?",
    )
    .run('2026-12-20T01:00:00.000Z', 'risk-blocked', profile.id);
  const reset = await f.app.inject({
    method: 'POST',
    url: `/api/account-profiles/${profile.id}/reset`,
    payload: { reason: '人工确认' },
  });
  assert.equal(reset.statusCode, 200, reset.body);
  assert.equal(
    body<{ state: string; cooldownUntil: null; lastFaultCode: null }>(reset).state,
    'healthy',
  );
  assert.equal(body<{ cooldownUntil: null }>(reset).cooldownUntil, null);
  assert.equal(body<{ lastFaultCode: null }>(reset).lastFaultCode, null);
  const badReset = await f.app.inject({
    method: 'POST',
    url: `/api/account-profiles/${profile.id}/reset`,
    payload: { unexpected: true },
  });
  assert.equal(badReset.statusCode, 400);

  const directory = await f.app.inject({
    method: 'GET',
    url: `/api/account-profiles/${profile.id}/directory`,
  });
  assert.equal(directory.statusCode, 200, directory.body);
  assert.equal(body<{ ok: boolean }>(directory).ok, true);

  const init = await f.app.inject({
    method: 'POST',
    url: `/api/account-profiles/${profile.id}/directory/init`,
    payload: {},
  });
  assert.equal(init.statusCode, 200, init.body);
  const initialized = body<{
    codexHome: string;
    env: Record<string, string>;
    sessions: { mode: string; strategy: string };
  }>(init);
  assert.ok(initialized.codexHome);
  assert.equal(initialized.env['CODEX_HOME'], initialized.codexHome);
  assert.equal(initialized.sessions.mode, 'shared');
  assert.equal(
    initialized.sessions.strategy,
    process.platform === 'win32' ? 'junction' : 'symlink',
  );
  const initBadBody = await f.app.inject({
    method: 'POST',
    url: `/api/account-profiles/${profile.id}/directory/init`,
    payload: { surprise: true },
  });
  assert.equal(initBadBody.statusCode, 400);

  const removed = await f.app.inject({
    method: 'DELETE',
    url: `/api/account-profiles/${profile.id}`,
  });
  assert.equal(removed.statusCode, 200);
  const gone = await f.app.inject({ method: 'GET', url: `/api/account-profiles/${profile.id}` });
  assert.equal(gone.statusCode, 404);
  assert.equal(body<{ error: { code: string } }>(gone).error.code, 'NOT_FOUND');
});

test('TAN-11213 REST：团队鉴权、团队头一致性、JWT 可见团队过滤', async (t) => {
  const f = setup(t);
  f.state.deny.add('team-2');
  const denied = await f.app.inject({
    method: 'POST',
    url: '/api/account-profiles',
    payload: {
      teamId: 'team-2',
      agentId: 'agent-3',
      provider: 'codex',
      label: '越权',
      profileDir: 'team2/x',
    },
  });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal(body<{ error: { code: string } }>(denied).error.code, 'FORBIDDEN');

  const mismatch = await f.app.inject({
    method: 'POST',
    url: '/api/account-profiles',
    headers: { 'x-daex-team': 'team-2' },
    payload: {
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'codex',
      label: '范围不一致',
      profileDir: 'team1/x',
    },
  });
  assert.equal(mismatch.statusCode, 403, mismatch.body);

  const listDenied = await f.app.inject({
    method: 'GET',
    url: '/api/account-profiles?teamId=team-2',
  });
  assert.equal(listDenied.statusCode, 403);

  // 先合法创建 team-1 与 team-2 各一个 Profile（team-2 暂时放行）。
  f.state.deny.delete('team-2');
  const created = async (teamId: string, agentId: string, dir: string) => {
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/account-profiles',
      payload: {
        teamId,
        agentId,
        provider: 'codex',
        label: `Profile ${teamId}`,
        profileDir: dir,
      },
    });
    assert.equal(response.statusCode, 201, response.body);
    return body<{ id: string }>(response);
  };
  const one = await created('team-1', 'agent-1', 'team1/one');
  await created('team-2', 'agent-3', 'team2/two');

  // 团队头与资源所属团队不一致 → 404，不泄露存在性。
  const crossRead = await f.app.inject({
    method: 'GET',
    url: `/api/account-profiles/${one.id}`,
    headers: { 'x-daex-team': 'team-2' },
  });
  assert.equal(crossRead.statusCode, 404);

  // JWT 可见团队过滤：无显式 teamId 时只返回可见团队的 Profile。
  f.state.visible = ['team-1'];
  const filtered = await f.app.inject({ method: 'GET', url: '/api/account-profiles' });
  assert.equal(filtered.statusCode, 200, filtered.body);
  const items = body<{ items: Array<{ teamId: string }> }>(filtered).items;
  assert.equal(items.length, 1);
  assert.equal(items[0]?.teamId, 'team-1');
  const explicitVisible = await f.app.inject({
    method: 'GET',
    url: '/api/account-profiles?teamId=team-1',
  });
  assert.equal(explicitVisible.statusCode, 200);
  assert.equal(body<{ items: unknown[] }>(explicitVisible).items.length, 1);
  f.state.visible = undefined;
});

test('TAN-11213 REST：RelayPolicy CRUD、默认护栏/串行锁、启停与错误脱敏', async (t) => {
  const f = setup(t);
  const makeProfile = async (payload: Record<string, unknown>) => {
    const response = await f.app.inject({ method: 'POST', url: '/api/account-profiles', payload });
    assert.equal(response.statusCode, 201, response.body);
    return body<{ id: string }>(response);
  };
  const sub = await makeProfile({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'codex',
    label: 'Codex 订阅',
    profileDir: 'codex/sub',
  });
  const api = await makeProfile({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'api_key',
    label: '按量 Key',
    profileDir: 'api/key',
    billingType: 'api_key',
  });

  const create = await f.app.inject({
    method: 'POST',
    url: '/api/relay-policies',
    payload: { teamId: 'team-1', candidates: [sub.id, api.id], maxConcurrentPerVendor: 4 },
  });
  assert.equal(create.statusCode, 201, create.body);
  const policy = body<{
    id: string;
    maxConcurrentPerVendor: number;
    subscriptionSerialLocked: boolean;
    orderingStrategy: string;
    maxRelaysPerTask: number;
    allowedErrorCodes: string[];
  }>(create);
  assert.equal(policy.maxConcurrentPerVendor, 1);
  assert.equal(policy.subscriptionSerialLocked, true);
  assert.equal(policy.orderingStrategy, 'cross-tool-first');
  assert.equal(policy.maxRelaysPerTask, 3);
  assert.deepEqual(policy.allowedErrorCodes, ['quota-exhausted', 'rate-limited']);

  for (const payload of [
    {},
    { teamId: 'team-1', orderingStrategy: 'random' },
    { teamId: 'team-1', maxRelaysPerTask: 99 },
    { teamId: 'team-1', candidates: ['dup', 'dup'] },
  ]) {
    const bad = await f.app.inject({ method: 'POST', url: '/api/relay-policies', payload });
    assert.equal(bad.statusCode, 400, bad.body);
    assert.equal(body<{ error: { code: string } }>(bad).error.code, 'VALIDATION_ERROR');
  }
  const missingCandidate = await f.app.inject({
    method: 'POST',
    url: '/api/relay-policies',
    payload: { teamId: 'team-1', candidates: ['missing-profile'] },
  });
  assert.equal(missingCandidate.statusCode, 404);
  assert.equal(
    body<{ error: { code: string } }>(missingCandidate).error.code,
    'CANDIDATE_NOT_FOUND',
  );

  const list = await f.app.inject({ method: 'GET', url: '/api/relay-policies?teamId=team-1' });
  assert.equal(list.statusCode, 200);
  assert.equal(body<{ items: unknown[] }>(list).items.length, 1);
  const detail = await f.app.inject({ method: 'GET', url: `/api/relay-policies/${policy.id}` });
  assert.equal(detail.statusCode, 200);

  const patch = await f.app.inject({
    method: 'PATCH',
    url: `/api/relay-policies/${policy.id}`,
    payload: {
      orderingStrategy: 'custom',
      allowedErrorCodes: ['quota-exhausted', 'timeout'],
      maxRelaysPerTask: 5,
    },
  });
  assert.equal(patch.statusCode, 200, patch.body);
  const updated = body<{
    orderingStrategy: string;
    allowedErrorCodes: string[];
    maxRelaysPerTask: number;
  }>(patch);
  assert.equal(updated.orderingStrategy, 'custom');
  assert.deepEqual(updated.allowedErrorCodes, ['quota-exhausted', 'timeout']);
  assert.equal(updated.maxRelaysPerTask, 5);

  const disabled = await f.app.inject({
    method: 'POST',
    url: `/api/relay-policies/${policy.id}/disable`,
  });
  assert.equal(disabled.statusCode, 200);
  assert.equal(body<{ enabled: boolean }>(disabled).enabled, false);
  const enabled = await f.app.inject({
    method: 'POST',
    url: `/api/relay-policies/${policy.id}/enable`,
  });
  assert.equal(body<{ enabled: boolean }>(enabled).enabled, true);

  // 服务端错误文本也不得回显明文凭据。
  const secret = 'route-error-secret-987654';
  f.sqlite
    .prepare('UPDATE agent_account_profiles SET last_error_summary = ? WHERE id = ?')
    .run(`Authorization: Bearer ${secret} token=${secret}`, sub.id);
  const redactedDetail = await f.app.inject({
    method: 'GET',
    url: `/api/account-profiles/${sub.id}`,
  });
  assert.equal(redactedDetail.statusCode, 200);
  assert.equal(redactedDetail.body.includes(secret), false);
  const redactedList = await f.app.inject({
    method: 'GET',
    url: '/api/account-profiles?teamId=team-1',
  });
  assert.equal(redactedList.body.includes(secret), false);

  // 未知内部异常（可能含凭据）走 500 兜底并先脱敏。
  const failingApp = Fastify({ logger: false });
  registerAccountRelayRoutes(failingApp, {
    db: () => {
      throw new Error(`db unavailable Authorization: Bearer ${secret}`);
    },
    profilesRoot: () => f.root,
  });
  t.after(async () => {
    await failingApp.close();
  });
  const failed = await failingApp.inject({ method: 'GET', url: '/api/account-profiles' });
  assert.equal(failed.statusCode, 500);
  assert.equal(failed.body.includes(secret), false);
  assert.equal(body<{ error: { code: string } }>(failed).error.code, 'INTERNAL');

  const remove = await f.app.inject({
    method: 'DELETE',
    url: `/api/relay-policies/${policy.id}`,
  });
  assert.equal(remove.statusCode, 200);
  const gone = await f.app.inject({ method: 'GET', url: `/api/relay-policies/${policy.id}` });
  assert.equal(gone.statusCode, 404);
});

test('TAN-11213 真实 buildApp 接线：ACL 放行自鉴权、目录根环境变量与初始化可用', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'daex-account-relay-app-'));
  const root = join(base, 'profiles');
  mkdirSync(root, { recursive: true });
  const dbPath = join(base, 'daex.db');
  const seed = openDatabase(dbPath);
  migrateDatabase(seed);
  seed.sqlite
    .prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)')
    .run('team-1', 'Team One', 'T1');
  seed.sqlite
    .prepare('INSERT INTO agents (id, name, team_id, adapter_type) VALUES (?, ?, ?, ?)')
    .run('agent-1', 'Codex One', 'team-1', 'codex');
  closeDatabase(seed);

  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: dbPath,
      DAEX_ACCOUNT_PROFILES_DIR: root,
    },
  });
  t.after(async () => {
    await app.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const created = await app.inject({
    method: 'POST',
    url: '/api/account-profiles',
    payload: {
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'codex',
      label: 'Wiring',
      profileDir: 'codex/wiring',
      sessionShareMode: 'shared',
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const profile = body<{ id: string }>(created);

  const policy = await app.inject({
    method: 'POST',
    url: '/api/relay-policies',
    payload: { teamId: 'team-1', candidates: [profile.id], maxConcurrentPerVendor: 4 },
  });
  assert.equal(policy.statusCode, 201, policy.body);
  assert.equal(body<{ maxConcurrentPerVendor: number }>(policy).maxConcurrentPerVendor, 1);

  const initialized = await app.inject({
    method: 'POST',
    url: `/api/account-profiles/${profile.id}/directory/init`,
    payload: {},
  });
  assert.equal(initialized.statusCode, 200, initialized.body);
  assert.equal(body<{ codexHome: string }>(initialized).codexHome, join(root, 'codex', 'wiring'));
  assert.equal(
    body<{ sessions: { strategy: string } }>(initialized).sessions.strategy,
    process.platform === 'win32' ? 'junction' : 'symlink',
  );
});

test('TAN-11213 静态 token 仍保护写接口：缺/错 token 401，正确 x-daex-token 可写', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'daex-account-relay-authtoken-'));
  const root = join(base, 'profiles');
  mkdirSync(root, { recursive: true });
  const dbPath = join(base, 'daex.db');
  const seed = openDatabase(dbPath);
  migrateDatabase(seed);
  seed.sqlite
    .prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)')
    .run('team-1', 'Team One', 'T1');
  seed.sqlite
    .prepare('INSERT INTO agents (id, name, team_id, adapter_type) VALUES (?, ?, ?, ?)')
    .run('agent-1', 'Codex One', 'team-1', 'codex');
  closeDatabase(seed);

  const app = buildApp({
    env: {
      AUTH_TOKEN: 'secret-token',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: dbPath,
      DAEX_ACCOUNT_PROFILES_DIR: root,
    },
  });
  t.after(async () => {
    await app.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const payload = {
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'codex',
    label: 'Auth Token',
    profileDir: 'codex/auth-token',
  };
  const missing = await app.inject({ method: 'POST', url: '/api/account-profiles', payload });
  assert.equal(missing.statusCode, 401, missing.body);
  const wrong = await app.inject({
    method: 'POST',
    url: '/api/account-profiles',
    headers: { 'x-daex-token': 'wrong-token' },
    payload,
  });
  assert.equal(wrong.statusCode, 401, wrong.body);
  const valid = await app.inject({
    method: 'POST',
    url: '/api/account-profiles',
    headers: { 'x-daex-token': 'secret-token' },
    payload,
  });
  assert.equal(valid.statusCode, 201, valid.body);
});

test('TAN-11217 账号接力事件读取：团队/事项过滤、倒序、limit 与脱敏', async (t) => {
  const f = setup(t);
  f.sqlite
    .prepare(
      'INSERT INTO issues (id, identifier, title, state, creator_type, creator_id, team_id) VALUES (?,?,?,?,?,?,?)',
    )
    .run('issue-1', 'TAN-1', '接力事项', 'todo', 'user', 'user-1', 'team-1');
  const insert = f.sqlite.prepare(
    `INSERT INTO automation_patrol_log
      (team_id, patrol_id, project_id, issue_id, action, detail, created_at)
     VALUES (?,?,?,?,?,?,?)`,
  );
  const detail = (label: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      sourceProfileLabel: label,
      sourceProvider: 'codex',
      targetProfileLabel: 'Antigravity-主号',
      targetProvider: 'antigravity',
      faultCode: 'quota-exhausted',
      mode: 'cross-tool-handoff',
      result: 'succeeded',
      ...extra,
    });
  insert.run(
    'team-1',
    null,
    null,
    'issue-1',
    '账号接力',
    detail('Codex-主号', {
      lastErrorSummary: 'Bearer abcdefghijklmnop sk-secret-12345678',
    }),
    '2026-12-20T05:12:00.000Z',
  );
  insert.run(
    'team-1',
    null,
    null,
    'issue-1',
    '账号接力：全部候选耗尽',
    detail('Antigravity-主号', {
      targetProfileLabel: null,
      faultCode: 'rate-limited',
      mode: 'native-resume',
      result: 'exhausted',
      earliestResetAt: '2026-12-20T10:30:00.000Z',
    }),
    '2026-12-20T06:00:00.000Z',
  );
  insert.run(
    'team-1',
    null,
    null,
    'issue-1',
    '安全接力已启动',
    'not an account relay event',
    '2026-12-20T06:10:00.000Z',
  );
  insert.run(
    'team-2',
    null,
    null,
    null,
    '账号接力',
    detail('Other-Team-号'),
    '2026-12-20T07:00:00.000Z',
  );

  const all = await f.app.inject({ method: 'GET', url: '/api/account-relay-events' });
  assert.equal(all.statusCode, 200, all.body);
  const allItems = body<{ items: Array<Record<string, unknown>> }>(all).items;
  assert.equal(allItems.length, 3, '仅返回 action 以「账号接力」开头的日志');
  assert.deepEqual(
    allItems.map((item) => item['teamId']),
    ['team-2', 'team-1', 'team-1'],
    '应按 id/时间倒序',
  );
  assert.ok(
    !JSON.stringify(allItems).includes('sk-secret-12345678'),
    '事件 detail 响应不得含明文密钥',
  );
  assert.ok(!JSON.stringify(allItems).includes('Bearer abcdefghijklmnop'));
  assert.match(String(allItems[2]!['detail']), /Bearer \*\*\*/);
  assert.equal(allItems[1]!['issueIdentifier'], 'TAN-1');

  const scoped = await f.app.inject({
    method: 'GET',
    url: '/api/account-relay-events?teamId=team-1&issueId=issue-1',
  });
  assert.equal(scoped.statusCode, 200, scoped.body);
  const scopedItems = body<{ items: Array<Record<string, unknown>> }>(scoped).items;
  assert.equal(scopedItems.length, 2);
  assert.ok(scopedItems.every((item) => item['teamId'] === 'team-1'));
  assert.equal(scopedItems[0]!['action'], '账号接力：全部候选耗尽');
  assert.ok(scopedItems[0]!['patrolId'] === null);
  assert.ok(
    f.state.authCalls.some(
      (call) => call.teamId === 'team-1' && call.permission === 'team.read',
    ),
    '团队范围读取应走 team.read 鉴权',
  );

  const limited = await f.app.inject({
    method: 'GET',
    url: '/api/account-relay-events?teamId=team-1&issueId=issue-1&limit=1',
  });
  assert.equal(body<{ items: unknown[] }>(limited).items.length, 1);

  f.state.visible = ['team-1'];
  const visible = await f.app.inject({ method: 'GET', url: '/api/account-relay-events' });
  assert.equal(visible.statusCode, 200, visible.body);
  const visibleItems = body<{ items: Array<Record<string, unknown>> }>(visible).items;
  assert.equal(visibleItems.length, 2);
  assert.ok(visibleItems.every((item) => item['teamId'] === 'team-1'));

  f.state.deny.add('team-1');
  const denied = await f.app.inject({
    method: 'GET',
    url: '/api/account-relay-events?teamId=team-1',
  });
  assert.equal(denied.statusCode, 403);
});
