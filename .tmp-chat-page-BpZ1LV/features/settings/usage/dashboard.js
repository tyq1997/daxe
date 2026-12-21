/**
 * `/settings/usage` 仪表盘（原生 DOM 版本，挂到 #settings-root）。
 * 数据：/api/usage/summary（按日趋势）+ /api/usage/top + /api/usage/budget。
 */
import { createUsageApi, money, topConsumers, trendBars } from "./api.js";
export async function mountUsageDashboard(host, options = {}) {
    const api = options.api ?? createUsageApi();
    let currency = options.currency ?? 'USD';
    const render = async () => {
        host.innerHTML = '<div class="usage-loading">加载用量…</div>';
        try {
            const [summary, top, budget] = await Promise.all([
                api.summary('day'),
                api.top('agent', 5),
                api.budget(),
            ]);
            const bars = trendBars(summary.buckets);
            const tops = topConsumers(top.items);
            const ratio = Math.min(100, Math.round(budget.ratio * 100));
            host.innerHTML = `
        <section class="usage-dashboard">
          <header class="usage-header">
            <h2>用量与成本</h2>
            <div class="usage-total">
              <span class="usage-total-value">${money(summary.total.costMicroUsd, currency)}</span>
              <span class="usage-total-meta">${summary.total.runs} runs · ${summary.total.totalTokens} tokens</span>
              <button type="button" class="ghost-btn" id="usage-currency">${currency === 'USD' ? '切到 CNY' : '切到 USD'}</button>
            </div>
          </header>

          <div class="usage-budget ${budget.exceeded ? 'is-exceeded' : ''}">
            <div class="usage-budget-label">
              预算 ${budget.limitMicroUsd > 0 ? money(budget.limitMicroUsd, currency) : '未设置'}
              · 已用 ${money(budget.spentMicroUsd, currency)}
            </div>
            <div class="usage-budget-bar"><span style="width:${ratio}%"></span></div>
            ${budget.exceeded ? '<p class="usage-warn">已超预算，运行前会提示</p>' : ''}
          </div>

          <div class="usage-chart" role="img" aria-label="按日成本趋势">
            ${bars
                .map((bar) => `<div class="usage-bar" title="${bar.label}" style="height:${Math.max(4, Math.round(bar.ratio * 100))}%"></div>`)
                .join('')}
          </div>

          <h3>Top 消耗（按智能体）</h3>
          <ul class="usage-top">
            ${tops.length === 0
                ? '<li class="usage-empty">还没有用量记录</li>'
                : tops
                    .map((item) => `<li><span class="usage-top-key">${item.key}</span><span>${money(item.costMicroUsd, currency)}</span><span class="usage-top-runs">${item.runs} runs</span></li>`)
                    .join('')}
          </ul>
        </section>`;
            host.querySelector('#usage-currency')?.addEventListener('click', () => {
                currency = currency === 'USD' ? 'CNY' : 'USD';
                void render();
            });
        }
        catch (error) {
            host.innerHTML = `<div class="usage-error">用量加载失败：${error.message}</div>`;
        }
    };
    await render();
}
//# sourceMappingURL=dashboard.js.map