import { fetchWithSession } from '../../../lib/session-fetch.ts';
/** 用量仪表盘与成本效率 API 客户端（同源，带 x-daex-token）。 */

export type UsageGroupBy = 'day' | 'provider' | 'model' | 'agent' | 'project';
export type Currency = 'USD' | 'CNY';
export type BudgetScope = 'team' | 'project' | 'agent';
export type BudgetPeriod = 'monthly' | 'custom';
export type EfficiencySortKey =
  | 'model'
  | 'agent'
  | 'completedIssues'
  | 'firstPassRate'
  | 'avgDurationMs'
  | 'avgCost'
  | 'totalCost';
export type SortDirection = 'asc' | 'desc';

export interface UsageBucket {
  key: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costMicroUsd: number;
  runs: number;
}

export interface UsageSummary {
  from: string | null;
  to: string | null;
  groupBy: UsageGroupBy;
  total: UsageBucket;
  buckets: UsageBucket[];
}

export interface BudgetStatus {
  limitMicroUsd: number;
  spentMicroUsd: number;
  currency: Currency;
  exceeded: boolean;
  ratio: number;
  teamId?: string;
  scope?: 'global' | 'team';
  exhausted?: boolean;
}

export interface PriceRow {
  provider: string;
  model: string;
  inputMicroUsdPerToken: number;
  outputMicroUsdPerToken: number;
}

export interface EfficiencyMetrics {
  completedIssues: number;
  firstPassIssues: number;
  firstPassRate: number;
  reworkCount: number;
  avgDurationMs: number;
  avgCost: number;
  totalCost: number;
  totalCostUsd: number;
  totalCostCny: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  runs: number;
  pricedRuns: number;
  unpricedRuns: number;
}

export interface ModelPricingView {
  status: 'priced' | 'estimated';
  hasPrice: boolean;
  provider: string;
  model: string;
  note: string | null;
}

export interface EfficiencyTrendPoint extends EfficiencyMetrics {
  date: string;
}

export interface ModelEfficiency extends EfficiencyMetrics {
  provider: string;
  model: string;
  key: string;
  agentId?: string | null;
  agentName?: string | null;
  pricing: ModelPricingView;
  trend: EfficiencyTrendPoint[];
}

export interface ProjectEfficiency extends EfficiencyMetrics {
  projectId: string;
  projectName: string | null;
  models: ModelEfficiency[];
  trend: EfficiencyTrendPoint[];
}

export interface AgentEfficiency extends EfficiencyMetrics {
  agentId: string;
  agentName: string | null;
  models: ModelEfficiency[];
}

export interface EfficiencyReport {
  from: string | null;
  to: string | null;
  currency: Currency;
  exchangeRate: number;
  groupBy: 'model' | 'project' | 'agent';
  totals: EfficiencyMetrics;
  models: ModelEfficiency[];
  projects: ProjectEfficiency[];
  agents: AgentEfficiency[];
  trend: EfficiencyTrendPoint[];
  unpricedModels: string[];
}

export interface EfficiencyQuery {
  from?: string;
  to?: string;
  agentId?: string;
  projectId?: string;
  teamId?: string;
  currency?: Currency;
  exchangeRate?: number;
  groupBy?: 'model' | 'project' | 'agent';
}

export interface UsageBudgetView {
  id: string;
  scope: BudgetScope | 'global';
  scopeId: string;
  teamId: string | null;
  projectId: string | null;
  agentId: string | null;
  limitMicroUsd: number;
  currency: Currency;
  period: BudgetPeriod;
  periodStart: string | null;
  periodEnd: string | null;
  thresholdRatio: number;
  warningThresholdMicroUsd: number;
  remainingMicroUsd: number;
  spentMicroUsd: number;
  ratio: number;
  warning: boolean;
  exhausted: boolean;
  temporaryRelease: boolean;
  releaseUntil: string | null;
  releaseReason: string | null;
  blocked: boolean;
  note: string | null;
  updatedAt: string;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  periodKey: string;
  message: string;
}

export interface BudgetPoliciesResponse {
  items: UsageBudgetView[];
  warnings: UsageBudgetView[];
  blocked: UsageBudgetView[];
}

export interface BudgetPolicyInput {
  scope: BudgetScope;
  scopeId: string;
  teamId?: string;
  limitMicroUsd: number;
  currency?: Currency;
  period?: BudgetPeriod;
  periodStart?: string;
  periodEnd?: string;
  thresholdRatio?: number;
  note?: string;
}

export interface BudgetApprovalView {
  id: string;
  budgetId: string;
  teamId: string | null;
  projectId: string | null;
  agentId: string | null;
  scope: BudgetScope;
  scopeId: string;
  periodKey: string;
  status: 'pending' | 'approved' | 'rejected';
  kind: 'budget_unlock';
  reason: string | null;
  requestedLimitMicroUsd: number;
  requestedExtraMicroUsd: number;
  grantedExtraMicroUsd: number;
  releaseUntil: string | null;
  releaseReason: string | null;
  spentMicroUsd: number;
  requestedByType: string;
  requestedById: string;
  decidedByType: string | null;
  decidedById: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
  budget?: UsageBudgetView;
}

export interface BudgetApprovalDecisionInput {
  decision: 'approved' | 'rejected';
  additionalLimitMicroUsd?: number;
  releaseUntil?: string;
  releaseReason?: string;
}

export interface BudgetApprovalDecisionResult {
  approval: BudgetApprovalView;
  budget: UsageBudgetView;
  applied: boolean;
  resumed: boolean;
}

export interface BudgetAuditEntry {
  seq: number;
  id: string;
  event: string;
  scope: string;
  scopeId: string;
  budgetId: string | null;
  teamId: string | null;
  projectId: string | null;
  agentId: string | null;
  periodKey: string;
  decision: string | null;
  amountMicroUsd: number | null;
  spentMicroUsd: number | null;
  limitMicroUsd: number | null;
  currency: string | null;
  actorType: string;
  actorId: string;
  detail: string | null;
  metadata: unknown;
  prevHash: string;
  hash: string;
  createdAt: string;
}

export interface BudgetAuditResponse {
  items: BudgetAuditEntry[];
  total: number;
  limit: number;
  offset: number;
  verify?: { valid: boolean; total: number; brokenAtSeq?: number | null };
}

export interface UsageApiOptions {
  baseUrl?: string;
  token?: () => string | null;
  fetchImpl?: typeof fetch;
}

export const DEFAULT_EXCHANGE_RATE = 7.2;

function toQueryString(params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') qs.set(key, String(value));
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : '';
}

function money(microUsd: number, currency: Currency): string {
  const usd = microUsd / 1_000_000;
  const value = currency === 'CNY' ? usd * DEFAULT_EXCHANGE_RATE : usd;
  return `${currency === 'CNY' ? '¥' : '$'}${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
}

export function formatEfficiencyCost(amount: number, currency: Currency): string {
  const prefix = currency === 'CNY' ? '¥' : '$';
  if (!Number.isFinite(amount) || amount <= 0) return `${prefix}0.00`;
  return `${prefix}${amount.toFixed(amount < 0.01 ? 4 : 2)}`;
}

export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0%';
  const pct = Math.min(100, Math.max(0, ratio * 100));
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 分钟';
  const totalMinutes = Math.round(ms / 60_000);
  if (totalMinutes < 1) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return `${hours}h ${String(mins).padStart(2, '0')}m`;
}

export function budgetTone(policy: Pick<UsageBudgetView, 'ratio' | 'thresholdRatio' | 'warning' | 'blocked'>): 'normal' | 'warning' | 'blocked' {
  if (policy.blocked || policy.ratio >= 1) return 'blocked';
  if (policy.warning || policy.ratio >= (policy.thresholdRatio || 0.8)) return 'warning';
  return 'normal';
}

export function resolveModelAgentLabel(
  row: Pick<ModelEfficiency, 'provider' | 'model' | 'key' | 'agentName' | 'agentId'>,
  agents: readonly AgentEfficiency[] = [],
): string {
  if (row.agentName?.trim()) return row.agentName.trim();
  const matched = agents.find((agent) =>
    agent.models.some((m) => m.key === row.key || (m.provider === row.provider && m.model === row.model)),
  );
  if (matched?.agentName?.trim()) return matched.agentName.trim();
  if (matched?.agentId) return matched.agentId;
  if (row.agentId) return row.agentId;
  return row.provider;
}

export function sortModelRows(
  rows: readonly ModelEfficiency[],
  sortKey: EfficiencySortKey,
  sortDir: SortDirection,
  agents: readonly AgentEfficiency[] = [],
): ModelEfficiency[] {
  const dir = sortDir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sortKey === 'model') {
      return a.model.localeCompare(b.model) * dir;
    }
    if (sortKey === 'agent') {
      return resolveModelAgentLabel(a, agents).localeCompare(resolveModelAgentLabel(b, agents)) * dir;
    }
    if (sortKey === 'avgCost' || sortKey === 'totalCost') {
      if (a.pricing.hasPrice !== b.pricing.hasPrice) {
        return a.pricing.hasPrice ? -1 : 1;
      }
    }
    const va = a[sortKey];
    const vb = b[sortKey];
    return (va - vb) * dir;
  });
}

function csvCell(value: unknown): string {
  const text = String(value ?? '');
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function buildUsageCsv(
  models: readonly ModelEfficiency[],
  auditEntries: readonly BudgetAuditEntry[],
  currency: Currency,
  agents: readonly AgentEfficiency[] = [],
): string {
  const lines: string[] = [
    ['类型', '模型/作用域', '智能体/事件', '完成事项/操作人', '首次通过率', '平均耗时', '平均成本', '总成本/变更详情']
      .map(csvCell)
      .join(','),
  ];

  for (const row of models) {
    lines.push(
      [
        '模型效率',
        `${row.provider}/${row.model}`,
        resolveModelAgentLabel(row, agents),
        row.completedIssues,
        formatPercent(row.firstPassRate),
        formatDuration(row.avgDurationMs),
        row.pricing.hasPrice ? formatEfficiencyCost(row.avgCost, currency) : '未配置单价',
        row.pricing.hasPrice ? formatEfficiencyCost(row.totalCost, currency) : '未配置单价',
      ]
        .map(csvCell)
        .join(','),
    );
  }

  for (const entry of auditEntries) {
    lines.push(
      [
        '预算审计',
        `${entry.scope}:${entry.scopeId}`,
        entry.event,
        entry.actorId,
        entry.createdAt,
        entry.decision ?? '',
        entry.spentMicroUsd !== null ? money(entry.spentMicroUsd, currency) : '',
        entry.detail ?? '',
      ]
        .map(csvCell)
        .join(','),
    );
  }

  return `\uFEFF${lines.join('\r\n')}`;
}

export function createUsageApi(options: UsageApiOptions = {}) {
  const base = (options.baseUrl ?? '').replace(/\/$/, '');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    };
    const token = options.token?.();
    if (token) headers['x-daex-token'] = token;
    if (init.body) headers['content-type'] = 'application/json';
    const res = await fetchWithSession(`${base}${path}`, { ...init, headers }, { baseUrl: base, fetchImpl });
    const text = await res.text();
    const payload = text ? (JSON.parse(text) as unknown) : undefined;
    if (!res.ok) {
      const err = (payload as { error?: { message?: string } } | undefined)?.error;
      throw new Error(err?.message ?? `HTTP ${res.status}`);
    }
    return payload as T;
  }

  return {
    summary: (groupBy: UsageGroupBy = 'day') =>
      request<UsageSummary>(`/api/usage/summary?groupBy=${groupBy}`),
    top: (by: 'agent' | 'provider' | 'model' = 'agent', limit = 5) =>
      request<{ by: string; items: UsageBucket[] }>(`/api/usage/top?by=${by}&limit=${limit}`),
    budget: () => request<BudgetStatus>('/api/usage/budget'),
    checkBudget: () =>
      request<{ allowed: boolean; message?: string; budget: BudgetStatus }>('/api/usage/budget/check'),
    setBudget: (limitMicroUsd: number, currency: Currency = 'USD') =>
      request<BudgetStatus>('/api/usage/budget', {
        method: 'PUT',
        body: JSON.stringify({ limitMicroUsd, currency }),
      }),
    prices: () => request<{ items: PriceRow[] }>('/api/usage/prices'),
    setPrice: (price: PriceRow) =>
      request<{ items: PriceRow[] }>('/api/usage/prices', {
        method: 'PUT',
        body: JSON.stringify(price),
      }),

    efficiency: (query: EfficiencyQuery = {}) =>
      request<EfficiencyReport>(
        `/api/usage/efficiency${toQueryString({
          teamId: query.teamId,
          projectId: query.projectId,
          agentId: query.agentId,
          from: query.from,
          to: query.to,
          currency: query.currency,
          exchangeRate: query.exchangeRate,
          groupBy: query.groupBy,
        })}`,
      ),

    budgets: (query: { teamId?: string; projectId?: string; agentId?: string; scope?: BudgetScope } = {}) =>
      request<BudgetPoliciesResponse>(
        `/api/usage/budgets${toQueryString({
          teamId: query.teamId,
          projectId: query.projectId,
          agentId: query.agentId,
          scope: query.scope,
        })}`,
      ),

    setBudgetPolicy: (input: BudgetPolicyInput) =>
      request<UsageBudgetView>('/api/usage/budgets', {
        method: 'PUT',
        body: JSON.stringify(input),
      }),

    removeBudgetPolicy: (scope: BudgetScope, scopeId: string) =>
      request<{ removed: boolean }>(`/api/usage/budgets/${encodeURIComponent(scope)}/${encodeURIComponent(scopeId)}`, {
        method: 'DELETE',
      }),

    checkDispatchBudget: (input: { teamId?: string; projectId?: string; agentId?: string; source?: string }) =>
      request<{ allowed: boolean; message: string; warnings: UsageBudgetView[]; blockedBy: UsageBudgetView[]; statuses: UsageBudgetView[] }>(
        '/api/usage/budgets/check',
        { method: 'POST', body: JSON.stringify(input) },
      ),

    budgetApprovals: (query: { status?: 'pending' | 'approved' | 'rejected'; teamId?: string; budgetId?: string } = {}) =>
      request<{ items: BudgetApprovalView[]; total: number }>(
        `/api/approvals/budget${toQueryString({
          status: query.status,
          teamId: query.teamId,
          budgetId: query.budgetId,
        })}`,
      ),

    decideBudgetApproval: (id: string, input: BudgetApprovalDecisionInput) =>
      request<BudgetApprovalDecisionResult>(`/api/approvals/budget/${encodeURIComponent(id)}/decision`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),

    budgetAudit: (query: { teamId?: string; scope?: BudgetScope; scopeId?: string; event?: string; from?: string; to?: string; limit?: number } = {}) =>
      request<BudgetAuditResponse>(
        `/api/usage/budget/audit${toQueryString({
          teamId: query.teamId,
          scope: query.scope,
          scopeId: query.scopeId,
          event: query.event,
          from: query.from,
          to: query.to,
          limit: query.limit,
        })}`,
      ),

    exportAuditCsvUrl: (query: { teamId?: string; event?: string; from?: string; to?: string } = {}) =>
      `${base}/api/usage/budget/audit/export.csv${toQueryString({
        teamId: query.teamId,
        event: query.event,
        from: query.from,
        to: query.to,
      })}`,
  };
}

/** 仪表盘渲染所需的纯函数：趋势条、Top 消耗、金额格式化。 */
export function trendBars(buckets: UsageBucket[], maxBars = 14): Array<{ key: string; ratio: number; label: string }> {
  const items = [...buckets].sort((a, b) => a.key.localeCompare(b.key)).slice(-maxBars);
  const max = Math.max(1, ...items.map((bucket) => bucket.costMicroUsd));
  return items.map((bucket) => ({
    key: bucket.key,
    ratio: bucket.costMicroUsd / max,
    label: `${bucket.key}: ${bucket.runs} runs`,
  }));
}

export function topConsumers(buckets: UsageBucket[], limit = 5): UsageBucket[] {
  return [...buckets].sort((a, b) => b.costMicroUsd - a.costMicroUsd).slice(0, limit);
}

export { money };
