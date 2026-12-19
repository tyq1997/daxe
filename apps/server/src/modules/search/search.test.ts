import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { installFts } from '../../db/fts.ts';
import { DslError, parseQuery, positiveTextTerms, toFtsQuery, toFtsQueryFromExpr } from './dsl.ts';
import { highlight, searchIssues } from './service.ts';

const AUTH = 'search-token';
const headers = { 'x-daex-token': AUTH };

function setup(t: TestContext): DbHandle {
  const dir = mkdtempSync(join(tmpdir(), 'daex-search-'));
  const handle = openDatabase(join(dir, 'search.db'));
  migrateDatabase(handle);
  installFts(handle.sqlite);
  const sqlite = handle.sqlite;
  sqlite.prepare("insert into teams (id,name,key) values ('t1','T','T1')").run();
  const insertIssue = sqlite.prepare(
    `insert into issues (id,identifier,title,description,state,priority,creator_type,creator_id,team_id,updated_at)
     values (?,?,?,?,?,?,'user','u1','t1',?)`,
  );
  insertIssue.run(
    'i1',
    'T1-1',
    '登录失败',
    'refresh token 过期后需要重新登录',
    'todo',
    'high',
    '2026-01-01T00:00:00.000Z',
  );
  insertIssue.run(
    'i2',
    'T1-2',
    '部署脚本',
    'CI 部署失败，token 缺失',
    'in_progress',
    'urgent',
    '2026-01-02T00:00:00.000Z',
  );
  insertIssue.run(
    'i3',
    'T1-3',
    '无关任务',
    '与关键词无关',
    'done',
    'low',
    '2026-01-03T00:00:00.000Z',
  );
  sqlite.prepare("insert into labels (id,name,color) values ('l1','bug','#EB5757')").run();
  sqlite.prepare("insert into issue_labels (issue_id,label_id) values ('i1','l1')").run();
  sqlite
    .prepare(
      "insert into comments (id,issue_id,author_type,author_id,body) values ('c1','i3','user','u1','评论里也提到 token 刷新')",
    )
    .run();
  t.after(() => {
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄未释放 */
    }
  });
  return handle;
}

test('DSL：字段/AND/OR/括号/否定/sort', () => {
  const parsed = parseQuery('state:todo AND (label:bug OR label:crash) token sort:-updated');
  assert.ok(parsed.expr);
  assert.deepEqual(parsed.textTerms, ['token']);
  assert.deepEqual(parsed.sorts, [{ field: 'updated', desc: true }]);
  assert.equal(parsed.expr.type, 'and');

  const not = parseQuery('-label:wontfix 登录');
  assert.equal(not.expr?.type, 'and');
  assert.equal(not.expr && not.expr.type === 'and' ? not.expr.right.type : null, 'term');

  assert.equal(parseQuery('').expr, null);
  assert.equal(parseQuery('sort:created').expr, null);
  assert.equal(toFtsQuery(['token', '登录']), '"token" AND "登录"');
});

test('DSL：非法输入抛可读 DslError（带位置）', () => {
  const cases: Array<[string, RegExp]> = [
    ['foo:bar', /未知字段/],
    ['sort:unknown', /不支持的排序字段/],
    ['(state:todo', /缺少右括号/],
    ['()', /空括号/],
    ['"未闭合', /引号未闭合/],
  ];
  for (const [input, pattern] of cases) {
    assert.throws(
      () => parseQuery(input),
      (error: unknown) => error instanceof DslError && pattern.test(error.message),
      `应拒绝：${input}`,
    );
  }
});

test('搜索：FTS 命中标题/描述/评论，过滤 + 排序正确', (t) => {
  const handle = setup(t);

  const all = searchIssues(handle, 'token');
  assert.equal(all.total, 3, '三条都提到 token（含评论）');
  assert.ok(all.hits.some((hit) => hit.source === 'comment'));

  const todo = searchIssues(handle, 'state:todo token');
  assert.deepEqual(
    todo.hits.map((hit) => hit.identifier),
    ['T1-1'],
  );

  const sorted = searchIssues(handle, 'token sort:updated');
  assert.deepEqual(
    sorted.hits.map((hit) => hit.identifier),
    ['T1-3', 'T1-2', 'T1-1'],
  );

  const negated = searchIssues(handle, 'token -state:done');
  assert.equal(negated.total, 2);

  const grouped = searchIssues(handle, 'token');
  assert.ok(grouped.groups.length >= 2, '按 state 分组');
});

test('高亮：转义 HTML 后包 mark，防 XSS', () => {
  assert.equal(highlight('a <b> token', ['token']), 'a &lt;b&gt; <mark>token</mark>');
  assert.equal(highlight('<script>', ['script']), '&lt;<mark>script</mark>&gt;');
});

test('HTTP：/api/search 返回分组与高亮，非法 DSL 400 而非 500', async (t) => {
  const handle = setup(t);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' }, dbHandle: handle });
  t.after(() => void app.close());

  const ok = await app.inject({ method: 'GET', url: '/api/search?q=token', headers });
  assert.equal(ok.statusCode, 200, ok.body);
  const body = ok.json() as {
    hits: Array<{ identifier: string; snippet: string; group: string }>;
    groups: unknown[];
  };
  assert.ok(body.hits.length >= 2);
  assert.match(body.hits[0]!.snippet, /<mark>token<\/mark>/i);

  const bad = await app.inject({ method: 'GET', url: '/api/search?q=foo%3Abar', headers });
  assert.equal(bad.statusCode, 400, bad.body);
  assert.equal(bad.json().error.code, 'INVALID_DSL');
  assert.match(bad.json().error.message, /未知字段/);

  const empty = await app.inject({ method: 'GET', url: '/api/search?q=', headers });
  assert.equal(empty.statusCode, 400);
});

test('性能：10 万 issue 下 P95 < 200ms（FTS 候选 + 过滤）', (t) => {
  const handle = setup(t);
  const sqlite = handle.sqlite;
  const insert = sqlite.prepare(
    `insert into issues (id,identifier,title,description,state,priority,creator_type,creator_id,team_id,updated_at)
     values (?,?,?,?,?,?,'user','u1','t1',?)`,
  );
  const states = ['todo', 'in_progress', 'in_review', 'done', 'backlog'];
  sqlite.transaction(() => {
    for (let index = 0; index < 100_000; index += 1) {
      insert.run(
        `perf-${index}`,
        `T9-${index}`,
        `性能样本 ${index}`,
        index % 50 === 0 ? `包含 token 关键词 ${index}` : `普通描述 ${index}`,
        states[index % states.length]!,
        ['low', 'medium', 'high', 'urgent'][index % 4]!,
        new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString(),
      );
    }
  })();

  const durations: number[] = [];
  for (let round = 0; round < 20; round += 1) {
    const started = performance.now();
    const result = searchIssues(handle, 'token state:todo sort:-updated', { limit: 30 });
    durations.push(performance.now() - started);
    assert.ok(result.total <= 30);
  }
  durations.sort((a, b) => a - b);
  const p95 = durations[Math.floor(durations.length * 0.95)]!;
  assert.ok(p95 < 200, `P95 ${p95.toFixed(1)}ms 超过 200ms`);
});

test('布尔文本语义：OR 不再要求同时命中，NOT/-foo 不被候选吞掉（回归）', (t) => {
  const handle = setup(t);

  // 旧实现把 textTerms 全 AND：foo OR bar 会要求同时含两词 → 只剩 1 条。
  const or = searchIssues(handle, '登录 OR 部署');
  assert.deepEqual(or.hits.map((hit) => hit.identifier).sort(), ['T1-1', 'T1-2']);

  // 旧实现把 NOT 词也放进 FTS 候选（要求含 foo）再 SQL NOT 排除 → 恒空。
  const notTitle = searchIssues(handle, 'NOT 登录');
  assert.deepEqual(notTitle.hits.map((hit) => hit.identifier).sort(), ['T1-2', 'T1-3']);
  const minus = searchIssues(handle, '-登录');
  assert.deepEqual(minus.hits.map((hit) => hit.identifier).sort(), ['T1-2', 'T1-3']);

  // OR 一侧是全量文本（token 命中 3 条）
  const union = searchIssues(handle, 'token OR 登录');
  assert.equal(union.total, 3);

  // 过滤与布尔组合：priority/state 精确，label 走 EXISTS
  const combo = searchIssues(handle, '(state:todo OR state:done) label:bug');
  assert.deepEqual(
    combo.hits.map((hit) => hit.identifier),
    ['T1-1'],
  );
  const comboNoLabel = searchIssues(handle, '(state:todo OR state:done) label:crash');
  assert.equal(comboNoLabel.total, 0);

  // 否定过滤仍生效
  assert.equal(searchIssues(handle, 'token -state:done').total, 2);
});

test('FTS 查询构造：正项 AND/OR 分组、否定项不进入候选', () => {
  assert.equal(toFtsQueryFromExpr(parseQuery('foo bar').expr), '("foo" AND "bar")');
  assert.equal(toFtsQueryFromExpr(parseQuery('foo OR bar').expr), '("foo" OR "bar")');
  assert.equal(toFtsQueryFromExpr(parseQuery('NOT foo').expr), '');
  assert.equal(toFtsQueryFromExpr(parseQuery('-foo').expr), '');
  assert.equal(toFtsQueryFromExpr(parseQuery('state:todo').expr), '');
  assert.equal(toFtsQueryFromExpr(parseQuery('foo state:todo').expr), '"foo"');
  // OR 一侧无文本约束 → 不能用另一侧做候选（会漏掉 state 分支）
  assert.equal(toFtsQueryFromExpr(parseQuery('foo OR state:todo').expr), '');
  assert.deepEqual(positiveTextTerms(parseQuery('foo NOT bar').expr), ['foo']);
  assert.deepEqual(positiveTextTerms(parseQuery('foo -bar').expr), ['foo']);
});

test('筛选：assignee:agent:<id> 精确命中（M1-10 验收 3）', (t) => {
  const handle = setup(t);
  handle.sqlite
    .prepare("update issues set assignee_type = 'agent', assignee_id = 'agent-1' where id = 'i1'")
    .run();
  handle.sqlite
    .prepare("update issues set assignee_type = 'user', assignee_id = 'user-1' where id = 'i2'")
    .run();

  const byAgent = searchIssues(handle, 'assignee:agent:agent-1');
  assert.deepEqual(
    byAgent.hits.map((hit) => hit.identifier),
    ['T1-1'],
  );

  const byOtherAgent = searchIssues(handle, 'assignee:agent:agent-2');
  assert.equal(byOtherAgent.total, 0);

  // 多态类型不混：user 与 agent 同 id 不互相命中
  const byUser = searchIssues(handle, 'assignee:user:user-1');
  assert.deepEqual(
    byUser.hits.map((hit) => hit.identifier),
    ['T1-2'],
  );

  // 与文本/状态组合
  const combined = searchIssues(handle, 'assignee:agent:agent-1 token');
  assert.deepEqual(
    combined.hits.map((hit) => hit.identifier),
    ['T1-1'],
  );
});

test('筛选：assignee:unassigned / assignee:me（本机默认用户）', (t) => {
  const handle = setup(t);
  handle.sqlite
    .prepare("update issues set assignee_type = 'agent', assignee_id = 'agent-1' where id = 'i1'")
    .run();
  handle.sqlite
    .prepare("update issues set assignee_type = 'user', assignee_id = 'local-user' where id = 'i2'")
    .run();
  // i3 保持未指派

  const unassigned = searchIssues(handle, 'assignee:unassigned');
  assert.deepEqual(
    unassigned.hits.map((hit) => hit.identifier),
    ['T1-3'],
  );

  const mine = searchIssues(handle, 'assignee:me');
  assert.deepEqual(
    mine.hits.map((hit) => hit.identifier),
    ['T1-2'],
  );

  // 与文本条件组合时参数占位符仍对齐
  const combined = searchIssues(handle, 'assignee:me token');
  assert.deepEqual(
    combined.hits.map((hit) => hit.identifier),
    ['T1-2'],
  );
});
