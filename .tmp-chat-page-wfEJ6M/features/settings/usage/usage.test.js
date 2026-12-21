import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createUsageApi, money, topConsumers, trendBars, } from "./api.js";
const bucket = (key, costMicroUsd, runs = 1) => ({
    key,
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    costMicroUsd,
    runs,
});
test('money：USD/CNY 展示与小额精度', () => {
    assert.equal(money(1_500_000, 'USD'), '$1.50');
    assert.equal(money(1_500_000, 'CNY'), '¥10.80');
    assert.equal(money(1_000, 'USD'), '$0.0010');
});
test('trendBars：按日期升序、比例以最大值为 1', () => {
    const bars = trendBars([bucket('2026-02-02', 50), bucket('2026-02-01', 100)]);
    assert.deepEqual(bars.map((bar) => bar.key), ['2026-02-01', '2026-02-02']);
    assert.equal(bars[0]?.ratio, 1);
    assert.equal(bars[1]?.ratio, 0.5);
    assert.match(bars[0]?.label ?? '', /runs/);
});
test('topConsumers：按费用降序并截断', () => {
    const tops = topConsumers([bucket('a', 10), bucket('b', 30), bucket('c', 20)], 2);
    assert.deepEqual(tops.map((item) => item.key), ['b', 'c']);
});
test('createUsageApi：带 token、拼 groupBy、错误透出服务端 message', async () => {
    const calls = [];
    const api = createUsageApi({
        token: () => 'tok',
        fetchImpl: (async (input, init) => {
            calls.push({ url: String(input), headers: new Headers(init?.headers) });
            return new Response(JSON.stringify({ total: bucket('total', 1), buckets: [], groupBy: 'day' }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        }),
    });
    await api.summary('day');
    assert.equal(calls[0]?.url, '/api/usage/summary?groupBy=day');
    assert.equal(calls[0]?.headers.get('x-daex-token'), 'tok');
    const failing = createUsageApi({
        fetchImpl: (async () => new Response(JSON.stringify({ error: { message: '预算不足' } }), { status: 400 })),
    });
    await assert.rejects(failing.checkBudget(), /预算不足/);
});
test('dashboard：渲染总额/趋势条/预算告警，货币切换重渲染', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    const { mountUsageDashboard } = await import("./dashboard.js");
    const host = dom.window.document.querySelector('#host');
    let currencyCalls = 0;
    const fakeApi = {
        summary: async () => ({
            from: null,
            to: null,
            groupBy: 'day',
            total: bucket('total', 2_000_000, 3),
            buckets: [bucket('2026-02-01', 1_000_000), bucket('2026-02-02', 2_000_000)],
        }),
        top: async () => ({ by: 'agent', items: [bucket('agent-1', 2_000_000, 3)] }),
        budget: async () => {
            currencyCalls += 1;
            return {
                limitMicroUsd: 1_000_000,
                spentMicroUsd: 2_000_000,
                currency: 'USD',
                exceeded: true,
                ratio: 2,
            };
        },
    };
    await mountUsageDashboard(host, { api: fakeApi });
    const html = host.innerHTML;
    assert.match(html, /用量与成本/);
    assert.match(html, /\$2\.00/, '总额按 USD 展示');
    assert.match(html, /已超预算/, '超预算要有提示');
    assert.equal(host.querySelectorAll('.usage-bar').length, 2, '两个日期的趋势条');
    host.querySelector('#usage-currency').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(host.innerHTML, /¥14\.40/, '切到 CNY 后按汇率重渲染');
    assert.ok(currencyCalls >= 2);
});
//# sourceMappingURL=usage.test.js.map