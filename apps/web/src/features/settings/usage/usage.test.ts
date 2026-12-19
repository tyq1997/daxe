import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import {
  budgetTone,
  buildUsageCsv,
  createUsageApi,
  formatDuration,
  formatEfficiencyCost,
  formatPercent,
  money,
  sortModelRows,
  topConsumers,
  trendBars,
  type BudgetApprovalView,
  type BudgetAuditEntry,
  type EfficiencyReport,
  type ModelEfficiency,
  type UsageBudgetView,
  type UsageBucket,
} from './api.ts';

const bucket = (key: string, costMicroUsd: number, runs = 1): UsageBucket => ({
  key,
  promptTokens: 10,
  completionTokens: 5,
  totalTokens: 15,
  costMicroUsd,
  runs,
});

const modelRow = (overrides: Partial<ModelEfficiency> = {}): ModelEfficiency => ({
  provider: 'openai',
  model: 'gpt-4o',
  key: 'openai/gpt-4o',
  agentName: 'Codex',
  completedIssues: 40,
  firstPassIssues: 38,
  firstPassRate: 0.95,
  reworkCount: 2,
  avgDurationMs: 540_000,
  avgCost: 2.8,
  totalCost: 112,
  totalCostUsd: 15.55,
  totalCostCny: 112,
  totalTokens: 50_000,
  promptTokens: 30_000,
  completionTokens: 20_000,
  runs: 40,
  pricedRuns: 40,
  unpricedRuns: 0,
  pricing: {
    status: 'priced',
    hasPrice: true,
    provider: 'openai',
    model: 'gpt-4o',
    note: null,
  },
  trend: [
    {
      date: '2026-12-17',
      completedIssues: 20,
      firstPassIssues: 19,
      firstPassRate: 0.95,
      reworkCount: 1,
      avgDurationMs: 540_000,
      avgCost: 2.8,
      totalCost: 56,
      totalCostUsd: 7.77,
      totalCostCny: 56,
      totalTokens: 25_000,
      promptTokens: 15_000,
      completionTokens: 10_000,
      runs: 20,
      pricedRuns: 20,
      unpricedRuns: 0,
    },
  ],
  ...overrides,
});

test('money：USD/CNY 展示与小额精度', () => {
  assert.equal(money(1_500_000, 'USD'), '$1.50');
  assert.equal(money(1_500_000, 'CNY'), '¥10.80');
  assert.equal(money(1_000, 'USD'), '$0.0010');
});

test('格式化工具：百分比、耗时、成本与三态预算判定', () => {
  assert.equal(formatPercent(0.857), '85.7%');
  assert.equal(formatPercent(0.9), '90%');
  assert.equal(formatDuration(720_000), '12 分钟');
  assert.equal(formatDuration(4_080_000), '1h 08m');
  assert.equal(formatEfficiencyCost(0.35, 'CNY'), '¥0.35');
  assert.equal(formatEfficiencyCost(0.0025, 'USD'), '$0.0025');

  assert.equal(budgetTone({ ratio: 0.62, thresholdRatio: 0.8, warning: false, blocked: false }), 'normal');
  assert.equal(budgetTone({ ratio: 0.84, thresholdRatio: 0.8, warning: true, blocked: false }), 'warning');
  assert.equal(budgetTone({ ratio: 1.04, thresholdRatio: 0.8, warning: true, blocked: true }), 'blocked');
});

test('sortModelRows 与 buildUsageCsv：排序与 UTF-8 BOM 导出', () => {
  const pricedLow = modelRow({ model: 'hy4-flash', key: 'hy/hy4-flash', completedIssues: 80, firstPassRate: 0.75, avgCost: 0.1 });
  const unpriced = modelRow({
    model: 'gemini-4-hydrogen',
    key: 'agy/gemini-4-hydrogen',
    completedIssues: 60,
    firstPassRate: 0.91,
    avgCost: 0,
    totalCost: 0,
    pricing: { status: 'estimated', hasPrice: false, provider: 'agy', model: 'gemini-4-hydrogen', note: '未配置单价' },
  });
  const byCompleted = sortModelRows([unpriced, pricedLow], 'completedIssues', 'desc');
  assert.deepEqual(byCompleted.map((r) => r.model), ['hy4-flash', 'gemini-4-hydrogen']);

  const byCost = sortModelRows([unpriced, pricedLow], 'avgCost', 'asc');
  assert.deepEqual(byCost.map((r) => r.model), ['hy4-flash', 'gemini-4-hydrogen']);

  const audit: BudgetAuditEntry[] = [
    {
      seq: 1,
      id: 'aud-1',
      event: 'budget.blocked',
      scope: 'project',
      scopeId: 'daxe-android',
      budgetId: 'bud-3',
      teamId: 'team-1',
      projectId: 'daxe-android',
      agentId: null,
      periodKey: '2026-12',
      decision: null,
      amountMicroUsd: null,
      spentMicroUsd: 7_222_222,
      limitMicroUsd: 6_944_444,
      currency: 'CNY',
      actorType: 'system',
      actorId: 'budget-guard',
      detail: '触发 100% 硬拦截',
      metadata: null,
      prevHash: '0',
      hash: 'abc',
      createdAt: '2026-12-18T10:00:00.000Z',
    },
  ];
  const csv = buildUsageCsv([pricedLow, unpriced], audit, 'CNY');
  assert.equal(csv.startsWith('\uFEFF'), true);
  assert.match(csv, /未配置单价/);
  assert.match(csv, /触发 100% 硬拦截/);
});

test('trendBars：按日期升序、比例以最大值为 1', () => {
  const bars = trendBars([bucket('2026-02-02', 50), bucket('2026-02-01', 100)]);
  assert.deepEqual(
    bars.map((bar) => bar.key),
    ['2026-02-01', '2026-02-02'],
  );
  assert.equal(bars[0]?.ratio, 1);
  assert.equal(bars[1]?.ratio, 0.5);
  assert.match(bars[0]?.label ?? '', /runs/);
});

test('topConsumers：按费用降序并截断', () => {
  const tops = topConsumers([bucket('a', 10), bucket('b', 30), bucket('c', 20)], 2);
  assert.deepEqual(
    tops.map((item) => item.key),
    ['b', 'c'],
  );
});

test('createUsageApi：带 token、拼 groupBy、错误透出服务端 message', async () => {
  const calls: Array<{ url: string; headers: Headers }> = [];
  const api = createUsageApi({
    token: () => 'tok',
    fetchImpl: (async (input: string, init?: RequestInit) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response(JSON.stringify({ total: bucket('total', 1), buckets: [], groupBy: 'day' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch,
  });

  await api.summary('day');
  assert.equal(calls[0]?.url, '/api/usage/summary?groupBy=day');
  assert.equal(calls[0]?.headers.get('x-daex-token'), 'tok');

  const failing = createUsageApi({
    fetchImpl: (async () =>
      new Response(JSON.stringify({ error: { message: '预算不足' } }), { status: 400 })) as unknown as typeof fetch,
  });
  await assert.rejects(failing.checkBudget(), /预算不足/);
});

test('dashboard（旧版兼容）：渲染总额/趋势条/预算告警，货币切换重渲染', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  globalThis.window = dom.window as unknown as Window & typeof globalThis;
  globalThis.document = dom.window.document as unknown as Document;

  const { mountUsageDashboard } = await import('./dashboard.ts');
  const host = dom.window.document.querySelector<HTMLElement>('#host')!;

  let currencyCalls = 0;
  const fakeApi = {
    summary: async () => ({
      from: null,
      to: null,
      groupBy: 'day' as const,
      total: bucket('total', 2_000_000, 3),
      buckets: [bucket('2026-02-01', 1_000_000), bucket('2026-02-02', 2_000_000)],
    }),
    top: async () => ({ by: 'agent', items: [bucket('agent-1', 2_000_000, 3)] }),
    budget: async () => {
      currencyCalls += 1;
      return {
        limitMicroUsd: 1_000_000,
        spentMicroUsd: 2_000_000,
        currency: 'USD' as const,
        exceeded: true,
        ratio: 2,
      };
    },
  } as unknown as ReturnType<typeof createUsageApi>;

  await mountUsageDashboard(host, { api: fakeApi });
  const html = host.innerHTML;
  assert.match(html, /用量与成本/);
  assert.match(html, /\$2\.00/, '总额按 USD 展示');
  assert.match(html, /已超预算/, '超预算要有提示');
  assert.equal(host.querySelectorAll('.usage-bar').length, 2, '两个日期的趋势条');

  (host.querySelector('#usage-currency') as HTMLButtonElement).click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(host.innerHTML, /¥14\.40/, '切到 CNY 后按汇率重渲染');
  assert.ok(currencyCalls >= 2);
});

test('dashboard（C2 成本与效率看板）：排序、未配置单价、80%/100% 预算卡与审批解锁闭环', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  globalThis.window = dom.window as unknown as Window & typeof globalThis;
  globalThis.document = dom.window.document as unknown as Document;

  const { mountUsageDashboard } = await import('./dashboard.ts');
  const host = dom.window.document.querySelector<HTMLElement>('#host')!;

  let unlocked = false;
  const decisions: Array<{ id: string; decision: string }> = [];
  const requestedCurrencies: string[] = [];

  const makeReport = (currency: 'CNY' | 'USD'): EfficiencyReport => ({
    from: null,
    to: null,
    currency,
    exchangeRate: 7.2,
    groupBy: 'model',
    totals: {
      completedIssues: 120,
      firstPassIssues: 103,
      firstPassRate: 0.858,
      reworkCount: 17,
      avgDurationMs: 744_000,
      avgCost: currency === 'CNY' ? 1.29 : 0.18,
      totalCost: currency === 'CNY' ? 155 : 21.53,
      totalCostUsd: 21.53,
      totalCostCny: 155,
      totalTokens: 180_000,
      promptTokens: 120_000,
      completionTokens: 60_000,
      runs: 120,
      pricedRuns: 80,
      unpricedRuns: 40,
    },
    models: [
      modelRow({ model: 'deepseek-v4', key: 'dsh/deepseek-v4', agentName: 'DSH', completedIssues: 80, firstPassRate: 0.86 }),
      modelRow({
        provider: 'agy',
        model: 'gemini-4-hydrogen',
        key: 'agy/gemini-4-hydrogen',
        agentName: '反重力',
        completedIssues: 40,
        firstPassRate: 0.91,
        avgCost: 0,
        totalCost: 0,
        pricing: { status: 'estimated', hasPrice: false, provider: 'agy', model: 'gemini-4-hydrogen', note: '未配置单价' },
      }),
    ],
    projects: [{ projectId: 'daxe', projectName: 'daxe', ...modelRow(), models: [], trend: [] }],
    agents: [{ ...modelRow(), agentId: 'agent-1', agentName: 'DSH', models: [] }],
    trend: [
      ...modelRow().trend,
      { ...modelRow().trend[0]!, date: '2026-12-18', firstPassRate: 0.82, totalCost: 62 },
    ],
    unpricedModels: ['agy/gemini-4-hydrogen'],
  });

  const makeBudget = (id: string, scope: 'team' | 'project', scopeId: string, ratio: number, blocked: boolean): UsageBudgetView => ({
    id,
    scope,
    scopeId,
    teamId: 'team-1',
    projectId: scope === 'project' ? scopeId : null,
    agentId: null,
    limitMicroUsd: 10_000_000,
    currency: 'CNY',
    period: 'monthly',
    periodStart: null,
    periodEnd: null,
    thresholdRatio: 0.8,
    warningThresholdMicroUsd: 8_000_000,
    remainingMicroUsd: blocked ? 0 : 2_000_000,
    spentMicroUsd: Math.round(10_000_000 * ratio),
    ratio,
    warning: ratio >= 0.8,
    exhausted: ratio >= 1,
    temporaryRelease: false,
    releaseUntil: null,
    releaseReason: null,
    blocked,
    note: null,
    updatedAt: '2026-12-18T10:00:00.000Z',
    currentPeriodStart: '2026-12-01T00:00:00.000Z',
    currentPeriodEnd: '2027-01-01T00:00:00.000Z',
    periodKey: '2026-12',
    message: blocked ? '已硬拦截' : '正常',
  });

  const fakeApi = {
    efficiency: async (query: { currency?: 'CNY' | 'USD' }) => {
      const curr = query.currency ?? 'CNY';
      requestedCurrencies.push(curr);
      return makeReport(curr);
    },
    budgets: async () => ({
      items: [
        makeBudget('b-team', 'team', 'team-1', 0.62, false),
        makeBudget('b-warn', 'project', 'daxe', 0.84, false),
        unlocked
          ? makeBudget('b-hard', 'project', 'daxe-android', 0.65, false)
          : makeBudget('b-hard', 'project', 'daxe-android', 1.04, true),
      ],
      warnings: [],
      blocked: [],
    }),
    budgetApprovals: async () => ({
      items: unlocked
        ? []
        : [
            {
              id: 'apr-209',
              budgetId: 'b-hard',
              teamId: 'team-1',
              projectId: 'daxe-android',
              agentId: null,
              scope: 'project',
              scopeId: 'daxe-android',
              periodKey: '2026-12',
              status: 'pending',
              kind: 'budget_unlock',
              reason: '达到 100% 硬拦截线',
              requestedLimitMicroUsd: 15_000_000,
              requestedExtraMicroUsd: 5_000_000,
              grantedExtraMicroUsd: 0,
              releaseUntil: null,
              releaseReason: null,
              spentMicroUsd: 10_400_000,
              requestedByType: 'system',
              requestedById: 'budget-guard',
              decidedByType: null,
              decidedById: null,
              decidedAt: null,
              createdAt: '2026-12-18T10:00:00.000Z',
              updatedAt: '2026-12-18T10:00:00.000Z',
            } satisfies BudgetApprovalView,
          ],
      total: unlocked ? 0 : 1,
    }),
    decideBudgetApproval: async (id: string, input: { decision: 'approved' | 'rejected' }) => {
      decisions.push({ id, decision: input.decision });
      unlocked = true;
      return {
        applied: true,
        resumed: true,
      };
    },
    budgetAudit: async () => ({
      items: [
        {
          seq: 1,
          id: 'aud-1',
          event: unlocked ? 'budget.approval_approved' : 'budget.blocked',
          scope: 'project',
          scopeId: 'daxe-android',
          budgetId: 'b-hard',
          teamId: 'team-1',
          projectId: 'daxe-android',
          agentId: null,
          periodKey: '2026-12',
          decision: unlocked ? 'approved' : null,
          amountMicroUsd: null,
          spentMicroUsd: 10_400_000,
          limitMicroUsd: 10_000_000,
          currency: 'CNY',
          actorType: 'user',
          actorId: 'local-admin',
          detail: unlocked ? '审批追加额度并恢复派单' : '100% 硬拦截生效',
          metadata: null,
          prevHash: '0',
          hash: 'h1',
          createdAt: '2026-12-18T10:00:00.000Z',
        },
      ],
      total: 1,
      limit: 30,
      offset: 0,
      verify: { valid: true, total: 1 },
    }),
    prices: async () => ({ items: [] }),
  } as unknown as ReturnType<typeof createUsageApi>;

  await mountUsageDashboard(host, { api: fakeApi, currency: 'CNY' });

  // 1. 验证效率表、未配置单价、SVG 80% 基线与三级预算卡片
  assert.match(host.innerHTML, /成本与效率分析/);
  assert.match(host.innerHTML, /未配置单价/);
  assert.ok(host.querySelector('[data-set-price-model="gemini-4-hydrogen"]'), '未配置单价模型有设单价入口');
  assert.ok(host.querySelector('svg [data-baseline="80%"]'), '首次通过率 SVG 包含 80% 参考基线');
  assert.equal(host.querySelectorAll('[data-budget-tone="normal"]').length, 1);
  assert.equal(host.querySelectorAll('[data-budget-tone="warning"]').length, 1);
  assert.equal(host.querySelectorAll('[data-budget-tone="blocked"]').length, 1);

  // 2. 点击币种切换至 USD
  host.querySelector<HTMLButtonElement>('[data-currency="USD"]')?.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(requestedCurrencies.includes('USD'));

  // 3. 点击硬拦截卡片审批按钮 -> 弹窗 -> 批准并恢复派单
  host.querySelector<HTMLButtonElement>('[data-open-approval="b-hard"]')?.click();
  assert.ok(host.querySelector('[data-approval-approve]'), '应弹出预算解锁审批弹窗');
  host.querySelector<HTMLButtonElement>('[data-approval-approve]')?.click();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.deepEqual(decisions, [{ id: 'apr-209', decision: 'approved' }]);
  assert.equal(host.querySelectorAll('[data-budget-tone="blocked"]').length, 0, '审批通过后硬拦截解除');
  assert.match(host.innerHTML, /审批通过并恢复/);
});
