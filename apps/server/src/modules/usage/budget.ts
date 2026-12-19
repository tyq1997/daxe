import { createHash, randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { createNotification } from '../notifications/store.ts';
import {
  UsageError,
  type BudgetApprovalDecision,
  type BudgetApprovalView,
  type BudgetAuditEntry,
  type BudgetCheckInput,
  type BudgetCheckResult,
  type BudgetPeriod,
  type BudgetPolicyInput,
  type BudgetScope,
  type UsageBudgetView,
} from './schemas.ts';

interface BudgetRow {
  id: string;
  scope: string;
  limit_micro_usd: number;
  currency: string;
  updated_at: string;
  team_id: string | null;
  project_id: string | null;
  agent_id: string | null;
  period: string;
  period_start: string | null;
  period_end: string | null;
  threshold_ratio: number;
  release_until: string | null;
  release_reason: string | null;
  note: string | null;
}

interface ApprovalRow {
  id: string;
  budget_id: string;
  team_id: string | null;
  project_id: string | null;
  agent_id: string | null;
  scope: string;
  scope_id: string;
  period_key: string;
  status: string;
  kind: string;
  reason: string | null;
  requested_limit_micro_usd: number;
  requested_extra_micro_usd: number;
  granted_extra_micro_usd: number;
  release_until: string | null;
  release_reason: string | null;
  spent_micro_usd: number;
  requested_by_type: string;
  requested_by_id: string;
  decided_by_type: string | null;
  decided_by_id: string | null;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AuditRow {
  seq: number;
  id: string;
  event: string;
  scope: string;
  scope_id: string;
  budget_id: string | null;
  team_id: string | null;
  project_id: string | null;
  agent_id: string | null;
  period_key: string;
  decision: string | null;
  amount_micro_usd: number | null;
  spent_micro_usd: number | null;
  limit_micro_usd: number | null;
  currency: string | null;
  actor_type: string;
  actor_id: string;
  detail: string | null;
  metadata_json: string;
  prev_hash: string;
  hash: string;
  created_at: string;
}

interface Window {
  start: string;
  /** 开区间上界，查询用 `created_at < end`。 */
  end: string;
  key: string;
}

export interface BudgetAuditFilter {
  event?: string;
  scope?: BudgetScope;
  scopeId?: string;
  teamId?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export interface BudgetActor {
  type: 'user' | 'agent' | 'system';
  id: string;
}

export interface BudgetApprovalResult {
  approval: BudgetApprovalView;
  budget: UsageBudgetView;
  resumed: boolean;
  applied: boolean;
}

const MAX_LIMIT = 500;
const MAX_EXPORT = 10_000;
const DEFAULT_LIMIT = 100;
const WARN_EVENT = 'budget.warning';
const BLOCK_EVENT = 'budget.blocked';

const microUsd = (value: number): string => `${(value / 1_000_000).toFixed(6)} USD`;

function canonicalAudit(parts: {
  prevHash: string;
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
  metadataJson: string;
  createdAt: string;
}): string {
  return JSON.stringify([
    parts.prevHash,
    parts.id,
    parts.event,
    parts.scope,
    parts.scopeId,
    parts.budgetId,
    parts.teamId,
    parts.projectId,
    parts.agentId,
    parts.periodKey,
    parts.decision,
    parts.amountMicroUsd,
    parts.spentMicroUsd,
    parts.limitMicroUsd,
    parts.currency,
    parts.actorType,
    parts.actorId,
    parts.detail,
    parts.metadataJson,
    parts.createdAt,
  ]);
}

/**
 * TAN-11200：多作用域预算引擎（团队 / 项目 / 智能体）。
 *
 * 规则：
 * - 80% 软告警：允许继续派单，只写站内通知 + 审计（每预算每周期一次）；
 * - 100% 硬拦截：`checkDispatch()` 返回 allowed=false，并自动生成解锁/追加额度审批单；
 * - 审批通过：追加额度或临时放行后立即解除拦截；
 * - 所有变更/告警/拦截/审批写入哈希链审计账本，触发器禁止 UPDATE/DELETE。
 */
export class BudgetService {
  private readonly handle: DbHandle;
  private readonly now: () => Date;

  constructor(handle: DbHandle, options: { now?: () => Date } = {}) {
    this.handle = handle;
    this.now = options.now ?? (() => new Date());
  }

  private get sqlite() {
    return this.handle.sqlite;
  }

  // -------------------------------------------------------------------------
  // 策略 CRUD
  // -------------------------------------------------------------------------

  listPolicies(
    filter: { teamId?: string; projectId?: string; agentId?: string; scope?: BudgetScope } = {},
  ): UsageBudgetView[] {
    const where = ["scope IN ('team','project','agent')"];
    const params: unknown[] = [];
    if (filter.scope) {
      where.push('scope = ?');
      params.push(filter.scope);
    }
    if (filter.teamId) {
      where.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter.projectId) {
      where.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.agentId) {
      where.push('agent_id = ?');
      params.push(filter.agentId);
    }
    const rows = this.sqlite
      .prepare(`SELECT * FROM usage_budgets WHERE ${where.join(' AND ')} ORDER BY scope, id`)
      .all(...params) as BudgetRow[];
    return rows.map((row) => this.view(row));
  }

  getPolicy(scope: BudgetScope, scopeId: string): UsageBudgetView | null {
    const row = this.row(scope, scopeId);
    return row ? this.view(row) : null;
  }

  setPolicy(
    input: BudgetPolicyInput,
    actor: BudgetActor = { type: 'system', id: 'budget-engine' },
  ): UsageBudgetView {
    if (input.limitMicroUsd < 0) throw new UsageError('VALIDATION_ERROR', '预算上限不能为负');
    const period: BudgetPeriod = input.period ?? 'monthly';
    const currency = input.currency ?? 'USD';
    const thresholdRatio = input.thresholdRatio ?? 0.8;
    if (period === 'custom') {
      if (!input.periodStart || !input.periodEnd) {
        throw new UsageError('VALIDATION_ERROR', '自定义周期必须同时提供 periodStart 与 periodEnd');
      }
      if (Date.parse(input.periodEnd) <= Date.parse(input.periodStart)) {
        throw new UsageError('VALIDATION_ERROR', 'periodEnd 必须晚于 periodStart');
      }
    }
    const teamId = this.resolveTeamId(input.scope, input.scopeId, input.teamId);
    if (input.teamId && teamId && input.teamId !== teamId) {
      throw new UsageError('VALIDATION_ERROR', 'teamId 与资源归属不一致');
    }
    const id = this.budgetId(input.scope, input.scopeId);
    const updatedAt = this.now().toISOString();
    const previous = this.row(input.scope, input.scopeId);
    const apply = this.sqlite.transaction(() => {
      this.sqlite
        .prepare(
          `INSERT INTO usage_budgets
             (id, scope, limit_micro_usd, currency, updated_at, team_id, project_id, agent_id,
              period, period_start, period_end, threshold_ratio, release_until, release_reason, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
           ON CONFLICT(id) DO UPDATE SET
             scope = excluded.scope,
             limit_micro_usd = excluded.limit_micro_usd,
             currency = excluded.currency,
             updated_at = excluded.updated_at,
             team_id = excluded.team_id,
             project_id = excluded.project_id,
             agent_id = excluded.agent_id,
             period = excluded.period,
             period_start = excluded.period_start,
             period_end = excluded.period_end,
             threshold_ratio = excluded.threshold_ratio,
             note = excluded.note`,
        )
        .run(
          id,
          input.scope,
          input.limitMicroUsd,
          currency,
          updatedAt,
          teamId,
          input.scope === 'project' ? input.scopeId : null,
          input.scope === 'agent' ? input.scopeId : null,
          period,
          period === 'custom' ? input.periodStart! : null,
          period === 'custom' ? input.periodEnd! : null,
          thresholdRatio,
          input.note ?? null,
        );
      this.appendAudit({
        event: previous ? 'budget.updated' : 'budget.created',
        scope: input.scope,
        scopeId: input.scopeId,
        budgetId: id,
        teamId,
        projectId: input.scope === 'project' ? input.scopeId : null,
        agentId: input.scope === 'agent' ? input.scopeId : null,
        periodKey: this.windowFromValues(period, input.periodStart, input.periodEnd).key,
        decision: 'set',
        amountMicroUsd: input.limitMicroUsd,
        limitMicroUsd: input.limitMicroUsd,
        currency,
        actorType: actor.type,
        actorId: actor.id,
        detail: previous
          ? `预算限额 ${previous.limit_micro_usd} → ${input.limitMicroUsd} micro-USD`
          : `新建预算限额 ${input.limitMicroUsd} micro-USD`,
        metadata: {
          previous: previous
            ? {
                limitMicroUsd: previous.limit_micro_usd,
                period: previous.period,
                thresholdRatio: previous.threshold_ratio,
              }
            : null,
          next: {
            limitMicroUsd: input.limitMicroUsd,
            period,
            periodStart: period === 'custom' ? input.periodStart : null,
            periodEnd: period === 'custom' ? input.periodEnd : null,
            thresholdRatio,
            currency,
          },
        },
      });
    });
    apply();
    return this.getPolicy(input.scope, input.scopeId)!;
  }

  removePolicy(
    scope: BudgetScope,
    scopeId: string,
    actor: BudgetActor = { type: 'system', id: 'budget-engine' },
  ): boolean {
    const row = this.row(scope, scopeId);
    if (!row) return false;
    const apply = this.sqlite.transaction(() => {
      this.sqlite.prepare('DELETE FROM usage_budgets WHERE id = ?').run(row.id);
      this.appendAudit({
        event: 'budget.removed',
        scope,
        scopeId,
        budgetId: row.id,
        teamId: row.team_id,
        projectId: row.project_id,
        agentId: row.agent_id,
        periodKey: this.window(row).key,
        decision: 'removed',
        amountMicroUsd: row.limit_micro_usd,
        limitMicroUsd: row.limit_micro_usd,
        currency: row.currency,
        actorType: actor.type,
        actorId: actor.id,
        detail: `删除预算限额 ${row.limit_micro_usd} micro-USD`,
      });
    });
    apply();
    return true;
  }

  /**
   * 旧版 `PUT /api/usage/budget`（global/team）仍被客户端使用；
   * 变更也必须进入同一审计账本，避免出现“新引擎有审计、旧入口没有”的盲区。
   */
  recordLegacyBudgetChange(input: {
    scope: 'global' | 'team';
    scopeId: string;
    teamId: string | null;
    limitMicroUsd: number;
    currency: 'USD' | 'CNY';
    actor?: BudgetActor;
  }): void {
    const actor = input.actor ?? { type: 'user', id: 'usage-admin' };
    const window = this.monthWindow();
    this.appendAudit({
      event: 'budget.updated',
      scope: input.scope,
      scopeId: input.scopeId,
      budgetId: input.scope === 'global' ? 'global' : `team:${input.teamId ?? input.scopeId}`,
      teamId: input.teamId,
      projectId: null,
      agentId: null,
      periodKey: window.key,
      decision: 'set',
      amountMicroUsd: input.limitMicroUsd,
      limitMicroUsd: input.limitMicroUsd,
      currency: input.currency,
      actorType: actor.type,
      actorId: actor.id,
      detail: `旧版预算入口更新限额 ${input.limitMicroUsd} micro-USD`,
      metadata: { entry: 'PUT /api/usage/budget' },
    });
  }

  // -------------------------------------------------------------------------
  // 派单前硬拦截
  // -------------------------------------------------------------------------

  /**
   * 派单/轮巡前判定：按团队→项目→智能体逐级检查。
   * 任一作用域达到 100% 即拒绝；达到阈值（默认 80%）只产生一次告警与通知。
   */
  checkDispatch(
    input: BudgetCheckInput,
    actor: BudgetActor = { type: 'system', id: 'budget-engine' },
  ): BudgetCheckResult {
    const teamId =
      input.teamId ?? this.teamOfProject(input.projectId) ?? this.teamOfAgent(input.agentId);
    const candidates: Array<{ scope: BudgetScope; scopeId: string }> = [];
    if (teamId) candidates.push({ scope: 'team', scopeId: teamId });
    if (input.projectId) candidates.push({ scope: 'project', scopeId: input.projectId });
    if (input.agentId) candidates.push({ scope: 'agent', scopeId: input.agentId });

    const statuses: UsageBudgetView[] = [];
    const warnings: UsageBudgetView[] = [];
    const blockedBy: UsageBudgetView[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const row = this.row(candidate.scope, candidate.scopeId);
      if (!row || seen.has(row.id)) continue;
      seen.add(row.id);
      const status = this.view(row);
      statuses.push(status);
      if (status.blocked) {
        this.ensureBlocked(status, input.source ?? 'manual', actor);
        blockedBy.push(status);
      } else if (status.warning) {
        this.ensureWarning(status, input.source ?? 'manual');
        warnings.push(status);
      }
    }

    const evaluatedAt = this.now().toISOString();
    if (blockedBy.length > 0) {
      const first = blockedBy[0]!;
      return {
        allowed: false,
        message: `${first.message}；已生成预算超限解锁/追加额度审批单，审批通过后自动恢复派单。`,
        source: input.source ?? 'manual',
        evaluatedAt,
        warnings,
        blockedBy,
        statuses,
      };
    }
    return {
      allowed: true,
      message:
        warnings.length > 0
          ? `${warnings[0]!.message}；软告警不中断当前任务，请项目负责人关注。`
          : '预算充足',
      source: input.source ?? 'manual',
      evaluatedAt,
      warnings,
      blockedBy,
      statuses,
    };
  }

  /** 供轮巡设置/仪表盘展示：一次返回团队及其项目/智能体的预算状态。 */
  inspect(filter: { teamId?: string; projectId?: string; agentId?: string } = {}): {
    allowed: boolean;
    budgets: UsageBudgetView[];
    warnings: UsageBudgetView[];
    blocked: UsageBudgetView[];
  } {
    const budgets = this.listPolicies(filter);
    return {
      allowed: !budgets.some((budget) => budget.blocked),
      budgets,
      warnings: budgets.filter((budget) => budget.warning && !budget.blocked),
      blocked: budgets.filter((budget) => budget.blocked),
    };
  }

  // -------------------------------------------------------------------------
  // 审批
  // -------------------------------------------------------------------------

  listApprovals(
    filter: { teamId?: string; status?: string; budgetId?: string; limit?: number } = {},
  ): BudgetApprovalView[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.teamId) {
      where.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    if (filter.budgetId) {
      where.push('budget_id = ?');
      params.push(filter.budgetId);
    }
    const limit = Math.max(1, Math.min(MAX_EXPORT, filter.limit ?? DEFAULT_LIMIT));
    const rows = this.sqlite
      .prepare(
        `SELECT * FROM usage_budget_approvals${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...params, limit) as ApprovalRow[];
    return rows.map((row) => this.approvalView(row));
  }

  getApproval(id: string): BudgetApprovalView | null {
    const row = this.approvalRow(id);
    return row ? this.approvalView(row) : null;
  }

  decideApproval(
    id: string,
    input: BudgetApprovalDecision,
    fallbackActor: BudgetActor = { type: 'user', id: 'local-admin' },
  ): BudgetApprovalResult | null {
    const row = this.approvalRow(id);
    if (!row) return null;
    const actor: BudgetActor = input.actorId
      ? { type: input.actorType ?? fallbackActor.type, id: input.actorId }
      : fallbackActor;
    const budgetRow = this.sqlite
      .prepare('SELECT * FROM usage_budgets WHERE id = ?')
      .get(row.budget_id) as BudgetRow | undefined;
    if (!budgetRow) return null;
    const before = this.view(budgetRow);
    if (row.status !== 'pending') {
      return {
        approval: this.approvalView(row),
        budget: before,
        resumed: row.status === 'approved',
        applied: false,
      };
    }
    if (input.decision === 'rejected') {
      const updatedAt = this.now().toISOString();
      const apply = this.sqlite.transaction(() => {
        this.sqlite
          .prepare(
            `UPDATE usage_budget_approvals
                SET status = 'rejected', decided_by_type = ?, decided_by_id = ?, decided_at = ?, updated_at = ?
              WHERE id = ? AND status = 'pending'`,
          )
          .run(actor.type, actor.id, updatedAt, updatedAt, id);
        this.appendAudit({
          event: 'budget.approval_rejected',
          scope: row.scope as BudgetScope,
          scopeId: row.scope_id,
          budgetId: row.budget_id,
          teamId: row.team_id,
          projectId: row.project_id,
          agentId: row.agent_id,
          periodKey: row.period_key,
          decision: 'rejected',
          amountMicroUsd: 0,
          spentMicroUsd: row.spent_micro_usd,
          limitMicroUsd: before.limitMicroUsd,
          currency: before.currency,
          actorType: actor.type,
          actorId: actor.id,
          detail: `拒绝预算解锁：${row.reason ?? '预算超限'}`,
        });
      });
      apply();
      const updated = this.approvalRow(id)!;
      return {
        approval: this.approvalView(updated),
        budget: this.view(budgetRow),
        resumed: false,
        applied: true,
      };
    }

    const extra = Math.max(0, input.additionalLimitMicroUsd ?? row.requested_extra_micro_usd);
    const releaseUntil = input.releaseUntil ?? null;
    if (extra === 0 && !releaseUntil) {
      throw new UsageError('VALIDATION_ERROR', '批准时必须追加额度或指定临时放行截止时间');
    }
    if (releaseUntil && Date.parse(releaseUntil) <= this.now().getTime()) {
      throw new UsageError('VALIDATION_ERROR', '临时放行截止时间必须晚于当前时间');
    }
    const releaseReason = input.releaseReason ?? '管理员审批临时放行';
    const updatedAt = this.now().toISOString();
    const apply = this.sqlite.transaction(() => {
      this.sqlite
        .prepare(
          'UPDATE usage_budgets SET limit_micro_usd = limit_micro_usd + ?, updated_at = ? WHERE id = ?',
        )
        .run(extra, updatedAt, row.budget_id);
      if (releaseUntil) {
        this.sqlite
          .prepare('UPDATE usage_budgets SET release_until = ?, release_reason = ? WHERE id = ?')
          .run(releaseUntil, releaseReason, row.budget_id);
      }
      this.sqlite
        .prepare(
          `UPDATE usage_budget_approvals
              SET status = 'approved', granted_extra_micro_usd = ?, release_until = ?, release_reason = ?,
                  decided_by_type = ?, decided_by_id = ?, decided_at = ?, updated_at = ?
            WHERE id = ? AND status = 'pending'`,
        )
        .run(
          extra,
          releaseUntil,
          releaseUntil ? releaseReason : null,
          actor.type,
          actor.id,
          updatedAt,
          updatedAt,
          id,
        );
      this.appendAudit({
        event: 'budget.approval_approved',
        scope: row.scope as BudgetScope,
        scopeId: row.scope_id,
        budgetId: row.budget_id,
        teamId: row.team_id,
        projectId: row.project_id,
        agentId: row.agent_id,
        periodKey: row.period_key,
        decision: 'approved',
        amountMicroUsd: extra,
        spentMicroUsd: row.spent_micro_usd,
        limitMicroUsd: before.limitMicroUsd + extra,
        currency: before.currency,
        actorType: actor.type,
        actorId: actor.id,
        detail: `批准预算解锁：追加 ${microUsd(extra)}${releaseUntil ? `，临时放行至 ${releaseUntil}` : ''}`,
        metadata: { releaseUntil, releaseReason: releaseUntil ? releaseReason : null },
      });
      this.appendAudit({
        event: 'budget.unlocked',
        scope: row.scope as BudgetScope,
        scopeId: row.scope_id,
        budgetId: row.budget_id,
        teamId: row.team_id,
        projectId: row.project_id,
        agentId: row.agent_id,
        periodKey: row.period_key,
        decision: 'allow',
        amountMicroUsd: extra,
        spentMicroUsd: row.spent_micro_usd,
        limitMicroUsd: before.limitMicroUsd + extra,
        currency: before.currency,
        actorType: actor.type,
        actorId: actor.id,
        detail: '预算拦截已解除，轮巡与手动派单恢复',
        metadata: { approvalId: id, releaseUntil },
      });
    });
    apply();
    const updated = this.approvalRow(id)!;
    const budget = this.getPolicy(row.scope as BudgetScope, row.scope_id)!;
    return { approval: this.approvalView(updated), budget, resumed: !budget.blocked, applied: true };
  }

  // -------------------------------------------------------------------------
  // 审计
  // -------------------------------------------------------------------------

  listAudit(filter: BudgetAuditFilter = {}): BudgetAuditEntry[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.event) {
      where.push('event = ?');
      params.push(filter.event);
    }
    if (filter.scope) {
      where.push('scope = ?');
      params.push(filter.scope);
    }
    if (filter.scopeId) {
      where.push('scope_id = ?');
      params.push(filter.scopeId);
    }
    if (filter.teamId) {
      where.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter.from) {
      where.push('created_at >= ?');
      params.push(filter.from);
    }
    if (filter.to) {
      where.push('created_at <= ?');
      params.push(filter.to);
    }
    const limit = Math.max(1, Math.min(MAX_LIMIT, filter.limit ?? DEFAULT_LIMIT));
    const offset = Math.max(0, filter.offset ?? 0);
    const rows = this.sqlite
      .prepare(
        `SELECT * FROM usage_budget_audit${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
         ORDER BY seq ASC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as AuditRow[];
    return rows.map((row) => this.auditView(row));
  }

  /**
   * 校验哈希链：从 seq 最小到最大逐条重算。
   * 返回首个断点，便于外部定时任务/管理员确认审计未被篡改。
   */
  verifyAudit(): { ok: boolean; checked: number; brokenAt: string | null; reason: string | null } {
    const rows = this.sqlite
      .prepare('SELECT * FROM usage_budget_audit ORDER BY seq ASC')
      .all() as AuditRow[];
    let prevHash = '';
    for (const row of rows) {
      const canonical = canonicalAudit({
        prevHash,
        id: row.id,
        event: row.event,
        scope: row.scope,
        scopeId: row.scope_id,
        budgetId: row.budget_id,
        teamId: row.team_id,
        projectId: row.project_id,
        agentId: row.agent_id,
        periodKey: row.period_key,
        decision: row.decision,
        amountMicroUsd: row.amount_micro_usd,
        spentMicroUsd: row.spent_micro_usd,
        limitMicroUsd: row.limit_micro_usd,
        currency: row.currency,
        actorType: row.actor_type,
        actorId: row.actor_id,
        detail: row.detail,
        metadataJson: row.metadata_json,
        createdAt: row.created_at,
      });
      const expected = createHash('sha256').update(canonical).digest('hex');
      if (row.prev_hash !== prevHash || row.hash !== expected) {
        return {
          ok: false,
          checked: rows.indexOf(row),
          brokenAt: row.id,
          reason: row.prev_hash !== prevHash ? 'prev_hash 与上一条不一致' : 'hash 校验失败',
        };
      }
      prevHash = row.hash;
    }
    return { ok: true, checked: rows.length, brokenAt: null, reason: null };
  }

  /** 导出 CSV：含完整审计字段，便于财务/审计留档。 */
  exportCsv(filter: BudgetAuditFilter = {}): string {
    const entries = this.listAudit({ ...filter, limit: MAX_EXPORT, offset: filter.offset ?? 0 });
    const header = [
      'seq',
      'id',
      'created_at',
      'event',
      'scope',
      'scope_id',
      'budget_id',
      'team_id',
      'project_id',
      'agent_id',
      'period_key',
      'decision',
      'amount_micro_usd',
      'spent_micro_usd',
      'limit_micro_usd',
      'currency',
      'actor_type',
      'actor_id',
      'detail',
      'event_hash',
      'prev_hash',
    ];
    const escape = (value: unknown): string => {
      if (value === null || value === undefined) return '';
      const raw = String(value);
      // 防止 Excel/Sheets 把用户可控文本当公式执行。
      const text = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
      return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    const lines = [header.join(',')];
    for (const entry of entries) {
      lines.push(
        [
          entry.seq,
          entry.id,
          entry.createdAt,
          entry.event,
          entry.scope,
          entry.scopeId,
          entry.budgetId,
          entry.teamId,
          entry.projectId,
          entry.agentId,
          entry.periodKey,
          entry.decision,
          entry.amountMicroUsd,
          entry.spentMicroUsd,
          entry.limitMicroUsd,
          entry.currency,
          entry.actorType,
          entry.actorId,
          entry.detail,
          entry.hash,
          entry.prevHash,
        ]
          .map(escape)
          .join(','),
      );
    }
    return lines.join('\n');
  }

  // -------------------------------------------------------------------------
  // 内部：状态计算、通知与审计
  // -------------------------------------------------------------------------

  private budgetId(scope: BudgetScope, scopeId: string): string {
    return `${scope}:${scopeId}`;
  }

  private row(scope: BudgetScope, scopeId: string): BudgetRow | undefined {
    return this.sqlite
      .prepare('SELECT * FROM usage_budgets WHERE id = ?')
      .get(this.budgetId(scope, scopeId)) as BudgetRow | undefined;
  }

  private resolveTeamId(scope: BudgetScope, scopeId: string, provided?: string): string | null {
    if (scope === 'team') return scopeId;
    let actual: string | null = null;
    if (scope === 'project') {
      const row = this.sqlite
        .prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
        .get(scopeId) as { teamId: string | null } | undefined;
      actual = row?.teamId ?? null;
    } else {
      const row = this.sqlite
        .prepare('SELECT team_id AS teamId FROM agents WHERE id = ?')
        .get(scopeId) as { teamId: string | null } | undefined;
      actual = row?.teamId ?? null;
    }
    if (provided && actual && provided !== actual) {
      throw new UsageError('VALIDATION_ERROR', 'teamId 与资源归属不一致');
    }
    return actual ?? provided ?? null;
  }

  private teamOfProject(projectId?: string): string | null {
    if (!projectId) return null;
    const row = this.sqlite
      .prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
      .get(projectId) as { teamId: string | null } | undefined;
    return row?.teamId ?? null;
  }

  private teamOfAgent(agentId?: string): string | null {
    if (!agentId) return null;
    const row = this.sqlite
      .prepare('SELECT team_id AS teamId FROM agents WHERE id = ?')
      .get(agentId) as { teamId: string | null } | undefined;
    return row?.teamId ?? null;
  }

  private windowFromValues(
    period: string,
    start: string | null | undefined,
    end: string | null | undefined,
    at: Date = this.now(),
  ): Window {
    if (period === 'custom' && start && end) {
      return { start, end, key: `custom:${start}..${end}` };
    }
    return this.monthWindow(at);
  }

  private monthWindow(at: Date = this.now()): Window {
    const year = at.getUTCFullYear();
    const month = at.getUTCMonth();
    const start = new Date(Date.UTC(year, month, 1)).toISOString();
    const end = new Date(Date.UTC(year, month + 1, 1)).toISOString();
    return { start, end, key: `month:${year}-${String(month + 1).padStart(2, '0')}` };
  }

  private window(row: BudgetRow, at: Date = this.now()): Window {
    return this.windowFromValues(row.period, row.period_start, row.period_end, at);
  }

  private spent(row: BudgetRow, window: Window): number {
    let column: string;
    let value: string;
    if (row.scope === 'project') {
      column = 'project_id';
      value = row.project_id ?? row.id.replace(/^project:/, '');
    } else if (row.scope === 'agent') {
      column = 'agent_id';
      value = row.agent_id ?? row.id.replace(/^agent:/, '');
    } else {
      column = 'team_id';
      value = row.team_id ?? row.id.replace(/^team:/, '');
    }
    const result = this.sqlite
      .prepare(
        `SELECT COALESCE(SUM(cost_micro_usd), 0) AS spent FROM usage_records
          WHERE ${column} = ? AND created_at >= ? AND created_at < ?`,
      )
      .get(value, window.start, window.end) as { spent: number };
    return Number(result?.spent ?? 0);
  }

  private view(row: BudgetRow, at: Date = this.now()): UsageBudgetView {
    const window = this.window(row, at);
    const spent = this.spent(row, window);
    const limit = row.limit_micro_usd;
    const threshold =
      Number.isFinite(row.threshold_ratio) && row.threshold_ratio > 0 ? row.threshold_ratio : 0.8;
    const warningThreshold = limit > 0 ? Math.ceil(limit * threshold) : 0;
    const ratio = limit > 0 ? spent / limit : 0;
    const exhausted = limit > 0 && spent >= limit;
    const releaseActive = Boolean(
      row.release_until && Date.parse(row.release_until) > at.getTime(),
    );
    const blocked = exhausted && !releaseActive;
    const warning = limit > 0 && spent >= warningThreshold;
    const scope = row.scope as BudgetScope;
    let message: string;
    if (limit <= 0) {
      message = '未设置预算上限（0 表示不限）';
    } else if (blocked) {
      message = `预算已达 100% 上限（${scope} ${row.id.replace(/^[a-z]+:/, '')}：已用 ${microUsd(spent)} / 上限 ${microUsd(limit)}）`;
    } else if (exhausted && releaseActive) {
      message = `预算已超限，但管理员临时放行至 ${row.release_until}（已用 ${microUsd(spent)} / 上限 ${microUsd(limit)}）`;
    } else if (warning) {
      message = `预算已用 ${(ratio * 100).toFixed(1)}%（${scope} ${row.id.replace(/^[a-z]+:/, '')}：已用 ${microUsd(spent)} / 上限 ${microUsd(limit)}），达到 ${(threshold * 100).toFixed(0)}% 告警线`;
    } else {
      message = `预算正常（${scope} 已用 ${microUsd(spent)} / 上限 ${microUsd(limit)}）`;
    }
    return {
      id: row.id,
      scope,
      scopeId: row.id.replace(/^[a-z]+:/, ''),
      teamId: row.team_id,
      projectId: row.project_id,
      agentId: row.agent_id,
      limitMicroUsd: limit,
      currency: row.currency === 'CNY' ? 'CNY' : 'USD',
      period: (row.period === 'custom' ? 'custom' : 'monthly') as BudgetPeriod,
      periodStart: row.period_start,
      periodEnd: row.period_end,
      thresholdRatio: threshold,
      warningThresholdMicroUsd: warningThreshold,
      remainingMicroUsd: Math.max(0, limit - spent),
      spentMicroUsd: spent,
      ratio,
      warning,
      exhausted,
      temporaryRelease: releaseActive,
      releaseUntil: row.release_until,
      releaseReason: row.release_reason,
      blocked,
      note: row.note,
      updatedAt: row.updated_at,
      currentPeriodStart: window.start,
      currentPeriodEnd: window.end,
      periodKey: window.key,
      message,
    };
  }

  private ensureWarning(view: UsageBudgetView, source: string): void {
    if (this.hasAudit(WARN_EVENT, view.id, view.periodKey)) return;
    const apply = this.sqlite.transaction(() => {
      this.appendAudit({
        event: WARN_EVENT,
        scope: view.scope as BudgetScope,
        scopeId: view.scopeId,
        budgetId: view.id,
        teamId: view.teamId,
        projectId: view.projectId,
        agentId: view.agentId,
        periodKey: view.periodKey,
        decision: 'allow',
        amountMicroUsd: view.spentMicroUsd,
        spentMicroUsd: view.spentMicroUsd,
        limitMicroUsd: view.limitMicroUsd,
        currency: view.currency,
        actorType: 'system',
        actorId: 'budget-engine',
        detail: `${view.message}；来源 ${source}；软告警不中断当前任务`,
      });
    });
    apply();
    this.notify(view, 'budget_warning', 'warning', source);
  }

  private ensureBlocked(
    view: UsageBudgetView,
    source: string,
    actor: BudgetActor,
  ): BudgetApprovalView {
    const existing = this.sqlite
      .prepare(
        `SELECT * FROM usage_budget_approvals
          WHERE budget_id = ? AND period_key = ? AND status = 'pending'
          ORDER BY created_at DESC LIMIT 1`,
      )
      .get(view.id, view.periodKey) as ApprovalRow | undefined;
    if (existing) {
      if (!this.hasAudit(BLOCK_EVENT, view.id, view.periodKey)) {
        const apply = this.sqlite.transaction(() => {
          this.appendAudit({
            event: BLOCK_EVENT,
            scope: view.scope as BudgetScope,
            scopeId: view.scopeId,
            budgetId: view.id,
            teamId: view.teamId,
            projectId: view.projectId,
            agentId: view.agentId,
            periodKey: view.periodKey,
            decision: 'deny',
            amountMicroUsd: view.spentMicroUsd,
            spentMicroUsd: view.spentMicroUsd,
            limitMicroUsd: view.limitMicroUsd,
            currency: view.currency,
            actorType: actor.type,
            actorId: actor.id,
            detail: `${view.message}；来源 ${source}；已拒绝新派单`,
          });
        });
        apply();
        this.notify(view, 'budget_blocked', 'blocked', source);
      }
      return this.approvalView(existing);
    }

    const id = `budget-approval-${randomUUID()}`;
    const createdAt = this.now().toISOString();
    const requestedExtra = Math.max(1, view.limitMicroUsd);
    const reason = `预算超限解锁/追加额度：${view.message}`;
    const apply = this.sqlite.transaction(() => {
      this.sqlite
        .prepare(
          `INSERT INTO usage_budget_approvals
             (id, budget_id, team_id, project_id, agent_id, scope, scope_id, period_key, status, kind,
              reason, requested_limit_micro_usd, requested_extra_micro_usd, spent_micro_usd,
              requested_by_type, requested_by_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'budget_unlock', ?, ?, ?, ?, 'system', 'budget-engine', ?, ?)`,
        )
        .run(
          id,
          view.id,
          view.teamId,
          view.projectId,
          view.agentId,
          view.scope,
          view.scopeId,
          view.periodKey,
          reason,
          view.limitMicroUsd,
          requestedExtra,
          view.spentMicroUsd,
          createdAt,
          createdAt,
        );
      this.appendAudit({
        event: BLOCK_EVENT,
        scope: view.scope as BudgetScope,
        scopeId: view.scopeId,
        budgetId: view.id,
        teamId: view.teamId,
        projectId: view.projectId,
        agentId: view.agentId,
        periodKey: view.periodKey,
        decision: 'deny',
        amountMicroUsd: view.spentMicroUsd,
        spentMicroUsd: view.spentMicroUsd,
        limitMicroUsd: view.limitMicroUsd,
        currency: view.currency,
        actorType: actor.type,
        actorId: actor.id,
        detail: `${view.message}；来源 ${source}；已拒绝新派单并生成审批单`,
      });
      this.appendAudit({
        event: 'budget.approval_requested',
        scope: view.scope as BudgetScope,
        scopeId: view.scopeId,
        budgetId: view.id,
        teamId: view.teamId,
        projectId: view.projectId,
        agentId: view.agentId,
        periodKey: view.periodKey,
        decision: 'ask',
        amountMicroUsd: requestedExtra,
        spentMicroUsd: view.spentMicroUsd,
        limitMicroUsd: view.limitMicroUsd,
        currency: view.currency,
        actorType: 'system',
        actorId: 'budget-engine',
        detail: reason,
        metadata: { approvalId: id, requestedExtraMicroUsd: requestedExtra, source },
      });
    });
    apply();
    this.notify(view, 'budget_blocked', 'blocked', source);
    return this.approvalView(this.approvalRow(id)!);
  }

  private notify(
    view: UsageBudgetView,
    kind: string,
    stage: 'warning' | 'blocked',
    source: string,
  ): void {
    const teamId = view.teamId;
    if (!teamId) return;
    const owners = this.sqlite
      .prepare(
        "SELECT user_id AS userId FROM memberships WHERE team_id = ? AND role IN ('owner','admin')",
      )
      .all(teamId) as Array<{ userId: string }>;
    const recipients = new Set(owners.map((owner) => owner.userId));
    if (view.projectId) {
      const projectOwners = this.sqlite
        .prepare(
          "SELECT user_id AS userId FROM project_members WHERE project_id = ? AND role IN ('owner','admin','lead')",
        )
        .all(view.projectId) as Array<{ userId: string }>;
      for (const owner of projectOwners) recipients.add(owner.userId);
    }
    const title =
      stage === 'warning'
        ? `预算告警：${view.scope} ${view.scopeId} 已用 ${(view.ratio * 100).toFixed(1)}%`
        : `预算超限：${view.scope} ${view.scopeId} 已暂停派单`;
    for (const userId of recipients) {
      createNotification(this.handle, {
        userId,
        teamId,
        kind,
        sourceKey: `${kind}:${view.id}:${view.periodKey}`,
        projectId: view.projectId,
        targetType: 'none',
        actorType: 'system',
        actorId: 'budget-engine',
        title,
        payload: {
          budgetId: view.id,
          scope: view.scope,
          scopeId: view.scopeId,
          stage,
          source,
          spentMicroUsd: view.spentMicroUsd,
          limitMicroUsd: view.limitMicroUsd,
          ratio: view.ratio,
          currency: view.currency,
          periodStart: view.currentPeriodStart,
          periodEnd: view.currentPeriodEnd,
        },
      });
    }
  }

  private hasAudit(event: string, budgetId: string, periodKey: string): boolean {
    return Boolean(
      this.sqlite
        .prepare(
          'SELECT 1 FROM usage_budget_audit WHERE event = ? AND budget_id = ? AND period_key = ? LIMIT 1',
        )
        .get(event, budgetId, periodKey),
    );
  }

  private appendAudit(input: {
    event: string;
    scope: BudgetScope | 'global';
    scopeId: string;
    budgetId: string | null;
    teamId: string | null;
    projectId: string | null;
    agentId: string | null;
    periodKey: string;
    decision: string | null;
    amountMicroUsd: number | null;
    spentMicroUsd?: number | null;
    limitMicroUsd?: number | null;
    currency?: string | null;
    actorType: string;
    actorId: string;
    detail: string | null;
    metadata?: unknown;
  }): BudgetAuditEntry {
    const createdAt = this.now().toISOString();
    const id = `budget-audit-${randomUUID()}`;
    const metadataJson = JSON.stringify(input.metadata ?? {});
    const prev = this.sqlite
      .prepare('SELECT hash FROM usage_budget_audit ORDER BY seq DESC LIMIT 1')
      .get() as { hash: string } | undefined;
    const prevHash = prev?.hash ?? '';
    const hash = createHash('sha256')
      .update(
        canonicalAudit({
          prevHash,
          id,
          event: input.event,
          scope: input.scope,
          scopeId: input.scopeId,
          budgetId: input.budgetId,
          teamId: input.teamId,
          projectId: input.projectId,
          agentId: input.agentId,
          periodKey: input.periodKey,
          decision: input.decision,
          amountMicroUsd: input.amountMicroUsd,
          spentMicroUsd: input.spentMicroUsd ?? null,
          limitMicroUsd: input.limitMicroUsd ?? null,
          currency: input.currency ?? null,
          actorType: input.actorType,
          actorId: input.actorId,
          detail: input.detail,
          metadataJson,
          createdAt,
        }),
      )
      .digest('hex');
    this.sqlite
      .prepare(
        `INSERT INTO usage_budget_audit
           (id, event, scope, scope_id, budget_id, team_id, project_id, agent_id, period_key,
            decision, amount_micro_usd, spent_micro_usd, limit_micro_usd, currency,
            actor_type, actor_id, detail, metadata_json, prev_hash, hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.event,
        input.scope,
        input.scopeId,
        input.budgetId,
        input.teamId,
        input.projectId,
        input.agentId,
        input.periodKey,
        input.decision,
        input.amountMicroUsd,
        input.spentMicroUsd ?? null,
        input.limitMicroUsd ?? null,
        input.currency ?? null,
        input.actorType,
        input.actorId,
        input.detail,
        metadataJson,
        prevHash,
        hash,
        createdAt,
      );
    const row = this.sqlite
      .prepare('SELECT * FROM usage_budget_audit WHERE id = ?')
      .get(id) as AuditRow;
    return this.auditView(row);
  }

  private approvalRow(id: string): ApprovalRow | undefined {
    return this.sqlite.prepare('SELECT * FROM usage_budget_approvals WHERE id = ?').get(id) as
      ApprovalRow | undefined;
  }

  private approvalView(row: ApprovalRow): BudgetApprovalView {
    const budget = this.sqlite
      .prepare('SELECT * FROM usage_budgets WHERE id = ?')
      .get(row.budget_id) as BudgetRow | undefined;
    return {
      id: row.id,
      budgetId: row.budget_id,
      teamId: row.team_id,
      projectId: row.project_id,
      agentId: row.agent_id,
      scope: row.scope as BudgetScope,
      scopeId: row.scope_id,
      periodKey: row.period_key,
      status: row.status as BudgetApprovalView['status'],
      kind: 'budget_unlock',
      reason: row.reason,
      requestedLimitMicroUsd: row.requested_limit_micro_usd,
      requestedExtraMicroUsd: row.requested_extra_micro_usd,
      grantedExtraMicroUsd: row.granted_extra_micro_usd,
      releaseUntil: row.release_until,
      releaseReason: row.release_reason,
      spentMicroUsd: row.spent_micro_usd,
      requestedByType: row.requested_by_type,
      requestedById: row.requested_by_id,
      decidedByType: row.decided_by_type,
      decidedById: row.decided_by_id,
      decidedAt: row.decided_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(budget ? { budget: this.view(budget) } : {}),
    };
  }

  private auditView(row: AuditRow): BudgetAuditEntry {
    let metadata: unknown = {};
    try {
      metadata = JSON.parse(row.metadata_json) as unknown;
    } catch {
      metadata = { raw: row.metadata_json };
    }
    return {
      seq: row.seq,
      id: row.id,
      event: row.event,
      scope: row.scope,
      scopeId: row.scope_id,
      budgetId: row.budget_id,
      teamId: row.team_id,
      projectId: row.project_id,
      agentId: row.agent_id,
      periodKey: row.period_key,
      decision: row.decision,
      amountMicroUsd: row.amount_micro_usd,
      spentMicroUsd: row.spent_micro_usd,
      limitMicroUsd: row.limit_micro_usd,
      currency: row.currency,
      actorType: row.actor_type,
      actorId: row.actor_id,
      detail: row.detail,
      metadata,
      prevHash: row.prev_hash,
      hash: row.hash,
      createdAt: row.created_at,
    };
  }
}
