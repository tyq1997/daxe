import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import * as schema from './schema.ts';

export type Db = BetterSQLite3Database<typeof schema>;

export interface DbHandle {
  readonly path: string;
  readonly sqlite: Database.Database;
  readonly db: Db;
}

/**
 * 数据库路径：
 * - 生产（NODE_ENV=production）：~/.daex/daex.db
 * - 开发/测试：仓库根 .data/daex.db
 * - 显式覆盖：DAEX_DB_PATH
 */
export function resolveDbPath(env: NodeJS.ProcessEnv = process.env): string {
  // DAEX_DB_PATH 优先；其次兼容 README 里的 DB_PATH（两者都指向同一个库文件）。
  const explicit = env['DAEX_DB_PATH']?.trim() || env['DB_PATH']?.trim();
  if (explicit) return resolve(explicit);
  if (env['NODE_ENV'] === 'production') return resolve(homedir(), '.daex', 'daex.db');
  return resolve(import.meta.dirname, '../../../..', '.data', 'daex.db');
}

export function openDatabase(path: string = resolveDbPath()): DbHandle {
  mkdirSync(dirname(path), { recursive: true });
  const sqlite = new Database(path);
  sqlite.pragma('busy_timeout = 5000');
  // TAN-11229：auto_vacuum 必须在建表 / 首次切 WAL 前写入文件头，否则对空库也不生效。
  // 已有库（auto_vacuum=0）由闲时维护任务一次性 VACUUM 转换，避免在冷启动同步链路里重建大库。
  // 新库直接使用 INCREMENTAL：删除历史数据后按需由 PRAGMA incremental_vacuum(200) 温和回收。
  sqlite.pragma('auto_vacuum = INCREMENTAL');
  // WAL 与 FK 是 schema 正确性的前提，每个连接都要开；busy_timeout 避免 migrate 与读并发时立刻失败。
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('synchronous = NORMAL');
  // TAN-11223：临时表放内存，并给页缓存留 16MB，减少后台同步期间临时 I/O 与页换出。
  sqlite.pragma('temp_store = MEMORY');
  sqlite.pragma('cache_size = -16000');
  const db = drizzle(sqlite, { schema });
  return { path, sqlite, db };
}

export function closeDatabase(handle: DbHandle): void {
  handle.sqlite.close();
}
