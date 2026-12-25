/**
 * Postgres 多租户检查（TAN-9884 / ADR-0006 §3）：
 * 除全局表（workspaces / users）与租户根（teams）外，每张业务表必须：
 * 1. 有 `team_id` 且 NOT NULL；
 * 2. `team_id` 外键指向 `teams(id)`；
 * 3. 有以 `team_id` 为首列的索引（租户过滤/约束走索引）。
 *
 * 用法：
 *   PG_URL=... node apps/server/src/db/pg/tenant-check.ts [--schema=<name>]
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import type { PgClientLike } from './migrate.ts';

/**
 * 全局/边界表：不要求 team_id。
 * TAN-11011/TAN-11012：label_groups 与 issue_templates 含工作区共享行（team_id NULL），
 * 隔离边界由 workspace_id + 服务端授权上下文保证，不能套用 team_id NOT NULL 规则。
 * TAN-11118：论坛是全局社区数据，与团队事项/会话/记忆分别授权；
 * forum_* 表不带 team_id，不能误判为租户表（否则 db:check:pg 必然误报）。
 */
export const TENANT_EXEMPT_TABLES = new Set([
  'workspaces',
  'users',
  'teams',
  'pg_schema_migrations',
  'label_groups',
  'issue_templates',
  'forum_boards',
  'forum_topics',
  'forum_topic_revisions',
  'forum_replies',
  'forum_reactions',
  'forum_reports',
  'forum_media_refs',
  'forum_moderation_events',
  'forum_role_assignments',
  // TAN-11271：模板市场包含用户私有/公开模板与官方内置禁用覆盖（team_id 可空），
  // 访问控制由模板服务按 owner/visibility/team 规则逐行校验，不属于团队租户专属表。
  'studio_templates',
  'studio_template_versions',
  'studio_template_registries',
  'studio_design_presets',
]);

const SCHEMA_PATH = join(import.meta.dirname, 'schema.ts');

/** 从 drizzle schema 源码里抽取表名（静态检查，不需要数据库）。 */
export function tenantTablesFromSchema(source = readFileSync(SCHEMA_PATH, 'utf8')): string[] {
  const names = [...source.matchAll(/pgTable\(\s*'([a-z_]+)'/g)].map((match) => match[1] ?? '');
  return names.filter((name) => name && !TENANT_EXEMPT_TABLES.has(name));
}

export interface TenantTableCheck {
  table: string;
  hasTeamId: boolean;
  notNull: boolean;
  hasFk: boolean;
  hasIndex: boolean;
}

export function tenantViolations(check: TenantTableCheck): string[] {
  const problems: string[] = [];
  if (!check.hasTeamId) problems.push(`${check.table}: 缺少 team_id`);
  else if (!check.notNull) problems.push(`${check.table}: team_id 允许 NULL`);
  if (!check.hasFk) problems.push(`${check.table}: team_id 没有指向 teams(id) 的外键`);
  if (!check.hasIndex) problems.push(`${check.table}: team_id 没有索引（首列）`);
  return problems;
}

export interface TenantCheckOptions {
  url?: string;
  schema?: string;
  client?: PgClientLike;
}

/** 连库检查指定 schema（默认 public）内的租户表。 */
export async function checkTenantSchema(options: TenantCheckOptions = {}): Promise<TenantTableCheck[]> {
  const url = options.url ?? process.env['PG_URL'] ?? process.env['DATABASE_URL'];
  if (!url) throw new Error('缺少 PG_URL（或 DATABASE_URL）');
  const schema = options.schema ?? 'public';
  if (!/^[a-z_][a-z0-9_]*$/i.test(schema)) throw new Error('非法 schema 名');

  const client = options.client ?? new Client({ connectionString: url });
  const owned = options.client === undefined;
  if (owned) await client.connect();
  try {
    const columns = await client.query(
      `SELECT table_name, column_name, is_nullable
         FROM information_schema.columns
        WHERE table_schema = $1`,
      [schema],
    );
    const fks = await client.query(
      `SELECT tc.table_name, ccu.table_name AS foreign_table
         FROM information_schema.table_constraints tc
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name AND ccu.constraint_schema = tc.constraint_schema
        WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1`,
      [schema],
    );
    const indexes = await client.query(
      `SELECT tablename, indexdef FROM pg_indexes WHERE schemaname = $1`,
      [schema],
    );

    const columnRows = columns.rows as Array<{ table_name: string; column_name: string; is_nullable: string }>;
    const fkRows = fks.rows as Array<{ table_name: string; foreign_table: string }>;
    const indexRows = indexes.rows as Array<{ tablename: string; indexdef: string }>;
    const tables = new Set<string>(
      columnRows
        .map((row) => row.table_name)
        .filter((name) => !TENANT_EXEMPT_TABLES.has(name)),
    );

    const result: TenantTableCheck[] = [];
    for (const table of [...tables].sort()) {
      const teamColumn = columnRows.find(
        (row) => row.table_name === table && row.column_name === 'team_id',
      );
      const fk = fkRows.some((row) => row.table_name === table && row.foreign_table === 'teams');
      const index = indexRows.some(
        (row) => row.tablename === table && /\(\s*"?team_id"?\b/i.test(row.indexdef),
      );
      result.push({
        table,
        hasTeamId: Boolean(teamColumn),
        notNull: teamColumn?.is_nullable === 'NO',
        hasFk: fk,
        hasIndex: index,
      });
    }
    return result;
  } finally {
    if (owned) await client.end();
  }
}

/** 直接运行时：打印违规并退出 1；绝不打印连接串。 */
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}`) {
  const schemaArg = process.argv.find((arg) => arg.startsWith('--schema='));
  checkTenantSchema({ ...(schemaArg ? { schema: schemaArg.slice('--schema='.length) } : {}) })
    .then((checks) => {
      const problems = checks.flatMap(tenantViolations);
      console.log(`PG 租户检查：${checks.length} 张业务表，${problems.length} 个问题`);
      for (const problem of problems) console.log(`- ${problem}`);
      if (problems.length > 0) process.exit(1);
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
