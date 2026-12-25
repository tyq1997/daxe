import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { saveStudioDataAccessState, createDefaultStudioDataAccessConfig } from './data-access.ts';
import {
  assertStudioDatabaseUnlocked,
  consumeStudioDatabaseConfirm,
  createStudioDatabaseBackup,
  deleteStudioDatabaseBackup,
  deleteStudioDatabaseRow,
  executeStudioDatabaseQuery,
  getStudioDatabaseBackupFile,
  getStudioDatabaseState,
  initStudioTestDatabase,
  insertStudioDatabaseRow,
  listStudioDatabaseBackups,
  listStudioDatabaseRows,
  listStudioDatabaseTables,
  lockStudioDatabase,
  prepareStudioDatabaseConfirm,
  resolveStudioDatabaseRuntimeEnv,
  saveStudioDatabaseConfig,
  setStudioDatabaseAccessPassword,
  testStudioDatabaseConnection,
  unlockStudioDatabase,
  updateStudioDatabaseRow,
} from './database.ts';

function makeWorkspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-studio-db-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return dir;
}

test('initStudioTestDatabase creates test DB, writes .gitignore, seeds rows, syncs new columns, and resets cleanly', (t) => {
  const ws = makeWorkspace(t);
  const cfg = createDefaultStudioDataAccessConfig();
  saveStudioDataAccessState(ws, cfg);

  const first = initStudioTestDatabase(ws, { reset: false, seed: true });
  assert.equal(first.ok, true);
  assert.equal(first.tablesCreated, cfg.tables.length);
  assert.ok(first.rowsSeeded > 0);
  assert.ok(existsSync(first.filePath));

  const gitignore = readFileSync(join(ws, '.gitignore'), 'utf8');
  assert.match(gitignore, /\.daxe\/\*\.local\.json/);
  assert.match(gitignore, /\.daxe\/\*\.db/);

  // Add a new column in data-access config and re-sync without losing data
  const updatedCfg = {
    ...cfg,
    tables: cfg.tables.map((tbl) =>
      tbl.name === 'users'
        ? {
            ...tbl,
            fields: [
              ...tbl.fields,
              { id: 'fld_u_phone', name: 'phone', label: '手机号', type: 'text' as const, required: false, unique: false },
            ],
          }
        : tbl,
    ),
  };
  saveStudioDataAccessState(ws, updatedCfg);
  const synced = initStudioTestDatabase(ws, { reset: false, seed: true });
  assert.equal(synced.tablesCreated, 0);
  assert.equal(synced.columnsAdded, 1);
  assert.equal(synced.rowsSeeded, 0);

  const usersTable = synced.tables.find((tbl) => tbl.name === 'users');
  assert.ok(usersTable?.columns.some((c) => c.name === 'phone'));

  // Reset rebuilds fresh DB with seeded rows
  const reset = initStudioTestDatabase(ws, { reset: true, seed: true });
  assert.equal(reset.tablesCreated, updatedCfg.tables.length);
  assert.ok(reset.rowsSeeded > 0);
});

test('full CRUD, search, pagination, and SQL execution on test DB and SQLite production DB', async (t) => {
  const ws = makeWorkspace(t);
  saveStudioDataAccessState(ws, createDefaultStudioDataAccessConfig());
  initStudioTestDatabase(ws, { reset: false, seed: true });

  // Create
  const inserted = await insertStudioDatabaseRow(ws, 'users', {
    target: 'test',
    values: {
      name: '测试用户 Alice',
      email: 'alice@example.com',
      role: 'admin',
      is_active: true,
    },
  });
  assert.equal(inserted.ok, true);
  const createdId = inserted.row['id'];
  assert.ok(typeof createdId === 'string' && createdId.length > 0);

  // Read + search
  const page = await listStudioDatabaseRows(ws, 'users', {
    target: 'test',
    page: 1,
    pageSize: 10,
    search: 'alice@example.com',
    orderDir: 'asc',
  });
  assert.equal(page.total, 1);
  assert.equal(page.rows[0]?.['name'], '测试用户 Alice');

  // Update
  const updated = await updateStudioDatabaseRow(ws, 'users', {
    target: 'test',
    match: { id: createdId },
    values: { name: '测试用户 Alice 更新' },
  });
  assert.equal(updated.changes, 1);

  const afterUpdate = await executeStudioDatabaseQuery(ws, {
    target: 'test',
    sql: `SELECT name FROM users WHERE id = '${String(createdId)}'`,
  });
  assert.equal(afterUpdate.rowCount, 1);
  assert.equal(afterUpdate.rows[0]?.['name'], '测试用户 Alice 更新');

  // Delete
  const deleted = await deleteStudioDatabaseRow(ws, 'users', {
    target: 'test',
    match: { id: createdId },
  });
  assert.equal(deleted.changes, 1);

  // Reject SQL injection / invalid identifier
  await assert.rejects(
    () =>
      insertStudioDatabaseRow(ws, 'users', {
        target: 'test',
        values: { 'bad_col; DROP TABLE users': 'x' },
      }),
    /字段不存在/,
  );

  // Production SQLite DB + readOnly guard
  const prodFile = join(ws, 'prod-fixture.db');
  const prodDb = new Database(prodFile);
  prodDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT)');
  prodDb.prepare('INSERT INTO items (id, title) VALUES (?, ?)').run('p1', '生产初始项');
  prodDb.close();

  const savedProd = saveStudioDatabaseConfig(ws, {
    activeTarget: 'production',
    production: {
      engine: 'sqlite',
      label: '本地模拟生产库',
      sqlitePath: prodFile,
      readOnly: true,
    },
  });
  assert.equal(savedProd.production.configured, true);
  assert.equal(savedProd.production.readOnly, true);

  const conn = await testStudioDatabaseConnection(ws);
  assert.equal(conn.ok, true);
  assert.equal(conn.tableCount, 1);

  const tables = await listStudioDatabaseTables(ws, 'production');
  assert.equal(tables.readOnly, true);
  assert.equal(tables.tables[0]?.name, 'items');

  // Writes blocked in readOnly mode
  await assert.rejects(
    () => insertStudioDatabaseRow(ws, 'items', { target: 'production', values: { id: 'p2', title: '禁止' } }),
    /只读保护模式/,
  );
  await assert.rejects(
    () => executeStudioDatabaseQuery(ws, { target: 'production', sql: "DELETE FROM items WHERE id = 'p1'" }),
    /只读保护模式/,
  );

  // Disable readOnly -> writes require confirmWrite for SQL, CRUD works directly
  saveStudioDatabaseConfig(ws, {
    production: { engine: 'sqlite', readOnly: false },
  });
  await assert.rejects(
    () => executeStudioDatabaseQuery(ws, { target: 'production', sql: "DELETE FROM items WHERE id = 'p1'" }),
    /确认/,
  );
  const prodInsert = await insertStudioDatabaseRow(ws, 'items', {
    target: 'production',
    values: { id: 'p2', title: '允许写入' },
  });
  assert.equal(prodInsert.ok, true);
});

test('production PostgreSQL credentials are strictly redacted in responses', (t) => {
  const ws = makeWorkspace(t);
  const state = saveStudioDatabaseConfig(ws, {
    activeTarget: 'production',
    production: {
      engine: 'postgres',
      connectionUrl: 'postgresql://admin:SuperSecretPass99@db.prod.internal:5432/appdb',
      host: 'db.prod.internal',
      port: 5432,
      database: 'appdb',
      username: 'admin',
      password: 'AnotherSecretPassword!',
    },
  });

  const serialized = JSON.stringify(state);
  assert.doesNotMatch(serialized, /SuperSecretPass99/);
  assert.doesNotMatch(serialized, /AnotherSecretPassword!/);
  assert.equal(state.production.hasPassword, true);
  assert.equal(state.production.hasConnectionUrl, true);
  assert.match(state.production.maskedConnectionUrl, /\*\*\*/);

  // Re-reading preserves flags without leaking secrets
  const reloaded = getStudioDatabaseState(ws);
  assert.doesNotMatch(JSON.stringify(reloaded), /SuperSecretPass99|AnotherSecretPassword!/);
  assert.equal(reloaded.production.hasPassword, true);

  // Updating unrelated field preserves stored password
  const afterLabel = saveStudioDatabaseConfig(ws, {
    production: { engine: 'postgres', label: '新名称' },
  });
  assert.equal(afterLabel.production.label, '新名称');
  assert.equal(afterLabel.production.hasPassword, true);
  assert.equal(afterLabel.production.hasConnectionUrl, true);
});

test('access password locks preview/operations, hashes password securely, and revokes on lock', (t) => {
  const ws = makeWorkspace(t);
  saveStudioDatabaseConfig(ws, {
    activeTarget: 'production',
    production: {
      engine: 'ssh_sqlite',
      label: '敏感生产库',
      sshHost: '43.142.98.233',
      sshUsername: 'root',
      sshPrivateKeyPath: 'D:/keys/id_rsa',
      sqlitePath: '/opt/daxe/data/daex.db',
    },
  });

  // Initially unlocked (no password configured)
  const initial = getStudioDatabaseState(ws);
  assert.equal(initial.accessGuard.enabled, false);
  assert.equal(initial.accessGuard.unlocked, true);
  assert.equal(initial.production.sshHost, '43.142.98.233');

  // Set access password
  const setRes = setStudioDatabaseAccessPassword(ws, {
    action: 'set',
    newPassword: 'MyDbPassword#2026',
  });
  assert.equal(setRes.state.accessGuard.enabled, true);
  assert.equal(setRes.state.accessGuard.unlocked, true);
  assert.ok(setRes.unlockToken);
  assert.doesNotMatch(JSON.stringify(setRes), /MyDbPassword#2026|passwordHash|salt/);

  // Stored file must not contain plaintext password
  const rawDisk = readFileSync(join(ws, '.daxe', 'studio-database.local.json'), 'utf8');
  assert.doesNotMatch(rawDisk, /MyDbPassword#2026/);
  assert.match(rawDisk, /passwordHash/);

  // Without unlock token: redacted + 401
  const lockedState = getStudioDatabaseState(ws);
  assert.equal(lockedState.accessGuard.enabled, true);
  assert.equal(lockedState.accessGuard.unlocked, false);
  assert.equal(lockedState.production.sshHost, '');
  assert.equal(lockedState.production.sqlitePath, '');
  assert.throws(() => assertStudioDatabaseUnlocked(ws), /访问密码/);

  // Wrong password rejected
  assert.throws(() => unlockStudioDatabase(ws, 'WrongPass'), /密码错误/);

  // Valid password unlocks
  const unlocked = unlockStudioDatabase(ws, 'MyDbPassword#2026');
  assert.equal(unlocked.unlocked, true);
  assert.doesNotThrow(() => assertStudioDatabaseUnlocked(ws, { unlockToken: unlocked.unlockToken }));
  assert.equal(getStudioDatabaseState(ws, unlocked.unlockToken).production.sshHost, '43.142.98.233');

  // Lock revokes token
  lockStudioDatabase(ws, unlocked.unlockToken);
  assert.throws(() => assertStudioDatabaseUnlocked(ws, { unlockToken: unlocked.unlockToken }), /访问密码/);

  // Remove password requires current password
  assert.throws(() => setStudioDatabaseAccessPassword(ws, { action: 'remove', currentPassword: 'bad' }), /不正确/);
  const removed = setStudioDatabaseAccessPassword(ws, {
    action: 'remove',
    currentPassword: 'MyDbPassword#2026',
  });
  assert.equal(removed.state.accessGuard.enabled, false);
  assert.equal(removed.state.accessGuard.unlocked, true);
});

test('two-step verification is required, single-use, and scoped to target/action/table for all CRUD ops', (t) => {
  const ws = makeWorkspace(t);

  for (const action of ['read', 'create', 'update', 'delete', 'query'] as const) {
    // Missing proof -> rejected
    assert.throws(
      () => consumeStudioDatabaseConfirm(ws, { target: 'production', action, table: 'users' }),
      /二次验证/,
    );

    // Wrong code -> rejected and consumed
    const bad = prepareStudioDatabaseConfirm(ws, {
      target: 'production',
      action,
      table: action === 'query' ? undefined : 'users',
      summary: `test ${action}`,
    });
    assert.match(bad.code, /^\d{4}$/);
    assert.throws(
      () =>
        consumeStudioDatabaseConfirm(
          ws,
          { target: 'production', action, table: action === 'query' ? undefined : 'users' },
          { confirmId: bad.confirmId, confirmCode: bad.code === '0000' ? '1111' : '0000' },
        ),
      /二次验证/,
    );
    // Replaying consumed challenge with real code must fail
    assert.throws(
      () =>
        consumeStudioDatabaseConfirm(
          ws,
          { target: 'production', action, table: action === 'query' ? undefined : 'users' },
          { confirmId: bad.confirmId, confirmCode: bad.code },
        ),
      /失效|已使用/,
    );

    // Valid single-use proof succeeds once
    const good = prepareStudioDatabaseConfirm(ws, {
      target: 'production',
      action,
      table: action === 'query' ? undefined : 'users',
      summary: `valid ${action}`,
    });
    assert.doesNotThrow(() =>
      consumeStudioDatabaseConfirm(
        ws,
        { target: 'production', action, table: action === 'query' ? undefined : 'users' },
        { confirmId: good.confirmId, confirmCode: good.code },
      ),
    );
    // Replay fails
    assert.throws(
      () =>
        consumeStudioDatabaseConfirm(
          ws,
          { target: 'production', action, table: action === 'query' ? undefined : 'users' },
          { confirmId: good.confirmId, confirmCode: good.code },
        ),
      /失效|已使用/,
    );
  }
});

test('database backup snapshots test and readOnly production SQLite DBs, lists, downloads, rejects traversal, and deletes cleanly', async (t) => {
  const ws = makeWorkspace(t);
  const cfg = createDefaultStudioDataAccessConfig();
  saveStudioDataAccessState(ws, cfg);
  initStudioTestDatabase(ws, { reset: false, seed: true });
  await insertStudioDatabaseRow(ws, 'users', {
    target: 'test',
    values: { id: 'u_bkp_1', name: '备份测试用户', email: 'backup@example.com', role: 'admin', is_active: true },
  });

  // 1. Test DB backup
  const testBackup = await createStudioDatabaseBackup(ws, { target: 'test', note: '单元测试快照' });
  assert.equal(testBackup.ok, true);
  assert.equal(testBackup.backup.target, 'test');
  assert.equal(testBackup.backup.engine, 'sqlite');
  assert.equal(testBackup.backup.tableCount, cfg.tables.length);
  assert.ok(testBackup.backup.sizeBytes > 0);
  assert.ok(existsSync(testBackup.backup.filePath));

  const gitignore = readFileSync(join(ws, '.gitignore'), 'utf8');
  assert.match(gitignore, /\.daxe\/backups\//);

  // Verify snapshot content is readable and intact
  const snapDb = new Database(testBackup.backup.filePath, { readonly: true });
  const row = snapDb.prepare('SELECT email FROM users WHERE id = ?').get('u_bkp_1') as { email: string } | undefined;
  snapDb.close();
  assert.equal(row?.email, 'backup@example.com');

  // 2. Production readOnly SQLite DB backup still works
  const prodFile = join(ws, 'prod-bkp-fixture.db');
  const prodDb = new Database(prodFile);
  prodDb.exec('CREATE TABLE orders (id TEXT PRIMARY KEY, total INTEGER)');
  prodDb.prepare('INSERT INTO orders (id, total) VALUES (?, ?)').run('ord_1', 99);
  prodDb.close();
  saveStudioDatabaseConfig(ws, {
    activeTarget: 'production',
    production: { engine: 'sqlite', label: '只读生产库', sqlitePath: prodFile, readOnly: true },
  });
  const prodBackup = await createStudioDatabaseBackup(ws, { target: 'production' });
  assert.equal(prodBackup.backup.target, 'production');
  assert.equal(prodBackup.backup.tableCount, 1);

  // 3. List & filter
  assert.equal(listStudioDatabaseBackups(ws).backups.length, 2);
  assert.equal(listStudioDatabaseBackups(ws, 'test').backups.length, 1);
  assert.equal(listStudioDatabaseBackups(ws, 'production').backups.length, 1);

  // 4. Download file resolution & traversal rejection
  const resolved = getStudioDatabaseBackupFile(ws, testBackup.backup.id);
  assert.equal(resolved.filePath, testBackup.backup.filePath);
  assert.throws(() => getStudioDatabaseBackupFile(ws, '../studio-database.local.json'), /非法/);
  assert.throws(() => deleteStudioDatabaseBackup(ws, '../studio-database.local.json'), /非法/);

  // 5. Delete backup removes file and manifest entry
  const deleted = deleteStudioDatabaseBackup(ws, testBackup.backup.id);
  assert.equal(deleted.ok, true);
  assert.equal(existsSync(testBackup.backup.filePath), false);
  assert.equal(listStudioDatabaseBackups(ws).backups.length, 1);
  assert.equal(listStudioDatabaseBackups(ws, 'test').backups.length, 0);

  // 6. Locked access guard blocks backup access
  setStudioDatabaseAccessPassword(ws, { action: 'set', newPassword: 'BackupLock#123' });
  assert.throws(() => assertStudioDatabaseUnlocked(ws), /访问密码/);
});

test('lastConnectedTarget and lastConnectedAt persist across reloads and password removal', (t) => {
  const ws = makeWorkspace(t);
  const initial = getStudioDatabaseState(ws);
  assert.equal(initial.lastConnectedTarget, null);
  assert.equal(initial.lastConnectedAt, null);

  const saved = saveStudioDatabaseConfig(ws, {
    activeTarget: 'production',
    lastConnectedTarget: 'production',
  });
  assert.equal(saved.lastConnectedTarget, 'production');
  assert.ok(typeof saved.lastConnectedAt === 'string' && saved.lastConnectedAt.length > 0);

  // Password set + remove preserves lastConnectedTarget
  setStudioDatabaseAccessPassword(ws, { action: 'set', newPassword: 'KeepLast#123' });
  const afterRemove = setStudioDatabaseAccessPassword(ws, {
    action: 'remove',
    currentPassword: 'KeepLast#123',
  });
  assert.equal(afterRemove.state.lastConnectedTarget, 'production');
  assert.equal(afterRemove.state.lastConnectedAt, saved.lastConnectedAt);

  // Clearing works cleanly
  const cleared = saveStudioDatabaseConfig(ws, { lastConnectedTarget: null });
  assert.equal(cleared.lastConnectedTarget, null);
  assert.equal(cleared.lastConnectedAt, null);
});

test('resolveStudioDatabaseRuntimeEnv links production database/apiUrl/deploy fallback to preview env and redacts when locked', (t) => {
  const ws = makeWorkspace(t);

  // Default test target -> no API_TARGET
  const testEnv = resolveStudioDatabaseRuntimeEnv(ws);
  assert.equal(testEnv.target, 'test');
  assert.equal(testEnv.effectiveMode, 'local_test');
  assert.equal(testEnv.apiTarget, null);
  assert.equal(testEnv.env['DAXE_STUDIO_DB_TARGET'], 'test');
  assert.equal(testEnv.env['API_TARGET'], undefined);

  // Write deploy fallback publicUrl
  mkdirSync(join(ws, '.daxe'), { recursive: true });
  writeFileSync(
    join(ws, '.daxe', 'studio-deploy.local.json'),
    JSON.stringify({
      version: 1,
      deploy: {
        mode: 'ssh',
        ssh: { publicUrl: 'https://admin.daxe.online/' },
      },
    }),
    'utf8',
  );

  // Production ssh_sqlite without explicit apiUrl falls back to deploy publicUrl
  saveStudioDatabaseConfig(ws, {
    activeTarget: 'production',
    production: {
      engine: 'ssh_sqlite',
      label: '线上生产库',
      sshHost: '43.142.98.233',
      sshUsername: 'root',
      sqlitePath: '/opt/daxe/data/daex.db',
    },
  });
  const fallbackEnv = resolveStudioDatabaseRuntimeEnv(ws);
  assert.equal(fallbackEnv.target, 'production');
  assert.equal(fallbackEnv.effectiveMode, 'production_api');
  assert.equal(fallbackEnv.apiTarget, 'https://admin.daxe.online');
  assert.equal(fallbackEnv.env['API_TARGET'], 'https://admin.daxe.online');
  assert.equal(fallbackEnv.env['DAXE_STUDIO_API_TARGET'], 'https://admin.daxe.online');
  assert.equal(fallbackEnv.env['DAXE_STUDIO_DB_TARGET'], 'production');

  // Explicit apiUrl overrides deploy publicUrl
  saveStudioDatabaseConfig(ws, {
    activeTarget: 'production',
    production: {
      engine: 'ssh_sqlite',
      label: '线上生产库',
      sshHost: '43.142.98.233',
      sshUsername: 'root',
      sqlitePath: '/opt/daxe/data/daex.db',
      apiUrl: 'https://staging.daxe.online/',
    },
  });
  const explicitEnv = resolveStudioDatabaseRuntimeEnv(ws);
  assert.equal(explicitEnv.apiTarget, 'https://staging.daxe.online');
  assert.equal(explicitEnv.env['API_TARGET'], 'https://staging.daxe.online');

  // Locked access guard redacts apiUrl & previewDataSource.apiTarget
  const pwRes = setStudioDatabaseAccessPassword(ws, { action: 'set', newPassword: 'PreviewLock#123' });
  const lockedState = getStudioDatabaseState(ws);
  assert.equal(lockedState.production.apiUrl, '');
  assert.equal(lockedState.previewDataSource?.apiTarget, null);
  const unlockedState = getStudioDatabaseState(ws, pwRes.unlockToken);
  assert.equal(unlockedState.production.apiUrl, 'https://staging.daxe.online/');
  assert.equal(unlockedState.previewDataSource?.apiTarget, 'https://staging.daxe.online');

  // Switching back to test clears API_TARGET
  saveStudioDatabaseConfig(ws, { activeTarget: 'test' });
  const backToTest = resolveStudioDatabaseRuntimeEnv(ws);
  assert.equal(backToTest.target, 'test');
  assert.equal(backToTest.effectiveMode, 'local_test');
  assert.equal(backToTest.apiTarget, null);
  assert.equal(backToTest.env['API_TARGET'], undefined);
  assert.equal(backToTest.env['DAXE_STUDIO_DB_TARGET'], 'test');
});
