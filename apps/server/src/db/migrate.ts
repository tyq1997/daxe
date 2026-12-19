import { readdirSync, readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { closeDatabase, openDatabase, type DbHandle } from './client.ts';
import { indexStatements } from './indexes.ts';
import { installFts } from './fts.ts';
import { backupDatabaseSync } from '../scripts/backup.ts';
import { installMemoryTables } from '../modules/agent-memory/sqlite-memory.ts';

const DEFAULT_MIGRATIONS_DIR = resolve(import.meta.dirname, '../../drizzle');
const DOWN_DIR_NAME = 'down';
/** 同进程内已完成迁移的 (dbPath, migrationsDir) 缓存，避免多个模块句柄反复扫目录与跑 DDL。 */
const migratedInProcess = new Set<string>();

function migrationCacheKey(dbPath: string, migrationsDir: string): string {
  return `${resolve(dbPath)}\0${resolve(migrationsDir)}`;
}

/**
 * 需要重建业务表的迁移：必须在事务外暂时关闭外键，否则 DROP 旧表会级联删除子表数据。
 * SQLite 在事务内忽略 PRAGMA foreign_keys，因此先切换开关，再执行原子重建。
 */
const FOREIGN_KEY_REBUILD_MIGRATIONS = new Set([
  '0032_issue_state_open.sql',
  '0064_account_workspace.sql',
  '0090_device_agent_local_sync.sql',
]);

interface AppliedRow {
  name: string;
}

/**
 * 顺序执行 drizzle/*.sql，记录到 schema_migrations；已执行过的文件跳过。
 * 返回本次实际执行的迁移文件名（重复执行为空数组）。
 */
export function migrateDatabase(
  handle: DbHandle,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): string[] {
  const cacheable = Boolean(handle.path && handle.path !== ':memory:');
  const cacheKey = cacheable ? migrationCacheKey(handle.path, migrationsDir) : '';
  const { sqlite } = handle;
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);

  const applied = new Set(
    sqlite
      .prepare('SELECT name FROM schema_migrations')
      .all()
      .map((row) => (row as AppliedRow).name),
  );
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();
  const pending = files.filter((file) => !applied.has(file));
  if (cacheable && pending.length === 0 && migratedInProcess.has(cacheKey)) {
    return [];
  }
  // TAN-11081：桌面端升级前（DAEX_MIGRATION_BACKUP=1）先做一致性快照。
  // 只在实际有待执行迁移、且使用默认迁移目录时触发，测试用的临时目录不受影响。
  if (pending.length > 0 && migrationsDir === DEFAULT_MIGRATIONS_DIR && process.env['DAEX_MIGRATION_BACKUP'] === '1') {
    const snapshot = backupDatabaseSync(handle, resolve(dirname(handle.path), 'backups'));
    console.log(`[db] 迁移前自动备份：${snapshot}`);
  }
  const ran: string[] = [];

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(resolve(migrationsDir, file), 'utf8');
    if (FOREIGN_KEY_REBUILD_MIGRATIONS.has(file)) {
      // 外键开关在事务外改；表重建、校验和迁移登记必须一起提交。
      sqlite.pragma('foreign_keys = OFF');
      try {
        const apply = sqlite.transaction(() => {
          if (sqlite.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(file)) return false;
          sqlite.exec(sql);
          const violations = sqlite.pragma('foreign_key_check') as unknown[];
          if (violations.length > 0) {
            throw new Error(`${file}: 外键校验失败，发现 ${violations.length} 条违规记录`);
          }
          sqlite.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(file);
          return true;
        });
        if (!apply.immediate()) continue;
      } finally {
        sqlite.pragma('legacy_alter_table = OFF');
        sqlite.pragma('foreign_keys = ON');
      }
    } else {
      const apply = sqlite.transaction(() => {
        sqlite.exec(sql);
        sqlite.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(file);
      });
      try {
        apply();
      } catch (error) {
        // 并发迁移窗口：两个进程同时看到未应用时，后者会撞 duplicate column。
        // 视为已应用并记录，避免整个启动失败（DDL 本身是幂等意图）。
        if (/duplicate column name/i.test(String((error as Error).message))) {
          sqlite.prepare('INSERT OR IGNORE INTO schema_migrations (name) VALUES (?)').run(file);
        } else {
          throw error;
        }
      }
    }
    ran.push(file);
  }
  // 索引 DDL（CREATE INDEX IF NOT EXISTS）幂等执行：每次启动都保证生产库有索引。
  for (const statement of indexStatements()) {
    sqlite.exec(statement);
  }

  // FTS5 全文索引（TAN-9835）：幂等安装表/触发器并回填现有数据。
  installFts(sqlite);
  // TAN-11224：内置 SQLite 记忆层（4 张表），与迁移 0098 共用幂等 DDL。
  installMemoryTables(sqlite);
  if (cacheable) migratedInProcess.add(cacheKey);
  return ran;
}

export function runMigrations(): { path: string; applied: string[] } {
  const handle = openDatabase();
  try {
    return { path: handle.path, applied: migrateDatabase(handle) };
  } finally {
    closeDatabase(handle);
  }
}

export interface RollbackResult {
  /** 被回滚的迁移文件名。 */
  name: string;
  /** 回滚后剩余的已应用迁移数量。 */
  remaining: number;
}

/**
 * AND-6：按 `schema_migrations` 最后一条记录回滚一步。
 *
 * 回滚 SQL 放在 `<migrationsDir>/down/<同名>.sql`，与业务迁移同名，便于审计。
 * 回滚与迁移登记删除在同一事务内完成；缺少回滚文件时直接拒绝，绝不静默跳过。
 */
export function rollbackLastMigration(
  handle: DbHandle,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): RollbackResult {
  const { sqlite } = handle;
  const row = sqlite
    .prepare('SELECT name FROM schema_migrations ORDER BY rowid DESC LIMIT 1')
    .get() as AppliedRow | undefined;
  if (!row) throw new Error('没有可回滚的迁移');
  const downPath = resolve(migrationsDir, DOWN_DIR_NAME, row.name);
  if (!existsSync(downPath)) {
    throw new Error(`迁移 ${row.name} 缺少回滚脚本：${downPath}`);
  }
  const sql = readFileSync(downPath, 'utf8');
  const apply = sqlite.transaction(() => {
    sqlite.exec(sql);
    sqlite.prepare('DELETE FROM schema_migrations WHERE name = ?').run(row.name);
  });
  apply();
  if (handle.path && handle.path !== ':memory:') {
    migratedInProcess.delete(migrationCacheKey(handle.path, migrationsDir));
  }
  const remaining = (
    sqlite.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get() as {
      count: number;
    }
  ).count;
  return { name: row.name, remaining };
}

export function rollbackMigration(): RollbackResult {
  const handle = openDatabase();
  try {
    return rollbackLastMigration(handle);
  } finally {
    closeDatabase(handle);
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  if (process.argv.includes('--rollback')) {
    const result = rollbackMigration();
    console.log(
      `[db] 已回滚 ${result.name}；剩余 ${result.remaining} 条迁移`,
    );
  } else {
    const result = runMigrations();
    console.log(
      result.applied.length === 0
        ? `[db] 已是最新：${result.path}`
        : `[db] 已应用 ${result.applied.join(', ')}：${result.path}`,
    );
  }
}
