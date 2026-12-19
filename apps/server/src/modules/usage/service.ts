import { randomUUID } from 'node:crypto';
import { and, eq, gte, isNull, lte, type SQL } from 'drizzle-orm';
import type { DbHandle } from '../../db/client.ts';
import { usageBudgets, usagePrices, usageRecords } from '../../db/schema.ts';
import { BudgetService } from './budget.ts';
import {
  computeCost,
  DEFAULT_PRICES,
  findPrice,
  microUsdToCny,
  microUsdToUsd,
  type ModelPrice,
} from './pricing.ts';
import {
  UsageError,
  type BudgetStatus,
  type EfficiencyMetrics,
  type EfficiencyQuery,
  type EfficiencyReport,
  type EfficiencyTrendPoint,
  type GatewayUsageInput,
  type ModelEfficiency,
  type ProjectEfficiency,
  type AgentEfficiency,
  type UsageBucket,
  type UsageQuery,
  type UsageSummary,
} from './schemas.ts';

interface UsageRow {
  runId: string | null;
  provider: string;
  model: string;
  projectId: string | null;
  agentId: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costMicroUsd: number;
  latencyMs: number | null;
  createdAt: string;
  requestId?: string | null;
  modelAlias?: string | null;
  resolvedModel?: string | null;
  upstreamModel?: string | null;
  connectionRef?: string | null;
  cachedTokens?: number | null;
  priced?: number | null;
  teamId?: string | null;
  issueId?: string | null;
  reworkCount?: number | null;
  durationMs?: number | null;
}

interface EfficiencyRow {
  provider: string;
  model: string;
  issueId: string | null;
  projectId: string | null;
  projectName: string | null;
  agentId: string | null;
  agentName: string | null;
  reworkCount: number | null;
  durationMs: number | null;
  costMicroUsd: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  priced: number | null;
  createdAt: string;
  issueState: string | null;
  runStartedAt: string | null;
  runFinishedAt: string | null;
  patrolData: string | null;
}

interface EfficiencyFact {
  provider: string;
  model: string;
  issueId: string | null;
  projectId: string | null;
  projectName: string | null;
  agentId: string | null;
  agentName: string | null;
  costMicroUsd: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  priced: boolean;
  durationMs: number | null;
  reworkCount: number;
  completed: boolean;
  date: string;
}

const EMPTY_BUCKET: UsageBucket = {
  key: 'total',
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  costMicroUsd: 0,
  runs: 0,
};

export class UsageService {
  private readonly handle: DbHandle;

  constructor(handle: DbHandle) {
    this.handle = handle;
  }

  /**
   * 记录一次用量：cost 由价格表计算（允许显式覆盖）。
   *
   * TAN-11095：带 requestId 时写入是幂等的——同一服务端请求的重复终态通知只保留第一笔。
   * 重复调用返回既有行（inserted=false），不会改变汇总/预算。
   */
  record(input: GatewayUsageInput): {
    id: string;
    costMicroUsd: number;
    priced: boolean;
    inserted: boolean;
  } {
    const prices = this.listPrices();
    const context = this.executionContext(input);
    const cost =
      input.costMicroUsd !== undefined
        ? { costMicroUsd: input.costMicroUsd, priced: true }
        : computeCost(
            {
              provider: input.provider,
              model: input.model,
              promptTokens: input.promptTokens,
              completionTokens: input.completionTokens,
            },
            prices,
          );

    if (input.requestId) {
      const existing = this.handle.sqlite
        .prepare(
          'SELECT id, cost_micro_usd AS costMicroUsd, priced FROM usage_records WHERE request_id = ?',
        )
        .get(input.requestId) as
        { id: string; costMicroUsd: number; priced: number | null } | undefined;
      if (existing) {
        return {
          id: existing.id,
          costMicroUsd: existing.costMicroUsd,
          priced: existing.priced === 1,
          inserted: false,
        };
      }
    }

    const id = `usage-${randomUUID()}`;
    try {
      this.handle.db
        .insert(usageRecords)
        .values({
          id,
          runId: input.runId ?? null,
          provider: input.provider,
          model: input.model,
          projectId: context.projectId,
          agentId: context.agentId,
          promptTokens: input.promptTokens,
          completionTokens: input.completionTokens,
          totalTokens: input.promptTokens + input.completionTokens,
          costMicroUsd: cost.costMicroUsd,
          latencyMs: input.latencyMs ?? null,
          requestId: input.requestId ?? null,
          modelAlias: input.modelAlias ?? null,
          resolvedModel: input.resolvedModel ?? null,
          upstreamModel: input.upstreamModel ?? null,
          connectionRef: input.connectionId ?? null,
          cachedTokens: input.cachedTokens ?? null,
          priced: cost.priced ? 1 : 0,
          teamId: context.teamId,
          issueId: context.issueId,
          reworkCount: context.reworkCount,
          durationMs: context.durationMs,
        })
        .run();
    } catch (error) {
      // 并发窗口：另一个进程先写入同一 request_id 时，唯一索引兜底，返回既有行。
      if (
        !input.requestId ||
        !String((error as { code?: string })?.code ?? '').startsWith('SQLITE_CONSTRAINT')
      ) {
        throw error;
      }
      const existing = this.handle.sqlite
        .prepare(
          'SELECT id, cost_micro_usd AS costMicroUsd, priced FROM usage_records WHERE request_id = ?',
        )
        .get(input.requestId) as
        { id: string; costMicroUsd: number; priced: number | null } | undefined;
      if (!existing) throw error;
      return {
        id: existing.id,
        costMicroUsd: existing.costMicroUsd,
        priced: existing.priced === 1,
        inserted: false,
      };
    }
    // TAN-11200：用量写入后就复核预算，80% 告警/100% 拦截无需等到下一次派单才发生。
    this.observeBudgets(context);
    return { id, costMicroUsd: cost.costMicroUsd, priced: cost.priced, inserted: true };
  }

  private observeBudgets(context: {
    teamId: string | null;
    projectId: string | null;
    agentId: string | null;
  }): void {
    if (!context.teamId && !context.projectId && !context.agentId) return;
    try {
      new BudgetService(this.handle).checkDispatch(
        {
          ...(context.teamId ? { teamId: context.teamId } : {}),
          ...(context.projectId ? { projectId: context.projectId } : {}),
          ...(context.agentId ? { agentId: context.agentId } : {}),
          source: 'usage-record',
        },
        { type: 'system', id: 'usage-record' },
      );
    } catch {
      // 预算观测失败不得影响用量落账；派单入口仍会再次硬校验。
    }
  }

  /**
   * TAN-11200：把一次模型调用归因到执行（事项 / 项目 / 智能体 / 耗时 / 返修）。
   *
   * 调用方显式提供的字段优先；缺省时依次从 runs、issues、automation_patrol_tasks 回写。
   * 所有查询都在本机 SQLite 完成，不改变网关的请求路径。
   */
  private executionContext(input: GatewayUsageInput): {
    issueId: string | null;
    projectId: string | null;
    agentId: string | null;
    teamId: string | null;
    durationMs: number | null;
    reworkCount: number | null;
  } {
    let issueId = input.issueId ?? null;
    let projectId = input.projectId ?? null;
    let agentId = input.agentId ?? null;
    let teamId = input.teamId === undefined ? null : input.teamId;
    let durationMs = input.durationMs ?? null;
    let reworkCount = input.reworkCount ?? null;

    if (input.runId) {
      const run = this.handle.sqlite
        .prepare(
          `SELECT r.issue_id AS issueId, r.agent_id AS agentId, r.started_at AS startedAt,
                  r.finished_at AS finishedAt, i.project_id AS projectId, i.team_id AS teamId
             FROM runs r LEFT JOIN issues i ON i.id = r.issue_id
            WHERE r.id = ?`,
        )
        .get(input.runId) as
        | {
            issueId: string | null;
            agentId: string | null;
            startedAt: string | null;
            finishedAt: string | null;
            projectId: string | null;
            teamId: string | null;
          }
        | undefined;
      if (run) {
        issueId ??= run.issueId;
        agentId ??= run.agentId;
        projectId ??= run.projectId;
        if (teamId === null && run.teamId) teamId = run.teamId;
        if (durationMs === null && run.startedAt && run.finishedAt) {
          const elapsed = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
          if (Number.isFinite(elapsed) && elapsed >= 0) durationMs = elapsed;
        }
      }
    }

    if (issueId) {
      const issue = this.handle.sqlite
        .prepare('SELECT project_id AS projectId, team_id AS teamId FROM issues WHERE id = ?')
        .get(issueId) as { projectId: string | null; teamId: string | null } | undefined;
      if (issue) {
        projectId ??= issue.projectId;
        if (teamId === null && issue.teamId) teamId = issue.teamId;
      }
      if (reworkCount === null) {
        const task = this.handle.sqlite
          .prepare('SELECT data FROM automation_patrol_tasks WHERE issue_id = ?')
          .get(issueId) as { data: string } | undefined;
        if (task) {
          try {
            const parsed = JSON.parse(task.data) as {
              repairs?: unknown;
              reviewed?: { verdict?: unknown };
            };
            const repairs = Number(parsed.repairs);
            if (Number.isFinite(repairs) && repairs >= 0) reworkCount = Math.floor(repairs);
            if (reworkCount === null && parsed.reviewed?.verdict === 'rework') reworkCount = 1;
          } catch {
            // 旧任务 JSON 损坏时不影响用量落账；返修指标保持未知。
          }
        }
      }
      if (reworkCount === null) {
        // 没有轮巡记录时，用失败/取消的运行次数作为返修证据；全成功的事项按零返修。
        const failed = this.handle.sqlite
          .prepare(
            `SELECT COUNT(*) AS count FROM runs
              WHERE issue_id = ? AND status IN ('failed','canceled')`,
          )
          .get(issueId) as { count: number } | undefined;
        reworkCount = Math.max(0, Number(failed?.count ?? 0));
      }
    }

    return { issueId, projectId, agentId, teamId, durationMs, reworkCount };
  }

  summary(query: UsageQuery): UsageSummary {
    const filters: SQL[] = [
      query.teamId ? eq(usageRecords.teamId, query.teamId) : isNull(usageRecords.teamId),
    ];
    if (query.from) filters.push(gte(usageRecords.createdAt, query.from));
    if (query.to) filters.push(lte(usageRecords.createdAt, query.to));
    if (query.agentId) filters.push(eq(usageRecords.agentId, query.agentId));
    if (query.projectId) filters.push(eq(usageRecords.projectId, query.projectId));

    const rows = this.handle.db
      .select()
      .from(usageRecords)
      .where(and(...filters))
      .all() as UsageRow[];

    const buckets = new Map<string, UsageBucket>();
    const total = { ...EMPTY_BUCKET };

    for (const row of rows) {
      const key = this.bucketKey(row, query.groupBy);
      const bucket = buckets.get(key) ?? { ...EMPTY_BUCKET, key };
      this.add(bucket, row);
      buckets.set(key, bucket);
      this.add(total, row);
    }

    return {
      from: query.from ?? null,
      to: query.to ?? null,
      groupBy: query.groupBy,
      total: { ...total, key: 'total' },
      buckets: [...buckets.values()].sort((a, b) => b.costMicroUsd - a.costMicroUsd),
    };
  }

  /** Top 消耗（按 agent 或 provider），仪表盘用。 */
  top(groupBy: 'agent' | 'provider' | 'model', limit = 5, teamId?: string): UsageBucket[] {
    return this.summary({
      groupBy,
      ...(teamId ? { teamId } : {}),
    } as UsageQuery).buckets.slice(0, limit);
  }

  /** 历史预算保留 id='global'，只统计无团队归属的用量。 */
  getBudget(teamId?: string | null): BudgetStatus {
    const scoped = typeof teamId === 'string' && teamId.trim() ? teamId.trim() : null;
    const row = this.handle.db
      .select()
      .from(usageBudgets)
      .where(scoped ? eq(usageBudgets.id, `team:${scoped}`) : eq(usageBudgets.id, 'global'))
      .get() as { limitMicroUsd: number; currency: string; teamId?: string | null } | undefined;
    const limit = row?.limitMicroUsd ?? 0;
    const spent = this.summary({
      groupBy: 'day',
      ...(scoped ? { teamId: scoped } : {}),
    } as UsageQuery).total.costMicroUsd;
    const exceeded = limit > 0 && spent > limit;
    return {
      limitMicroUsd: limit,
      spentMicroUsd: spent,
      currency: (row?.currency as 'USD' | 'CNY') ?? 'USD',
      exceeded,
      ratio: limit > 0 ? spent / limit : 0,
      ...(scoped
        ? { teamId: scoped, scope: 'team' as const, exhausted: limit > 0 && spent >= limit }
        : {}),
    };
  }

  setBudget(
    limitMicroUsd: number,
    currency: 'USD' | 'CNY' = 'USD',
    teamId?: string | null,
  ): BudgetStatus {
    const scoped = typeof teamId === 'string' && teamId.trim() ? teamId.trim() : null;
    const id = scoped ? `team:${scoped}` : 'global';
    this.handle.db
      .insert(usageBudgets)
      .values({
        id,
        scope: scoped ? 'team' : 'global',
        limitMicroUsd,
        currency,
        teamId: scoped ?? null,
      })
      .onConflictDoUpdate({
        target: usageBudgets.id,
        set: {
          scope: scoped ? 'team' : 'global',
          teamId: scoped ?? null,
          limitMicroUsd,
          currency,
          updatedAt: new Date().toISOString(),
        },
      })
      .run();
    new BudgetService(this.handle).recordLegacyBudgetChange({
      scope: scoped ? 'team' : 'global',
      scopeId: scoped ?? 'global',
      teamId: scoped,
      limitMicroUsd,
      currency,
    });
    return this.getBudget(scoped);
  }

  /**
   * 运行前检查：全局沿用原「不阻断，交由调用方决定」语义；
   * 团队预算在 spent >= limit 时返回 allowed=false，供网关入口生成 402。
   */
  checkBudget(teamId?: string | null): {
    allowed: boolean;
    message?: string;
    budget: BudgetStatus;
  } {
    const budget = this.getBudget(teamId);
    const blocked = budget.scope === 'team' ? Boolean(budget.exhausted) : budget.exceeded;
    if (!blocked) return { allowed: true, budget };
    const label = budget.scope === 'team' ? '已超团队预算' : '已超预算';
    return {
      allowed: false,
      message: `${label}（已用 ${budget.spentMicroUsd} / 上限 ${budget.limitMicroUsd} micro-USD）`,
      budget,
    };
  }

  /**
   * TAN-11200：项目 × 模型效率统计。
   *
   * 关联 usage_records → runs → issues → automation_patrol_tasks：
   * - completedIssues：统计窗口内有用量、且事项状态属于团队 completed 分类的去重事项数；
   * - firstPassRate：其中返修次数为 0 的占比；
   * - avgDurationMs：完成事项的平均耗时（同一事项多模型调用取最大耗时，避免重复计墙钟）；
   * - avgCost：总成本 / 完成事项数；未配置单价的模型显式标记为估算值。
   *
   * 金额内部始终用 micro-USD 记账，只在响应里按 currency/exchangeRate 换算。
   */
  efficiency(query: EfficiencyQuery): EfficiencyReport {
    const completedKeys = this.completedStateKeys(query.teamId);
    const facts = this.efficiencyFacts(query, completedKeys);
    const prices = this.listPrices();

    const modelGroups = new Map<string, EfficiencyFact[]>();
    const projectGroups = new Map<string, EfficiencyFact[]>();
    const agentGroups = new Map<string, EfficiencyFact[]>();
    for (const fact of facts) {
      const modelKey = `${fact.provider}/${fact.model}`;
      const modelFacts = modelGroups.get(modelKey) ?? [];
      modelFacts.push(fact);
      modelGroups.set(modelKey, modelFacts);

      const projectKey = fact.projectId ?? 'none';
      const projectFacts = projectGroups.get(projectKey) ?? [];
      projectFacts.push(fact);
      projectGroups.set(projectKey, projectFacts);

      const agentKey = fact.agentId ?? 'unknown';
      const agentFacts = agentGroups.get(agentKey) ?? [];
      agentFacts.push(fact);
      agentGroups.set(agentKey, agentFacts);
    }

    const models: ModelEfficiency[] = [...modelGroups.entries()].map(([key, modelFacts]) => {
      const provider = modelFacts[0]!.provider;
      const model = modelFacts[0]!.model;
      const price = findPrice(prices, provider, model);
      const allPriced = modelFacts.every((fact) => fact.priced);
      const hasPrice = Boolean(price);
      const aggregate = this.aggregate(modelFacts, query);
      return {
        provider,
        model,
        key,
        ...aggregate.metrics,
        pricing: {
          status: allPriced && hasPrice ? 'priced' : 'estimated',
          hasPrice,
          provider,
          model,
          note:
            allPriced && hasPrice
              ? null
              : hasPrice
                ? '部分记录在写入时暂无单价，已按兜底价估算；可在用量价格表补配后重新统计。'
                : '暂无单价，费用按兜底价估算；可在用量价格表配置自定义单价。',
        },
        trend: aggregate.trend,
      };
    });

    const projects: ProjectEfficiency[] = [...projectGroups.entries()]
      .map(([projectId, projectFacts]) => {
        const aggregate = this.aggregate(projectFacts, query);
        const nested = new Map<string, EfficiencyFact[]>();
        for (const fact of projectFacts) {
          const key = `${fact.provider}/${fact.model}`;
          const list = nested.get(key) ?? [];
          list.push(fact);
          nested.set(key, list);
        }
        return {
          projectId,
          projectName: projectId === 'none' ? null : (projectFacts[0]?.projectName ?? null),
          ...aggregate.metrics,
          models: [...nested.values()].map((list) => {
            const first = list[0]!;
            const aggregateModel = this.aggregate(list, query);
            const price = findPrice(prices, first.provider, first.model);
            const allPriced = list.every((fact) => fact.priced);
            return {
              provider: first.provider,
              model: first.model,
              key: `${first.provider}/${first.model}`,
              ...aggregateModel.metrics,
              pricing: {
                status: allPriced && price ? 'priced' : 'estimated',
                hasPrice: Boolean(price),
                provider: first.provider,
                model: first.model,
                note:
                  allPriced && price
                    ? null
                    : price
                      ? '部分记录在写入时暂无单价，已按兜底价估算。'
                      : '暂无单价，费用按兜底价估算。',
              },
              trend: aggregateModel.trend,
            } satisfies ModelEfficiency;
          }),
          trend: aggregate.trend,
        };
      })
      .sort((a, b) => b.totalCost - a.totalCost);

    const agents: AgentEfficiency[] = [...agentGroups.entries()]
      .map(([agentId, agentFacts]) => {
        const aggregate = this.aggregate(agentFacts, query);
        const nested = new Map<string, EfficiencyFact[]>();
        for (const fact of agentFacts) {
          const key = `${fact.provider}/${fact.model}`;
          const list = nested.get(key) ?? [];
          list.push(fact);
          nested.set(key, list);
        }
        return {
          agentId,
          agentName: agentId === 'unknown' ? null : (agentFacts[0]?.agentName ?? null),
          ...aggregate.metrics,
          models: [...nested.values()].map((list) => {
            const first = list[0]!;
            const aggregateModel = this.aggregate(list, query);
            const price = findPrice(prices, first.provider, first.model);
            const allPriced = list.every((fact) => fact.priced);
            return {
              provider: first.provider,
              model: first.model,
              key: `${first.provider}/${first.model}`,
              ...aggregateModel.metrics,
              pricing: {
                status: allPriced && price ? 'priced' : 'estimated',
                hasPrice: Boolean(price),
                provider: first.provider,
                model: first.model,
                note: allPriced && price ? null : '暂无单价或写入时未定价，费用按兜底价估算。',
              },
              trend: aggregateModel.trend,
            } satisfies ModelEfficiency;
          }),
        } satisfies AgentEfficiency;
      })
      .sort((a, b) => b.totalCost - a.totalCost);

    const totals = this.aggregate(facts, query);
    return {
      from: query.from ?? null,
      to: query.to ?? null,
      currency: query.currency,
      exchangeRate: query.exchangeRate,
      groupBy: query.groupBy,
      totals: totals.metrics,
      models: models.sort((a, b) => b.totalCost - a.totalCost),
      projects,
      agents,
      trend: totals.trend,
      unpricedModels: models.filter((model) => !model.pricing.hasPrice).map((model) => model.key),
    };
  }

  /** 团队 workflow_states 的 completed 分类；无配置时回退到默认 done/completed。 */
  private completedStateKeys(teamId?: string): Set<string> {
    const rows = this.handle.sqlite
      .prepare(
        `SELECT DISTINCT key FROM workflow_states
          WHERE category = 'completed' AND is_active = 1${teamId ? ' AND team_id = ?' : ''}`,
      )
      .all(...(teamId ? [teamId] : [])) as Array<{ key: string }>;
    const keys = new Set(rows.map((row) => row.key));
    if (keys.size === 0) {
      keys.add('done');
      keys.add('completed');
    }
    return keys;
  }

  private efficiencyFacts(query: EfficiencyQuery, completedKeys: Set<string>): EfficiencyFact[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.from) {
      where.push('u.created_at >= ?');
      params.push(query.from);
    }
    if (query.to) {
      where.push('u.created_at <= ?');
      params.push(query.to);
    }
    if (query.teamId) {
      where.push('COALESCE(u.team_id, i.team_id) = ?');
      params.push(query.teamId);
    }
    if (query.projectId) {
      where.push('COALESCE(u.project_id, i.project_id, t.project_id) = ?');
      params.push(query.projectId);
    }
    if (query.agentId) {
      where.push('COALESCE(u.agent_id, r.agent_id) = ?');
      params.push(query.agentId);
    }
    const rows = this.handle.sqlite
      .prepare(
        `SELECT u.provider AS provider, u.model AS model,
                COALESCE(u.issue_id, r.issue_id, t.issue_id) AS issueId,
                COALESCE(u.project_id, i.project_id, t.project_id) AS projectId,
                COALESCE(u.agent_id, r.agent_id) AS agentId,
                u.rework_count AS reworkCount, u.duration_ms AS durationMs,
                u.cost_micro_usd AS costMicroUsd, u.total_tokens AS totalTokens,
                u.prompt_tokens AS promptTokens, u.completion_tokens AS completionTokens,
                u.priced AS priced, u.created_at AS createdAt,
                i.state AS issueState, r.started_at AS runStartedAt, r.finished_at AS runFinishedAt,
                t.data AS patrolData, p.name AS projectName, a.name AS agentName
           FROM usage_records u
           LEFT JOIN runs r ON r.id = u.run_id
           LEFT JOIN issues i ON i.id = COALESCE(u.issue_id, r.issue_id)
           LEFT JOIN automation_patrol_tasks t ON t.issue_id = COALESCE(u.issue_id, r.issue_id)
           LEFT JOIN projects p ON p.id = COALESCE(u.project_id, i.project_id, t.project_id)
           LEFT JOIN agents a ON a.id = COALESCE(u.agent_id, r.agent_id)
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY u.created_at ASC`,
      )
      .all(...params) as EfficiencyRow[];

    return rows.map((row) => {
      let rework = Math.max(0, Number(row.reworkCount ?? 0));
      if (row.patrolData) {
        try {
          const parsed = JSON.parse(row.patrolData) as {
            repairs?: unknown;
            reviewed?: { verdict?: unknown };
          };
          const repairs = Number(parsed.repairs);
          if (Number.isFinite(repairs) && repairs >= 0)
            rework = Math.max(rework, Math.floor(repairs));
          if (rework === 0 && parsed.reviewed?.verdict === 'rework') rework = 1;
        } catch {
          // 损坏的轮巡任务 JSON 不影响用量统计。
        }
      }
      let duration = row.durationMs;
      if ((duration === null || duration === undefined) && row.runStartedAt && row.runFinishedAt) {
        const elapsed = Date.parse(row.runFinishedAt) - Date.parse(row.runStartedAt);
        if (Number.isFinite(elapsed) && elapsed >= 0) duration = elapsed;
      }
      const issueId = row.issueId ?? null;
      return {
        provider: row.provider,
        model: row.model,
        issueId,
        projectId: row.projectId ?? null,
        agentId: row.agentId ?? null,
        projectName: row.projectName ?? null,
        agentName: row.agentName ?? null,
        costMicroUsd: Number(row.costMicroUsd ?? 0),
        totalTokens: Number(row.totalTokens ?? 0),
        promptTokens: Number(row.promptTokens ?? 0),
        completionTokens: Number(row.completionTokens ?? 0),
        priced: row.priced === 1,
        durationMs: duration === null || duration === undefined ? null : Number(duration),
        reworkCount: rework,
        completed: Boolean(issueId && row.issueState && completedKeys.has(row.issueState)),
        date: String(row.createdAt).slice(0, 10),
      } satisfies EfficiencyFact;
    });
  }

  private aggregate(
    facts: EfficiencyFact[],
    query: EfficiencyQuery,
  ): { metrics: EfficiencyMetrics; trend: EfficiencyTrendPoint[] } {
    const metrics = this.metricsOf(facts, query);
    const byDate = new Map<string, EfficiencyFact[]>();
    for (const fact of facts) {
      const list = byDate.get(fact.date) ?? [];
      list.push(fact);
      byDate.set(fact.date, list);
    }
    const trend = [...byDate.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, list]) => ({ date, ...this.metricsOf(list, query) }));
    return { metrics, trend };
  }

  private metricsOf(facts: EfficiencyFact[], query: EfficiencyQuery): EfficiencyMetrics {
    const issues = new Map<
      string,
      {
        completed: boolean;
        rework: number;
        duration: number | null;
        costMicroUsd: number;
        tokens: number;
      }
    >();
    let totalCostMicroUsd = 0;
    let totalTokens = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let pricedRuns = 0;
    let unpricedRuns = 0;
    for (const fact of facts) {
      totalCostMicroUsd += fact.costMicroUsd;
      totalTokens += fact.totalTokens;
      promptTokens += fact.promptTokens;
      completionTokens += fact.completionTokens;
      if (fact.priced) pricedRuns += 1;
      else unpricedRuns += 1;
      if (!fact.issueId) continue;
      const issue = issues.get(fact.issueId) ?? {
        completed: false,
        rework: 0,
        duration: null,
        costMicroUsd: 0,
        tokens: 0,
      };
      issue.completed ||= fact.completed;
      issue.rework = Math.max(issue.rework, fact.reworkCount);
      if (fact.durationMs !== null) {
        issue.duration = Math.max(issue.duration ?? 0, fact.durationMs);
      }
      issue.costMicroUsd += fact.costMicroUsd;
      issue.tokens += fact.totalTokens;
      issues.set(fact.issueId, issue);
    }

    const completed = [...issues.values()].filter((issue) => issue.completed);
    const firstPass = completed.filter((issue) => issue.rework === 0);
    const durations = completed
      .map((issue) => issue.duration)
      .filter((duration): duration is number => duration !== null && duration >= 0);
    const avgDurationMs =
      durations.length > 0
        ? Math.round(durations.reduce((sum, duration) => sum + duration, 0) / durations.length)
        : 0;
    const avgCostMicroUsd = completed.length > 0 ? totalCostMicroUsd / completed.length : 0;
    const money = (micro: number): number =>
      query.currency === 'CNY' ? microUsdToCny(micro, query.exchangeRate) : microUsdToUsd(micro);
    return {
      completedIssues: completed.length,
      firstPassIssues: firstPass.length,
      firstPassRate: completed.length > 0 ? firstPass.length / completed.length : 0,
      reworkCount: completed.reduce((sum, issue) => sum + issue.rework, 0),
      avgDurationMs,
      avgCost: money(avgCostMicroUsd),
      totalCost: money(totalCostMicroUsd),
      totalCostUsd: microUsdToUsd(totalCostMicroUsd),
      totalCostCny: microUsdToCny(totalCostMicroUsd, query.exchangeRate),
      totalTokens,
      promptTokens,
      completionTokens,
      runs: facts.length,
      pricedRuns,
      unpricedRuns,
    };
  }

  listPrices(): ModelPrice[] {
    const rows = this.handle.db.select().from(usagePrices).all() as Array<{
      provider: string;
      model: string;
      inputMicroUsdPerToken: number;
      outputMicroUsdPerToken: number;
    }>;
    const merged = new Map<string, ModelPrice>();
    for (const price of DEFAULT_PRICES) merged.set(`${price.provider}/${price.model}`, price);
    for (const row of rows) merged.set(`${row.provider}/${row.model}`, row);
    return [...merged.values()];
  }

  upsertPrice(price: ModelPrice): ModelPrice[] {
    if (price.inputMicroUsdPerToken < 0 || price.outputMicroUsdPerToken < 0) {
      throw new UsageError('VALIDATION_ERROR', '单价不能为负');
    }
    this.handle.db
      .insert(usagePrices)
      .values({
        provider: price.provider,
        model: price.model,
        inputMicroUsdPerToken: price.inputMicroUsdPerToken,
        outputMicroUsdPerToken: price.outputMicroUsdPerToken,
      })
      .onConflictDoUpdate({
        target: [usagePrices.provider, usagePrices.model],
        set: {
          inputMicroUsdPerToken: price.inputMicroUsdPerToken,
          outputMicroUsdPerToken: price.outputMicroUsdPerToken,
          updatedAt: new Date().toISOString(),
        },
      })
      .run();
    return this.listPrices();
  }

  private bucketKey(row: UsageRow, groupBy: string): string {
    switch (groupBy) {
      case 'day':
        return row.createdAt.slice(0, 10);
      case 'provider':
        return row.provider;
      case 'model':
        return `${row.provider}/${row.model}`;
      case 'agent':
        return row.agentId ?? 'unknown';
      case 'project':
        return row.projectId ?? 'none';
      default:
        return 'total';
    }
  }

  private add(bucket: UsageBucket, row: UsageRow): void {
    bucket.promptTokens += row.promptTokens;
    bucket.completionTokens += row.completionTokens;
    bucket.totalTokens += row.totalTokens;
    bucket.costMicroUsd += row.costMicroUsd;
    bucket.runs += 1;
  }
}
