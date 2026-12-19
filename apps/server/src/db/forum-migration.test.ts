import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase } from './client.ts';
import { migrateDatabase } from './migrate.ts';

const FULL_DIR = resolve(import.meta.dirname, '../../drizzle');
const FORUM_TABLES = [
  'forum_boards',
  'forum_topics',
  'forum_topic_revisions',
  'forum_replies',
  'forum_reactions',
  'forum_reports',
  'forum_media_refs',
  'forum_moderation_events',
  'forum_role_assignments',
];
const BOARD_SLUGS = ['start', 'practice', 'agent', 'models', 'mcp', 'memory', 'share', 'daxe'];

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-forum-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return join(dir, 'daex.db');
}

function tableNames(handle: ReturnType<typeof openDatabase>): string[] {
  return (
    handle.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

test('TAN-11118 空库迁移：9 张论坛表、8 个稳定板块、重复执行幂等', (t) => {
  const handle = openDatabase(tempDb(t));
  try {
    const applied = migrateDatabase(handle);
    assert.ok(applied.includes('0068_forum.sql'));
    assert.ok(applied.includes('0069_forum_audit_actor.sql'));
    assert.deepEqual(handle.sqlite.pragma('foreign_key_check'), []);

    const tables = tableNames(handle);
    for (const table of FORUM_TABLES) assert.ok(tables.includes(table), `缺少表 ${table}`);

    const boards = handle.sqlite
      .prepare('SELECT slug, name, position, announce_only FROM forum_boards ORDER BY position')
      .all() as Array<{ slug: string; name: string; position: number; announce_only: number }>;
    assert.deepEqual(
      boards.map((board) => board.slug),
      BOARD_SLUGS,
    );
    assert.deepEqual(
      boards.map((board) => board.position),
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
    assert.equal(boards.find((board) => board.slug === 'daxe')?.announce_only, 1);
    for (const board of boards.filter((item) => item.slug !== 'daxe')) {
      assert.equal(board.announce_only, 0, `${board.slug} 不应限制公告角色`);
    }

    assert.deepEqual(migrateDatabase(handle), [], '重复 migrateDatabase 不应再执行文件');

    // 直接重放 0068 的 DDL/种子（模拟人工重复执行），仍应不报错且不重复 seed。
    handle.sqlite.exec(readFileSync(join(FULL_DIR, '0068_forum.sql'), 'utf8'));
    assert.equal(
      (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM forum_boards').get() as { n: number }).n,
      8,
    );
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11118 旧库升级：已有账号/团队/事项保留，只补 0068', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-forum-legacy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const partialDir = join(dir, 'partial');
  mkdirSync(partialDir);
  for (const file of readdirSync(FULL_DIR)) {
    if (file.endsWith('.sql') && file <= '0067_workbuddy_session_models.sql') {
      copyFileSync(join(FULL_DIR, file), join(partialDir, file));
    }
  }
  const dbPath = join(dir, 'legacy.db');
  const before = openDatabase(dbPath);
  const now = '2026-12-06T00:00:00.000Z';
  try {
    migrateDatabase(before, partialDir);
    before.sqlite
      .prepare(
        'INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)',
      )
      .run('team-a', 'A 团队', 'ALP', now, now);
    before.sqlite
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
      )
      .run('user-a', 'user-a@example.invalid', '用户 A', 'hash-placeholder', now, now);
    before.sqlite
      .prepare(
        'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run('team-a', 'user-a', 'owner', now, now);
    before.sqlite
      .prepare(
        `INSERT INTO issues (id, identifier, title, state, creator_type, creator_id, team_id, created_at, updated_at, version)
         VALUES ('issue-a', 'ALP-1', '旧事项', 'todo', 'user', 'user-a', 'team-a', ?, ?, 1)`,
      )
      .run(now, now);
  } finally {
    closeDatabase(before);
  }

  const handle = openDatabase(dbPath);
  try {
    const expectedAfter0067 = readdirSync(FULL_DIR)
      .filter((file) => file.endsWith('.sql') && file > '0067_workbuddy_session_models.sql')
      .sort();
    assert.equal(expectedAfter0067[0], '0068_forum.sql');
    assert.deepEqual(migrateDatabase(handle, FULL_DIR), expectedAfter0067);
    // 0016/0027 会创建 local-user；这里只断言旧业务账号仍在。
    assert.equal(
      (
        handle.sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'user-a'").get() as {
          n: number;
        }
      ).n,
      1,
    );
    assert.equal(
      (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM teams').get() as { n: number }).n,
      1,
    );
    assert.equal(
      (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM issues').get() as { n: number }).n,
      1,
    );
    const issue = handle.sqlite.prepare('SELECT title FROM issues WHERE id = ?').get('issue-a') as {
      title: string;
    };
    assert.equal(issue.title, '旧事项', '旧数据不得被迁移改写');

    // 旧账号可直接作为论坛作者；user 删除时作者外键置空而不是丢主题。
    handle.sqlite
      .prepare(
        `INSERT INTO forum_topics
           (id, ref, board_slug, author_id, author_name, status, review_status, title, excerpt, version)
         VALUES ('topic-a', 't_legacy', 'start', 'user-a', '用户 A', 'draft', 'none', '旧库主题', '', 1)`,
      )
      .run();
    handle.sqlite.prepare('DELETE FROM users WHERE id = ?').run('user-a');
    const topic = handle.sqlite
      .prepare('SELECT author_id, author_name FROM forum_topics WHERE id = ?')
      .get('topic-a') as { author_id: string | null; author_name: string };
    assert.equal(topic.author_id, null);
    assert.equal(topic.author_name, '用户 A');
    assert.deepEqual(handle.sqlite.pragma('foreign_key_check'), []);
    assert.deepEqual(migrateDatabase(handle, FULL_DIR), [], '重复迁移仍为空');
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11118 返修：旧 0068 库升级 0069 时回填审核 actor 昵称', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-forum-actor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const partialDir = join(dir, 'partial');
  mkdirSync(partialDir);
  for (const file of readdirSync(FULL_DIR)) {
    if (file.endsWith('.sql') && file <= '0068_forum.sql') {
      copyFileSync(join(FULL_DIR, file), join(partialDir, file));
    }
  }
  const dbPath = join(dir, 'actor.db');
  const before = openDatabase(dbPath);
  const now = '2026-12-10T00:00:00.000Z';
  try {
    migrateDatabase(before, partialDir);
    before.sqlite
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at)
         VALUES ('mod-a', 'mod-a@example.invalid', '审核甲', 'hash', 1, ?, ?)`,
      )
      .run(now, now);
    before.sqlite
      .prepare(
        `INSERT INTO forum_moderation_events
           (id, actor_id, action, target_type, target_id, reason, created_at)
         VALUES ('event-a', 'mod-a', 'revision.publish', 'revision', 'rev-a', '', ?)`,
      )
      .run(now);
    const columns = (
      before.sqlite.prepare('PRAGMA table_info(forum_moderation_events)').all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    assert.ok(!columns.includes('actor_name'), '0068 旧库还没有 actor_name');
  } finally {
    closeDatabase(before);
  }

  const handle = openDatabase(dbPath);
  try {
    const expectedAfter0068 = readdirSync(FULL_DIR)
      .filter((file) => file.endsWith('.sql') && file > '0068_forum.sql')
      .sort();
    assert.equal(expectedAfter0068[0], '0069_forum_audit_actor.sql');
    assert.deepEqual(migrateDatabase(handle, FULL_DIR), expectedAfter0068);
    const event = handle.sqlite
      .prepare('SELECT actor_id, actor_name FROM forum_moderation_events WHERE id = ?')
      .get('event-a') as { actor_id: string | null; actor_name: string };
    assert.equal(event.actor_id, 'mod-a');
    assert.equal(event.actor_name, '审核甲', '升级时按现有用户回填 actor 昵称');
    handle.sqlite.prepare('DELETE FROM users WHERE id = ?').run('mod-a');
    const afterDelete = handle.sqlite
      .prepare('SELECT actor_id, actor_name FROM forum_moderation_events WHERE id = ?')
      .get('event-a') as { actor_id: string | null; actor_name: string };
    assert.equal(afterDelete.actor_id, null);
    assert.equal(afterDelete.actor_name, '审核甲', '用户删除后快照仍保留');
  } finally {
    closeDatabase(handle);
  }
});
