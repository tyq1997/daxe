import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { CycleService } from './service.ts';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待自动结转超时');
    await delay(10);
  }
}

interface Ctx {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
}

async function setup(t: TestContext, env: Record<string, string> = {}): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-cycle-app-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: dbPath,
      DAEX_CYCLE_LOOP_TICK_MS: '10',
      ...env,
    },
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
  return { app, handle };
}

function seedTeam(handle: DbHandle, id: string, key: string, timezone = 'UTC'): void {
  handle.sqlite
    .prepare('INSERT INTO teams (id,name,key,timezone,cycle_length_days) VALUES (?,?,?,?,14)')
    .run(id, key, key, timezone);
}

function seedIssue(handle: DbHandle, id: string, teamId: string, cycleId: string): void {
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,cycle_id,version)
       VALUES (?,?,'auto','todo','medium','user','u1',?,?,1)`,
    )
    .run(id, id.toUpperCase(), teamId, cycleId);
}

/** 直接落一条「已到期但状态仍 active」的周期，模拟服务层 persistedStatus 的落库结果。 */
function seedDueCycle(
  handle: DbHandle,
  id: string,
  teamId: string,
  number: number,
  endsAt: string,
  options: { timezone?: string; enabled?: number; startsAt?: string } = {},
): void {
  handle.sqlite
    .prepare(
      `INSERT INTO cycles (id,team_id,name,number,starts_at,ends_at,timezone,status,enabled)
       VALUES (?,?,?,?,?,?,?,'active',?)`,
    )
    .run(
      id,
      teamId,
      `Cycle ${number}`,
      number,
      options.startsAt ?? '2026-01-01T00:00:00.000Z',
      endsAt,
      options.timezone ?? 'UTC',
      options.enabled ?? 1,
    );
}

function cycleCount(handle: DbHandle, teamId: string): number {
  return (
    handle.sqlite.prepare('SELECT COUNT(*) AS n FROM cycles WHERE team_id = ?').get(teamId) as { n: number }
  ).n;
}

function issueCycle(handle: DbHandle, issueId: string): string | null {
  return (handle.sqlite.prepare('SELECT cycle_id FROM issues WHERE id = ?').get(issueId) as { cycle_id: string | null })
    .cycle_id;
}

/** 验证真实进程接线：ready 时启动、close 时停止。 */
async function lifecycle(env: Record<string, string>): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-cycle-app-'));
  const events: string[] = [];
  const originalStart = CycleService.prototype.startLoop;
  const originalStop = CycleService.prototype.stopLoop;
  CycleService.prototype.startLoop = function patchedStart(this: CycleService): void {
    events.push('start');
    originalStart.call(this);
  };
  CycleService.prototype.stopLoop = function patchedStop(this: CycleService): void {
    events.push('stop');
    originalStop.call(this);
  };
  try {
    const app = buildApp({
      env: {
        DAEX_ALLOW_NO_AUTH: '1',
        LOG_LEVEL: 'silent',
        DAEX_DB_PATH: join(dir, 'daex.db'),
        ...env,
      },
    });
    await app.ready();
    await app.close();
    return events;
  } finally {
    CycleService.prototype.startLoop = originalStart;
    CycleService.prototype.stopLoop = originalStop;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  }
}

test('普通启动（未设置 DAEX_CYCLE_LOOP）：ready 启动、close 停止', async () => {
  assert.deepEqual(await lifecycle({}), ['start', 'stop']);
});

test('DAEX_CYCLE_LOOP=0：显式禁用时不启动循环', async () => {
  assert.deepEqual(await lifecycle({ DAEX_CYCLE_LOOP: '0' }), []);
});

test('普通启动下两支团队到期：无需 HTTP 各自结转并迁移事项', async (t) => {
  const { app, handle } = await setup(t);
  seedTeam(handle, 'team-1', 'ONE');
  seedTeam(handle, 'team-2', 'TWO');
  seedDueCycle(handle, 'c1', 'team-1', 1, '2026-01-15T00:00:00.000Z');
  seedDueCycle(handle, 'c2', 'team-2', 1, '2026-01-20T00:00:00.000Z');
  seedIssue(handle, 'i1', 'team-1', 'c1');
  seedIssue(handle, 'i2', 'team-2', 'c2');
  await app.ready();

  await waitFor(() => cycleCount(handle, 'team-1') === 2 && cycleCount(handle, 'team-2') === 2);
  const next1 = (
    handle.sqlite.prepare('SELECT id FROM cycles WHERE team_id = ? AND number = 2').get('team-1') as { id: string }
  ).id;
  const next2 = (
    handle.sqlite.prepare('SELECT id FROM cycles WHERE team_id = ? AND number = 2').get('team-2') as { id: string }
  ).id;
  assert.equal(issueCycle(handle, 'i1'), next1, 'team-1 事项转到 team-1 的新周期');
  assert.equal(issueCycle(handle, 'i2'), next2, 'team-2 事项转到 team-2 的新周期');
  assert.equal(
    (handle.sqlite.prepare('SELECT status FROM cycles WHERE id = ?').get('c1') as { status: string }).status,
    'completed',
  );
});

test('停用周期不参与普通启动的自动结转', async (t) => {
  const { app, handle } = await setup(t);
  seedTeam(handle, 'team-1', 'ONE');
  seedDueCycle(handle, 'c-disabled', 'team-1', 1, '2026-01-15T00:00:00.000Z', { enabled: 0 });
  seedIssue(handle, 'i-disabled', 'team-1', 'c-disabled');
  await app.ready();
  await delay(120);
  assert.equal(cycleCount(handle, 'team-1'), 1, '停用周期不创建下一周期');
  assert.equal(issueCycle(handle, 'i-disabled'), 'c-disabled');
});

test('团队级暂停时到期不结转；恢复后重复触发幂等', async (t) => {
  const { app, handle } = await setup(t);
  seedTeam(handle, 'team-1', 'ONE');
  seedDueCycle(handle, 'c1', 'team-1', 1, '2026-01-15T00:00:00.000Z');
  seedIssue(handle, 'i1', 'team-1', 'c1');
  await app.ready();

  const scheduler = (action: 'pause' | 'resume') =>
    app.inject({
      method: 'POST',
      url: `/api/cycles/scheduler/${action}`,
      payload: { teamId: 'team-1' },
      headers: { 'content-type': 'application/json' },
    });
  const paused = await scheduler('pause');
  assert.equal(paused.statusCode, 200, paused.body);
  const pausedState = paused.json() as { paused: boolean; processPaused: boolean; teamPaused: boolean };
  assert.equal(pausedState.paused, true);
  assert.equal(pausedState.teamPaused, true);
  assert.equal(pausedState.processPaused, false, '暂停只作用于该团队，进程级状态不变');

  await delay(120);
  assert.equal(cycleCount(handle, 'team-1'), 1, '团队暂停时自动结转不执行');
  const status = await app.inject('/api/cycles/scheduler/status?teamId=team-1');
  assert.equal((status.json() as { paused: boolean }).paused, true);

  const resumed = await scheduler('resume');
  assert.equal(resumed.statusCode, 200, resumed.body);
  assert.equal((resumed.json() as { paused: boolean }).paused, false);
  await waitFor(() => cycleCount(handle, 'team-1') === 2);
  const next = (handle.sqlite.prepare('SELECT id FROM cycles WHERE number = 2').get() as { id: string }).id;
  assert.equal(issueCycle(handle, 'i1'), next);

  await scheduler('resume');
  await scheduler('resume');
  await delay(120);
  assert.equal(cycleCount(handle, 'team-1'), 2, '重复恢复不会重复建周期');
});

test('进程级配置暂停：到期不结转，状态对团队可见', async (t) => {
  const { app, handle } = await setup(t, { DAEX_CYCLE_LOOP_PAUSED: '1' });
  seedTeam(handle, 'team-1', 'ONE');
  seedDueCycle(handle, 'c1', 'team-1', 1, '2026-01-15T00:00:00.000Z');
  seedIssue(handle, 'i1', 'team-1', 'c1');
  await app.ready();
  await delay(120);
  assert.equal(cycleCount(handle, 'team-1'), 1, '进程暂停时自动结转不执行');
  const status = await app.inject('/api/cycles/scheduler/status?teamId=team-1');
  const processState = status.json() as { paused: boolean; processPaused: boolean; teamPaused: boolean };
  assert.equal(processState.paused, true);
  assert.equal(processState.processPaused, true);
  assert.equal(processState.teamPaused, false);
});

test('生效时间未到：普通启动不结转，配置状态可见生效时刻', async (t) => {
  const effectiveAt = '2099-01-01T00:00:00.000Z';
  const { app, handle } = await setup(t, { DAEX_CYCLE_LOOP_EFFECTIVE_AT: effectiveAt });
  seedTeam(handle, 'team-1', 'ONE');
  seedDueCycle(handle, 'c1', 'team-1', 1, '2026-01-15T00:00:00.000Z');
  seedIssue(handle, 'i1', 'team-1', 'c1');
  await app.ready();
  await delay(120);
  assert.equal(cycleCount(handle, 'team-1'), 1, '未到生效时间不结转');
  const status = await app.inject('/api/cycles/scheduler/status?teamId=team-1');
  assert.equal((status.json() as { effectiveAt: string }).effectiveAt, effectiveAt);
});

test('夏令时边界：普通启动结转后下一周期仍按纽约当地午夜对齐', async (t) => {
  const { app, handle } = await setup(t);
  seedTeam(handle, 'team-1', 'ONE', 'America/New_York');
  seedDueCycle(handle, 'c1', 'team-1', 1, '2026-03-08T05:00:00.000Z', {
    timezone: 'America/New_York',
    startsAt: '2026-03-01T05:00:00.000Z',
  });
  seedIssue(handle, 'i1', 'team-1', 'c1');
  await app.ready();
  await waitFor(() => cycleCount(handle, 'team-1') === 2);
  const next = handle.sqlite
    .prepare('SELECT starts_at AS startsAt, ends_at AS endsAt FROM cycles WHERE number = 2')
    .get() as { startsAt: string; endsAt: string };
  assert.equal(next.startsAt, '2026-03-08T05:00:00.000Z', '起点为 EST 当地午夜');
  assert.equal(next.endsAt, '2026-03-15T04:00:00.000Z', '终点跨夏令时后为 EDT 当地午夜');
});

test('重启后行为：运行时暂停不持久化，配置暂停在重启后仍生效', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-cycle-restart-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  seedTeam(handle, 'team-1', 'ONE');
  const apps: Array<ReturnType<typeof buildApp>> = [];
  const build = (env: Record<string, string> = {}) => {
    const app = buildApp({
      env: {
        DAEX_ALLOW_NO_AUTH: '1',
        LOG_LEVEL: 'silent',
        DAEX_DB_PATH: dbPath,
        DAEX_CYCLE_LOOP_TICK_MS: '10',
        ...env,
      },
    });
    apps.push(app);
    return app;
  };
  const pause = (app: ReturnType<typeof buildApp>) =>
    app.inject({
      method: 'POST',
      url: '/api/cycles/scheduler/pause',
      payload: { teamId: 'team-1' },
      headers: { 'content-type': 'application/json' },
    });
  const pausedOf = async (app: ReturnType<typeof buildApp>) =>
    (await app.inject('/api/cycles/scheduler/status?teamId=team-1')).json() as { paused: boolean };

  t.after(async () => {
    for (const app of apps) await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });

  const first = build();
  await first.ready();
  assert.equal((await pause(first)).statusCode, 200);
  assert.equal((await pausedOf(first)).paused, true);
  await first.close();

  const restarted = build();
  await restarted.ready();
  assert.equal(
    (await pausedOf(restarted)).paused,
    false,
    '运行时暂停只在当前进程生效，重启回到配置声明的状态',
  );
  await restarted.close();

  const configuredPause = build({ DAEX_CYCLE_LOOP_PAUSED: '1' });
  await configuredPause.ready();
  assert.equal((await pausedOf(configuredPause)).paused, true, '配置暂停在重启后仍生效');
});

test('关停后不再运行：app.close 后到期的周期不会被结转', async (t) => {
  const { app, handle } = await setup(t);
  seedTeam(handle, 'team-2', 'TWO');
  seedDueCycle(handle, 'c2', 'team-2', 1, '2099-01-01T00:00:00.000Z');
  seedIssue(handle, 'i2', 'team-2', 'c2');
  await app.ready();
  await delay(60);
  assert.equal(cycleCount(handle, 'team-2'), 1, '关停前未到期');
  await app.close();
  handle.sqlite.prepare('UPDATE cycles SET ends_at = ? WHERE id = ?').run('2026-01-20T00:00:00.000Z', 'c2');
  await delay(120);
  assert.equal(cycleCount(handle, 'team-2'), 1, '关停后定时器不再运行');
  assert.equal(
    (handle.sqlite.prepare('SELECT status FROM cycles WHERE id = ?').get('c2') as { status: string }).status,
    'active',
  );
});
