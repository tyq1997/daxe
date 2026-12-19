import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { computeCost, DEFAULT_PRICES, formatMoney } from './pricing.ts';
import { UsageService } from './service.ts';

const AUTH = 'usage-token';
const headers = { 'x-daex-token': AUTH };

function setup(t: TestContext): { handle: DbHandle; app: ReturnType<typeof buildApp> } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-usage-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      // Windows 上 SQLite WAL 句柄可能短暂占用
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

test('价格表：精确/前缀匹配与兜底，USD/CNY 展示', () => {
  const exact = computeCost(
    { provider: 'openai', model: 'gpt-4o', promptTokens: 1_000_000, completionTokens: 0 },
    DEFAULT_PRICES,
  );
  assert.equal(exact.costMicroUsd, 2_500_000, '1M 输入 token × 2.5 USD');

  const prefixed = computeCost(
    { provider: 'openai', model: 'gpt-4o-2024-08-06', promptTokens: 1_000_000, completionTokens: 0 },
    DEFAULT_PRICES,
  );
  assert.equal(prefixed.priced, true, '带日期后缀应前缀匹配');

  const unknown = computeCost(
    { provider: 'nope', model: 'x', promptTokens: 1000, completionTokens: 0 },
    DEFAULT_PRICES,
  );
  assert.equal(unknown.priced, false, '未知模型应标记未定价');
  assert.ok(unknown.costMicroUsd > 0, '未知模型不能算 0 费用');

  assert.equal(formatMoney(1_500_000, 'USD'), '$1.50');
  assert.equal(formatMoney(1_500_000, 'CNY'), '¥10.80');
});

test('记录用量：cost 与价格表一致（±5%）', async (t) => {
  const { app } = setup(t);
  const promptTokens = 12_000;
  const completionTokens = 4_000;

  const res = await app.inject({
    method: 'POST',
    url: '/api/usage/records',
    headers,
    payload: {
      provider: 'openai',
      model: 'gpt-4o',
      promptTokens,
      completionTokens,
      agentId: 'agent-1',
      projectId: 'proj-1',
    },
  });
  assert.equal(res.statusCode, 201, res.body);

  const expected = promptTokens * 2.5 + completionTokens * 10; // micro-USD
  const actual = res.json().costMicroUsd as number;
  const diff = Math.abs(actual - expected) / expected;
  assert.ok(diff <= 0.05, `费用偏差 ${(diff * 100).toFixed(2)}% 超过 5%`);
});

test('按日聚合：同一天合并、跨天拆分', async (t) => {
  const { handle, app } = setup(t);
  const service = new UsageService(handle);

  const insert = (createdAt: string, promptTokens: number): void => {
    handle.sqlite
      .prepare(
        `insert into usage_records (id, provider, model, prompt_tokens, completion_tokens, total_tokens, cost_micro_usd, created_at)
         values (?, 'openai', 'gpt-4o', ?, 0, ?, ?, ?)`,
      )
      .run(`u-${createdAt}-${promptTokens}`, promptTokens, promptTokens, promptTokens, createdAt);
  };
  insert('2026-02-01T10:00:00.000Z', 100);
  insert('2026-02-01T23:00:00.000Z', 200);
  insert('2026-02-02T01:00:00.000Z', 300);

  const summary = service.summary({ groupBy: 'day' });
  const byDay = new Map(summary.buckets.map((bucket) => [bucket.key, bucket]));
  assert.equal(byDay.get('2026-02-01')?.promptTokens, 300);
  assert.equal(byDay.get('2026-02-02')?.promptTokens, 300);
  assert.equal(summary.total.promptTokens, 600);
  assert.equal(summary.buckets.length, 2);

  const top = await app.inject({ method: 'GET', url: '/api/usage/top?by=agent&limit=3', headers });
  assert.equal(top.statusCode, 200);
  assert.equal(Array.isArray(top.json().items), true);
});

test('预算：设置阈值、超限提示与 0 表示不限', async (t) => {
  const { app } = setup(t);

  const zero = await app.inject({ method: 'GET', url: '/api/usage/budget/check', headers });
  assert.equal(zero.json().allowed, true, '未设预算时不应拦截');

  await app.inject({
    method: 'POST',
    url: '/api/usage/records',
    headers,
    payload: { provider: 'openai', model: 'gpt-4o', promptTokens: 1_000_000, completionTokens: 0 },
  });

  const set = await app.inject({
    method: 'PUT',
    url: '/api/usage/budget',
    headers,
    payload: { limitMicroUsd: 1_000_000, currency: 'USD' },
  });
  assert.equal(set.statusCode, 200, set.body);

  const check = await app.inject({ method: 'GET', url: '/api/usage/budget/check', headers });
  assert.equal(check.json().allowed, false);
  assert.match(check.json().message, /超预算/);
  assert.ok(check.json().budget.ratio > 1);
});

test('价格覆盖：PUT 后新记录按新价计算', async (t) => {
  const { handle, app } = setup(t);

  const put = await app.inject({
    method: 'PUT',
    url: '/api/usage/prices',
    headers,
    payload: {
      provider: 'custom',
      model: 'cheap',
      inputMicroUsdPerToken: 1,
      outputMicroUsdPerToken: 2,
    },
  });
  assert.equal(put.statusCode, 200, put.body);

  const service = new UsageService(handle);
  const recorded = service.record({
    provider: 'custom',
    model: 'cheap',
    promptTokens: 100,
    completionTokens: 50,
  });
  assert.equal(recorded.costMicroUsd, 100 * 1 + 50 * 2);
  assert.equal(recorded.priced, true);

  const list = await app.inject({ method: 'GET', url: '/api/usage/prices' });
  assert.ok(list.json().items.some((price: { provider: string }) => price.provider === 'custom'));
});

test('非法 body：负 token / 缺 provider → 400', async (t) => {
  const { app } = setup(t);
  for (const payload of [
    { model: 'x', promptTokens: 1, completionTokens: 0 },
    { provider: 'openai', model: 'gpt-4o', promptTokens: -1, completionTokens: 0 },
  ]) {
    const res = await app.inject({ method: 'POST', url: '/api/usage/records', headers, payload });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().error.code, 'VALIDATION_ERROR');
  }
});
