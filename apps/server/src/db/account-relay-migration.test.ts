import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase } from './client.ts';
import { migrateDatabase } from './migrate.ts';

const MIGRATION_NAME = '0101_account_relay.sql';
const MIGRATION_PATH = resolve(import.meta.dirname, '../../drizzle', MIGRATION_NAME);

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-account-relay-db-'));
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

function columns(handle: ReturnType<typeof openDatabase>, table: string): string[] {
  return (
    handle.sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function indexNames(handle: ReturnType<typeof openDatabase>, table: string): string[] {
  return (
    handle.sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%'",
      )
      .all(table) as Array<{ name: string }>
  ).map((row) => row.name);
}

test('TAN-11213 迁移：空库建表/索引、SQLite WAL、重复执行幂等且保留数据', (t) => {
  const handle = openDatabase(tempDb(t));
  try {
    const applied = migrateDatabase(handle);
    assert.ok(applied.includes(MIGRATION_NAME), '本次迁移应执行 0101_account_relay.sql');
    assert.equal(
      String(handle.sqlite.pragma('journal_mode', { simple: true })).toLowerCase(),
      'wal',
    );

    const tables = tableNames(handle);
    assert.ok(tables.includes('agent_account_profiles'));
    assert.ok(tables.includes('relay_policies'));

    const profileColumns = columns(handle, 'agent_account_profiles');
    for (const expected of [
      'id',
      'team_id',
      'agent_id',
      'provider',
      'label',
      'profile_dir',
      'session_share_mode',
      'billing_type',
      'priority',
      'enabled',
      'state',
      'cooldown_until',
      'last_fault_code',
      'last_error_summary',
      'created_at',
      'updated_at',
    ]) {
      assert.ok(profileColumns.includes(expected), `agent_account_profiles 缺少列 ${expected}`);
    }
    // 凭据永远不进库：表结构里不得出现 token / api key 类列。
    for (const forbidden of [
      'token',
      'access_token',
      'refresh_token',
      'api_key',
      'secret',
      'credential',
    ]) {
      assert.equal(
        profileColumns.includes(forbidden),
        false,
        `agent_account_profiles 不应有凭据列 ${forbidden}`,
      );
    }

    const policyColumns = columns(handle, 'relay_policies');
    for (const expected of [
      'id',
      'team_id',
      'project_id',
      'ordering_strategy',
      'candidates_json',
      'max_concurrent_per_vendor',
      'allowed_error_codes_json',
      'max_relays_per_task',
      'enabled',
      'created_at',
      'updated_at',
    ]) {
      assert.ok(policyColumns.includes(expected), `relay_policies 缺少列 ${expected}`);
    }

    const profileIndexes = indexNames(handle, 'agent_account_profiles');
    for (const expected of [
      'idx_agent_account_profiles_team',
      'idx_agent_account_profiles_agent',
      'idx_agent_account_profiles_provider',
      'idx_agent_account_profiles_profile_dir',
    ]) {
      assert.ok(profileIndexes.includes(expected), `缺少索引 ${expected}`);
    }
    const policyIndexes = indexNames(handle, 'relay_policies');
    for (const expected of ['idx_relay_policies_team', 'idx_relay_policies_project']) {
      assert.ok(policyIndexes.includes(expected), `缺少索引 ${expected}`);
    }

    // 写入一条 Profile 与一条策略（验证默认值），然后模拟人工重复执行整份 SQL。
    handle.sqlite
      .prepare(
        `INSERT INTO agent_account_profiles (id, team_id, agent_id, provider, label, profile_dir)
         VALUES ('profile-1', 'team-1', 'agent-1', 'codex', 'Codex 主号', 'codex/primary')`,
      )
      .run();
    const inserted = handle.sqlite
      .prepare(
        'SELECT session_share_mode, billing_type, priority, enabled, state FROM agent_account_profiles WHERE id = ?',
      )
      .get('profile-1') as {
      session_share_mode: string;
      billing_type: string;
      priority: number;
      enabled: number;
      state: string;
    };
    assert.deepEqual(inserted, {
      session_share_mode: 'isolated',
      billing_type: 'subscription',
      priority: 100,
      enabled: 1,
      state: 'healthy',
    });
    handle.sqlite
      .prepare(`INSERT INTO relay_policies (id, team_id) VALUES ('policy-1', 'team-1')`)
      .run();
    const policyDefaults = handle.sqlite
      .prepare(
        'SELECT ordering_strategy, candidates_json, max_concurrent_per_vendor, allowed_error_codes_json, max_relays_per_task, enabled FROM relay_policies WHERE id = ?',
      )
      .get('policy-1') as {
      ordering_strategy: string;
      candidates_json: string;
      max_concurrent_per_vendor: number;
      allowed_error_codes_json: string;
      max_relays_per_task: number;
      enabled: number;
    };
    assert.equal(policyDefaults.ordering_strategy, 'cross-tool-first');
    assert.equal(policyDefaults.candidates_json, '[]');
    assert.equal(policyDefaults.max_concurrent_per_vendor, 1);
    assert.deepEqual(JSON.parse(policyDefaults.allowed_error_codes_json), [
      'quota-exhausted',
      'rate-limited',
    ]);
    assert.equal(policyDefaults.max_relays_per_task, 3);
    assert.equal(policyDefaults.enabled, 1);

    // 再次运行迁移器：无待执行文件。
    assert.deepEqual(migrateDatabase(handle), []);
    // 直接重放迁移 SQL 也必须幂等（CREATE TABLE/INDEX IF NOT EXISTS），数据保留。
    handle.sqlite.exec(readFileSync(MIGRATION_PATH, 'utf8'));
    handle.sqlite.exec(readFileSync(MIGRATION_PATH, 'utf8'));
    const counts = handle.sqlite
      .prepare(
        `SELECT (SELECT COUNT(*) FROM agent_account_profiles) AS profiles,
                (SELECT COUNT(*) FROM relay_policies) AS policies`,
      )
      .get() as { profiles: number; policies: number };
    assert.deepEqual(counts, { profiles: 1, policies: 1 });
    assert.deepEqual(handle.sqlite.pragma('foreign_key_check'), []);

    // 唯一索引：同一 profile_dir 第二次写入必须失败（目录隔离的 DB 兜底）。
    assert.throws(() =>
      handle.sqlite
        .prepare(
          `INSERT INTO agent_account_profiles (id, team_id, agent_id, provider, label, profile_dir)
           VALUES ('profile-2', 'team-1', 'agent-1', 'codex', 'dup', 'codex/primary')`,
        )
        .run(),
    );
  } finally {
    closeDatabase(handle);
  }
});
