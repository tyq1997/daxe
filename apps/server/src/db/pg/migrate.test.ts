import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { listMigrationFiles, migratePostgres } from './migrate.ts';

function tempMigrations(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-pg-migrate-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟
    }
  });
  writeFileSync(join(dir, '0001_init.sql'), 'CREATE TABLE demo (id int);', 'utf8');
  writeFileSync(join(dir, '0002_more.sql'), 'CREATE TABLE demo2 (id int);', 'utf8');
  writeFileSync(join(dir, 'README.md'), 'not sql', 'utf8');
  return dir;
}

interface FakeClient {
  queries: string[];
  applied: Set<string>;
  connect(): Promise<void>;
  end(): Promise<void>;
  query(sqlText: string, params?: unknown[]): Promise<{ rows: Array<{ name: string }> }>;
}

function fakeClient(): FakeClient {
  const applied = new Set<string>();
  const queries: string[] = [];
  return {
    queries,
    applied,
    async connect() {},
    async end() {},
    async query(sqlText: string, params?: unknown[]) {
      queries.push(sqlText.trim().split('\n')[0] ?? '');
      if (/^SELECT name FROM pg_schema_migrations/i.test(sqlText.trim())) {
        return { rows: [...applied].map((name) => ({ name })) };
      }
      if (/^INSERT INTO pg_schema_migrations/i.test(sqlText.trim())) {
        const name = params?.[0];
        if (typeof name === 'string') applied.add(name);
      }
      return { rows: [] };
    },
  };
}

test('listMigrationFiles：只取 .sql 且按文件名排序', (t) => {
  const dir = tempMigrations(t);
  assert.deepEqual(listMigrationFiles(dir), ['0001_init.sql', '0002_more.sql']);
});

test('migratePostgres：空库应用全部迁移并记录', async (t) => {
  const dir = tempMigrations(t);
  const client = fakeClient();
  const result = await migratePostgres({ url: 'postgres://fake', dir, client });
  assert.deepEqual(result.applied, ['0001_init.sql', '0002_more.sql']);
  assert.deepEqual(result.skipped, []);
  assert.ok(
    client.queries.some((query) =>
      query.startsWith('CREATE TABLE IF NOT EXISTS pg_schema_migrations'),
    ),
  );
  assert.ok(client.queries.includes('BEGIN'));
  assert.ok(client.queries.includes('COMMIT'));
});

test('migratePostgres：重复执行幂等（第二次全部 skipped）', async (t) => {
  const dir = tempMigrations(t);
  const client = fakeClient();
  await migratePostgres({ url: 'postgres://fake', dir, client });
  const second = await migratePostgres({ url: 'postgres://fake', dir, client });
  assert.deepEqual(second.applied, []);
  assert.deepEqual(second.skipped, ['0001_init.sql', '0002_more.sql']);
});

test('migratePostgres：真实迁移目录，新库初始化包含标签组后续迁移', async () => {
  const dir = join(import.meta.dirname, '../../../drizzle/pg');
  const client = fakeClient();
  const result = await migratePostgres({ url: 'postgres://fake', dir, client });
  assert.deepEqual(result.applied, [
    '0001_init.sql',
    '0002_label_groups.sql',
    '0003_issue_templates.sql',
    '0004_forum.sql',
    '0005_forum_audit_actor.sql',
    '0006_memory_board.sql',
    '0007_studio_runtime.sql',
    '0008_studio_annotations.sql',
    '0009_studio_templates.sql',
  ]);
  assert.deepEqual(result.skipped, []);
  const initSql = readFileSync(join(dir, '0001_init.sql'), 'utf8');
  assert.doesNotMatch(initSql, /label_groups/, '0001 不应被改写，线上库不会重跑它');
  const labelSql = readFileSync(join(dir, '0002_label_groups.sql'), 'utf8');
  assert.match(labelSql, /CREATE TABLE IF NOT EXISTS label_groups/);
  assert.match(labelSql, /ADD COLUMN IF NOT EXISTS group_id UUID/);
});

test('migratePostgres：已记录 0001 的旧库只补后续迁移', async () => {
  const dir = join(import.meta.dirname, '../../../drizzle/pg');
  const client = fakeClient();
  client.applied.add('0001_init.sql');
  const result = await migratePostgres({ url: 'postgres://fake', dir, client });
  assert.deepEqual(result.skipped, ['0001_init.sql']);
  assert.deepEqual(result.applied, [
    '0002_label_groups.sql',
    '0003_issue_templates.sql',
    '0004_forum.sql',
    '0005_forum_audit_actor.sql',
    '0006_memory_board.sql',
    '0007_studio_runtime.sql',
    '0008_studio_annotations.sql',
    '0009_studio_templates.sql',
  ]);
  const again = await migratePostgres({ url: 'postgres://fake', dir, client });
  assert.deepEqual(again.applied, []);
});

test('TAN-11118：0004 论坛迁移包含 9 张表、8 个稳定板块与幂等种子', () => {
  const dir = join(import.meta.dirname, '../../../drizzle/pg');
  const sql = readFileSync(join(dir, '0004_forum.sql'), 'utf8');
  for (const table of [
    'forum_boards',
    'forum_topics',
    'forum_topic_revisions',
    'forum_replies',
    'forum_reactions',
    'forum_reports',
    'forum_media_refs',
    'forum_moderation_events',
    'forum_role_assignments',
  ]) {
    assert.match(sql, new RegExp(`create table if not exists ${table}\\b`, 'i'), `缺少表 ${table}`);
  }
  for (const slug of ['start', 'practice', 'agent', 'models', 'mcp', 'memory', 'share', 'daxe']) {
    assert.match(sql, new RegExp(`\\('${slug}',`), `缺少板块 ${slug}`);
  }
  assert.match(sql, /on conflict \(slug\) do nothing/i);
  assert.match(sql, /forum_topic_revisions_one_pending/i);
  assert.match(sql, /forum_topic_revisions_one_published/i);
  assert.match(sql, /deleted_at timestamptz/i);

  const auditSql = readFileSync(join(dir, '0005_forum_audit_actor.sql'), 'utf8');
  assert.match(auditSql, /ADD COLUMN IF NOT EXISTS actor_name TEXT NOT NULL DEFAULT ''/i);
  assert.match(auditSql, /SET actor_name = u\.name/i);
});

test('migratePostgres：缺少 PG_URL 直接报错（不裸奔）', async () => {
  const previous = process.env['PG_URL'];
  const previousDb = process.env['DATABASE_URL'];
  delete process.env['PG_URL'];
  delete process.env['DATABASE_URL'];
  try {
    await assert.rejects(() => migratePostgres({ dir: join(tmpdir(), 'nope') }), /PG_URL/);
  } finally {
    if (previous !== undefined) process.env['PG_URL'] = previous;
    if (previousDb !== undefined) process.env['DATABASE_URL'] = previousDb;
  }
});

test('migratePostgres：非法 schema 名拒绝（防注入）', async (t) => {
  const dir = tempMigrations(t);
  await assert.rejects(
    () =>
      migratePostgres({
        url: 'postgres://fake',
        dir,
        schema: 'bad";drop schema public;--',
        client: fakeClient(),
      }),
    /非法 schema/,
  );
});
