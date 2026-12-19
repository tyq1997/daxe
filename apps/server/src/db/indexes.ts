import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** SQLite 官方限制：单条 SQL 语句长度上限，足够覆盖本文件。 */
const INDEX_SQL_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  'indexes.sql',
);

/** 读取索引 DDL（测试与迁移共用）。 */
export function readIndexSql(): string {
  return readFileSync(INDEX_SQL_PATH, 'utf8');
}

/** 拆分语句（忽略注释与空行），便于逐条执行/断言。 */
export function indexStatements(): string[] {
  return readIndexSql()
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);
}