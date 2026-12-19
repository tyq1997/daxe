/**
 * `/settings/usage` 与项目详情「成本与效率」看板（原生 DOM，复用统一 CSS Token）。
 */
import {
  budgetTone,
  buildUsageCsv,
  createUsageApi,
  DEFAULT_EXCHANGE_RATE,
  formatDuration,
  formatEfficiencyCost,
  formatPercent,
  money,
  resolveModelAgentLabel,
  sortModelRows,
  topConsumers,
  trendBars,
  type BudgetApprovalView,
  type BudgetAuditEntry,
  type BudgetPeriod,
  type BudgetScope,
  type Currency,
  type EfficiencyReport,
  type EfficiencySortKey,
  type EfficiencyTrendPoint,
  type ModelEfficiency,
  type PriceRow,
  type SortDirection,
  type UsageBudgetView,
} from './api.ts';

export type UsageTimeRange = '7d' | '30d' | 'month' | 'custom';

export interface UsageDashboardOptions {
  currency?: Currency;
  api?: ReturnType<typeof createUsageApi>;
  projectId?: string;
  projectName?: string;
  lockProject?: boolean;
  teamId?: string;
  projects?: Array<{ id: string; name: string }>;
  agents?: Array<{ id: string; name: string }>;
  initialRange?: UsageTimeRange;
}

interface DashboardState {
  currency: Currency;
  range: UsageTimeRange;
  customFrom: string;
  customTo: string;
  projectId: string;
  agentId: string;
  sortKey: EfficiencySortKey;
  sortDir: SortDirection;
  chartMode: 'bar' | 'line';
  selectedModelKey: string | null;
  modal:
    | { kind: 'approval'; budget: UsageBudgetView; approval: BudgetApprovalView | null }
    | { kind: 'budget'; budget?: UsageBudgetView }
    | { kind: 'pricing'; focusProvider?: string; focusModel?: string }
    | null;
  modalError: string;
  modalBusy: boolean;
  notice: string;
}

const AUDIT_EVENT_LABELS: Record<string, string> = {
  'budget.updated': '预算限额变更',
  'budget.removed': '预算策略删除',
  'budget.warning': '80% 软告警触发',
  'budget.blocked': '100% 硬拦截生效',
  'budget.approval_requested': '发起超限解锁审批',
  'budget.approval_approved': '审批通过并恢复',
  'budget.approval_rejected': '审批驳回',
  'budget.unlocked': '预算拦截已解除',
};

function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] ?? ch),
  );
}

function computeRangeDates(
  range: UsageTimeRange,
  customFrom: string,
  customTo: string,
): { from?: string; to?: string } {
  const now = new Date();
  if (range === '7d') {
    return {
      from: new Date(now.getTime() - 7 * 86_400_000).toISOString(),
      to: now.toISOString(),
    };
  }
  if (range === '30d') {
    return {
      from: new Date(now.getTime() - 30 * 86_400_000).toISOString(),
      to: now.toISOString(),
    };
  }
  if (range === 'month') {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    return { from: start.toISOString(), to: now.toISOString() };
  }
  return {
    ...(customFrom ? { from: `${customFrom}T00:00:00.000Z` } : {}),
    ...(customTo ? { to: `${customTo}T23:59:59.999Z` } : {}),
  };
}

function scopeLabel(scope: string, scopeId: string, projects: ReadonlyArray<{ id: string; name: string }>, agents: ReadonlyArray<{ id: string; name: string }>): string {
  if (scope === 'team') return `团队 · ${scopeId}`;
  if (scope === 'project') {
    const found = projects.find((p) => p.id === scopeId);
    return `项目 · ${found?.name ?? scopeId}`;
  }
  if (scope === 'agent') {
    const found = agents.find((a) => a.id === scopeId);
    return `智能体 · ${found?.name ?? scopeId}`;
  }
  return `${scope} · ${scopeId}`;
}

function microUsdFromDisplay(amount: number, currency: Currency): number {
  if (!Number.isFinite(amount) || amount < 0) return 0;
  const usd = currency === 'CNY' ? amount / DEFAULT_EXCHANGE_RATE : amount;
  return Math.round(usd * 1_000_000);
}

function displayFromMicroUsd(microUsd: number, currency: Currency): number {
  const usd = microUsd / 1_000_000;
  return currency === 'CNY' ? usd * DEFAULT_EXCHANGE_RATE : usd;
}

function triggerCsvDownload(filename: string, content: string): void {
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return;
  }
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function renderCostTrendSvg(
  points: readonly EfficiencyTrendPoint[],
  mode: 'bar' | 'line',
  currency: Currency,
): string {
  if (points.length === 0) {
    return '<div class="usage-empty-box"><span class="muted">当前筛选范围内暂无每日成本数据</span></div>';
  }
  const slice = points.slice(-14);
  const maxCost = Math.max(0.0001, ...slice.map((p) => p.totalCost));
  const width = 420;
  const baselineY = 120;
  const plotHeight = 92;
  const step = slice.length > 1 ? 356 / (slice.length - 1) : 0;

  if (mode === 'line') {
    const coords = slice.map((point, index) => {
      const x = slice.length === 1 ? 210 : Math.round(36 + index * step);
      const y = Math.round(baselineY - (point.totalCost / maxCost) * plotHeight);
      return { x, y, point };
    });
    const polyPoints = coords.map((c) => `${c.x},${c.y}`).join(' ');
    return `
      <svg class="usage-chart-svg" viewBox="0 0 ${width} 156" role="img" aria-label="每日成本趋势折线图">
        <line x1="28" y1="${baselineY}" x2="404" y2="${baselineY}" stroke="var(--border)" />
        <line x1="28" y1="${Math.round(baselineY - plotHeight / 2)}" x2="404" y2="${Math.round(baselineY - plotHeight / 2)}" stroke="var(--border)" stroke-dasharray="3 3" />
        <polyline fill="none" stroke="var(--usage-blue)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" points="${polyPoints}" />
        ${coords
          .map(
            (c) => `
          <circle cx="${c.x}" cy="${c.y}" r="4" fill="var(--panel)" stroke="var(--usage-blue)" stroke-width="2"
            data-cost-point="${esc(`${c.point.date} · ${formatEfficiencyCost(c.point.totalCost, currency)} · ${c.point.runs} 次执行`)}" />
          <text x="${c.x}" y="140" text-anchor="middle" font-size="10" fill="var(--subtle)">${esc(c.point.date.slice(5))}</text>`,
          )
          .join('')}
      </svg>`;
  }

  const slot = 368 / slice.length;
  const barWidth = Math.max(10, Math.min(28, Math.floor(slot * 0.62)));
  return `
    <svg class="usage-chart-svg" viewBox="0 0 ${width} 156" role="img" aria-label="每日成本趋势柱状图">
      <line x1="28" y1="${baselineY}" x2="404" y2="${baselineY}" stroke="var(--border)" />
      <line x1="28" y1="${Math.round(baselineY - plotHeight / 2)}" x2="404" y2="${Math.round(baselineY - plotHeight / 2)}" stroke="var(--border)" stroke-dasharray="3 3" />
      ${slice
        .map((point, index) => {
          const height = Math.max(4, Math.round((point.totalCost / maxCost) * plotHeight));
          const x = Math.round(32 + index * slot + (slot - barWidth) / 2);
          const y = baselineY - height;
          return `
            <rect class="usage-svg-bar" x="${x}" y="${y}" width="${barWidth}" height="${height}" rx="4" fill="var(--usage-blue)" opacity="0.86"
              data-cost-point="${esc(`${point.date} · ${formatEfficiencyCost(point.totalCost, currency)} · ${point.runs} 次执行`)}" />
            <text x="${x + barWidth / 2}" y="140" text-anchor="middle" font-size="10" fill="var(--subtle)">${esc(point.date.slice(5))}</text>`;
        })
        .join('')}
    </svg>`;
}

function renderPassRateTrendSvg(points: readonly EfficiencyTrendPoint[]): string {
  if (points.length === 0) {
    return '<div class="usage-empty-box"><span class="muted">当前筛选范围内暂无首次通过率趋势</span></div>';
  }
  const slice = points.slice(-14);
  const width = 420;
  const baselineY = 120;
  const plotHeight = 96;
  const ref80Y = Math.round(baselineY - 0.8 * plotHeight);
  const step = slice.length > 1 ? 356 / (slice.length - 1) : 0;

  const coords = slice.map((point, index) => {
    const x = slice.length === 1 ? 210 : Math.round(36 + index * step);
    const rate = Math.min(1, Math.max(0, point.firstPassRate));
    const y = Math.round(baselineY - rate * plotHeight);
    return { x, y, point };
  });

  return `
    <svg class="usage-chart-svg" viewBox="0 0 ${width} 156" role="img" aria-label="首次通过率趋势图（含 80% 参考基线）">
      <line x1="28" y1="${baselineY}" x2="404" y2="${baselineY}" stroke="var(--border)" />
      <line x1="28" y1="${ref80Y}" x2="404" y2="${ref80Y}" stroke="var(--warning)" stroke-dasharray="4 3" data-baseline="80%" />
      <text x="402" y="${ref80Y - 4}" text-anchor="end" font-size="10" fill="var(--warning)">80% 基线</text>
      <polyline fill="none" stroke="var(--success)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"
        points="${coords.map((c) => `${c.x},${c.y}`).join(' ')}" />
      ${coords
        .map(
          (c) => `
        <circle cx="${c.x}" cy="${c.y}" r="4" fill="var(--panel)" stroke="var(--success)" stroke-width="2"
          data-pass-point="${esc(`${c.point.date} · 通过率 ${formatPercent(c.point.firstPassRate)}（完成 ${c.point.completedIssues} / 一次通过 ${c.point.firstPassIssues} / 返修 ${c.point.reworkCount}）`)}" />
        <text x="${c.x}" y="140" text-anchor="middle" font-size="10" fill="var(--subtle)">${esc(c.point.date.slice(5))}</text>`,
        )
        .join('')}
    </svg>`;
}

export async function mountUsageDashboard(
  host: HTMLElement,
  options: UsageDashboardOptions = {},
): Promise<void> {
  const api = options.api ?? createUsageApi({ token: () => localStorage.getItem('daex.token') });

  // 兼容仅提供 summary/top/budget 的旧版 mock：避免破坏旧单测调用契约。
  if (typeof api.efficiency !== 'function') {
    await mountLegacyUsageDashboard(host, api, options.currency ?? 'USD');
    return;
  }

  const state: DashboardState = {
    currency: options.currency ?? 'CNY',
    range: options.initialRange ?? '30d',
    customFrom: '',
    customTo: '',
    projectId: options.projectId ?? '',
    agentId: '',
    sortKey: 'completedIssues',
    sortDir: 'desc',
    chartMode: 'bar',
    selectedModelKey: null,
    modal: null,
    modalError: '',
    modalBusy: false,
    notice: '',
  };

  let lastReport: EfficiencyReport | null = null;
  let lastBudgets: UsageBudgetView[] = [];
  let lastApprovals: BudgetApprovalView[] = [];
  let lastAudit: BudgetAuditEntry[] = [];
  let lastAuditVerified: boolean | undefined;
  let lastPrices: PriceRow[] = [];
  let lastOpener: HTMLElement | null = null;
  let destroyed = false;

  const projectCatalog = (): Array<{ id: string; name: string }> => {
    const map = new Map<string, string>();
    for (const item of options.projects ?? []) map.set(item.id, item.name);
    if (options.projectId) map.set(options.projectId, options.projectName ?? options.projectId);
    for (const proj of lastReport?.projects ?? []) {
      map.set(proj.projectId, proj.projectName ?? proj.projectId);
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  };

  const agentCatalog = (): Array<{ id: string; name: string }> => {
    const map = new Map<string, string>();
    for (const item of options.agents ?? []) map.set(item.id, item.name);
    for (const agent of lastReport?.agents ?? []) {
      map.set(agent.agentId, agent.agentName ?? agent.agentId);
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  };

  const fetchData = async (): Promise<void> => {
    const dates = computeRangeDates(state.range, state.customFrom, state.customTo);
    const [report, budgetsRes, approvalsRes, auditRes, pricesRes] = await Promise.all([
      api.efficiency({
        ...(options.teamId ? { teamId: options.teamId } : {}),
        ...(state.projectId ? { projectId: state.projectId } : {}),
        ...(state.agentId ? { agentId: state.agentId } : {}),
        ...(dates.from ? { from: dates.from } : {}),
        ...(dates.to ? { to: dates.to } : {}),
        currency: state.currency,
        exchangeRate: DEFAULT_EXCHANGE_RATE,
        groupBy: 'model',
      }),
      typeof api.budgets === 'function'
        ? api.budgets({
            ...(options.teamId ? { teamId: options.teamId } : {}),
            ...(state.projectId ? { projectId: state.projectId } : {}),
            ...(state.agentId ? { agentId: state.agentId } : {}),
          })
        : Promise.resolve({ items: [], warnings: [], blocked: [] }),
      typeof api.budgetApprovals === 'function'
        ? api.budgetApprovals({ status: 'pending', ...(options.teamId ? { teamId: options.teamId } : {}) })
        : Promise.resolve({ items: [], total: 0 }),
      typeof api.budgetAudit === 'function'
        ? api.budgetAudit({ ...(options.teamId ? { teamId: options.teamId } : {}), limit: 30 })
        : Promise.resolve({ items: [], total: 0, limit: 30, offset: 0, verify: undefined }),
      typeof api.prices === 'function'
        ? api.prices()
        : Promise.resolve({ items: [] }),
    ]);

    lastReport = report;
    lastBudgets = budgetsRes.items;
    lastApprovals = approvalsRes.items;
    lastAudit = auditRes.items;
    lastAuditVerified = auditRes.verify?.valid;
    lastPrices = pricesRes.items;
  };

  const renderModal = (): string => {
    if (!state.modal) return '';
    if (state.modal.kind === 'approval') {
      const { budget, approval } = state.modal;
      const projects = projectCatalog();
      const agents = agentCatalog();
      const pct = Math.round(budget.ratio * 100);
      const suggestedNewLimit = Math.max(
        displayFromMicroUsd(budget.limitMicroUsd, state.currency) * 1.5,
        displayFromMicroUsd(budget.spentMicroUsd, state.currency) + (state.currency === 'CNY' ? 30 : 5),
      ).toFixed(2);
      const tempStep = state.currency === 'CNY' ? '¥20' : '$3';

      return `
        <div class="usage-modal-mask" data-close-modal>
          <div class="usage-modal-box" role="dialog" aria-modal="true" aria-label="预算超限解锁审批">
            <strong style="font-size:15px;">预算超限解锁审批${approval ? ` · #${esc(approval.id.slice(0, 8))}` : ''}</strong>
            <div class="usage-modal-summary">
              <div>拦截作用域：<strong>${esc(scopeLabel(budget.scope, budget.scopeId, projects, agents))}</strong></div>
              <div>当前水位：<strong class="mono" style="color:var(--danger);">${esc(money(budget.spentMicroUsd, state.currency))} / ${esc(money(budget.limitMicroUsd, state.currency))}（${pct}% 已硬拦截）</strong></div>
              ${approval?.reason ? `<div>触发原因：${esc(approval.reason)}</div>` : ''}
            </div>
            <label class="usage-field">
              <span>审批追加后的新月度上限（${state.currency}）</span>
              <input class="usage-input mono" type="number" step="0.01" min="0" data-approval-new-limit value="${esc(suggestedNewLimit)}" />
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer;">
              <input type="checkbox" data-approval-temp-release />
              <span>改为单次临时放行 +${tempStep}（24 小时内恢复派单）</span>
            </label>
            <label class="usage-field">
              <span>审批备注</span>
              <input class="usage-input" type="text" data-approval-remark value="项目冲刺追加额度，批准恢复自动派单。" />
            </label>
            ${state.modalError ? `<p role="alert" style="margin:0;color:var(--danger);font-size:12px;">${esc(state.modalError)}</p>` : ''}
            <div style="display:flex;justify-content:flex-end;gap:8px;">
              <button type="button" class="usage-btn" data-close-modal ${state.modalBusy ? 'disabled' : ''}>取消</button>
              <button type="button" class="usage-btn" data-approval-reject ${state.modalBusy ? 'disabled' : ''}>驳回</button>
              <button type="button" class="usage-btn usage-btn--success" data-approval-approve ${state.modalBusy ? 'disabled' : ''}>批准追加额度并恢复派单</button>
            </div>
          </div>
        </div>`;
    }

    if (state.modal.kind === 'budget') {
      const existing = state.modal.budget;
      const defaultScope: BudgetScope =
        existing && existing.scope !== 'global'
          ? existing.scope
          : state.projectId
            ? 'project'
            : 'team';
      const defaultScopeId =
        existing?.scopeId ?? (defaultScope === 'project' ? state.projectId : options.teamId ?? 'default');
      const defaultLimit = existing
        ? displayFromMicroUsd(existing.limitMicroUsd, state.currency).toFixed(2)
        : state.currency === 'CNY'
          ? '200.00'
          : '30.00';

      return `
        <div class="usage-modal-mask" data-close-modal>
          <div class="usage-modal-box" role="dialog" aria-modal="true" aria-label="编辑预算限额">
            <strong style="font-size:15px;">${existing ? '调整预算限额' : '新增预算策略'}</strong>
            <label class="usage-field">
              <span>作用域</span>
              <select class="usage-select" data-budget-scope ${existing ? 'disabled' : ''}>
                <option value="team" ${defaultScope === 'team' ? 'selected' : ''}>团队预算</option>
                <option value="project" ${defaultScope === 'project' ? 'selected' : ''}>项目预算</option>
                <option value="agent" ${defaultScope === 'agent' ? 'selected' : ''}>智能体预算</option>
              </select>
            </label>
            <label class="usage-field">
              <span>作用域 ID（团队 / 项目 / 智能体 ID）</span>
              <input class="usage-input mono" type="text" data-budget-scope-id value="${esc(defaultScopeId)}" ${existing ? 'disabled' : ''} />
            </label>
            <label class="usage-field">
              <span>周期</span>
              <select class="usage-select" data-budget-period>
                <option value="monthly" ${(existing?.period ?? 'monthly') === 'monthly' ? 'selected' : ''}>按月（monthly）</option>
                <option value="custom" ${existing?.period === 'custom' ? 'selected' : ''}>自定义（custom）</option>
              </select>
            </label>
            <label class="usage-field">
              <span>预算上限（${state.currency}，0 表示不限）</span>
              <input class="usage-input mono" type="number" step="0.01" min="0" data-budget-limit value="${esc(defaultLimit)}" />
            </label>
            <label class="usage-field">
              <span>软告警阈值（%）</span>
              <input class="usage-input mono" type="number" min="1" max="100" data-budget-threshold value="${Math.round((existing?.thresholdRatio ?? 0.8) * 100)}" />
            </label>
            <label class="usage-field">
              <span>备注</span>
              <input class="usage-input" type="text" data-budget-note value="${esc(existing?.note ?? '')}" placeholder="例如：月度研发预算" />
            </label>
            ${state.modalError ? `<p role="alert" style="margin:0;color:var(--danger);font-size:12px;">${esc(state.modalError)}</p>` : ''}
            <div style="display:flex;justify-content:flex-end;gap:8px;">
              <button type="button" class="usage-btn" data-close-modal ${state.modalBusy ? 'disabled' : ''}>取消</button>
              <button type="button" class="usage-btn usage-btn--primary" data-save-budget ${state.modalBusy ? 'disabled' : ''}>保存预算策略</button>
            </div>
          </div>
        </div>`;
    }

    const modelRows = new Map<string, { provider: string; model: string; inputUsdPerM: number; outputUsdPerM: number; priced: boolean }>();
    for (const p of lastPrices) {
      modelRows.set(`${p.provider}/${p.model}`, {
        provider: p.provider,
        model: p.model,
        inputUsdPerM: p.inputMicroUsdPerToken,
        outputUsdPerM: p.outputMicroUsdPerToken,
        priced: true,
      });
    }
    for (const m of lastReport?.models ?? []) {
      const key = `${m.provider}/${m.model}`;
      if (!modelRows.has(key)) {
        modelRows.set(key, {
          provider: m.provider,
          model: m.model,
          inputUsdPerM: 0,
          outputUsdPerM: 0,
          priced: m.pricing.hasPrice,
        });
      }
    }
    if (state.modal.focusProvider && state.modal.focusModel) {
      const focusKey = `${state.modal.focusProvider}/${state.modal.focusModel}`;
      if (!modelRows.has(focusKey)) {
        modelRows.set(focusKey, {
          provider: state.modal.focusProvider,
          model: state.modal.focusModel,
          inputUsdPerM: 0,
          outputUsdPerM: 0,
          priced: false,
        });
      }
    }

    return `
      <div class="usage-modal-mask" data-close-modal>
        <div class="usage-modal-box" role="dialog" aria-modal="true" aria-label="模型单价配置">
          <strong style="font-size:15px;">模型单价配置（USD / 百万 Token）</strong>
          <p class="usage-subtitle" style="margin:0;">保存后立即按最新单价重算历史与当前成本；未配置单价的模型将显式标注「未配置单价」。</p>
          <div class="usage-table-wrap">
            <table class="usage-table">
              <thead>
                <tr><th>模型</th><th class="is-num">输入 ($/1M)</th><th class="is-num">输出 ($/1M)</th><th>操作</th></tr>
              </thead>
              <tbody>
                ${[...modelRows.values()]
                  .map(
                    (item) => `
                  <tr data-price-row="${esc(`${item.provider}/${item.model}`)}">
                    <td>
                      <strong>${esc(item.model)}</strong>
                      <div style="font-size:11px;color:var(--subtle);">${esc(item.provider)}${item.priced ? '' : ' · 未配置单价'}</div>
                    </td>
                    <td class="is-num"><input class="usage-input mono" style="width:82px;" type="number" step="0.01" min="0" data-price-input value="${item.inputUsdPerM}" /></td>
                    <td class="is-num"><input class="usage-input mono" style="width:82px;" type="number" step="0.01" min="0" data-price-output value="${item.outputUsdPerM}" /></td>
                    <td><button type="button" class="usage-btn usage-btn--sm usage-btn--primary" data-save-price-provider="${esc(item.provider)}" data-save-price-model="${esc(item.model)}">保存</button></td>
                  </tr>`,
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
          ${state.modalError ? `<p role="alert" style="margin:0;color:var(--danger);font-size:12px;">${esc(state.modalError)}</p>` : ''}
          <div style="display:flex;justify-content:flex-end;">
            <button type="button" class="usage-btn" data-close-modal>关闭</button>
          </div>
        </div>
      </div>`;
  };

  const paint = (): void => {
    if (destroyed || !lastReport) return;
    const report = lastReport;
    const projects = projectCatalog();
    const agents = agentCatalog();
    const sortedModels = sortModelRows(report.models, state.sortKey, state.sortDir, report.agents);
    const activeModel = state.selectedModelKey
      ? sortedModels.find((m) => m.key === state.selectedModelKey) ?? null
      : null;
    const trendPoints = activeModel ? activeModel.trend : report.trend;
    const sortArrow = (key: EfficiencySortKey): string =>
      state.sortKey === key ? (state.sortDir === 'asc' ? ' ▲' : ' ▼') : '';

    const primaryBudget = lastBudgets.find((b) => (state.projectId ? b.projectId === state.projectId : b.scope === 'team')) ?? lastBudgets[0];

    host.innerHTML = `
      <section class="usage-dashboard">
        <header class="usage-header">
          <div>
            <h1>成本与效率分析</h1>
            <p class="usage-subtitle">对标 Paperclip 预算治理：评估模型完成事项、首次通过率、平均耗时与单事项成本，支持 80% 软告警与 100% 硬拦截审批。</p>
          </div>
          <div class="usage-toolbar">
            <select class="usage-select" aria-label="筛选项目" data-filter-project ${options.lockProject ? 'disabled' : ''}>
              <option value="">全部项目</option>
              ${projects.map((p) => `<option value="${esc(p.id)}" ${state.projectId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
            </select>
            <select class="usage-select" aria-label="筛选时间范围" data-filter-range>
              <option value="7d" ${state.range === '7d' ? 'selected' : ''}>最近 7 天</option>
              <option value="30d" ${state.range === '30d' ? 'selected' : ''}>最近 30 天</option>
              <option value="month" ${state.range === 'month' ? 'selected' : ''}>本月</option>
              <option value="custom" ${state.range === 'custom' ? 'selected' : ''}>自定义</option>
            </select>
            ${
              state.range === 'custom'
                ? `<input class="usage-input" type="date" aria-label="开始日期" data-filter-from value="${esc(state.customFrom)}" />
                   <input class="usage-input" type="date" aria-label="结束日期" data-filter-to value="${esc(state.customTo)}" />`
                : ''
            }
            <select class="usage-select" aria-label="筛选智能体" data-filter-agent>
              <option value="">全部智能体</option>
              ${agents.map((a) => `<option value="${esc(a.id)}" ${state.agentId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
            </select>
            <div class="usage-seg" role="group" aria-label="币种切换">
              <button type="button" class="${state.currency === 'CNY' ? 'is-active' : ''}" data-currency="CNY">¥ CNY</button>
              <button type="button" class="${state.currency === 'USD' ? 'is-active' : ''}" data-currency="USD">$ USD</button>
            </div>
            <button type="button" class="usage-btn" data-open-pricing>模型单价设置</button>
            <button type="button" class="usage-btn" data-export-csv>导出 CSV</button>
          </div>
        </header>

        ${state.notice ? `<div class="usage-budget-notice usage-budget-notice--warn" role="status">${esc(state.notice)}</div>` : ''}

        <section class="usage-kpi-grid" aria-label="核心效率指标">
          <div class="usage-card usage-kpi-card">
            <span class="usage-kpi-label">完成事项总数</span>
            <span class="usage-kpi-val mono">${report.totals.completedIssues}</span>
            <span class="usage-kpi-sub">零返修一次通过 ${report.totals.firstPassIssues} 项</span>
          </div>
          <div class="usage-card usage-kpi-card">
            <span class="usage-kpi-label">综合首次通过率</span>
            <span class="usage-kpi-val mono">${formatPercent(report.totals.firstPassRate)}</span>
            <span class="usage-kpi-sub">累计返修 ${report.totals.reworkCount} 次</span>
          </div>
          <div class="usage-card usage-kpi-card">
            <span class="usage-kpi-label">平均单事项耗时</span>
            <span class="usage-kpi-val mono">${formatDuration(report.totals.avgDurationMs)}</span>
            <span class="usage-kpi-sub">共 ${report.totals.runs} 次执行 · ${report.totals.totalTokens.toLocaleString()} tokens</span>
          </div>
          <div class="usage-card usage-kpi-card">
            <span class="usage-kpi-label">周期已计价成本</span>
            <span class="usage-kpi-val mono">${formatEfficiencyCost(report.totals.totalCost, state.currency)}</span>
            <span class="usage-kpi-sub">${primaryBudget ? `预算上限 ${money(primaryBudget.limitMicroUsd, state.currency)}` : '未配置周期预算上限'}</span>
          </div>
        </section>

        <section class="usage-card usage-card--overflow">
          <div class="usage-card__head">
            <h2>模型效率对比表（点击表头排序）</h2>
            <span class="usage-kpi-sub">无目录单价的模型显式标注「未配置单价」，绝不误标为免费</span>
          </div>
          ${
            sortedModels.length === 0
              ? `<div class="usage-empty-box">
                  <strong>当前筛选条件下暂无模型执行数据</strong>
                  <span class="usage-kpi-sub">可尝试切换为「最近 30 天」或清除智能体筛选。</span>
                  <div><button type="button" class="usage-btn" data-reset-filters>重置筛选条件</button></div>
                </div>`
              : `<div class="usage-table-wrap">
                  <table class="usage-table">
                    <thead>
                      <tr>
                        <th class="is-sortable" tabindex="0" data-sort="model">模型${sortArrow('model')}</th>
                        <th class="is-sortable" tabindex="0" data-sort="agent">所属智能体${sortArrow('agent')}</th>
                        <th class="is-num is-sortable" tabindex="0" data-sort="completedIssues">完成事项${sortArrow('completedIssues')}</th>
                        <th class="is-num is-sortable" tabindex="0" data-sort="firstPassRate">首次通过率${sortArrow('firstPassRate')}</th>
                        <th class="is-num is-sortable" tabindex="0" data-sort="avgDurationMs">平均耗时${sortArrow('avgDurationMs')}</th>
                        <th class="is-num is-sortable" tabindex="0" data-sort="avgCost">平均成本${sortArrow('avgCost')}</th>
                        <th class="is-num is-sortable" tabindex="0" data-sort="totalCost">总成本${sortArrow('totalCost')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${sortedModels
                        .map((row) => {
                          const ratePct = Math.round(Math.min(100, Math.max(0, row.firstPassRate * 100)));
                          const barColor =
                            ratePct >= 85 ? 'var(--success)' : ratePct >= 70 ? 'var(--usage-blue)' : 'var(--warning)';
                          const badge =
                            row.completedIssues > 0 && ratePct >= 90
                              ? '<span class="usage-pill usage-pill--success">高通过率</span>'
                              : row.completedIssues > 0 && ratePct < 70
                                ? '<span class="usage-pill usage-pill--warning">高返修预警</span>'
                                : '';
                          const agentLabel = resolveModelAgentLabel(row, report.agents);
                          const selected = state.selectedModelKey === row.key;
                          return `
                            <tr class="${selected ? 'is-selected' : ''}" data-model-row="${esc(row.key)}">
                              <td>
                                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                                  <strong>${esc(row.model)}</strong>
                                  ${badge}
                                </div>
                                <div style="font-size:11px;color:var(--subtle);">${esc(row.provider)} · ${esc(row.key)}</div>
                              </td>
                              <td><span class="usage-pill">${esc(agentLabel)}</span></td>
                              <td class="is-num mono"><strong>${row.completedIssues}</strong></td>
                              <td class="is-num mono">
                                <span class="usage-mini-bar">
                                  <span class="usage-mini-bar__track"><span class="usage-mini-bar__fill" style="width:${ratePct}%;background:${barColor};"></span></span>
                                  <strong>${formatPercent(row.firstPassRate)}</strong>
                                </span>
                              </td>
                              <td class="is-num mono">${formatDuration(row.avgDurationMs)}</td>
                              <td class="is-num mono">
                                ${
                                  row.pricing.hasPrice
                                    ? formatEfficiencyCost(row.avgCost, state.currency)
                                    : `<span class="subtle">未配置单价</span> <button type="button" class="usage-btn usage-btn--sm" data-set-price-provider="${esc(row.provider)}" data-set-price-model="${esc(row.model)}">设单价</button>`
                                }
                              </td>
                              <td class="is-num mono">${row.pricing.hasPrice ? formatEfficiencyCost(row.totalCost, state.currency) : '<span class="subtle">未配置单价</span>'}</td>
                            </tr>`;
                        })
                        .join('')}
                    </tbody>
                  </table>
                </div>`
          }
        </section>

        <section class="usage-charts-grid">
          <div class="usage-card usage-card__pad">
            <div class="usage-chart-head">
              <strong>${activeModel ? `${esc(activeModel.model)} · ` : ''}每日成本走势</strong>
              <div class="usage-seg" role="group" aria-label="成本图类型">
                <button type="button" class="${state.chartMode === 'bar' ? 'is-active' : ''}" data-chart-mode="bar">柱状图</button>
                <button type="button" class="${state.chartMode === 'line' ? 'is-active' : ''}" data-chart-mode="line">折线图</button>
              </div>
            </div>
            ${renderCostTrendSvg(trendPoints, state.chartMode, state.currency)}
            <div class="usage-chart-tooltip" data-cost-tooltip>悬停柱条或圆点查看当日成本详情</div>
          </div>

          <div class="usage-card usage-card__pad">
            <div class="usage-chart-head">
              <strong>${activeModel ? `${esc(activeModel.model)} · ` : ''}首次通过率趋势（80% 参考基线）</strong>
              <span style="font-size:11.5px;color:var(--success);">当前 ${formatPercent(activeModel ? activeModel.firstPassRate : report.totals.firstPassRate)}</span>
            </div>
            ${renderPassRateTrendSvg(trendPoints)}
            <div class="usage-chart-tooltip" data-pass-tooltip>悬停节点查看当日完成数、一次通过数与返修数</div>
          </div>
        </section>

        <section style="display:grid;gap:10px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <h2 style="margin:0;font-size:15px;font-weight:650;">Paperclip 预算水位与拦截治理</h2>
            <button type="button" class="usage-btn" data-open-budget-new>+ 新增预算策略</button>
          </div>
          ${
            lastBudgets.length === 0
              ? `<div class="usage-empty-box">
                  <strong>尚未配置团队 / 项目 / 智能体预算策略</strong>
                  <span class="usage-kpi-sub">配置预算后将自动启用 80% 软告警通知与 100% 硬拦截保护。</span>
                  <div><button type="button" class="usage-btn usage-btn--primary" data-open-budget-new>立即配置预算</button></div>
                </div>`
              : `<div class="usage-budget-grid">
                  ${lastBudgets
                    .map((policy) => {
                      const tone = budgetTone(policy);
                      const pct = Math.round(policy.ratio * 100);
                      const fillWidth = Math.min(100, Math.max(0, pct));
                      const fillColor =
                        tone === 'blocked' ? 'var(--danger)' : tone === 'warning' ? 'var(--warning)' : 'var(--success)';
                      const pillClass =
                        tone === 'blocked' ? 'usage-pill--danger' : tone === 'warning' ? 'usage-pill--warning' : 'usage-pill--success';
                      const pillText =
                        tone === 'blocked'
                          ? `已硬拦截 · ${pct}%`
                          : tone === 'warning'
                            ? `预警 · 已达 ${pct}%`
                            : `正常 · ${pct}%`;

                      return `
                        <article class="usage-card usage-budget-card ${tone === 'blocked' ? 'is-hard' : tone === 'warning' ? 'is-warn' : ''}" data-budget-id="${esc(policy.id)}" data-budget-tone="${tone}">
                          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                            <strong>${esc(scopeLabel(policy.scope, policy.scopeId, projects, agents))}</strong>
                            <span class="usage-pill ${pillClass}"><span class="usage-pill__dot"></span>${pillText}</span>
                          </div>
                          <div class="mono" style="font-size:16px;font-weight:700;">
                            ${esc(money(policy.spentMicroUsd, state.currency))}
                            <span class="muted" style="font-size:12px;font-weight:400;">/ ${policy.limitMicroUsd > 0 ? esc(money(policy.limitMicroUsd, state.currency)) : '不限'}</span>
                          </div>
                          <div class="usage-water-track"><div class="usage-water-fill" style="width:${fillWidth}%;background:${fillColor};"></div></div>
                          ${
                            tone === 'blocked'
                              ? `<div class="usage-budget-notice usage-budget-notice--hard">已达 100% 硬拦截线，自动轮巡与新派单已暂停</div>
                                 <div style="display:flex;gap:8px;flex-wrap:wrap;">
                                   <button type="button" class="usage-btn usage-btn--sm usage-btn--danger" data-open-approval="${esc(policy.id)}">去审批追加额度并恢复派单</button>
                                   <button type="button" class="usage-btn usage-btn--sm" data-edit-budget="${esc(policy.id)}">调整限额</button>
                                 </div>`
                              : tone === 'warning'
                                ? `<div class="usage-budget-notice usage-budget-notice--warn">已触发 80% 预算告警通知，新派单仍正常放行</div>
                                   <div style="display:flex;justify-content:flex-end;">
                                     <button type="button" class="usage-btn usage-btn--sm" data-edit-budget="${esc(policy.id)}">调整限额</button>
                                   </div>`
                                : `<div style="display:flex;align-items:center;justify-content:space-between;">
                                     <span class="usage-kpi-sub">${policy.period === 'monthly' ? '本月周期' : '自定义周期'} · 告警线 ${Math.round(policy.thresholdRatio * 100)}%</span>
                                     <button type="button" class="usage-btn usage-btn--sm" data-edit-budget="${esc(policy.id)}">调整限额</button>
                                   </div>`
                          }
                        </article>`;
                    })
                    .join('')}
                </div>`
          }
        </section>

        <section class="usage-card usage-card--overflow">
          <div class="usage-card__head">
            <h3>预算与审批审计流水（不可篡改）</h3>
            <div style="display:flex;align-items:center;gap:8px;">
              ${
                lastAuditVerified !== undefined
                  ? `<span class="usage-pill ${lastAuditVerified ? 'usage-pill--success' : 'usage-pill--danger'}">${lastAuditVerified ? '哈希链校验通过' : '哈希链异常'}</span>`
                  : ''
              }
              <button type="button" class="usage-btn usage-btn--sm" data-export-audit>导出审计</button>
            </div>
          </div>
          ${
            lastAudit.length === 0
              ? '<div class="usage-empty-box"><span class="muted">暂无预算变更或拦截审计记录</span></div>'
              : `<div class="usage-table-wrap">
                  <table class="usage-table">
                    <thead><tr><th>时间</th><th>作用域</th><th>事件类型</th><th>操作人</th><th>变更与说明</th></tr></thead>
                    <tbody>
                      ${lastAudit
                        .map(
                          (entry) => `
                        <tr>
                          <td class="mono" style="color:var(--subtle);white-space:nowrap;">${esc(entry.createdAt.slice(0, 19).replace('T', ' '))}</td>
                          <td>${esc(scopeLabel(entry.scope, entry.scopeId, projects, agents))}</td>
                          <td><strong>${esc(AUDIT_EVENT_LABELS[entry.event] ?? entry.event)}</strong></td>
                          <td>${esc(entry.actorId)}</td>
                          <td class="muted">${esc(entry.detail ?? '—')}</td>
                        </tr>`,
                        )
                        .join('')}
                    </tbody>
                  </table>
                </div>`
          }
        </section>
        ${renderModal()}
      </section>
    `;

    bindEvents();
  };

  const closeModal = (): void => {
    state.modal = null;
    state.modalError = '';
    state.modalBusy = false;
    paint();
    lastOpener?.focus();
    lastOpener = null;
  };

  const reload = async (): Promise<void> => {
    host.innerHTML = `
      <section class="usage-dashboard">
        <div class="usage-skeleton" aria-busy="true" aria-label="正在加载成本与效率看板">
          <div class="usage-skeleton-line" style="width:32%;"></div>
          <div class="usage-skeleton-line" style="width:100%;height:72px;"></div>
          <div class="usage-skeleton-line" style="width:100%;height:140px;"></div>
        </div>
      </section>`;
    try {
      await fetchData();
      paint();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      host.innerHTML = `
        <section class="usage-dashboard">
          <div class="usage-error-box" role="alert">
            <strong>成本与效率看板加载失败</strong>
            <p style="margin:0;color:var(--muted);">无法获取用量效率或预算数据，请检查服务端连接后重试。</p>
            <details style="font-size:12px;color:var(--subtle);">
              <summary>展开技术细节</summary>
              <pre class="mono" style="white-space:pre-wrap;margin:6px 0 0;">${esc(message)}</pre>
            </details>
            <div><button type="button" class="usage-btn usage-btn--primary" data-retry-load>重试加载</button></div>
          </div>
        </section>`;
      host.querySelector('[data-retry-load]')?.addEventListener('click', () => {
        void reload();
      });
    }
  };

  const bindEvents = (): void => {
    host.querySelector<HTMLSelectElement>('[data-filter-project]')?.addEventListener('change', (e) => {
      state.projectId = (e.currentTarget as HTMLSelectElement).value;
      state.selectedModelKey = null;
      void reload();
    });

    host.querySelector<HTMLSelectElement>('[data-filter-range]')?.addEventListener('change', (e) => {
      state.range = (e.currentTarget as HTMLSelectElement).value as UsageTimeRange;
      if (state.range !== 'custom') void reload();
      else paint();
    });

    host.querySelector<HTMLInputElement>('[data-filter-from]')?.addEventListener('change', (e) => {
      state.customFrom = (e.currentTarget as HTMLInputElement).value;
      if (state.customFrom && state.customTo) void reload();
    });

    host.querySelector<HTMLInputElement>('[data-filter-to]')?.addEventListener('change', (e) => {
      state.customTo = (e.currentTarget as HTMLInputElement).value;
      if (state.customFrom && state.customTo) void reload();
    });

    host.querySelector<HTMLSelectElement>('[data-filter-agent]')?.addEventListener('change', (e) => {
      state.agentId = (e.currentTarget as HTMLSelectElement).value;
      state.selectedModelKey = null;
      void reload();
    });

    host.querySelectorAll<HTMLButtonElement>('[data-currency]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset['currency'] as Currency;
        if (next && next !== state.currency) {
          state.currency = next;
          void reload();
        }
      });
    });

    host.querySelector('[data-reset-filters]')?.addEventListener('click', () => {
      if (!options.lockProject) state.projectId = '';
      state.agentId = '';
      state.range = '30d';
      state.selectedModelKey = null;
      void reload();
    });

    host.querySelectorAll<HTMLElement>('[data-sort]').forEach((th) => {
      const toggleSort = () => {
        const key = th.dataset['sort'] as EfficiencySortKey;
        if (!key) return;
        if (state.sortKey === key) {
          state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          state.sortKey = key;
          state.sortDir = key === 'model' || key === 'agent' ? 'asc' : 'desc';
        }
        paint();
      };
      th.addEventListener('click', toggleSort);
      th.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleSort();
        }
      });
    });

    host.querySelectorAll<HTMLElement>('[data-model-row]').forEach((tr) => {
      tr.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        const key = tr.dataset['modelRow'] ?? null;
        state.selectedModelKey = state.selectedModelKey === key ? null : key;
        paint();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-chart-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.chartMode = (btn.dataset['chartMode'] as 'bar' | 'line') ?? 'bar';
        paint();
      });
    });

    const costTip = host.querySelector<HTMLElement>('[data-cost-tooltip]');
    host.querySelectorAll<SVGElement>('[data-cost-point]').forEach((el) => {
      el.addEventListener('mouseenter', () => {
        if (costTip) costTip.textContent = el.getAttribute('data-cost-point') ?? '';
      });
    });

    const passTip = host.querySelector<HTMLElement>('[data-pass-tooltip]');
    host.querySelectorAll<SVGElement>('[data-pass-point]').forEach((el) => {
      el.addEventListener('mouseenter', () => {
        if (passTip) passTip.textContent = el.getAttribute('data-pass-point') ?? '';
      });
    });

    host.querySelector('[data-export-csv]')?.addEventListener('click', () => {
      if (!lastReport) return;
      const csv = buildUsageCsv(lastReport.models, lastAudit, state.currency, lastReport.agents);
      triggerCsvDownload('usage-efficiency-report.csv', csv);
      state.notice = '已导出 UTF-8 BOM 格式 CSV 报表';
      paint();
    });

    host.querySelector('[data-export-audit]')?.addEventListener('click', () => {
      const csv = buildUsageCsv([], lastAudit, state.currency, lastReport?.agents ?? []);
      triggerCsvDownload('usage-budget-audit.csv', csv);
      state.notice = '已导出 UTF-8 BOM 格式预算审计 CSV';
      paint();
    });

    host.querySelector('[data-open-pricing]')?.addEventListener('click', (e) => {
      lastOpener = e.currentTarget as HTMLElement;
      state.modal = { kind: 'pricing' };
      state.modalError = '';
      paint();
    });

    host.querySelectorAll<HTMLButtonElement>('[data-set-price-provider]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        lastOpener = btn;
        state.modal = {
          kind: 'pricing',
          focusProvider: btn.dataset['setPriceProvider'],
          focusModel: btn.dataset['setPriceModel'],
        };
        state.modalError = '';
        paint();
      });
    });

    host.querySelectorAll<HTMLElement>('[data-open-budget-new]').forEach((btn) => {
      btn.addEventListener('click', () => {
        lastOpener = btn;
        state.modal = { kind: 'budget' };
        state.modalError = '';
        paint();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-edit-budget]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const budget = lastBudgets.find((b) => b.id === btn.dataset['editBudget']);
        if (!budget) return;
        lastOpener = btn;
        state.modal = { kind: 'budget', budget };
        state.modalError = '';
        paint();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-open-approval]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const budget = lastBudgets.find((b) => b.id === btn.dataset['openApproval']);
        if (!budget) return;
        const approval = lastApprovals.find((a) => a.budgetId === budget.id) ?? null;
        lastOpener = btn;
        state.modal = { kind: 'approval', budget, approval };
        state.modalError = '';
        paint();
      });
    });

    host.querySelectorAll<HTMLElement>('[data-close-modal]').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target === el || el.tagName === 'BUTTON') closeModal();
      });
    });

    host.querySelector('[data-approval-approve]')?.addEventListener('click', async () => {
      if (state.modal?.kind !== 'approval') return;
      const { budget, approval } = state.modal;
      const newLimitInput = Number(host.querySelector<HTMLInputElement>('[data-approval-new-limit]')?.value ?? '0');
      const tempRelease = Boolean(host.querySelector<HTMLInputElement>('[data-approval-temp-release]')?.checked);
      const remark = host.querySelector<HTMLInputElement>('[data-approval-remark]')?.value.trim() || '批准恢复派单';
      state.modalBusy = true;
      state.modalError = '';
      paint();
      try {
        if (approval && typeof api.decideBudgetApproval === 'function') {
          const newLimitMicroUsd = microUsdFromDisplay(newLimitInput, state.currency);
          const additionalLimitMicroUsd = Math.max(0, newLimitMicroUsd - budget.limitMicroUsd);
          await api.decideBudgetApproval(approval.id, {
            decision: 'approved',
            ...(tempRelease
              ? { releaseUntil: new Date(Date.now() + 24 * 3600_000).toISOString(), releaseReason: remark }
              : { additionalLimitMicroUsd: Math.max(additionalLimitMicroUsd, 1_000_000), releaseReason: remark }),
          });
        } else if (budget.scope !== 'global') {
          await api.setBudgetPolicy({
            scope: budget.scope,
            scopeId: budget.scopeId,
            ...(budget.teamId ? { teamId: budget.teamId } : {}),
            limitMicroUsd: microUsdFromDisplay(newLimitInput, state.currency),
            currency: state.currency,
            period: budget.period,
            note: remark,
          });
        }
        state.modal = null;
        state.modalBusy = false;
        state.notice = '预算审批已通过，拦截已解除并写入审计流水';
        await reload();
      } catch (err) {
        state.modalBusy = false;
        state.modalError = err instanceof Error ? err.message : '审批提交失败';
        paint();
      }
    });

    host.querySelector('[data-approval-reject]')?.addEventListener('click', async () => {
      if (state.modal?.kind !== 'approval') return;
      const { approval } = state.modal;
      const remark = host.querySelector<HTMLInputElement>('[data-approval-remark]')?.value.trim() || '审批驳回';
      if (!approval || typeof api.decideBudgetApproval !== 'function') {
        closeModal();
        return;
      }
      state.modalBusy = true;
      state.modalError = '';
      paint();
      try {
        await api.decideBudgetApproval(approval.id, {
          decision: 'rejected',
          releaseReason: remark,
        });
        state.modal = null;
        state.modalBusy = false;
        state.notice = '已驳回本次预算追加申请，保持硬拦截状态';
        await reload();
      } catch (err) {
        state.modalBusy = false;
        state.modalError = err instanceof Error ? err.message : '驳回失败';
        paint();
      }
    });

    host.querySelector('[data-save-budget]')?.addEventListener('click', async () => {
      if (state.modal?.kind !== 'budget') return;
      const scope = (host.querySelector<HTMLSelectElement>('[data-budget-scope]')?.value ?? 'team') as BudgetScope;
      const scopeId = host.querySelector<HTMLInputElement>('[data-budget-scope-id]')?.value.trim() ?? '';
      const period = (host.querySelector<HTMLSelectElement>('[data-budget-period]')?.value ?? 'monthly') as BudgetPeriod;
      const limitNum = Number(host.querySelector<HTMLInputElement>('[data-budget-limit]')?.value ?? '0');
      const thresholdPct = Number(host.querySelector<HTMLInputElement>('[data-budget-threshold]')?.value ?? '80');
      const note = host.querySelector<HTMLInputElement>('[data-budget-note]')?.value.trim() ?? '';
      if (!scopeId) {
        state.modalError = '请填写作用域 ID';
        paint();
        return;
      }
      state.modalBusy = true;
      state.modalError = '';
      paint();
      try {
        const now = new Date();
        await api.setBudgetPolicy({
          scope,
          scopeId,
          ...(options.teamId ? { teamId: options.teamId } : {}),
          limitMicroUsd: microUsdFromDisplay(limitNum, state.currency),
          currency: state.currency,
          period,
          ...(period === 'custom'
            ? {
                periodStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(),
                periodEnd: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString(),
              }
            : {}),
          thresholdRatio: Math.min(1, Math.max(0.01, thresholdPct / 100)),
          ...(note ? { note } : {}),
        });
        state.modal = null;
        state.modalBusy = false;
        state.notice = '预算策略已保存';
        await reload();
      } catch (err) {
        state.modalBusy = false;
        state.modalError = err instanceof Error ? err.message : '保存预算失败';
        paint();
      }
    });

    host.querySelectorAll<HTMLButtonElement>('[data-save-price-provider]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const provider = btn.dataset['savePriceProvider'] ?? '';
        const model = btn.dataset['savePriceModel'] ?? '';
        const row = btn.closest('tr');
        const inputVal = Number(row?.querySelector<HTMLInputElement>('[data-price-input]')?.value ?? '0');
        const outputVal = Number(row?.querySelector<HTMLInputElement>('[data-price-output]')?.value ?? '0');
        state.modalBusy = true;
        state.modalError = '';
        paint();
        try {
          await api.setPrice({
            provider,
            model,
            inputMicroUsdPerToken: Math.max(0, inputVal),
            outputMicroUsdPerToken: Math.max(0, outputVal),
          });
          state.modalBusy = false;
          state.notice = `已更新 ${provider}/${model} 单价并重算成本`;
          await reload();
        } catch (err) {
          state.modalBusy = false;
          state.modalError = err instanceof Error ? err.message : '保存单价失败';
          paint();
        }
      });
    });
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && state.modal) {
      event.preventDefault();
      closeModal();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  await reload();
}

async function mountLegacyUsageDashboard(
  host: HTMLElement,
  api: ReturnType<typeof createUsageApi>,
  initialCurrency: Currency,
): Promise<void> {
  let currency: Currency = initialCurrency;
  const render = async (): Promise<void> => {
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
            <div class="usage-budget-label">预算 ${budget.limitMicroUsd > 0 ? money(budget.limitMicroUsd, currency) : '未设置'} · 已用 ${money(budget.spentMicroUsd, currency)}</div>
            <div class="usage-budget-bar"><span style="width:${ratio}%"></span></div>
            ${budget.exceeded ? '<p class="usage-warn">已超预算，运行前会提示</p>' : ''}
          </div>
          <div class="usage-chart" role="img" aria-label="按日成本趋势">
            ${bars.map((bar) => `<div class="usage-bar" title="${bar.label}" style="height:${Math.max(4, Math.round(bar.ratio * 100))}%"></div>`).join('')}
          </div>
          <h3>Top 消耗（按智能体）</h3>
          <ul class="usage-top">
            ${tops.length === 0 ? '<li class="usage-empty">还没有用量记录</li>' : tops.map((item) => `<li><span class="usage-top-key">${item.key}</span><span>${money(item.costMicroUsd, currency)}</span><span class="usage-top-runs">${item.runs} runs</span></li>`).join('')}
          </ul>
        </section>`;
      host.querySelector('#usage-currency')?.addEventListener('click', () => {
        currency = currency === 'USD' ? 'CNY' : 'USD';
        void render();
      });
    } catch (error) {
      host.innerHTML = `<div class="usage-error">用量加载失败：${(error as Error).message}</div>`;
    }
  };
  await render();
}
