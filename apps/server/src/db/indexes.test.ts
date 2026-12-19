import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { openDatabase, closeDatabase, type DbHandle } from './client.ts';
import { migrateDatabase } from './migrate.ts';
import { indexStatements, readIndexSql } from './indexes.ts';

function freshDb(t: TestContext): DbHandle {
  const dir = mkdtempSync(join(tmpdir(), 'daex-indexes-'));
  const handle = openDatabase(join(dir, 'perf.db'));
  migrateDatabase(handle);
  t.after(() => {
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄未释放时忽略 */
    }
  });
  return handle;
}

function seed(handle: DbHandle, count: number): void {
  const insert = handle.sqlite.prepare(
    `insert into issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, archived_at)
     values (?, ?, ?, ?, ?, 'user', 'u1', 'team-perf', ?)`,
  );
  // issues.team_id 有外键，先建团队
  handle.sqlite
    .prepare("insert or ignore into teams (id, name, key) values ('team-perf','Perf','PRF')")
    .run();

  const states = ['todo', 'in_progress', 'in_review', 'done', 'backlog'];
  handle.sqlite.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      insert.run(
        `issue-${index}`,
        `DCL-${index}`,
        `issue ${index}`,
        states[index % states.length]!,
        ['low', 'medium', 'high', 'urgent'][index % 4]!,
        index % 10 === 0 ? '2026-01-01T00:00:00.000Z' : null,
      );
    }
  })();
}

test('indexes.sql 可重复执行且索引齐全', (t) => {
  const handle = freshDb(t);
  const statements = indexStatements();

  assert.ok(statements.length >= 7, `至少 7 条索引，实际 ${statements.length}`);
  for (let round = 0; round < 2; round += 1) {
    for (const statement of statements) handle.sqlite.exec(statement);
  }

  const names = new Set(
    (handle.sqlite.prepare("select name from sqlite_master where type='index'").all() as Array<{
      name: string;
    }>).map((row) => row.name),
  );
  for (const expected of [
    'idx_issues_team_state_updated',
    'idx_issues_state_priority_updated',
    'idx_issues_archived_updated',
    'idx_issues_assignee',
    'idx_activities_issue_created',
    'idx_issue_labels_label',
    'idx_runs_issue_status',
  ]) {
    assert.ok(names.has(expected), `缺少索引 ${expected}`);
  }
  assert.match(readIndexSql(), /CREATE INDEX IF NOT EXISTS/);
});

test('EXPLAIN：1 万 issue 的团队+状态列表走索引，不做全表扫描', (t) => {
  const handle = freshDb(t);
  for (const statement of indexStatements()) handle.sqlite.exec(statement);

  const started = Date.now();
  seed(handle, 10_000);
  const seedMs = Date.now() - started;
  assert.ok(seedMs < 20_000, `1 万条 seed 应在 20s 内，实际 ${seedMs}ms`);

  const plan = handle.sqlite
    .prepare(
      `explain query plan
       select id, title, state, priority from issues
       where team_id = ? and state = ? and archived_at is null
       order by updated_at desc limit 50`,
    )
    .all('team-perf', 'todo') as Array<{ detail: string }>;
  const detail = plan.map((row) => row.detail).join(' | ');

  assert.match(detail, /USING (COVERING )?INDEX/i, `应使用索引：${detail}`);
  assert.equal(/SCAN issues(?! USING)/i.test(detail), false, `不应全表扫描：${detail}`);

  // 查询本身要快（1 万行下取 50 条）
  const queryStart = Date.now();
  for (let i = 0; i < 50; i += 1) {
    handle.sqlite
      .prepare(
        `select id from issues where team_id=? and state=? and archived_at is null
         order by updated_at desc limit 50`,
      )
      .all('team-perf', 'todo');
  }
  const avgMs = (Date.now() - queryStart) / 50;
  assert.ok(avgMs < 10, `单次列表查询应 <10ms，实际 ${avgMs.toFixed(2)}ms`);
});

test('EXPLAIN：按 assignee 过滤与归档过滤同样走索引', (t) => {
  const handle = freshDb(t);
  for (const statement of indexStatements()) handle.sqlite.exec(statement);
  seed(handle, 2_000);

  const assigneePlan = handle.sqlite
    .prepare(
      `explain query plan select id from issues
       where assignee_type='agent' and assignee_id='a1' and archived_at is null`,
    )
    .all() as Array<{ detail: string }>;
  assert.match(assigneePlan.map((row) => row.detail).join(' | '), /INDEX/i);

  const archivedPlan = handle.sqlite
    .prepare(
      `explain query plan select id from issues
       where archived_at is null order by updated_at desc limit 50`,
    )
    .all() as Array<{ detail: string }>;
  assert.match(archivedPlan.map((row) => row.detail).join(' | '), /INDEX/i);
});
test('migrateDatabase 在真实库创建索引（启动即生效，非仅测试）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-index-migrate-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore cleanup failure
    }
  });
  const handle = openDatabase(join(dir, 'daex.db'));
  try {
    migrateDatabase(handle);
    const rows = handle.sqlite
      .prepare("select name from sqlite_master where type = 'index' and name like 'idx_%'")
      .all() as Array<{ name: string }>;
    assert.ok(rows.length >= 7, `迁移后应有至少 7 条 idx_ 索引，实际 ${rows.length}`);
    // 再跑一次迁移：索引 DDL 必须幂等
    migrateDatabase(handle);
    const again = handle.sqlite
      .prepare("select count(*) as n from sqlite_master where type = 'index' and name like 'idx_%'")
      .get() as { n: number };
    assert.equal(again.n, rows.length, '重复迁移不应重复建索引');
  } finally {
    closeDatabase(handle);
  }
});
