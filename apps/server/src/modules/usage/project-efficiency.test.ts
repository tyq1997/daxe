import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { UsageService } from './service.ts';

/**
 * TAN-11200：项目 × 模型效率统计验收。
 *
 * 样本刻意包含：多项目、多模型、同事项多次调用、返修一次通过/未通过、
 * 未完成事项、未配置单价模型、run 起止耗时与轮巡 repairs 回写。
 * 金额以 micro-USD 为准；CNY 只按查询汇率换算展示。
 */

const AUTH = 'tan11200-efficiency-token';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

function setup(t: TestContext): { handle: DbHandle; app: ReturnType<typeof buildApp> } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-project-efficiency-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      // Windows WAL 句柄可能短暂占用，由系统回收。
    }
  });
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' }, usage: { db: handle } });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
  });
  return { handle, app };
}

interface SeedInput {
  productUsage?: boolean;
}

function seed(handle: DbHandle, options: SeedInput = {}): void {
  const now = '2026-02-01T00:00:00.000Z';
  handle.sqlite
    .prepare(
      "INSERT INTO teams (id, name, key, created_at, updated_at) VALUES ('team-1','效率团队','EFF',?,?)",
    )
    .run(now, now);
  for (const [id, name, slug] of [
    ['p1', '项目一', 'project-one'],
    ['p2', '项目二', 'project-two'],
  ]) {
    handle.sqlite
      .prepare(
        "INSERT INTO projects (id, name, slug, team_id, created_at, updated_at) VALUES (?,?,?,'team-1',?,?)",
      )
      .run(id, name, slug, now, now);
  }
  for (const [id, name] of [
    ['a1', '智能体一'],
    ['a2', '智能体二'],
  ]) {
    handle.sqlite
      .prepare(
        "INSERT INTO agents (id, name, adapter_type, team_id, status, created_at, updated_at) VALUES (?,?, 'custom','team-1','offline',?,?)",
      )
      .run(id, name, now, now);
  }
  const issue = (id: string, identifier: string, projectId: string, state: string): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, project_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'medium', 'user', 'u1', 'team-1', ?, ?, ?)`,
      )
      .run(id, identifier, identifier, state, projectId, now, now);
  };
  issue('i1', 'EFF-1', 'p1', 'done');
  issue('i2', 'EFF-2', 'p1', 'done');
  issue('i3', 'EFF-3', 'p2', 'done');
  issue('i4', 'EFF-4', 'p2', 'in_progress');
  issue('i5', 'EFF-5', 'p1', 'done');

  const run = (
    id: string,
    issueId: string,
    agentId: string,
    started: string,
    finished: string,
  ): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO runs (id, agent_id, issue_id, status, started_at, finished_at, created_at, updated_at)
         VALUES (?, ?, ?, 'succeeded', ?, ?, ?, ?)`,
      )
      .run(id, agentId, issueId, started, finished, started, finished);
  };
  run('r1', 'i1', 'a1', '2026-02-01T10:00:00.000Z', '2026-02-01T10:01:00.000Z');
  run('r2', 'i2', 'a1', '2026-02-01T11:00:00.000Z', '2026-02-01T11:01:00.000Z');
  run('r3', 'i3', 'a2', '2026-02-01T12:00:00.000Z', '2026-02-01T12:02:00.000Z');
  run('r4', 'i4', 'a1', '2026-02-02T09:00:00.000Z', '2026-02-02T09:00:10.000Z');
  run('r5', 'i5', 'a1', '2026-02-03T09:00:00.000Z', '2026-02-03T09:00:45.000Z');

  // 事项 i2 已返修一次；轮巡任务 JSON 的 repairs 是权威来源之一。
  handle.sqlite
    .prepare(
      `INSERT INTO automation_patrol_tasks (issue_id, team_id, project_id, phase, data)
       VALUES ('i2','team-1','p1','done', ?)`,
    )
    .run(JSON.stringify({ issueId: 'i2', projectId: 'p1', phase: 'done', repairs: 1 }));

  if (options.productUsage === false) return;
  const usage = handle.sqlite.prepare(
    `INSERT INTO usage_records
       (id, run_id, provider, model, project_id, agent_id, issue_id, prompt_tokens, completion_tokens,
        total_tokens, cost_micro_usd, duration_ms, rework_count, priced, team_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'team-1', ?)`,
  );
  // i1：gpt-4o，零返修，一次通过；耗时 60s。
  usage.run(
    'u1',
    'r1',
    'openai',
    'gpt-4o',
    'p1',
    'a1',
    'i1',
    1000,
    100,
    1100,
    3500,
    60000,
    0,
    1,
    '2026-02-01T10:05:00.000Z',
  );
  // i2：gpt-4o 两次调用，返修 1 次；两项耗时合计不应重复计平均（取最大 60s）。
  usage.run(
    'u2',
    'r2',
    'openai',
    'gpt-4o',
    'p1',
    'a1',
    'i2',
    200,
    50,
    250,
    1000,
    null,
    1,
    1,
    '2026-02-01T11:05:00.000Z',
  );
  usage.run(
    'u3',
    'r2',
    'openai',
    'gpt-4o',
    'p1',
    'a1',
    'i2',
    100,
    25,
    125,
    500,
    null,
    1,
    1,
    '2026-02-01T11:06:00.000Z',
  );
  // i3：未配置单价的模型，按兜底价 3/15 micro-USD 计，显式标记估算。
  usage.run(
    'u4',
    'r3',
    'custom',
    'mystery',
    'p2',
    'a2',
    'i3',
    2000,
    500,
    2500,
    13500,
    120000,
    0,
    0,
    '2026-02-01T12:05:00.000Z',
  );
  // i4：未完成事项，成本/Token 计入总量但不进完成事项分母。
  usage.run(
    'u5',
    'r4',
    'openai',
    'gpt-4o',
    'p2',
    'a1',
    'i4',
    100,
    0,
    100,
    250,
    10000,
    0,
    1,
    '2026-02-02T09:05:00.000Z',
  );
}

function findModel(body: Record<string, unknown>, key: string): Record<string, unknown> {
  const models = body['models'] as Array<Record<string, unknown>>;
  const item = models.find((entry) => entry['key'] === key);
  assert.ok(item, `缺少模型 ${key}`);
  return item;
}

test('项目 × 模型效率：完成数、首次通过率、平均耗时/成本、趋势与 CNY 换算精准', async (t) => {
  const { handle, app } = setup(t);
  seed(handle);

  const res = await app.inject({
    method: 'GET',
    url: '/api/usage/efficiency?teamId=team-1&currency=USD&groupBy=model',
    headers,
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as Record<string, unknown>;

  const gpt = findModel(body, 'openai/gpt-4o');
  assert.equal(gpt['completedIssues'], 2);
  assert.equal(gpt['firstPassIssues'], 1);
  assert.equal(gpt['firstPassRate'], 0.5);
  assert.equal(gpt['reworkCount'], 1);
  assert.equal(gpt['avgDurationMs'], 60000, '同一事项多次调用取最大耗时，平均为 (60s+60s)/2');
  assert.equal(gpt['totalCost'], 0.00525);
  assert.equal(gpt['avgCost'], 0.002625, '总成本 5250 micro-USD / 2 个完成事项');
  assert.equal(gpt['totalTokens'], 1575);
  const gptPricing = gpt['pricing'] as Record<string, unknown>;
  assert.equal(gptPricing['status'], 'priced');
  assert.equal((gpt['trend'] as unknown[]).length, 2);

  const mystery = findModel(body, 'custom/mystery');
  assert.equal(mystery['completedIssues'], 1);
  assert.equal(mystery['firstPassRate'], 1);
  assert.equal(mystery['avgDurationMs'], 120000);
  assert.equal(mystery['totalCost'], 0.0135);
  assert.equal(mystery['avgCost'], 0.0135);
  const mysteryPricing = mystery['pricing'] as Record<string, unknown>;
  assert.equal(mysteryPricing['status'], 'estimated');
  assert.equal(mysteryPricing['hasPrice'], false);
  assert.match(String(mysteryPricing['note']), /暂无单价/);

  const totals = body['totals'] as Record<string, unknown>;
  assert.equal(totals['completedIssues'], 3);
  assert.equal(totals['firstPassIssues'], 2);
  assert.equal(totals['firstPassRate'], 2 / 3);
  assert.equal(totals['totalCost'], 0.01875);
  assert.equal(totals['avgCost'], 0.00625);
  assert.equal(totals['avgDurationMs'], 80000);
  assert.equal(totals['totalTokens'], 4075);
  assert.deepEqual(body['unpricedModels'], ['custom/mystery']);

  const projects = body['projects'] as Array<Record<string, unknown>>;
  const p1 = projects.find((entry) => entry['projectId'] === 'p1');
  assert.ok(p1);
  assert.equal(p1['completedIssues'], 2);
  assert.equal(p1['totalCost'], 0.005);
  const p1gpt = (p1['models'] as Array<Record<string, unknown>>).find(
    (entry) => entry['key'] === 'openai/gpt-4o',
  );
  assert.equal(p1gpt?.['firstPassRate'], 0.5);

  const trend = body['trend'] as Array<Record<string, unknown>>;
  const firstDay = trend.find((entry) => entry['date'] === '2026-02-01');
  assert.ok(firstDay);
  assert.equal(firstDay['completedIssues'], 3);
  assert.equal(firstDay['firstPassIssues'], 2);
  assert.equal(firstDay['totalCost'], 0.0185);
  const secondDay = trend.find((entry) => entry['date'] === '2026-02-02');
  assert.ok(secondDay);
  assert.equal(secondDay['completedIssues'], 0);
  assert.equal(secondDay['totalCost'], 0.00025);

  const cny = await app.inject({
    method: 'GET',
    url: '/api/usage/efficiency?teamId=team-1&currency=CNY&exchangeRate=7.2',
    headers,
  });
  assert.equal(cny.statusCode, 200, cny.body);
  const cnyBody = cny.json() as Record<string, unknown>;
  const cnyTotals = cnyBody['totals'] as Record<string, unknown>;
  assert.equal(cnyTotals['totalCost'], 0.135);
  assert.equal(cnyTotals['totalCostUsd'], 0.01875);
  assert.equal(cnyTotals['totalCostCny'], 0.135);
  assert.equal(cnyTotals['avgCost'], 0.045);
  assert.equal(cnyBody['currency'], 'CNY');
});

test('执行回写：usage 自动关联 run 的事项/项目/智能体，并从轮巡 repairs 取返修数', async (t) => {
  const { handle } = setup(t);
  seed(handle, { productUsage: false });
  const service = new UsageService(handle);

  const recorded = service.record({
    runId: 'r5',
    provider: 'openai',
    model: 'gpt-4o',
    promptTokens: 10,
    completionTokens: 5,
  });
  assert.equal(recorded.priced, true);
  assert.equal(recorded.costMicroUsd, 10 * 2.5 + 5 * 10);

  const row = handle.sqlite
    .prepare('SELECT * FROM usage_records WHERE id = ?')
    .get(recorded.id) as Record<string, unknown>;
  assert.equal(row['issue_id'], 'i5');
  assert.equal(row['project_id'], 'p1');
  assert.equal(row['agent_id'], 'a1');
  assert.equal(row['team_id'], 'team-1');
  assert.equal(row['duration_ms'], 45000, 'run finished_at - started_at');
  assert.equal(row['rework_count'], 0, '无轮巡任务时按零返修处理');

  handle.sqlite
    .prepare(
      `INSERT INTO automation_patrol_tasks (issue_id, team_id, project_id, phase, data)
       VALUES ('i5','team-1','p1','done', ?)`,
    )
    .run(JSON.stringify({ issueId: 'i5', projectId: 'p1', phase: 'done', repairs: 2 }));
  const second = service.record({
    runId: 'r5',
    provider: 'openai',
    model: 'gpt-4o',
    promptTokens: 1,
    completionTokens: 1,
  });
  const secondRow = handle.sqlite
    .prepare('SELECT rework_count AS reworkCount FROM usage_records WHERE id = ?')
    .get(second.id) as { reworkCount: number };
  assert.equal(secondRow.reworkCount, 2);

  const report = service.efficiency({ currency: 'USD', exchangeRate: 7.2, groupBy: 'model' });
  assert.equal(report.totals.completedIssues, 1, 'i5 已完成');
  assert.equal(report.totals.firstPassIssues, 0, 'repairs=2 不算首次通过');
  assert.equal(report.totals.reworkCount, 2);
});

test('价格表可维护：配置自定义单价后新记录按配置计价并标记 priced', async (t) => {
  const { handle, app } = setup(t);
  seed(handle, { productUsage: false });

  const put = await app.inject({
    method: 'PUT',
    url: '/api/usage/prices',
    headers,
    payload: {
      provider: 'custom',
      model: 'mystery',
      inputMicroUsdPerToken: 1,
      outputMicroUsdPerToken: 2,
    },
  });
  assert.equal(put.statusCode, 200, put.body);
  const prices = await app.inject({ method: 'GET', url: '/api/usage/prices', headers });
  assert.ok(
    (prices.json().items as Array<{ provider: string; model: string }>).some(
      (item) => item.provider === 'custom' && item.model === 'mystery',
    ),
  );

  const service = new UsageService(handle);
  const recorded = service.record({
    runId: 'r3',
    provider: 'custom',
    model: 'mystery',
    promptTokens: 1000,
    completionTokens: 100,
  });
  assert.equal(recorded.costMicroUsd, 1000 * 1 + 100 * 2);
  assert.equal(recorded.priced, true);

  const res = await app.inject({
    method: 'GET',
    url: '/api/usage/efficiency?teamId=team-1&currency=USD',
    headers,
  });
  const body = res.json() as Record<string, unknown>;
  const mystery = findModel(body, 'custom/mystery');
  assert.equal(mystery['totalCost'], 0.0012);
  const mysteryPricing = mystery['pricing'] as Record<string, unknown>;
  assert.equal(mysteryPricing['status'], 'priced');
  assert.equal(mysteryPricing['hasPrice'], true);
  assert.equal(mysteryPricing['note'], null);
  assert.deepEqual(body['unpricedModels'], []);
});

test('效率查询：项目与时间范围筛选只统计命中样本', async (t) => {
  const { handle, app } = setup(t);
  seed(handle);

  const res = await app.inject({
    method: 'GET',
    url: '/api/usage/efficiency?teamId=team-1&projectId=p2&from=2026-02-01T00:00:00.000Z&to=2026-02-01T23:59:59.999Z',
    headers,
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as Record<string, unknown>;
  const totals = body['totals'] as Record<string, unknown>;
  assert.equal(totals['completedIssues'], 1, '仅 p2 的 i3 在时间范围内');
  assert.equal(totals['totalCost'], 0.0135);
  assert.equal((body['projects'] as unknown[]).length, 1);
  assert.equal((body['projects'] as Array<Record<string, unknown>>)[0]?.['projectId'], 'p2');
  const models = body['models'] as Array<Record<string, unknown>>;
  assert.equal(models.length, 1);
  assert.equal(models[0]?.['key'], 'custom/mystery');
});
