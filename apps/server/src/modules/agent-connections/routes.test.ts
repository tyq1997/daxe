import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { signToken } from '../auth/tokens.ts';
import { SecretVault } from '../secrets/vault.ts';

/** TAN-11070 (D03) / TAN-11073 (D06)：连接只读路由与会话侧栏接口的鉴权、隔离、脱敏测试（本地临时库）。 */
const AUTH_SECRET = 'd03-test-secret-0123456789abcdef';
const STATIC_TOKEN = 'd03-static-token-placeholder';
const SECRET_MARKER = 'd03-secret-marker-never-appear-in-http';
const WIZARD_MARKER = 'd04-wizard-placeholder-secret';

function fixture(t: TestContext): {
  app: Awaited<ReturnType<typeof buildApp>>;
  tokens: { alice: string; charlie: string };
  headers: (token: string, team?: string, invalid?: boolean) => Record<string, string>;
  localHeaders: () => Record<string, string>;
  ids: {
    teamAConnection: string;
    teamBConnection: string;
    personalConnection: string;
    issueId: string;
    originalRunId: string;
    otherRunId: string;
  };
} {
  const dir = mkdtempSync(join(tmpdir(), 'daex-d03-routes-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 文件句柄延迟，忽略 */
    }
  });
  const dbPath = join(dir, 'd03.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = new Date().toISOString();

  const seedUser = (id: string): string => {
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
  };
  const seedTeam = (id: string): void => {
    handle.sqlite
      .prepare('INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
      .run(id, id, id.toUpperCase().slice(0, 8), now, now);
  };
  const joinTeam = (teamId: string, userId: string): void => {
    handle.sqlite
      .prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(teamId, userId, 'member', now, now);
  };
  const seedAgent = (id: string, teamId: string | null): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO agents (id, name, adapter_type, platform_id, team_id, created_at, updated_at, version)
         VALUES (?, ?, 'codex', 'codex', ?, ?, ?, 1)`,
      )
      .run(id, `agent-${id}`, teamId, now, now);
  };
  const seedConnection = (
    id: string,
    agentId: string,
    state: string,
    accountRef: string,
    deviceId: string,
  ): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO agent_connections
           (id, agent_id, platform_id, device_id, account_ref, session_key, state, probe_status,
            model_state, mcp_state, memory_state, created_at, updated_at, version)
         VALUES (?, ?, 'codex', ?, ?, ?, ?, 'unverified', 'unverified', 'unverified', 'unverified', ?, ?, 1)`,
      )
      .run(id, agentId, deviceId, accountRef, `session-${id}`, state, now, now);
  };
  // D06：造一条有完整身份/回执的原任务，另一条 run 只出现在历史事件里。
  const seedRun = (runId: string, issueId: string, status: string, errorCode: string | null): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO runs (id, agent_id, issue_id, status, error_code, error_message, created_at, updated_at, version)
         VALUES (?, 'agent-team-a', ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        runId,
        issueId,
        status,
        errorCode,
        errorCode ? '本地测试额度不足占位提示' : null,
        now,
        now,
      );
  };

  const tokens = { alice: seedUser('user-alice'), charlie: seedUser('user-charlie') };
  seedTeam('team-a');
  seedTeam('team-b');
  joinTeam('team-a', 'user-alice');
  joinTeam('team-b', 'user-charlie');
  seedAgent('agent-team-a', 'team-a');
  seedAgent('agent-team-b', 'team-b');
  seedAgent('agent-personal', null);
  const ids = {
    teamAConnection: 'conn-a',
    teamBConnection: 'conn-b',
    personalConnection: 'conn-personal',
    issueId: 'issue-d06',
    originalRunId: 'run-d06-original',
    otherRunId: 'run-d06-other',
  };
  const vault = new SecretVault(handle, { masterKey: randomBytes(32) });
  const account = vault.create({
    provider: 'agent-account',
    label: 'agent:agent-team-a',
    secret: SECRET_MARKER,
  });
  seedConnection(ids.teamAConnection, 'agent-team-a', 'loaded', account.id, 'device-a');
  seedConnection(ids.teamBConnection, 'agent-team-b', 'canceled', 'vault-ref-b', 'device-b');
  seedConnection(ids.personalConnection, 'agent-personal', 'new', 'vault-ref-personal', 'device-local');

  handle.sqlite
    .prepare(
      `INSERT INTO issues (id, identifier, title, description, state, priority, creator_type, creator_id, team_id, created_at, updated_at, version)
       VALUES (?, 'D06-1', 'D06 原任务', '会话侧栏测试', 'todo', 'none', 'user', 'user-alice', 'team-a', ?, ?, 1)`,
    )
    .run(ids.issueId, now, now);
  seedRun(ids.originalRunId, ids.issueId, 'failed', 'BUDGET_EXCEEDED');
  seedRun(ids.otherRunId, ids.issueId, 'succeeded', null);
  handle.sqlite
    .prepare(
      `UPDATE agent_connections
       SET cwd = '/tmp/d06-cwd', upstream_session_id = 'upstream-d06', last_run_id = ?, last_job_id = 'job-d06'
       WHERE id = ?`,
    )
    .run(ids.originalRunId, ids.teamAConnection);
  handle.sqlite
    .prepare(
      `INSERT INTO agent_connection_events (id, connection_id, run_id, kind, detail, created_at)
       VALUES (?, ?, ?, 'approval', ?, ?)`,
    )
    .run('event-d06', ids.teamAConnection, ids.otherRunId, JSON.stringify({ reason: '需要审批' }), now);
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
  });
  t.after(async () => {
    await app.close();
  });
  return {
    app,
    tokens,
    ids,
    headers: (token, team, invalid) => ({
      'x-daex-token': STATIC_TOKEN,
      authorization: `Bearer ${invalid ? `${token}.invalid` : token}`,
      ...(team ? { 'x-daex-team': team } : {}),
    }),
    localHeaders: () => ({ 'x-daex-token': STATIC_TOKEN }),
  };
}

function list(response: { json: () => unknown }): Array<Record<string, unknown>> {
  const body = response.json() as { items?: Array<Record<string, unknown>> };
  return body.items ?? [];
}

test('D03 只读路由：本地静态 token 只能看未归属团队的连接，且响应无凭据字段', async (t) => {
  const { app, localHeaders, ids } = fixture(t);
  const response = await app.inject({ method: 'GET', url: '/api/agent-connections', headers: localHeaders() });
  assert.equal(response.statusCode, 200);
  const items = list(response);
  assert.deepEqual(
    items.map((item) => item['id']),
    [ids.personalConnection],
  );
  const serialized = JSON.stringify(items);
  assert.ok(!serialized.includes(SECRET_MARKER), '凭据明文不能出现在响应中');
  for (const forbidden of ['credential', 'secret', 'token', 'apiKey']) {
    assert.ok(!serialized.includes(forbidden), `响应不应包含字段 ${forbidden}`);
  }
  assert.deepEqual(items[0]?.['authorization'], { accountRef: 'vault-ref-personal', configured: true });
});

test('D03 只读路由：JWT + 团队头只返回该团队记录，跨团队详情返回 404', async (t) => {
  const { app, tokens, ids, headers } = fixture(t);
  const response = await app.inject({
    method: 'GET',
    url: '/api/agent-connections',
    headers: headers(tokens.alice, 'team-a'),
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(
    list(response).map((item) => item['id']),
    [ids.teamAConnection],
  );
  const cross = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.teamBConnection}`,
    headers: headers(tokens.alice, 'team-a'),
  });
  assert.equal(cross.statusCode, 404);
  const own = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.teamAConnection}`,
    headers: headers(tokens.alice, 'team-a'),
  });
  assert.equal(own.statusCode, 200);
  assert.equal((own.json() as { teamId: string }).teamId, 'team-a');
});

test('D03 只读路由：未登录团队头 401、非成员团队 403、失效 JWT 401', async (t) => {
  const { app, tokens, headers } = fixture(t);
  const anonymous = await app.inject({
    method: 'GET',
    url: '/api/agent-connections',
    headers: { 'x-daex-token': STATIC_TOKEN, 'x-daex-team': 'team-a' },
  });
  assert.equal(anonymous.statusCode, 401);
  const outsider = await app.inject({
    method: 'GET',
    url: '/api/agent-connections',
    headers: headers(tokens.charlie, 'team-a'),
  });
  assert.equal(outsider.statusCode, 403);
  const invalid = await app.inject({
    method: 'GET',
    url: '/api/agent-connections',
    headers: headers(tokens.alice, 'team-a', true),
  });
  assert.equal(invalid.statusCode, 401);
});

test('D03 只读路由：JWT 无团队头看不到其他团队，查询参数可过滤状态和平台', async (t) => {
  const { app, tokens, headers, ids } = fixture(t);
  const all = await app.inject({
    method: 'GET',
    url: '/api/agent-connections',
    headers: headers(tokens.alice),
  });
  assert.equal(all.statusCode, 200);
  assert.deepEqual(
    list(all).map((item) => item['id']),
    [ids.teamAConnection],
  );
  const filtered = await app.inject({
    method: 'GET',
    url: '/api/agent-connections?state=loaded&platformId=codex',
    headers: headers(tokens.alice),
  });
  assert.equal(filtered.statusCode, 200);
  assert.deepEqual(
    list(filtered).map((item) => item['id']),
    [ids.teamAConnection],
  );
  const badTeam = await app.inject({
    method: 'GET',
    url: '/api/agent-connections?teamId=team-b',
    headers: headers(tokens.alice),
  });
  assert.equal(badTeam.statusCode, 403);
});

test('D03 只读路由：无写接口（POST/PATCH/DELETE 返回 404）', async (t) => {
  const { app, localHeaders } = fixture(t);
  for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
    const response = await app.inject({ method, url: '/api/agent-connections', headers: localHeaders() });
    assert.equal(response.statusCode, 404, `${method} 不应存在`);
  }
});

test('D04 向导：Agent 凭据写入保险库，响应只有引用/掩码且自动停用调度', async (t) => {
  const { app, localHeaders } = fixture(t);
  const before = await app.inject({ method: 'GET', url: '/api/agents', headers: localHeaders() });
  const agentCount = ((before.json() as { items?: unknown[] }).items ?? []).length;

  const response = await app.inject({
    method: 'POST',
    url: '/api/agent-connections/wizard',
    headers: localHeaders(),
    payload: {
      agentId: 'agent-personal',
      platformId: 'codex',
      mode: 'local',
      deviceId: '本机',
      sessionKey: 'd04-wizard-session',
      scope: 'personal',
      credential: WIZARD_MARKER,
    },
  });
  assert.equal(response.statusCode, 201, response.body);
  assert.ok(!response.body.includes(WIZARD_MARKER), '响应不得包含明文凭据');
  const saved = response.json() as Record<string, unknown>;
  assert.equal(typeof saved['credentialRef'], 'string');
  assert.equal(saved['probeStatus'], 'unverified');
  assert.equal((saved['scheduling'] as { paused: boolean })['paused'], true);
  assert.equal(((saved['masked'] as string) ?? '').endsWith(WIZARD_MARKER.slice(-4)), true);

  const detail = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${saved['id'] as string}`,
    headers: localHeaders(),
  });
  assert.equal(detail.statusCode, 200);
  assert.ok(!detail.body.includes(WIZARD_MARKER));
  assert.equal(
    (detail.json() as { accountRef: string }).accountRef,
    saved['credentialRef'],
  );

  const after = await app.inject({ method: 'GET', url: '/api/agents', headers: localHeaders() });
  assert.equal(((after.json() as { items?: unknown[] }).items ?? []).length, agentCount, '向导不得隐式创建 Agent');
  const dispatch = await app.inject({ method: 'GET', url: '/api/dispatch/status', headers: localHeaders() });
  assert.equal((dispatch.json() as { paused: boolean }).paused, true, '未验证连接保存后全局派单应停用');
});

test('D04 向导：模型服务保存同样脱敏并停用调度，缺凭据与跨团队被拒绝', async (t) => {
  const { app, localHeaders, headers, tokens } = fixture(t);
  const model = await app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: localHeaders(),
    payload: {
      name: 'D04 向导网关',
      scope: 'personal',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.test/v1',
      credential: WIZARD_MARKER,
    },
  });
  assert.equal(model.statusCode, 201, model.body);
  assert.ok(!model.body.includes(WIZARD_MARKER));
  assert.equal(((model.json() as { scheduling: { paused: boolean } }).scheduling.paused), true);

  const missing = await app.inject({
    method: 'POST',
    url: '/api/agent-connections/wizard',
    headers: localHeaders(),
    payload: {
      agentId: 'agent-personal',
      platformId: 'codex',
      mode: 'api',
      deviceId: '云 API',
      sessionKey: 'd04-missing-credential',
      scope: 'personal',
    },
  });
  assert.equal(missing.statusCode, 400);

  const crossTeam = await app.inject({
    method: 'POST',
    url: '/api/agent-connections/wizard',
    headers: headers(tokens.charlie, 'team-b'),
    payload: {
      agentId: 'agent-team-a',
      platformId: 'codex',
      mode: 'cloud',
      deviceId: '云电脑 Worker',
      sessionKey: 'd04-cross-team',
      scope: 'team',
      credential: WIZARD_MARKER,
    },
  });
  // charlie 是 team-b 成员，不能绑定 team-a 的 Agent。
  assert.equal(crossTeam.statusCode, 404, '跨团队 Agent 不可绑定');

  const teamWithoutHeader = await app.inject({
    method: 'POST',
    url: '/api/agent-connections/wizard',
    headers: headers(tokens.alice),
    payload: {
      agentId: 'agent-team-a',
      platformId: 'codex',
      mode: 'cloud',
      deviceId: '云电脑 Worker',
      sessionKey: 'd04-team-no-header',
      scope: 'team',
      credential: WIZARD_MARKER,
    },
  });
  assert.equal(teamWithoutHeader.statusCode, 400, '团队作用域必须显式选择团队');
});

test('D06 会话详情：设备/cwd/会话 ID/回执与原任务查询，欠费给明确动作且不返回凭据', async (t) => {
  const { app, tokens, headers, ids } = fixture(t);
  const response = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.teamAConnection}/session`,
    headers: headers(tokens.alice, 'team-a'),
  });
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json() as Record<string, unknown>;
  assert.equal(body['deviceId'], 'device-a');
  assert.equal(body['cwd'], '/tmp/d06-cwd');
  assert.equal(body['sessionKey'], 'session-conn-a');
  assert.equal(body['upstreamSessionId'], 'upstream-d06');
  assert.equal(body['lastRunId'], ids.originalRunId);
  assert.equal(body['lastJobId'], 'job-d06');
  const original = body['originalRun'] as Record<string, unknown>;
  assert.equal(original['id'], ids.originalRunId);
  assert.equal(original['errorCode'], 'BUDGET_EXCEEDED');
  const recovery = body['recovery'] as { kind: string; actions: string[] };
  assert.equal(recovery.kind, 'quota-exhausted');
  assert.ok(recovery.actions.some((action) => action.includes('额度')));
  assert.ok(recovery.actions.some((action) => action.includes('续接')));
  assert.ok(!response.body.includes(SECRET_MARKER), '会话详情不能包含凭据明文');
  assert.ok(!response.body.includes('credential'), '会话详情不能包含凭据字段');

  const cross = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.teamAConnection}/session`,
    headers: headers(tokens.charlie, 'team-b'),
  });
  assert.equal(cross.statusCode, 404);
});

test('D06 日志与回执：历史只取该连接的 runId，找不到原任务时提示重新绑定且不新建会话', async (t) => {
  const { app, tokens, headers, localHeaders, ids } = fixture(t);
  const history = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.teamAConnection}/history`,
    headers: headers(tokens.alice, 'team-a'),
  });
  assert.equal(history.statusCode, 200);
  const historyBody = history.json() as { items: Array<{ runId: string | null; kind: string }> };
  assert.ok(historyBody.items.some((item) => item.runId === ids.otherRunId && item.kind === 'approval'));

  const runResponse = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.teamAConnection}/runs`,
    headers: headers(tokens.alice, 'team-a'),
  });
  assert.equal(runResponse.statusCode, 200);
  const runIds = ((runResponse.json() as { items: Array<{ id: string }> }).items ?? []).map((item) => item.id);
  assert.ok(runIds.includes(ids.originalRunId));
  assert.ok(runIds.includes(ids.otherRunId));

  const before = await app.inject({ method: 'GET', url: '/api/agent-connections', headers: localHeaders() });
  const countBefore = ((before.json() as { items?: unknown[] }).items ?? []).length;
  const missing = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.personalConnection}/session`,
    headers: localHeaders(),
  });
  assert.equal(missing.statusCode, 200);
  const missingBody = missing.json() as Record<string, unknown>;
  assert.equal(missingBody['originalRun'], null);
  assert.equal((missingBody['recovery'] as { kind: string }).kind, 'rebind-required');
  const after = await app.inject({ method: 'GET', url: '/api/agent-connections', headers: localHeaders() });
  assert.equal(((after.json() as { items?: unknown[] }).items ?? []).length, countBefore, '查询不能新建会话');
});

test('D06 重新绑定：只更新已有连接、写历史、校验参数与团队隔离', async (t) => {
  const { app, tokens, headers, localHeaders, ids } = fixture(t);
  const before = await app.inject({ method: 'GET', url: '/api/agent-connections', headers: localHeaders() });
  const countBefore = ((before.json() as { items?: unknown[] }).items ?? []).length;

  const invalid = await app.inject({
    method: 'POST',
    url: `/api/agent-connections/${ids.teamAConnection}/rebind`,
    headers: headers(tokens.alice, 'team-a'),
    payload: { upstreamSessionId: '' },
  });
  assert.equal(invalid.statusCode, 400);

  const cross = await app.inject({
    method: 'POST',
    url: `/api/agent-connections/${ids.teamAConnection}/rebind`,
    headers: headers(tokens.charlie, 'team-b'),
    payload: { upstreamSessionId: 'upstream-cross-team' },
  });
  assert.equal(cross.statusCode, 404);

  const rebound = await app.inject({
    method: 'POST',
    url: `/api/agent-connections/${ids.teamAConnection}/rebind`,
    headers: headers(tokens.alice, 'team-a'),
    payload: { upstreamSessionId: 'upstream-rebound-d06' },
  });
  assert.equal(rebound.statusCode, 200, rebound.body);
  assert.equal((rebound.json() as { upstreamSessionId: string }).upstreamSessionId, 'upstream-rebound-d06');
  assert.ok(!rebound.body.includes(SECRET_MARKER));

  const history = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.teamAConnection}/history`,
    headers: headers(tokens.alice, 'team-a'),
  });
  assert.ok((history.json() as { items: Array<{ kind: string }> }).items.some((item) => item.kind === 'rebind'));

  const after = await app.inject({ method: 'GET', url: '/api/agent-connections', headers: localHeaders() });
  assert.equal(((after.json() as { items?: unknown[] }).items ?? []).length, countBefore, '重绑不能新建连接');
});

test('D06 按原会话续接：只走 resume，缺上游会话 ID 时返回 rebind-required 且不新建会话', async (t) => {
  const { app, tokens, headers, localHeaders, ids } = fixture(t);
  const noUpstream = await app.inject({
    method: 'POST',
    url: `/api/agent-connections/${ids.personalConnection}/resume-original`,
    headers: localHeaders(),
    payload: {},
  });
  assert.equal(noUpstream.statusCode, 400);
  assert.equal(
    ((noUpstream.json() as { error: { details?: { action?: string } } }).error.details?.action),
    'rebind',
  );

  const before = await app.inject({ method: 'GET', url: '/api/agent-connections', headers: localHeaders() });
  const countBefore = ((before.json() as { items?: unknown[] }).items ?? []).length;
  const resumed = await app.inject({
    method: 'POST',
    url: `/api/agent-connections/${ids.teamAConnection}/resume-original`,
    headers: headers(tokens.alice, 'team-a'),
    payload: {},
  });
  assert.equal(resumed.statusCode, 202, resumed.body);
  const run = resumed.json() as { id: string; agentId: string; state: string };
  assert.equal(run.agentId, 'agent-team-a');

  const session = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.teamAConnection}/session`,
    headers: headers(tokens.alice, 'team-a'),
  });
  const body = session.json() as Record<string, unknown>;
  assert.equal(body['lastRunId'], run.id, '续接应写回同一连接的新回执');
  assert.equal(body['upstreamSessionId'], 'upstream-d06', 'resume 不应换掉上游会话 ID');

  const after = await app.inject({ method: 'GET', url: '/api/agent-connections', headers: localHeaders() });
  assert.equal(((after.json() as { items?: unknown[] }).items ?? []).length, countBefore, '续接不能新建会话');
});
