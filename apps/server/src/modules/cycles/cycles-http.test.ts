import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';

const AUTH = 'cycles-http-token';
const SECRET = 'c'.repeat(40);
const NOW = '2026-01-01T00:00:00.000Z';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

interface Ctx {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  token: Record<string, string>;
}

async function setup(t: TestContext, env: Record<string, string> = {}): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-cycles-http-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const sql = handle.sqlite;
  sql
    .prepare(
      `INSERT INTO teams (id,name,key,timezone,cycle_length_days)
       VALUES ('team-1','One','ONE','Asia/Shanghai',14),
              ('team-2','Two','TWO','Asia/Shanghai',7)`,
    )
    .run();

  const auth = new AuthService(handle, { secret: SECRET });
  const token: Record<string, string> = {};
  // admin@team-1、member@team-1（无 cycle.write）、admin@team-2。
  const users: Array<[string, 'admin' | 'member', string]> = [
    ['admin1', 'admin', 'team-1'],
    ['member1', 'member', 'team-1'],
    ['admin2', 'admin', 'team-2'],
  ];
  for (const [label, role, team] of users) {
    const registered = await auth.register({
      email: `${label}@example.com`,
      password: 'password-123',
      name: label,
    });
    sql.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(registered.user.id);
    token[label] = (await auth.login({ email: `${label}@example.com`, password: 'password-123' })).tokens.accessToken;
    sql
      .prepare('INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run(team, registered.user.id, role, NOW, NOW);
  }

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath, ...env },
    auth: { secret: SECRET },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });
  return { app, handle, token };
}

interface TestResponse {
  statusCode: number;
  body: string;
  json<T = unknown>(): T;
}

async function req(
  app: ReturnType<typeof buildApp>,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  opts: { token?: string; team?: string; body?: unknown } = {},
): Promise<TestResponse> {
  const injectOptions = {
    method,
    url,
    headers: {
      ...headers,
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.team ? { 'x-daex-team': opts.team } : {}),
    },
    ...(opts.body === undefined ? {} : { payload: opts.body as string }),
  };
  return (await app.inject(injectOptions)) as unknown as TestResponse;
}

test('HTTP：周期列表按目标团队授权 —— 跨团队 404，无 JWT 带团队头 401', async (t) => {
  const { app, token } = await setup(t);
  // 同团队 admin 可读。
  const ok = await req(app, 'GET', '/api/cycles?teamId=team-1', { token: token['admin1'], team: 'team-1' });
  assert.equal(ok.statusCode, 200, ok.body);

  // team-1 的 admin 带 team-1 头却查 team-2 → 跨团队 404（不泄露存在性）。
  const cross = await req(app, 'GET', '/api/cycles?teamId=team-2', { token: token['admin1'], team: 'team-1' });
  assert.equal(cross.statusCode, 404, cross.body);

  // 无 JWT 带 team 头 → 401（ACL hook fail-closed）。
  const noJwt = await req(app, 'GET', '/api/cycles?teamId=team-1', { team: 'team-1' });
  assert.equal(noJwt.statusCode, 401, noJwt.body);
});

test('HTTP：创建周期按请求体目标团队授权 —— 跨团队 404，member 无 cycle.write 403', async (t) => {
  const { app, handle, token } = await setup(t);
  const body = { teamId: 'team-2', name: 'X' };

  // team-1 admin 带 team-1 头创建 team-2 周期 → 404。
  const cross = await req(app, 'POST', '/api/cycles', { token: token['admin1'], team: 'team-1', body });
  assert.equal(cross.statusCode, 404, cross.body);

  // team-2 member 无 cycle.write → 403。
  const forbidden = await req(app, 'POST', '/api/cycles', { token: token['member1'], team: 'team-1', body: { teamId: 'team-1' } });
  assert.equal(forbidden.statusCode, 403, forbidden.body);

  // team-2 admin 创建 team-2 周期成功。
  const ok = await req(app, 'POST', '/api/cycles', { token: token['admin2'], team: 'team-2', body });
  assert.equal(ok.statusCode, 201, ok.body);
  assert.equal((ok.json() as { teamId: string }).teamId, 'team-2');
  const rows = handle.sqlite.prepare('SELECT team_id FROM cycles').all() as Array<{ team_id: string }>;
  assert.deepEqual(rows.map((r) => r.team_id), ['team-2']);
});

test('HTTP：资源级 cycle 路由（PATCH / 加入事项）按 cycle 所属团队授权', async (t) => {
  const { app, handle, token } = await setup(t);
  const created = await req(app, 'POST', '/api/cycles', {
    token: token['admin1'],
    team: 'team-1',
    body: { teamId: 'team-1' },
  });
  const cycle = created.json() as { id: string; version: number };

  // 用 team-1 的 cycle id 但带 team-2 头 → 跨团队 404（验证 guardWrite 查 cycles 表而非 issues）。
  const cross = await req(app, 'PATCH', `/api/cycles/${cycle.id}`, {
    token: token['admin2'],
    team: 'team-2',
    body: { version: cycle.version, name: '篡改' },
  });
  assert.equal(cross.statusCode, 404, cross.body);

  // team-1 admin 同团队更新成功。
  const ok = await req(app, 'PATCH', `/api/cycles/${cycle.id}`, {
    token: token['admin1'],
    team: 'team-1',
    body: { version: cycle.version, name: '改名' },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((ok.json() as { name: string }).name, '改名');
  void handle;
});

test('HTTP：手动结转必须指定单团队、禁止客户端 now，且按目标团队授权', async (t) => {
  const { app, token } = await setup(t);

  // 缺 teamId → 400。
  const missing = await req(app, 'POST', '/api/cycles/rollover', { token: token['admin1'], team: 'team-1', body: {} });
  assert.equal(missing.statusCode, 400, missing.body);

  // 带 now 被 strict schema 拒绝 → 400（时间只能服务端注入）。
  const withNow = await req(app, 'POST', '/api/cycles/rollover', {
    token: token['admin1'],
    team: 'team-1',
    body: { teamId: 'team-1', now: '2020-01-01T00:00:00.000Z' },
  });
  assert.equal(withNow.statusCode, 400, withNow.body);

  // team-1 admin 带 team-1 头结转 team-2 → 404。
  const cross = await req(app, 'POST', '/api/cycles/rollover', {
    token: token['admin1'],
    team: 'team-1',
    body: { teamId: 'team-2' },
  });
  assert.equal(cross.statusCode, 404, cross.body);

  // 合法：team-1 admin 结转 team-1（无到期周期，processed=0）。
  const ok = await req(app, 'POST', '/api/cycles/rollover', {
    token: token['admin1'],
    team: 'team-1',
    body: { teamId: 'team-1' },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((ok.json() as { processed: number }).processed, 0);
});

test('HTTP：调度器状态可读，暂停/恢复要求 cycle.write 且按目标团队授权', async (t) => {
  const { app, token } = await setup(t);

  const read = await req(app, 'GET', '/api/cycles/scheduler/status?teamId=team-1', {
    token: token['member1'],
    team: 'team-1',
  });
  assert.equal(read.statusCode, 200, read.body);
  assert.equal((read.json() as { paused: boolean }).paused, false);

  const forbidden = await req(app, 'POST', '/api/cycles/scheduler/pause', {
    token: token['member1'],
    team: 'team-1',
    body: { teamId: 'team-1' },
  });
  assert.equal(forbidden.statusCode, 403, forbidden.body);

  const cross = await req(app, 'POST', '/api/cycles/scheduler/pause', {
    token: token['admin1'],
    team: 'team-1',
    body: { teamId: 'team-2' },
  });
  assert.equal(cross.statusCode, 404, cross.body);

  const paused = await req(app, 'POST', '/api/cycles/scheduler/pause', {
    token: token['admin1'],
    team: 'team-1',
    body: { teamId: 'team-1' },
  });
  assert.equal(paused.statusCode, 200, paused.body);
  assert.equal((paused.json() as { paused: boolean }).paused, true);

  const resumed = await req(app, 'POST', '/api/cycles/scheduler/resume', {
    token: token['admin1'],
    team: 'team-1',
    body: { teamId: 'team-1' },
  });
  assert.equal(resumed.statusCode, 200, resumed.body);
  assert.equal((resumed.json() as { paused: boolean }).paused, false);
});

test('HTTP：只管理 A 的账号暂停/恢复 A，不影响互不隶属的 B 队结转', async (t) => {
  // setup 中 admin1 仅属于 team-1（A），admin2 仅属于 team-2（B），两队互不隶属。
  const { app, handle, token } = await setup(t, { DAEX_CYCLE_LOOP_TICK_MS: '10' });
  const sql = handle.sqlite;
  const seedDue = (cycleId: string, teamId: string, issueId: string, endsAt: string) => {
    sql
      .prepare(
        `INSERT INTO cycles (id,team_id,name,number,starts_at,ends_at,timezone,status,enabled)
         VALUES (?,?,?,1,'2026-01-01T00:00:00.000Z',?,'UTC','active',1)`,
      )
      .run(cycleId, teamId, `Cycle ${teamId}`, endsAt);
    sql
      .prepare(
        `INSERT INTO issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,cycle_id,version)
         VALUES (?,?,'auto','todo','medium','user','u1',?,?,1)`,
      )
      .run(issueId, issueId.toUpperCase(), teamId, cycleId);
  };
  const countOf = (teamId: string) =>
    (sql.prepare('SELECT COUNT(*) AS n FROM cycles WHERE team_id = ?').get(teamId) as { n: number }).n;
  const cycleOf = (issueId: string) =>
    (sql.prepare('SELECT cycle_id FROM issues WHERE id = ?').get(issueId) as { cycle_id: string }).cycle_id;
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 1500;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('等待自动结转超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  // A 先未到期、B 已到期，避免 ready 到 pause 之间的竞态。
  seedDue('cycle-a', 'team-1', 'issue-a', '2099-01-01T00:00:00.000Z');
  seedDue('cycle-b', 'team-2', 'issue-b', '2026-01-15T00:00:00.000Z');
  await app.ready();

  const pauseA = await req(app, 'POST', '/api/cycles/scheduler/pause', {
    token: token['admin1'],
    team: 'team-1',
    body: { teamId: 'team-1' },
  });
  assert.equal(pauseA.statusCode, 200, pauseA.body);
  const pauseAState = pauseA.json() as { paused: boolean; processPaused: boolean; teamPaused: boolean };
  assert.equal(pauseAState.paused, true);
  assert.equal(pauseAState.teamPaused, true);
  assert.equal(pauseAState.processPaused, false);

  // A 队管理员既不能暂停 B，也不能读取 B 的调度状态。
  const crossPause = await req(app, 'POST', '/api/cycles/scheduler/pause', {
    token: token['admin1'],
    team: 'team-1',
    body: { teamId: 'team-2' },
  });
  assert.equal(crossPause.statusCode, 404, crossPause.body);
  const crossStatus = await req(app, 'GET', '/api/cycles/scheduler/status?teamId=team-2', {
    token: token['admin1'],
    team: 'team-1',
  });
  assert.equal(crossStatus.statusCode, 404, crossStatus.body);
  const bStatus = await req(app, 'GET', '/api/cycles/scheduler/status?teamId=team-2', {
    token: token['admin2'],
    team: 'team-2',
  });
  const bState = bStatus.json() as { paused: boolean; teamPaused: boolean };
  assert.equal(bState.paused, false);
  assert.equal(bState.teamPaused, false);

  // B 队不受 A 队暂停影响，到期后照常结转。
  await waitFor(() => countOf('team-2') === 2);
  assert.notEqual(cycleOf('issue-b'), 'cycle-b', 'B 队事项已结转');

  // A 队到期后仍被自己的暂停拦住。
  sql.prepare('UPDATE cycles SET ends_at = ? WHERE id = ?').run('2026-01-15T00:00:00.000Z', 'cycle-a');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(countOf('team-1'), 1, 'A 队暂停期间不结转');
  assert.equal(cycleOf('issue-a'), 'cycle-a');

  // 只有 A 队管理员能恢复 A；恢复后 A 结转，B 不被重复处理。
  const resumeA = await req(app, 'POST', '/api/cycles/scheduler/resume', {
    token: token['admin1'],
    team: 'team-1',
    body: { teamId: 'team-1' },
  });
  assert.equal(resumeA.statusCode, 200, resumeA.body);
  assert.equal((resumeA.json() as { paused: boolean }).paused, false);
  await waitFor(() => countOf('team-1') === 2);
  assert.equal(countOf('team-2'), 2, 'B 队周期数未因 A 队恢复而变化');

  const audits = sql
    .prepare("SELECT resource_id FROM audit_log WHERE action LIKE 'cycle.scheduler.%' ORDER BY created_at")
    .all() as Array<{ resource_id: string }>;
  assert.deepEqual(
    audits.map((row) => row.resource_id),
    ['team-1', 'team-1'],
    '审计归属到实际被操作的团队',
  );
});

