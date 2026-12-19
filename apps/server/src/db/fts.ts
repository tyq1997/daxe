import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FTS_SQL_PATH = join(dirname(fileURLToPath(import.meta.url)), 'fts.sql');

/** 读取 FTS5 DDL/触发器脚本。 */
export function readFtsSql(): string {
  return readFileSync(FTS_SQL_PATH, 'utf8');
}

const REQUIRED_FTS_TRIGGERS = [
  'issues_fts_insert',
  'issues_fts_update',
  'issues_fts_delete',
  'comments_fts_insert',
  'comments_fts_update',
  'comments_fts_delete',
] as const;

/**
 * 幂等安装 FTS 表、触发器并回填现有数据。
 * 已有正确结构的 FTS 表与触发器时跳过全量 rebuild，避免启动阶段反复重建索引拖慢冷启动。
 */
export function installFts(sqlite: {
  exec(sql: string): unknown;
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}): void {
  // 旧版本（contentless）表结构与当前 external-content 不兼容：检测到就重建。
  const existing = sqlite
    .prepare("select name, sql from sqlite_master where type='table' and name in ('issue_fts','comment_fts')")
    .all() as Array<{ name: string; sql: string | null }>;

  let rebuilt = false;
  for (const table of existing) {
    if (!table.sql?.includes("content='issues'") && !table.sql?.includes("content='comments'")) {
      rebuilt = true;
      sqlite.exec(`DROP TABLE IF EXISTS ${table.name}`);
      // 触发器随表重建（旧触发器引用已删除的表会报错）
      sqlite.exec('DROP TRIGGER IF EXISTS issues_fts_insert');
      sqlite.exec('DROP TRIGGER IF EXISTS issues_fts_update');
      sqlite.exec('DROP TRIGGER IF EXISTS issues_fts_delete');
      sqlite.exec('DROP TRIGGER IF EXISTS comments_fts_insert');
      sqlite.exec('DROP TRIGGER IF EXISTS comments_fts_update');
      sqlite.exec('DROP TRIGGER IF EXISTS comments_fts_delete');
    }
  }

  if (!rebuilt && existing.length === 2) {
    const triggers = sqlite
      .prepare("select name from sqlite_master where type='trigger' and name in ('issues_fts_insert','issues_fts_update','issues_fts_delete','comments_fts_insert','comments_fts_update','comments_fts_delete')")
      .all() as Array<{ name: string }>;
    if (triggers.length === REQUIRED_FTS_TRIGGERS.length) {
      return;
    }
  }

  sqlite.exec(readFtsSql());
}