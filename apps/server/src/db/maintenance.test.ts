import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { buildApp } from '../app.ts';
import { ensureRemoteChatTables } from '../modules/chat/remote-chat.ts';
import { closeDatabase, openDatabase, type DbHandle } from './client.ts';
import {
  createDatabaseMaintenanceScheduler,
  resolveDatabaseMaintenanceSettings,
  runDatabaseMaintenance,
} from './maintenance.ts';
import { migrateDatabase } from './migrate.ts';

const NOW = Date.parse('2026-12-20T00:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number): string => new Date(ms).toISOString();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function openTestDb(t: TestContext): DbHandle {
  const dir = mkdtempSync(join(tmpdir(), 'daex-maint-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  // 注册顺序即执行顺序：先关库再删临时目录（Windows 上库句柄未释放时 rmSync 会重试很久）。
  t.after(() => {
    try {
      closeDatabase(handle);
    } catch {
      /* 已关闭 */
    }
  });
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      /* Windows WAL 句柄释放较慢时忽略 */
    }
  });
  return handle;
}

function seedBaseTables(handle: DbHandle): void {
  migrateDatabase(handle);
  ensureRemoteChatTables(handle);
  // 与 modules/agent-worker/desktop-relay.ts 保持同一 DDL（运行时懒建，不在迁移里）。
  handle.sqlite.exec(`CREATE TABLE IF NOT EXISTS worker_relay_receipts (
    channel TEXT NOT NULL, request_id TEXT NOT NULL, expires INTEGER NOT NULL,
    PRIMARY KEY(channel, request_id)
  )`);
}

function addTeam(handle: DbHandle, id: string): void {
  handle.sqlite
    .prepare(
      'INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)',
    )
    .run(id, id, id.toUpperCase(), iso(NOW), iso(NOW));
}

function addPatrolLogs(
  handle: DbHandle,
  teamId: string,
  count: number,
  createdAt: string,
  detail = 'scan',
): void {
  const insert = handle.sqlite.prepare(
    'INSERT INTO automation_patrol_log (team_id, action, detail, created_at) VALUES (?, ?, ?, ?)',
  );
  handle.sqlite.transaction(() => {
    for (let i = 0; i < count; i += 1) insert.run(teamId, 'scan', detail, createdAt);
  })();
}

function addOutbox(
  handle: DbHandle,
  id: string,
  status: string,
  updatedAt: string,
  createdAt = updatedAt,
): void {
  handle.sqlite
    .prepare(
      `INSERT INTO remote_chat_outbox
         (id, agent_id, session_id, prompt, status, reply, error, created_at, updated_at)
       VALUES (?, 'agent-1', 'session-1', ?, ?, NULL, NULL, ?, ?)`,
    )
    .run(id, `${id}-prompt`, status, createdAt, updatedAt);
  handle.sqlite
    .prepare('INSERT INTO remote_chat_outbox_images (outbox_id, images) VALUES (?, ?)')
    .run(id, '[]');
  handle.sqlite
    .prepare(
      `INSERT INTO remote_chat_outbox_options (outbox_id, model, effort, remote_git)
       VALUES (?, 'model-x', 'medium', NULL)`,
    )
    .run(id);
}

function addReceipt(handle: DbHandle, requestId: string, expires: number): void {
  handle.sqlite
    .prepare('INSERT INTO worker_relay_receipts (channel, request_id, expires) VALUES (?, ?, ?)')
    .run('channel-1', requestId, expires);
}

function scalar(handle: DbHandle, sql: string, ...params: unknown[]): number {
  const row = handle.sqlite.prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await sleep(5);
  }
}

test('清理只删除超期且超出保留额度的轮巡日志、终态队列与过期中继凭据', async (t) => {
  const handle = openTestDb(t);
  seedBaseTables(handle);
  for (const id of ['team-a', 'team-b', 'team-c']) addTeam(handle, id);

  const oldAt = iso(NOW - 20 * DAY);
  const recentAt = iso(NOW - 2 * DAY);
  // 共 10,000 条轮巡日志：
  // - team-a 5,500 条旧日志 + 100 条近期日志：保留 100 近期 + 最近 4,900 旧 → 删最旧 600 条；
  // - team-b 4,000 条旧日志：不足每团队 5,000 条额度 → 全部保留；
  // - team-c 100 条旧日志 + 300 条近期日志：不足额度且近期 → 全部保留。
  addPatrolLogs(handle, 'team-a', 5_500, oldAt);
  addPatrolLogs(handle, 'team-a', 100, recentAt);
  addPatrolLogs(handle, 'team-b', 4_000, oldAt);
  addPatrolLogs(handle, 'team-c', 100, oldAt);
  addPatrolLogs(handle, 'team-c', 300, recentAt);
  assert.equal(scalar(handle, 'SELECT COUNT(*) AS n FROM automation_patrol_log'), 10_000);

  // 不在清理范围内的未完成事项/任务状态必须原样保留。
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id, identifier, title, state, creator_type, creator_id, team_id)
       VALUES ('issue-keep', 'TST-1', '未完成事项', 'in_progress', 'user', 'u1', 'team-a')`,
    )
    .run();

  addOutbox(handle, 'out-old-done', 'done', iso(NOW - 10 * DAY), iso(NOW - 11 * DAY));
  addOutbox(handle, 'out-old-failed', 'failed', iso(NOW - 8 * DAY), iso(NOW - 9 * DAY));
  addOutbox(handle, 'out-old-pending', 'pending', iso(NOW - 10 * DAY));
  addOutbox(handle, 'out-old-running', 'running', iso(NOW - 10 * DAY));
  addOutbox(handle, 'out-recent-done', 'done', iso(NOW - DAY));
  addOutbox(handle, 'out-finished-recently', 'done', iso(NOW - DAY), iso(NOW - 10 * DAY));
  addOutbox(handle, 'out-cutoff-done', 'done', iso(NOW - 7 * DAY));

  addReceipt(handle, 'expired-1', NOW - 1);
  addReceipt(handle, 'expired-2', NOW - 30 * DAY);
  addReceipt(handle, 'valid-1', NOW + 1);
  addReceipt(handle, 'valid-2', NOW + 60_000);
  addReceipt(handle, 'boundary', NOW);

  const result = await runDatabaseMaintenance(handle, { now: () => NOW });

  assert.equal(result.aborted, false);
  assert.deepEqual(result.deleted, {
    patrolLogs: 600,
    outbox: 2,
    outboxImages: 2,
    outboxOptions: 2,
    relayReceipts: 2,
  });
  // 600 条日志 = 500 + 100 两批；outbox 与 receipts 各一批；每批后都让出一次事件循环。
  assert.equal(result.batches, 4);
  assert.equal(result.yields, 4);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.optimize.executed, true);
  assert.equal(result.checkpoint.executed, true);
  assert.equal(result.checkpoint.busy, 0);
  assert.equal(result.incrementalVacuum.executed, true);
  assert.equal(result.autoVacuum.modeBefore, 2);
  assert.equal(result.autoVacuum.modeAfter, 2);
  assert.equal(result.autoVacuum.converted, false);

  // 只删最旧的 600 条（id 1..600），且仅限超期日志。
  assert.equal(scalar(handle, 'SELECT COUNT(*) AS n FROM automation_patrol_log'), 9_400);
  assert.equal(scalar(handle, 'SELECT COALESCE(MIN(id), 0) AS n FROM automation_patrol_log'), 601);
  assert.equal(
    scalar(handle, "SELECT COUNT(*) AS n FROM automation_patrol_log WHERE team_id = 'team-a'"),
    5_000,
  );
  assert.equal(
    scalar(
      handle,
      "SELECT COUNT(*) AS n FROM automation_patrol_log WHERE team_id = 'team-a' AND created_at < ?",
      iso(NOW - 14 * DAY),
    ),
    4_900,
  );
  assert.equal(
    scalar(handle, "SELECT COUNT(*) AS n FROM automation_patrol_log WHERE team_id = 'team-b'"),
    4_000,
    '不足 5,000 条的团队旧日志应全部保留',
  );
  assert.equal(
    scalar(
      handle,
      'SELECT COUNT(*) AS n FROM automation_patrol_log WHERE created_at >= ?',
      iso(NOW - 14 * DAY),
    ),
    400,
    '近期日志一条都不能删',
  );

  const remainingOutbox = (
    handle.sqlite.prepare('SELECT id FROM remote_chat_outbox ORDER BY id').all() as Array<{
      id: string;
    }>
  ).map((row) => row.id);
  assert.deepEqual(remainingOutbox, [
    'out-cutoff-done',
    'out-finished-recently',
    'out-old-pending',
    'out-old-running',
    'out-recent-done',
  ]);
  assert.equal(scalar(handle, 'SELECT COUNT(*) AS n FROM remote_chat_outbox_images'), 5);
  assert.equal(scalar(handle, 'SELECT COUNT(*) AS n FROM remote_chat_outbox_options'), 5);
  // 大表分批清理必须走索引，不能每批全表扫描退化成 O(n²)；老库由维护任务一次性补建。
  assert.equal(
    scalar(
      handle,
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_remote_chat_outbox_cleanup'",
    ),
    1,
  );

  const remainingReceipts = (
    handle.sqlite
      .prepare('SELECT request_id AS id FROM worker_relay_receipts ORDER BY request_id')
      .all() as Array<{ id: string }>
  ).map((row) => row.id);
  assert.deepEqual(remainingReceipts, ['boundary', 'valid-1', 'valid-2']);
  assert.equal(
    scalar(
      handle,
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_worker_relay_receipts_expires'",
    ),
    1,
  );

  assert.equal(
    scalar(
      handle,
      "SELECT COUNT(*) AS n FROM issues WHERE id = 'issue-keep' AND state = 'in_progress'",
    ),
    1,
    '未完成事项不能被维护任务波及',
  );
});

test('每批 500 条且通过 setImmediate 让出事件循环；末尾回收 200 页并 checkpoint/optimize 无 SQLITE_BUSY', async (t) => {
  const handle = openTestDb(t);
  seedBaseTables(handle);
  addTeam(handle, 'team-busy');
  addPatrolLogs(handle, 'team-busy', 15_000, iso(NOW - 30 * DAY), 'x'.repeat(400));

  const pagesBefore = Number(handle.sqlite.pragma('page_count', { simple: true }));
  let turns = 0;
  let ticking = true;
  const tick = (): void => {
    turns += 1;
    if (ticking) setImmediate(tick);
  };
  setImmediate(tick);

  const batchSizes: number[] = [];
  const turnsAtBatch: number[] = [];
  const result = await runDatabaseMaintenance(handle, {
    now: () => NOW,
    onBatch: (_table, deleted) => {
      batchSizes.push(deleted);
      turnsAtBatch.push(turns);
    },
  });
  ticking = false;

  assert.equal(result.deleted.patrolLogs, 10_000);
  assert.equal(result.batches, 20);
  assert.equal(result.yields, 20);
  assert.equal(batchSizes.length, 20);
  assert.ok(
    batchSizes.every((size) => size === 500),
    '每批最多 500 条',
  );
  assert.ok(
    (turnsAtBatch.at(-1) ?? 0) > (turnsAtBatch[0] ?? 0),
    '批次之间必须把事件循环让给 setImmediate 定时器',
  );

  assert.equal(scalar(handle, 'SELECT COUNT(*) AS n FROM automation_patrol_log'), 5_000);
  assert.equal(result.incrementalVacuum.executed, true);
  assert.equal(result.incrementalVacuum.pagesBefore, pagesBefore);
  // SQLite 会回收最多 N 页，并可能顺带截断末尾的空闲页（实测 201），因此断言“至少 200 页”。
  assert.ok(
    result.incrementalVacuum.freedPages >= 200,
    `incremental_vacuum(200) 至少回收 200 页，实际 ${result.incrementalVacuum.freedPages}`,
  );
  assert.equal(
    result.incrementalVacuum.pagesAfter,
    result.incrementalVacuum.pagesBefore - result.incrementalVacuum.freedPages,
  );
  assert.ok(result.incrementalVacuum.pagesAfter < pagesBefore);

  assert.equal(result.checkpoint.executed, true);
  assert.equal(result.checkpoint.busy, 0, 'PASSIVE checkpoint 不报 SQLITE_BUSY');
  assert.equal(result.optimize.executed, true);
  assert.deepEqual(result.warnings, []);
  assert.equal(String(handle.sqlite.pragma('integrity_check', { simple: true })), 'ok');
});

test('旧库 auto_vacuum=NONE：打开时不阻塞，闲时维护一次性 VACUUM 转 INCREMENTAL', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-maint-legacy-'));
  const path = join(dir, 'legacy.db');
  const raw = new Database(path);
  raw.pragma('journal_mode = WAL');
  raw.exec('CREATE TABLE legacy_marker (id INTEGER PRIMARY KEY)');
  raw.close();

  const handle = openDatabase(path);
  t.after(() => {
    try {
      closeDatabase(handle);
    } catch {
      /* 已关闭 */
    }
  });
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      /* Windows WAL 句柄释放较慢时忽略 */
    }
  });

  assert.equal(
    Number(handle.sqlite.pragma('auto_vacuum', { simple: true })),
    0,
    '已有表的老库不能在 openDatabase 里同步 VACUUM，仍是 NONE',
  );
  migrateDatabase(handle);
  ensureRemoteChatTables(handle);
  addTeam(handle, 'team-legacy');
  addPatrolLogs(handle, 'team-legacy', 5_500, iso(NOW - 30 * DAY));

  const result = await runDatabaseMaintenance(handle, { now: () => NOW });
  assert.equal(result.aborted, false);
  assert.equal(result.deleted.patrolLogs, 500);
  assert.equal(result.autoVacuum.modeBefore, 0);
  assert.equal(result.autoVacuum.converted, true);
  assert.equal(result.autoVacuum.modeAfter, 2);
  assert.deepEqual(result.warnings, []);
  assert.equal(
    Number(handle.sqlite.pragma('auto_vacuum', { simple: true })),
    2,
    'VACUUM 之后老库已切到 INCREMENTAL',
  );
  assert.equal(String(handle.sqlite.pragma('integrity_check', { simple: true })), 'ok');

  closeDatabase(handle);
  const reopened = openDatabase(path);
  try {
    assert.equal(Number(reopened.sqlite.pragma('auto_vacuum', { simple: true })), 2);
    assert.equal(scalar(reopened, 'SELECT COUNT(*) AS n FROM automation_patrol_log'), 5_000);
  } finally {
    closeDatabase(reopened);
  }

  // 第二次维护不需要再 VACUUM。
  const again = openDatabase(path);
  try {
    const second = await runDatabaseMaintenance(again, { now: () => NOW });
    assert.equal(second.autoVacuum.modeBefore, 2);
    assert.equal(second.autoVacuum.converted, false);
    assert.equal(second.deleted.patrolLogs, 0);
  } finally {
    closeDatabase(again);
  }
});

test('维护策略默认 60s 首跑 / 6h 周期 / 14 天与 5000 条 / 7 天终态队列，环境变量可覆盖', () => {
  const defaults = resolveDatabaseMaintenanceSettings({});
  assert.deepEqual(defaults, {
    enabled: true,
    initialDelayMs: 60_000,
    intervalMs: 6 * 60 * 60 * 1000,
    batchSize: 500,
    patrolLogRetentionDays: 14,
    patrolLogKeepPerTeam: 5_000,
    outboxRetentionDays: 7,
    convertLegacyAutoVacuum: true,
  });

  const custom = resolveDatabaseMaintenanceSettings({
    DAEX_DB_MAINTENANCE: '0',
    DAEX_DB_MAINTENANCE_INITIAL_DELAY_MS: '1234',
    DAEX_DB_MAINTENANCE_INTERVAL_MS: '5678',
    DAEX_DB_MAINTENANCE_BATCH_SIZE: '250',
    DAEX_PATROL_LOG_RETENTION_DAYS: '3',
    DAEX_PATROL_LOG_KEEP_PER_TEAM: '10',
    DAEX_REMOTE_CHAT_OUTBOX_RETENTION_DAYS: '2',
    DAEX_DB_MAINTENANCE_CONVERT: '0',
  });
  assert.deepEqual(custom, {
    enabled: false,
    initialDelayMs: 1234,
    intervalMs: 5678,
    batchSize: 250,
    patrolLogRetentionDays: 3,
    patrolLogKeepPerTeam: 10,
    outboxRetentionDays: 2,
    convertLegacyAutoVacuum: false,
  });

  // 非法值回退默认，避免坏配置把维护变成高频任务或清空日志。
  const invalid = resolveDatabaseMaintenanceSettings({
    DAEX_DB_MAINTENANCE_INITIAL_DELAY_MS: '0',
    DAEX_DB_MAINTENANCE_INTERVAL_MS: 'abc',
    DAEX_DB_MAINTENANCE_BATCH_SIZE: '-1',
    DAEX_PATROL_LOG_RETENTION_DAYS: '-5',
    DAEX_PATROL_LOG_KEEP_PER_TEAM: '1.5',
    DAEX_REMOTE_CHAT_OUTBOX_RETENTION_DAYS: 'NaN',
  });
  assert.deepEqual(invalid, defaults);
});

test('调度器延迟首次执行、按间隔重复，表缺失时也不抛错；stop 后不再运行', async (t) => {
  const handle = openTestDb(t);
  migrateDatabase(handle); // 只有迁移表：remote_chat_outbox / worker_relay_receipts 尚不存在
  addTeam(handle, 'team-scheduler');

  const events: string[] = [];
  const results: Array<{ warnings: string[] }> = [];
  const scheduler = createDatabaseMaintenanceScheduler({
    db: () => handle,
    env: {},
    initialDelayMs: 60,
    intervalMs: 30,
    now: () => NOW,
    log: (event, detail) => {
      events.push(event);
      if (event === 'completed' && detail.result) results.push(detail.result);
    },
  });
  scheduler.start();
  await sleep(20);
  assert.equal(events.length, 0, '首次执行必须晚于 initialDelayMs');

  await waitFor(() => events.filter((event) => event === 'completed').length >= 2, 3000);
  assert.ok(events.includes('started'));
  assert.ok(results.length >= 2);
  assert.ok(results.every((result) => result.warnings.length === 0));

  await scheduler.stop();
  const completedAtStop = events.filter((event) => event === 'completed').length;
  await sleep(80);
  assert.equal(
    events.filter((event) => event === 'completed').length,
    completedAtStop,
    'stop() 之后不能再触发维护',
  );
});

test('监听后维护不阻塞 /health：默认 60s 后首跑，缩短延迟后由定时器触发清理', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-maint-app-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      /* Windows WAL 句柄释放较慢时忽略 */
    }
  });
  const dbPath = join(dir, 'daex.db');
  const seed = openDatabase(dbPath);
  try {
    migrateDatabase(seed);
    addTeam(seed, 'team-app');
    addPatrolLogs(seed, 'team-app', 5_010, iso(NOW - 30 * DAY));
  } finally {
    closeDatabase(seed);
  }
  const baseEnv = {
    DAEX_DB_PATH: dbPath,
    DAEX_ALLOW_NO_AUTH: '1',
    LOG_LEVEL: 'silent',
    NODE_ENV: 'test',
  };

  // 默认配置：60s 后才会首跑；监听与 /health 立即可用，不会在监听前同步清历史表。
  const appDefault = buildApp({ env: baseEnv });
  try {
    await appDefault.listen({ port: 0, host: '127.0.0.1' });
    const health = await appDefault.inject({ method: 'GET', url: '/health' });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { ok: true });
    const probe = openDatabase(dbPath);
    try {
      assert.equal(
        scalar(probe, 'SELECT COUNT(*) AS n FROM automation_patrol_log'),
        5_010,
        '监听完成后 60s 内不应同步清理历史数据',
      );
    } finally {
      closeDatabase(probe);
    }
  } finally {
    await appDefault.close();
  }

  // 缩短首跑延迟：确认监听之后由定时器/后台队列触发真实清理。
  const app = buildApp({
    env: baseEnv,
    dbMaintenance: { initialDelayMs: 30, intervalMs: 60_000, now: () => NOW },
  });
  const probe = openDatabase(dbPath);
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const health = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(health.statusCode, 200);
    await waitFor(
      () => scalar(probe, 'SELECT COUNT(*) AS n FROM automation_patrol_log') === 5_000,
      5000,
    );
    assert.equal(
      scalar(
        probe,
        "SELECT COUNT(*) AS n FROM automation_patrol_log WHERE team_id = 'team-app' AND created_at < ?",
        iso(NOW - 14 * DAY),
      ),
      5_000,
      '清理保留每团队最近 5,000 条',
    );
  } finally {
    closeDatabase(probe);
    await app.close();
  }
});
