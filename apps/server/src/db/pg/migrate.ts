/**
 * Postgres 迁移执行器（TAN-9884 / M6-1）。
 *
 * - 读取 `apps/server/drizzle/pg/*.sql`，按文件名排序；
 * - 记录到 `pg_schema_migrations`，重复执行只跑未应用的文件；
 * - 每个文件在事务里执行，失败回滚；
 * - 支持 `--schema=<name>`：验收时在空 schema 里跑，不污染共享库（同时证明空库可迁移）。
 *
 * 用法：
 *   PG_URL=postgres://... node apps/server/src/db/pg/migrate.ts
 *   PG_URL=... node apps/server/src/db/pg/migrate.ts --schema=mig_verify_123
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

const DEFAULT_MIGRATIONS_DIR = join(import.meta.dirname, '../../../drizzle/pg');
const MIGRATIONS_TABLE = 'pg_schema_migrations';

/** 最小 pg Client 形状（测试可注入；不绑定 pg 的具体返回类型）。 */
export interface PgClientLike {
  connect(): Promise<unknown>;
  end(): Promise<unknown>;
  query(sqlText: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

export interface MigrateOptions {
  url?: string;
  dir?: string;
  /** 在指定 schema 内执行（不存在则创建），用于空库验收。 */
  schema?: string;
  /** 测试注入。 */
  client?: PgClientLike;
  log?: (message: string) => void;
}

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

function migrationsDir(dir?: string): string {
  return dir ?? DEFAULT_MIGRATIONS_DIR;
}

export function listMigrationFiles(dir: string = DEFAULT_MIGRATIONS_DIR): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));
}

/** 连接并迁移；schema 为空则在事务外先建 schema 并设置 search_path。 */
export async function migratePostgres(options: MigrateOptions = {}): Promise<MigrateResult> {
  const url = options.url ?? process.env['PG_URL'] ?? process.env['DATABASE_URL'];
  if (!url) {
    throw new Error('缺少 PG_URL（或 DATABASE_URL）：请指向本地 tunnel 的 Postgres');
  }
  const log = options.log ?? (() => undefined);
  const dir = migrationsDir(options.dir);
  const files = listMigrationFiles(dir);
  if (files.length === 0) throw new Error(`没有找到迁移文件：${dir}`);

  const client = options.client ?? new Client({ connectionString: url });
  const owned = options.client === undefined;
  if (owned) await client.connect();

  const applied: string[] = [];
  const skipped: string[] = [];
  try {
    if (options.schema) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(options.schema)) throw new Error('非法 schema 名');
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${options.schema}"`);
      await client.query(`SET search_path TO "${options.schema}"`);
      log(`schema=${options.schema}`);
    }

    await client.query(
      `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
         name TEXT PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    const done = new Set(
      ((await client.query(`SELECT name FROM ${MIGRATIONS_TABLE}`)).rows as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );

    for (const file of files) {
      if (done.has(file)) {
        skipped.push(file);
        continue;
      }
      const sqlText = readFileSync(join(dir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sqlText);
        await client.query(`INSERT INTO ${MIGRATIONS_TABLE} (name) VALUES ($1)`, [file]);
        await client.query('COMMIT');
        applied.push(file);
        log(`applied ${file}`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`迁移失败 ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    if (owned) await client.end();
  }
  return { applied, skipped };
}

/** 直接运行时：打印结果，失败退出码 1；绝不打印连接串（含密码）。 */
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}`) {
  const schemaArg = process.argv.find((arg) => arg.startsWith('--schema='));
  migratePostgres({ ...(schemaArg ? { schema: schemaArg.slice('--schema='.length) } : {}) })
    .then((result) => {
      console.log(
        `PG 迁移完成：applied=${result.applied.length} skipped=${result.skipped.length}` +
          (result.applied.length ? ` (${result.applied.join(', ')})` : ''),
      );
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}