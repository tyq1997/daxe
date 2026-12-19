import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

/**
 * Postgres schema ↔ 初始迁移一致性（TAN-10053/TAN-10055）。
 *
 * 本仓库的 SQLite 迁移是手写 SQL + drizzle schema 并行维护；PG（M6）同样如此。
 * 这里做**静态**比对，能抓出 drizzle-kit 会生成的 diff（表/列/枚举/命名约束/索引/默认值），
 * 不依赖网络或 postgres 实例。
 */
const HERE = import.meta.dirname;
const SQL_DIR = join(HERE, '../../../drizzle/pg');
const SCHEMA_PATH = join(HERE, 'schema.ts');

// TAN-11011：标签组是 0002 后续迁移，不能写进已被线上记录的 0001。
// 静态比对必须覆盖全部迁移，否则新库初始化与旧库升级会各自漏掉一部分 schema。
const sql = readdirSync(SQL_DIR)
  .filter((file) => file.endsWith('.sql'))
  .sort()
  .map((file) => readFileSync(join(SQL_DIR, file), 'utf8'))
  .join('\n');
const schema = readFileSync(SCHEMA_PATH, 'utf8');

function sqlTables(): Map<string, string[]> {
  const tables = new Map<string, string[]>();
  const re = /create table (?:if not exists )?"?([a-z_]+)"?\s*\(([\s\S]*?)\n\);/gi;
  for (const match of sql.matchAll(re)) {
    const name = match[1] ?? '';
    const body = match[2] ?? '';
    const columns: string[] = [];
    for (const raw of body.split('\n')) {
      const line = raw.trim().replace(/,$/, '');
      if (!line || /^(constraint|primary key|unique|foreign key|check)\b/i.test(line)) continue;
      const col = /^"?([a-z_]+)"?\s+/i.exec(line);
      if (col?.[1]) columns.push(col[1]);
    }
    tables.set(name, columns);
  }
  // 后续迁移用 ALTER TABLE 增加的列属于最终 schema（如 0002 的 labels.group_id）。
  for (const match of sql.matchAll(
    /alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?"?([a-z_]+)"?\s+add\s+column\s+(?:if\s+not\s+exists\s+)?"?([a-z_]+)"?/gi,
  )) {
    const table = match[1];
    const column = match[2];
    const columns = table ? tables.get(table) : undefined;
    if (columns && column && !columns.includes(column)) columns.push(column);
  }
  return tables;
}

function schemaTableBody(name: string): string | undefined {
  const startMulti = schema.indexOf(`pgTable(\n  '${name}'`);
  const startSingle = schema.indexOf(`pgTable('${name}'`);
  const from = startMulti >= 0 ? startMulti : startSingle;
  if (from < 0) return undefined;
  // 表的收尾可能是 `);`（带索引回调）或 `});`（无回调）
  const endParen = schema.indexOf('\n);', from);
  const endBrace = schema.indexOf('\n});', from);
  const candidates = [endParen, endBrace].filter((index) => index >= 0);
  const end = candidates.length > 0 ? Math.min(...candidates) : -1;
  return schema.slice(from, end < 0 ? undefined : end);
}

function schemaColumns(body: string): string[] {
  // 只取「字段名: xxx('列名')」形式的列定义（枚举列也覆盖），排除 check('约束名') 之类
  const cols: string[] = [...body.matchAll(/^\s{2,6}[a-zA-Z0-9_]+:\s*[A-Za-z]+\(\s*'([a-z_]+)'/gm)].map(
    (m) => m[1] ?? '',
  ).filter(Boolean);
  if (body.includes('...timestamps')) cols.push('created_at', 'updated_at');
  return [...new Set(cols)];
}

test('PG schema 与迁移 SQL：表集合一致', () => {
  const fromSql = [...sqlTables().keys()].sort();
  const fromSchema = [...schema.matchAll(/pgTable\(\s*\n?\s*'([a-z_]+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(fromSchema, fromSql, 'schema.ts 的表必须与 SQL 完全一致');
});

test('PG schema 与迁移 SQL：每张表的列一致', () => {
  for (const [table, columns] of sqlTables()) {
    const body = schemaTableBody(table);
    assert.ok(body, `schema.ts 缺少表 ${table}`);
    const schemaCols = schemaColumns(body!);
    assert.deepEqual(
      [...schemaCols].sort(),
      [...columns].sort(),
      `${table} 的列不一致（SQL: ${columns.join(',')} / schema: ${schemaCols.join(',')}）`,
    );
  }
});

test('PG schema 与迁移 SQL：枚举类型都用 pgEnum 声明', () => {
  const types = [...sql.matchAll(/create type "?([a-z_]+)"?/gi)].map((m) => m[1]);
  assert.ok(types.length > 0, 'SQL 应至少声明一个枚举');
  for (const type of types) {
    assert.match(
      schema,
      new RegExp(`pgEnum\\(\\s*'${type}'`),
      `schema.ts 缺少 pgEnum('${type}')`,
    );
  }
  // Enum 必须被列引用（不能只声明不用），否则仍是 text 语义
  assert.match(schema, /role:\s*memberRoleEnum\('role'\)/, 'members.role 必须引用 member_role 枚举');
});

test('PG schema 与迁移 SQL：命名约束与索引一一对应', () => {
  const names = [
    ...[...sql.matchAll(/constraint "?([a-z_]+)"?/gi)].map((m) => m[1]),
    ...[...sql.matchAll(/create (?:unique )?index (?:if not exists )?"?([a-z_]+)"?/gi)].map((m) => m[1]),
  ];
  assert.ok(names.length > 0);
  for (const name of names) {
    assert.ok(schema.includes(`'${name}'`), `schema.ts 缺少约束/索引 ${name}`);
  }
  // 两个重点唯一约束：显式断言，避免被误删
  assert.match(schema, /unique\('issues_team_identifier_unique'\)/);
  assert.match(schema, /unique\('tasks_idempotency_unique'\)/);
  assert.match(schema, /check\(\s*'issues_assignee_pair'/);
});

test('PG schema 与迁移 SQL：关键默认值一致', () => {
  const cases: Array<[string, RegExp]> = [
    ['issues.state', /state:\s*text\('state'\)\.notNull\(\)\.default\('backlog'\)/],
    ['issues.priority', /priority:\s*text\('priority'\)\.notNull\(\)\.default\('none'\)/],
    ['members.role', /role:\s*memberRoleEnum\('role'\)\.notNull\(\)\.default\('member'\)/],
    ['members.status', /status:\s*text\('status'\)\.notNull\(\)\.default\('active'\)/],
    ['tasks.kind', /kind:\s*text\('kind'\)\.notNull\(\)\.default\('run'\)/],
    ['tasks.status', /status:\s*text\('status'\)\.notNull\(\)\.default\('queued'\)/],
    ['tasks.attempts', /attempts:\s*integer\('attempts'\)\.notNull\(\)\.default\(0\)/],
    ['tasks.enabled', /enabled:\s*boolean\('enabled'\)\.notNull\(\)\.default\(true\)/],
  ];
  for (const [label, re] of cases) {
    assert.match(schema, re, `${label} 默认值与 SQL 不一致`);
  }
});