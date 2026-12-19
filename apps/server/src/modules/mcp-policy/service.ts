/** MCP 工具确认单与策略服务：会话级授权、超时拒绝、审计/最近操作。 */

import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { assessToolCall, type Assessment, type ToolRisk } from './risk.ts';

export type ConfirmationDecision = 'approved' | 'rejected' | 'session_allow';
export type ConfirmationStatus = 'pending' | 'approved' | 'rejected' | 'session_allow' | 'expired';

export interface ConfirmationView extends Assessment {
  id: string;
  sessionId: string;
  runId: string | null;
  status: ConfirmationStatus;
  requestedBy: string;
  createdAt: string;
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  /** 请求参数指纹：重放时校验「同一调用」，防止换个参数复用批准。 */
  argsFingerprint: string;
  /** 被重放消费的时间；已消费的批准不能再次放行。 */
  consumedAt: string | null;
}

export interface AuditRecord {
  id: string;
  sessionId: string;
  runId: string | null;
  tool: string;
  risk: ToolRisk;
  decision: 'auto_allow' | 'approved' | 'rejected' | 'session_allow' | 'expired' | 'revoked';
  actor: string;
  affectedCount: number;
  at: string;
}

export interface SessionGrant {
  sessionId: string;
  tool: string;
  ruleKey: string;
  grantedBy: string;
  at: string;
}

export interface EvaluateInput {
  tool: string;
  args?: Record<string, unknown>;
  sessionId: string;
  runId?: string | null;
  actor?: string;
  /** 批准后重放：带上上一次 confirm 返回的确认单 id。 */
  confirmationId?: string | null;
}

export interface EvaluateResult {
  decision: 'allow' | 'confirm';
  assessment: Assessment;
  confirmationId: string | null;
  /** confirm 时给出轮询/提示用；allow 时为 null。 */
  reason: string | null;
}

export interface McpPolicyOptions {
  /** 确认单超时（毫秒），超时按拒绝处理。 */
  confirmationTimeoutMs?: number;
  /** 最近操作保留条数。 */
  recentLimit?: number;
  /** 审计 JSONL 落盘路径（缺省仅内存）；重启后仍可追溯。 */
  auditLogPath?: string;
  now?: () => Date;
}

export const DEFAULT_CONFIRMATION_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_RECENT_LIMIT = 200;

/**
 * 会话级确认策略。
 *
 * - 只读工具：直接 allow（审计 auto_allow）；
 * - 写入/危险/批量：创建 pending 确认单，直到 resolve；
 * - session_allow：同一 session 内同工具 + 同规则直接放行；
 * - 超时：pending → expired（deny），并写审计；
 * - 撤销：revokeSession 清空该会话的授权。
 */
export class McpPolicyService {
  private readonly confirmations = new Map<string, ConfirmationView>();
  private readonly grants = new Set<string>();
  private readonly audits: AuditRecord[] = [];
  private readonly timeoutMs: number;
  private readonly recentLimit: number;
  private readonly now: () => Date;
  private readonly auditLogPath: string | undefined;

  constructor(options: McpPolicyOptions = {}) {
    this.timeoutMs = options.confirmationTimeoutMs ?? DEFAULT_CONFIRMATION_TIMEOUT_MS;
    this.recentLimit = options.recentLimit ?? DEFAULT_RECENT_LIMIT;
    this.now = options.now ?? (() => new Date());
    this.auditLogPath = options.auditLogPath;
  }

  /** 稳定指纹：参数按 key 排序后 JSON，避免字段顺序影响判定。 */
  private fingerprint(args: Record<string, unknown>): string {
    const stable = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(stable);
      if (value && typeof value === 'object') {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, item]) => [key, stable(item)]),
        );
      }
      return value;
    };
    return JSON.stringify(stable(args));
  }

  private grantKey(sessionId: string, tool: string): string {
    return `${sessionId}::${tool}`;
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private audit(record: Omit<AuditRecord, 'id' | 'at'>): AuditRecord {
    const entry: AuditRecord = { ...record, id: `mcpaudit-${randomUUID()}`, at: this.nowIso() };
    this.audits.push(entry);
    if (this.auditLogPath) {
      try {
        mkdirSync(dirname(this.auditLogPath), { recursive: true });
        appendFileSync(this.auditLogPath, JSON.stringify(entry) + '\n', 'utf8');
      } catch {
        // 落盘失败不影响工具调用，内存记录仍在
      }
    }
    if (this.audits.length > this.recentLimit)
      this.audits.splice(0, this.audits.length - this.recentLimit);
    return entry;
  }

  /** 清理超时确认单：pending 超过 expiresAt → expired（默认拒绝）。 */
  expireStale(): number {
    const now = this.now().getTime();
    let expired = 0;
    for (const item of this.confirmations.values()) {
      if (item.status !== 'pending') continue;
      if (Date.parse(item.expiresAt) <= now) {
        item.status = 'expired';
        item.decidedAt = this.nowIso();
        item.decidedBy = 'timeout';
        expired += 1;
        this.audit({
          sessionId: item.sessionId,
          runId: item.runId,
          tool: item.tool,
          risk: item.risk,
          decision: 'expired',
          actor: 'system',
          affectedCount: item.affectedCount,
        });
      }
    }
    return expired;
  }

  /** 工具调用前评估：只读放行，其余返回 confirm + 确认单 id。 */
  evaluate(input: EvaluateInput): EvaluateResult {
    this.expireStale();
    const args = input.args ?? {};
    const assessment = assessToolCall(input.tool, args);
    const actor = input.actor ?? 'agent';
    const fingerprint = this.fingerprint(args);

    // 批准后的重放：确认单必须是同一会话、同一工具、参数指纹一致、且未被消费过。
    if (input.confirmationId) {
      const existing = this.confirmations.get(input.confirmationId);
      const reusable =
        existing &&
        existing.status === 'approved' &&
        existing.consumedAt === null &&
        existing.tool === input.tool &&
        existing.sessionId === input.sessionId &&
        existing.argsFingerprint === fingerprint;

      if (reusable) {
        existing.consumedAt = this.nowIso();
        this.audit({
          sessionId: input.sessionId,
          runId: input.runId ?? existing.runId,
          tool: input.tool,
          risk: assessment.risk,
          decision: 'approved',
          actor,
          affectedCount: assessment.affectedCount,
        });
        return {
          decision: 'allow',
          assessment,
          confirmationId: null,
          reason: '已批准的调用重放',
        };
      }

      // 不可复用（换参数/已消费/会话不符/状态不对）：不静默放行，落到下面重新要确认。
    }
    if (!assessment.needsConfirmation) {
      this.audit({
        sessionId: input.sessionId,
        runId: input.runId ?? null,
        tool: input.tool,
        risk: assessment.risk,
        decision: 'auto_allow',
        actor,
        affectedCount: assessment.affectedCount,
      });
      return { decision: 'allow', assessment, confirmationId: null, reason: null };
    }

    if (this.grants.has(this.grantKey(input.sessionId, input.tool))) {
      this.audit({
        sessionId: input.sessionId,
        runId: input.runId ?? null,
        tool: input.tool,
        risk: assessment.risk,
        decision: 'session_allow',
        actor,
        affectedCount: assessment.affectedCount,
      });
      return {
        decision: 'allow',
        assessment,
        confirmationId: null,
        reason: '本次会话已允许该工具',
      };
    }

    const createdAt = this.nowIso();
    const confirmation: ConfirmationView = {
      ...assessment,
      id: `mcpconfirm-${randomUUID()}`,
      sessionId: input.sessionId,
      runId: input.runId ?? null,
      status: 'pending',
      requestedBy: actor,
      createdAt,
      expiresAt: new Date(this.now().getTime() + this.timeoutMs).toISOString(),
      decidedBy: null,
      decidedAt: null,
      argsFingerprint: fingerprint,
      consumedAt: null,
    };
    this.confirmations.set(confirmation.id, confirmation);
    return {
      decision: 'confirm',
      assessment,
      confirmationId: confirmation.id,
      reason: assessment.reason,
    };
  }

  listPending(sessionId?: string): ConfirmationView[] {
    this.expireStale();
    return [...this.confirmations.values()].filter(
      (item) => item.status === 'pending' && (!sessionId || item.sessionId === sessionId),
    );
  }

  /**
   * 查确认单；带 sessionId 时校验归属（MCP 查询/resume 必须带），不匹配视为不存在，
   * 防止其它会话拿到 id 就能读到确认内容。人工审批 UI 可不传（用户决策不受会话限制）。
   */
  get(id: string, sessionId?: string): ConfirmationView | null {
    this.expireStale();
    const item = this.confirmations.get(id);
    if (!item) return null;
    if (sessionId && item.sessionId !== sessionId) return null;
    return item;
  }

  /** 决策：approved 放行；rejected 拒绝（调用方不得写入）；session_allow 记入当前会话授权。 */
  resolve(
    id: string,
    decision: ConfirmationDecision,
    actor = 'user',
  ): { confirmation: ConfirmationView; finalDecision: 'allow' | 'deny' } | null {
    this.expireStale();
    const current = this.confirmations.get(id);
    if (!current) return null;
    if (current.status !== 'pending') {
      const allow = current.status === 'approved' || current.status === 'session_allow';
      return { confirmation: current, finalDecision: allow ? 'allow' : 'deny' };
    }

    current.status = decision;
    current.decidedBy = actor;
    current.decidedAt = this.nowIso();
    if (decision === 'session_allow') {
      this.grants.add(this.grantKey(current.sessionId, current.tool));
    }
    this.audit({
      sessionId: current.sessionId,
      runId: current.runId,
      tool: current.tool,
      risk: current.risk,
      decision,
      actor,
      affectedCount: current.affectedCount,
    });
    return { confirmation: current, finalDecision: decision === 'rejected' ? 'deny' : 'allow' };
  }

  /** 撤销某会话的全部授权（退出/结束会话时调用）。 */
  revokeSession(sessionId: string): number {
    let removed = 0;
    for (const key of [...this.grants]) {
      if (!key.startsWith(`${sessionId}::`)) continue;
      this.grants.delete(key);
      removed += 1;
    }
    if (removed > 0) {
      this.audit({
        sessionId,
        runId: null,
        tool: '*',
        risk: 'write',
        decision: 'revoked',
        actor: 'user',
        affectedCount: removed,
      });
    }
    return removed;
  }

  listGrants(sessionId: string): SessionGrant[] {
    return [...this.grants]
      .filter((key) => key.startsWith(`${sessionId}::`))
      .map((key) => {
        const tool = key.slice(sessionId.length + 2);
        return { sessionId, tool, ruleKey: key, grantedBy: 'user', at: this.nowIso() };
      });
  }

  recent(limit = 50, sessionId?: string): AuditRecord[] {
    const items = sessionId
      ? this.audits.filter((item) => item.sessionId === sessionId)
      : this.audits;
    return items.slice(-Math.max(1, Math.min(limit, this.recentLimit))).reverse();
  }
}
