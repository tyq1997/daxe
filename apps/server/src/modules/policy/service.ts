import { PolicyEngine } from './engine.ts';
import { PolicyStore, type ApprovalView, type AuditEntry } from './store.ts';
import type { PolicyRequest, PolicyResult } from './schemas.ts';
import type { DbHandle } from '../../db/client.ts';

/** 策略校验结果：ask 时带审批单 id，调用方据此阻塞/弹窗。 */
export interface CheckOutcome {
  decision: 'allow' | 'ask' | 'deny';
  ruleId: string | null;
  reason: string;
  approvalId: string | null;
  auditId: string;
}

export interface PolicyActor {
  type: 'user' | 'agent' | 'system';
  id: string;
}

/**
 * 策略服务：静态检查 + 审批单 + 审计。
 *
 * 运行前用 `checkPlan()` 做静态拦截；运行中每次工具调用用 `checkToolCall()`；
 * ask 会创建审批单，`resolveApproval()` 决策后返回最终 allow/deny。
 * 超时未决策 = 默认拒绝（`expireStale()` 在每次查询前跑一次）。
 */
export class PolicyService {
  private readonly store: PolicyStore;
  private readonly engine: PolicyEngine;
  /** 本次会话内放行的规则（「本次会话允许」）。 */
  private readonly sessionAllowed = new Set<string>();

  constructor(handle: DbHandle, options: { engine?: PolicyEngine } = {}) {
    this.store = new PolicyStore(handle);
    this.engine = options.engine ?? new PolicyEngine();
  }

  get policyEngine(): PolicyEngine {
    return this.engine;
  }

  get policyStore(): PolicyStore {
    return this.store;
  }

  /** 运行前静态检查：任一 deny → 整体拒绝；任一 ask → 需要审批。 */
  checkPlan(
    steps: PolicyRequest[],
    context: { runId?: string; actor: PolicyActor; action?: string; workspaceRoot?: string },
  ): { decision: 'allow' | 'ask' | 'deny'; results: CheckOutcome[] } {
    const outcomes = steps.map((step) =>
      this.check(step, { ...context, action: context.action ?? step.kind }),
    );
    if (outcomes.some((item) => item.decision === 'deny')) return { decision: 'deny', results: outcomes };
    if (outcomes.some((item) => item.decision === 'ask')) return { decision: 'ask', results: outcomes };
    return { decision: 'allow', results: outcomes };
  }

  /** 单次检查（工具调用/命令执行前）。会写审计；ask 时创建审批单。 */
  check(
    request: PolicyRequest,
    context: { runId?: string; actor: PolicyActor; action?: string; workspaceRoot?: string },
  ): CheckOutcome {
    const result: PolicyResult = this.engine.evaluate(
      request,
      context.workspaceRoot ? { workspaceRoot: context.workspaceRoot } : {},
    );

    // 「本次会话允许」：同规则不再重复打扰（仍然留审计）。
    if (result.decision === 'ask' && result.ruleId && this.sessionAllowed.has(result.ruleId)) {
      const audit = this.store.recordAudit({
        runId: context.runId ?? null,
        actorType: context.actor.type,
        actorId: context.actor.id,
        action: context.action ?? request.kind,
        target: request.value,
        decision: 'session_allow',
        ruleId: result.ruleId,
        reason: '本次会话已允许该规则',
      });
      return { decision: 'allow', ruleId: result.ruleId, reason: result.reason, approvalId: null, auditId: audit.id };
    }

    const audit = this.store.recordAudit({
      runId: context.runId ?? null,
      actorType: context.actor.type,
      actorId: context.actor.id,
      action: context.action ?? request.kind,
      target: request.value,
      decision: result.decision,
      ruleId: result.ruleId,
      reason: result.reason,
    });

    if (result.decision !== 'ask') {
      return { decision: result.decision, ruleId: result.ruleId, reason: result.reason, approvalId: null, auditId: audit.id };
    }

    const approval = this.store.createApproval({
      runId: context.runId ?? null,
      action: context.action ?? request.kind,
      target: request.value,
      ruleId: result.ruleId,
      reason: result.reason,
      requestedById: context.actor.id,
      requestedByType: context.actor.type,
      timeoutMs: this.engine.approvalTimeoutMs,
    });

    return {
      decision: 'ask',
      ruleId: result.ruleId,
      reason: result.reason,
      approvalId: approval.id,
      auditId: audit.id,
    };
  }

  listPending(runId?: string): ApprovalView[] {
    this.store.expireStale();
    return this.store.listApprovals({ ...(runId ? { runId } : {}), status: 'pending' });
  }

  listApprovals(runId?: string): ApprovalView[] {
    this.store.expireStale();
    return this.store.listApprovals(runId ? { runId } : {});
  }

  getApproval(id: string): ApprovalView | null {
    this.store.expireStale();
    return this.store.getApproval(id);
  }

  /**
   * 决策审批单。
   * - approved：允许并写审计；
   * - rejected：拒绝并写审计（调用方应终止 run）；
   * - session_allow：本次会话内同规则自动放行。
   * 已超时/已决策的单子按当前状态返回，不重复写。
   */
  resolveApproval(
    id: string,
    decision: 'approved' | 'rejected' | 'session_allow',
    actor: PolicyActor,
  ): { approval: ApprovalView; finalDecision: 'allow' | 'deny' } | null {
    this.store.expireStale();
    const current = this.store.getApproval(id);
    if (!current) return null;
    if (current.status !== 'pending') {
      return { approval: current, finalDecision: current.status === 'approved' || current.status === 'session_allow' ? 'allow' : 'deny' };
    }

    const updated = this.store.decideApproval(id, decision, { type: actor.type, id: actor.id });
    if (!updated) return null;

    if (decision === 'session_allow' && updated.ruleId) this.sessionAllowed.add(updated.ruleId);

    this.store.recordAudit({
      runId: updated.runId,
      actorType: actor.type,
      actorId: actor.id,
      action: `approval:${updated.action}`,
      target: updated.target,
      decision,
      ruleId: updated.ruleId,
      reason: updated.reason,
    });

    return { approval: updated, finalDecision: decision === 'rejected' ? 'deny' : 'allow' };
  }

  /** 超时处理：把过期待批单置 timeout 并写审计（默认拒绝）。 */
  expireStale(): ApprovalView[] {
    const expired = this.store.expireStale();
    for (const approval of expired) {
      this.store.recordAudit({
        runId: approval.runId,
        actorType: 'system',
        actorId: 'policy-timeout',
        action: `approval:${approval.action}`,
        target: approval.target,
        decision: 'timeout',
        ruleId: approval.ruleId,
        reason: `审批超时（${approval.expiresAt}）默认拒绝`,
      });
    }
    return expired;
  }

  auditForRun(runId: string): AuditEntry[] {
    return this.store.listAuditByRun(runId);
  }
}