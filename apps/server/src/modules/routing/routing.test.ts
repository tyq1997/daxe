import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { GatewayError } from '../gateway/types.ts';
import { ModelRouter, type ModelLookup } from './router.ts';
import { RoutingStore } from './store.ts';
import { RoutingError, type RouteRequest, type RoutingConfig } from './types.ts';

const AUTH = 'test-token';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-routing-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟
    }
  });
  return dir;
}

const lookup: ModelLookup = (provider, model) => {
  if (model === 'small') return { contextWindow: 8_000, price: { inputPerMTok: 1, outputPerMTok: 2 } };
  if (model === 'big') return { contextWindow: 200_000, price: { inputPerMTok: 5, outputPerMTok: 15 } };
  return undefined;
};

function config(overrides: Partial<RoutingConfig> = {}): RoutingConfig {
  return {
    version: 1,
    rules: [
      {
        id: 'default',
        target: { provider: 'deepseek', model: 'small' },
        fallback: [{ provider: 'deepseek', model: 'big' }],
        ...overrides.rules?.[0],
      },
    ],
    ...overrides,
  };
}

function routerWith(store: RoutingStore, complete: (target: { provider: string; model: string }) => Promise<unknown>) {
  return new ModelRouter({ store, lookup, complete: complete as never });
}

const request: RouteRequest = { estimatedInputTokens: 1_000, maxOutputTokens: 1_000 };

test('主模型 429 → 自动 fallback，结果标注 usedFallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-route-'));
  try {
    const store = new RoutingStore(join(dir, 'routing.json'));
    store.save(config());
    const calls: string[] = [];
    const router = routerWith(store, async (target) => {
      calls.push(target.model);
      if (target.model === 'small') throw new GatewayError('rate_limit', '429 too many requests');
      return { text: 'ok', model: target.model };
    });

    const result = await router.execute(request, (target) => (target.model === 'small'
      ? Promise.reject(new GatewayError('rate_limit', '429'))
      : Promise.resolve({ text: 'ok' })));

    assert.equal(result.usedFallback, true);
    assert.equal(result.model, 'big');
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0]?.code, 'rate_limit');
    assert.equal(calls.length, 0, '未使用注入的 complete 依赖（execute 走 call）');

    const hits = store.listHits();
    assert.equal(hits[0]?.usedFallback, true);
    assert.equal(hits[0]?.reason, 'fallback');
    assert.equal(hits[0]?.model, 'big');
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟
    }
  }
});

test('预算：预估成本超 maxCostUsd → BUDGET_EXCEEDED（含可读信息）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-budget-'));
  try {
    const store = new RoutingStore(join(dir, 'routing.json'));
    store.save({
      version: 1,
      rules: [
        {
          id: 'cheap',
          target: { provider: 'deepseek', model: 'big' },
          fallback: [],
          maxCostUsd: 0.001,
        },
      ],
    });
    const router = routerWith(store, async () => ({}));
    assert.throws(
      () => router.plan({ estimatedInputTokens: 100_000, maxOutputTokens: 10_000 }),
      (error: unknown) => {
        assert.ok(error instanceof RoutingError);
        assert.equal(error.code, 'BUDGET_EXCEEDED');
        assert.match(error.message, /超过预算/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('上下文超限：换大窗口模型，reason=context_window 且记录跳过原因', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-ctx-'));
  try {
    const store = new RoutingStore(join(dir, 'routing.json'));
    store.save(config());
    const router = routerWith(store, async () => ({}));
    const plan = router.plan({ estimatedInputTokens: 50_000, maxOutputTokens: 1_000 });
    assert.equal(plan.chain[0]?.model, 'big');
    assert.equal(plan.reason, 'context_window');
    assert.equal(plan.skipped[0]?.model, 'small');
    assert.match(plan.skipped[0]?.reason ?? '', /context_window/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('热加载：改文件即生效，无需重建 store/重启', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-hot-'));
  try {
    const path = join(dir, 'routing.json');
    writeFileSync(path, JSON.stringify(config()), 'utf8');
    const store = new RoutingStore(path);
    const router = routerWith(store, async () => ({}));
    assert.equal(router.plan(request).chain[0]?.model, 'small');

    // 覆盖写（mtime 变化）后同一实例立即读到新规则
    const next: RoutingConfig = {
      version: 1,
      rules: [{ id: 'r2', target: { provider: 'deepseek', model: 'big' }, fallback: [] }],
    };
    writeFileSync(path, JSON.stringify(next), 'utf8');
    assert.equal(store.get().rules[0]?.id, 'r2');
    assert.equal(router.plan(request).chain[0]?.model, 'big');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('鉴权错误不降级（换模型也没用），直接抛最后一个错误', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-auth-'));
  try {
    const store = new RoutingStore(join(dir, 'routing.json'));
    store.save(config());
    const router = routerWith(store, async () => ({}));
    const attempts: string[] = [];
    await assert.rejects(
      () =>
        router.execute(request, async (target) => {
          attempts.push(target.model);
          throw new GatewayError('auth', 'invalid api key');
        }),
      (error: unknown) => {
        assert.ok(error instanceof GatewayError);
        assert.equal(error.code, 'auth');
        assert.equal(error.status, 401);
        return true;
      },
    );
    assert.deepEqual(attempts, ['small'], 'auth 错误不应继续尝试 fallback');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP：PUT 保存 → GET 读到 → resolve 预演；非法配置 400、超预算 402', async (t) => {
  const dir = tempDir(t);
  const routingPath = join(dir, 'routing.json');
  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(dir, 'daex.db'),
      DAEX_ROUTING_PATH: routingPath,
    },
  });
  t.after(async () => {
    await app.close();
  });
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const saved = await app.inject({
    method: 'PUT',
    url: '/api/routing',
    headers,
    payload: {
      version: 1,
      rules: [
        {
          id: 'claude-agent',
          agentId: 'claude',
          target: { provider: 'anthropic', model: 'big', contextWindow: 200_000, price: { inputPerMTok: 5, outputPerMTok: 15 } },
          fallback: [],
          maxCostUsd: 0.1,
        },
      ],
    },
  });
  assert.equal(saved.statusCode, 200, saved.body);

  const got = await app.inject({ method: 'GET', url: '/api/routing', headers: { 'x-daex-token': AUTH } });
  assert.equal(got.statusCode, 200);
  assert.equal((got.json() as RoutingConfig).rules[0]?.id, 'claude-agent');

  const resolved = await app.inject({
    method: 'POST',
    url: '/api/routing/resolve',
    headers,
    payload: { agentId: 'claude', estimatedInputTokens: 1000, maxOutputTokens: 1000 },
  });
  assert.equal(resolved.statusCode, 200, resolved.body);
  const plan = resolved.json() as { ruleId: string; chain: Array<{ model: string }> };
  assert.equal(plan.ruleId, 'claude-agent');
  assert.equal(plan.chain[0]?.model, 'big');

  const overBudget = await app.inject({
    method: 'POST',
    url: '/api/routing/resolve',
    headers,
    payload: { agentId: 'claude', estimatedInputTokens: 100_000, maxOutputTokens: 10_000 },
  });
  assert.equal(overBudget.statusCode, 402, overBudget.body);
  assert.match(overBudget.body, /超过预算/);

  const invalid = await app.inject({
    method: 'PUT',
    url: '/api/routing',
    headers,
    payload: { version: 1, rules: [{ id: 'x', target: { provider: '', model: 'm' } }] },
  });
  assert.equal(invalid.statusCode, 400, invalid.body);

  // 热加载：直接改盘上文件，下一次 resolve 即生效
  const hot = {
    version: 1,
    rules: [{ id: 'hot', agentId: 'claude', target: { provider: 'deepseek', model: 'big', contextWindow: 200_000 } }],
  };
  writeFileSync(routingPath, JSON.stringify(hot), 'utf8');
  const afterHot = await app.inject({
    method: 'POST',
    url: '/api/routing/resolve',
    headers,
    payload: { agentId: 'claude', estimatedInputTokens: 10, maxOutputTokens: 10 },
  });
  assert.equal(afterHot.statusCode, 200, afterHot.body);
  assert.equal((afterHot.json() as { ruleId: string }).ruleId, 'hot');
});

test('hasRules：空配置 false，写入规则后 true（/v1 bypass 判断依据）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-hasrules-'));
  try {
    const store = new RoutingStore(join(dir, 'routing.json'));
    const router = routerWith(store, async () => ({}));
    assert.equal(router.hasRules(), false, '没有 routing.json 时不应启用路由');
    store.save({
      version: 1,
      rules: [{ id: 'r1', target: { provider: 'deepseek', model: 'small' }, fallback: [] }],
    });
    assert.equal(router.hasRules(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
