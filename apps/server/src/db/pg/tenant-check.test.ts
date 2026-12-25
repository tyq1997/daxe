import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  TENANT_EXEMPT_TABLES,
  tenantTablesFromSchema,
  tenantViolations,
  type TenantTableCheck,
} from './tenant-check.ts';

const SQL_DIR = join(import.meta.dirname, '../../../drizzle/pg');
const sql = readdirSync(SQL_DIR)
  .filter((file) => file.endsWith('.sql'))
  .sort()
  .map((file) => readFileSync(join(SQL_DIR, file), 'utf8'))
  .join('\n');

/** 取某张表的 SQL 定义体（到下一个 `);` 为止）。 */
function tableBody(name: string): string {
  const match = new RegExp(`CREATE TABLE (?:IF NOT EXISTS )?${name} \\(([\\s\\S]*?)\\n\\);`).exec(sql);
  assert.ok(match, `缺少表 ${name}`);
  return match[1] ?? '';
}

test('租户表清单：schema 中除全局表/边界表外都要有 team_id', () => {
  const tables = tenantTablesFromSchema();
  assert.ok(tables.includes('issues'));
  assert.ok(tables.includes('issue_labels'), 'issue_labels 是租户表');
  assert.ok(tables.includes('studio_projects'), 'studio_projects 是租户表');
  assert.ok(tables.includes('studio_sessions'), 'studio_sessions 是租户表');
  for (const table of tables) {
    assert.equal(TENANT_EXEMPT_TABLES.has(table), false);
    assert.match(tableBody(table), /\bteam_id\s+UUID\s+NOT NULL\b/, `${table} 缺少 team_id NOT NULL`);
  }
});

test('租户表：team_id 外键指向 teams(id) 且首列有索引', () => {
  for (const table of tenantTablesFromSchema()) {
    assert.match(tableBody(table), /team_id\s+UUID\s+NOT NULL\s+REFERENCES\s+teams\(id\)/, `${table} 外键`);
    const index = new RegExp(`CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?[a-z_]+ ON ${table} \\(team_id`).test(sql);
    // 主键/唯一约束里 team_id 在首列也算（members 的 PK）
    const composite = new RegExp(`(?:PRIMARY KEY|UNIQUE) \\(team_id`).test(tableBody(table));
    assert.ok(index || composite, `${table} 缺少 team_id 首列索引`);
  }
});

test('TAN-11118 论坛全局表全部加入租户豁免，不误报缺 team_id', () => {
  const forumTables = [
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
  for (const table of forumTables) {
    assert.equal(TENANT_EXEMPT_TABLES.has(table), true, `${table} 应豁免 team_id`);
  }
  const tenantTables = tenantTablesFromSchema();
  for (const table of forumTables) {
    assert.equal(tenantTables.includes(table), false, `${table} 不应进入租户表清单`);
  }
});

test('tenantViolations：缺列/NULL/无外键/无索引都能报出来', () => {
  const ok: TenantTableCheck = {
    table: 'issues',
    hasTeamId: true,
    notNull: true,
    hasFk: true,
    hasIndex: true,
  };
  assert.deepEqual(tenantViolations(ok), []);

  assert.deepEqual(
    tenantViolations({ ...ok, table: 'x', hasTeamId: false }),
    ['x: 缺少 team_id'],
  );
  assert.deepEqual(
    tenantViolations({ ...ok, table: 'x', notNull: false }),
    ['x: team_id 允许 NULL'],
  );
  assert.deepEqual(
    tenantViolations({ ...ok, table: 'x', hasFk: false }),
    ['x: team_id 没有指向 teams(id) 的外键'],
  );
  assert.deepEqual(
    tenantViolations({ ...ok, table: 'x', hasIndex: false }),
    ['x: team_id 没有索引（首列）'],
  );
});