import { z } from 'zod';

export const UsageRecordInputSchema = z
  .object({
    runId: z.string().trim().min(1).max(128).optional(),
    provider: z.string().trim().min(1).max(64),
    model: z.string().trim().min(1).max(128),
    projectId: z.string().trim().min(1).max(128).optional(),
    agentId: z.string().trim().min(1).max(128).optional(),
    /** TAN-11200：执行归属事项；省略时由 runId 反查。 */
    issueId: z.string().trim().min(1).max(128).optional(),
    promptTokens: z.number().int().min(0),
    completionTokens: z.number().int().min(0),
    latencyMs: z
      .number()
      .int()
      .min(0)
      .max(24 * 60 * 60_000)
      .optional(),
    /** TAN-11200：本次执行耗时（毫秒）；省略时由 run 起止时间反查。 */
    durationMs: z
      .number()
      .int()
      .min(0)
      .max(7 * 24 * 60 * 60_000)
      .optional(),
    /** TAN-11200：返修次数；省略时由轮巡任务回写。 */
    reworkCount: z.number().int().min(0).max(1_000_000).optional(),
    /** 覆盖单价（micro-USD/token），用于价格表未收录的模型。 */
    costMicroUsd: z.number().int().min(0).optional(),
  })
  .strict();
export type UsageRecordInput = z.infer<typeof UsageRecordInputSchema>;

/**
 * TAN-11095：网关 onUsage 的内部输入（比公开写入 API 多出的字段只由服务端可信上下文提供）。
 * 公开 POST /api/usage/records 仍用 UsageRecordInputSchema，不能注入 connectionId / requestId。
 */
export interface GatewayUsageInput extends UsageRecordInput {
  requestId?: string | null;
  modelAlias?: string | null;
  resolvedModel?: string | null;
  upstreamModel?: string | null;
  connectionId?: string | null;
  cachedTokens?: number | null;
  /** TAN-11096：仅由服务端可信预算上下文写入；公开写入 API 不接受。 */
  teamId?: string | null;
}

export const UsageQuerySchema = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  groupBy: z.enum(['day', 'provider', 'model', 'agent', 'project']).default('day'),
  agentId: z.string().trim().max(128).optional(),
  projectId: z.string().trim().max(128).optional(),
  /** TAN-11096：团队维度查询；服务端仍须按成员权限校验。 */
  teamId: z.string().trim().min(1).max(128).optional(),
});
export type UsageQuery = z.infer<typeof UsageQuerySchema>;

/**
 * TAN-11200：项目 × 模型效率统计查询。
 * from/to 按用量发生时间过滤；currency 只影响展示，账本始终存 micro-USD。
 */
export const EfficiencyQuerySchema = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  agentId: z.string().trim().min(1).max(128).optional(),
  projectId: z.string().trim().min(1).max(128).optional(),
  teamId: z.string().trim().min(1).max(128).optional(),
  currency: z.enum(['USD', 'CNY']).default('USD'),
  exchangeRate: z.coerce.number().positive().max(1_000).default(7.2),
  groupBy: z.enum(['model', 'project', 'agent']).default('model'),
});
export type EfficiencyQuery = z.infer<typeof EfficiencyQuerySchema>;

/** TAN-11200：团队 / 项目 / 智能体三级预算作用域。 */
export const BudgetScopeSchema = z.enum(['team', 'project', 'agent']);
export type BudgetScope = z.infer<typeof BudgetScopeSchema>;
export const BudgetPeriodSchema = z.enum(['monthly', 'custom']);
export type BudgetPeriod = z.infer<typeof BudgetPeriodSchema>;

export const BudgetPolicyInputSchema = z
  .object({
    scope: BudgetScopeSchema,
    scopeId: z.string().trim().min(1).max(128),
    /** 项目/智能体预算通常由服务端从资源归属推导；显式传入时必须一致。 */
    teamId: z.string().trim().min(1).max(128).optional(),
    limitMicroUsd: z.number().int().min(0),
    currency: z.enum(['USD', 'CNY']).default('USD'),
    period: BudgetPeriodSchema.default('monthly'),
    periodStart: z.string().datetime({ offset: true }).optional(),
    periodEnd: z.string().datetime({ offset: true }).optional(),
    thresholdRatio: z.number().min(0.01).max(1).default(0.8),
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.period !== 'custom') return;
    if (!value.periodStart || !value.periodEnd) {
      ctx.addIssue({ code: 'custom', message: '自定义周期必须同时提供 periodStart 与 periodEnd' });
      return;
    }
    if (Date.parse(value.periodEnd) <= Date.parse(value.periodStart)) {
      ctx.addIssue({ code: 'custom', message: 'periodEnd 必须晚于 periodStart' });
    }
  });
/** 入口类型（默认值可省略）；服务层自行补默认值。 */
export type BudgetPolicyInput = z.input<typeof BudgetPolicyInputSchema>;

export const BudgetCheckInputSchema = z
  .object({
    teamId: z.string().trim().min(1).max(128).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    agentId: z.string().trim().min(1).max(128).optional(),
    source: z.string().trim().min(1).max(120).default('manual'),
  })
  .strict();
export type BudgetCheckInput = z.infer<typeof BudgetCheckInputSchema>;

export const BudgetApprovalDecisionSchema = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    /** 批准时追加的额度（micro-USD）；省略时使用审批单申请值。 */
    additionalLimitMicroUsd: z.number().int().min(0).optional(),
    /** 批准时临时放行截止时间（ISO）；与追加额度至少提供一个。 */
    releaseUntil: z.string().datetime({ offset: true }).optional(),
    releaseReason: z.string().trim().max(500).optional(),
    actorType: z.enum(['user', 'agent', 'system']).default('user'),
    actorId: z.string().trim().min(1).max(128).default('local-admin'),
  })
  .strict();
export type BudgetApprovalDecision = z.input<typeof BudgetApprovalDecisionSchema>;

export const BudgetInputSchema = z
  .object({
    limitMicroUsd: z.number().int().min(0),
    currency: z.enum(['USD', 'CNY']).default('USD'),
  })
  .strict();
export type BudgetInput = z.infer<typeof BudgetInputSchema>;

/** TAN-11096：团队预算更新沿用管理权限；teamId 由服务端校验成员关系。 */
export const TeamBudgetInputSchema = BudgetInputSchema.extend({
  teamId: z.string().trim().min(1).max(128),
});
export type TeamBudgetInput = z.infer<typeof TeamBudgetInputSchema>;

export const PriceInputSchema = z
  .object({
    provider: z.string().trim().min(1).max(64),
    model: z.string().trim().min(1).max(128),
    inputMicroUsdPerToken: z.number().min(0),
    outputMicroUsdPerToken: z.number().min(0),
  })
  .strict();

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
  groupBy: string;
  total: UsageBucket;
  buckets: UsageBucket[];
}

export interface BudgetStatus {
  limitMicroUsd: number;
  spentMicroUsd: number;
  currency: 'USD' | 'CNY';
  exceeded: boolean;
  /** 0–1，超限时 >1。 */
  ratio: number;
  /** TAN-11096：仅团队预算响应带这些字段；全局响应形状保持不变。 */
  teamId?: string;
  scope?: 'global' | 'team';
  /** 团队预算：spent >= limit 即为耗尽（全局仍沿用 exceeded=spent > limit）。 */
  exhausted?: boolean;
}

/** TAN-11200：单个预算作用域的实时状态。 */
export interface UsageBudgetView {
  id: string;
  scope: BudgetScope | 'global';
  scopeId: string;
  teamId: string | null;
  projectId: string | null;
  agentId: string | null;
  limitMicroUsd: number;
  currency: 'USD' | 'CNY';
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
  /** 临时放行仍在有效期内时，blocked 为 false。 */
  temporaryRelease: boolean;
  releaseUntil: string | null;
  releaseReason: string | null;
  blocked: boolean;
  note: string | null;
  updatedAt: string;
  /** 本次状态计算使用的统计窗口。 */
  currentPeriodStart: string;
  currentPeriodEnd: string;
  periodKey: string;
  message: string;
}

/** TAN-11200：派单前预算判定。 */
export interface BudgetCheckResult {
  allowed: boolean;
  message: string;
  source: string;
  evaluatedAt: string;
  warnings: UsageBudgetView[];
  blockedBy: UsageBudgetView[];
  statuses: UsageBudgetView[];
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

/** TAN-11200：项目 × 模型效率指标。金额按请求币种展示，内部账本始终 micro-USD。 */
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
  currency: 'USD' | 'CNY';
  exchangeRate: number;
  groupBy: 'model' | 'project' | 'agent';
  totals: EfficiencyMetrics;
  models: ModelEfficiency[];
  projects: ProjectEfficiency[];
  agents: AgentEfficiency[];
  trend: EfficiencyTrendPoint[];
  unpricedModels: string[];
}

export class UsageError extends Error {
  readonly code: 'VALIDATION_ERROR' | 'NOT_FOUND';
  constructor(code: 'VALIDATION_ERROR' | 'NOT_FOUND', message: string) {
    super(message);
    this.name = 'UsageError';
    this.code = code;
  }
}
