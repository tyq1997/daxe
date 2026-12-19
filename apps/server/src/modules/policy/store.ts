import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import type { PolicyResult } from './schemas.ts';

export type AuditDecision = 'allow' | 'ask' | 'deny' | 'approved' | 'rejected' | 'timeout' | 'session_allow';

export interface AuditEntry {
  id: string;
  runId: string | null;
  actorType: 'user' | 'agent' | 'system';
  actorId: string;
  action: string;
  target: string;
  decision: AuditDecision;
  ruleId: string | null;
  reason: string | null;
  createdAt: string;
}

export interface ApprovalView {
  id: string;
  runId: string | null;
  action: string;
  target: string;
  ruleId: string | null;
  reason: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'timeout' | 'session_allow';
  requestedByType: string;
  requestedById: string;
  decidedByType: string | null;
  decidedById: string | null;
  decidedAt: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface CreateAuditInput {
  runId?: string | null;
  actorType?: 'user' | 'agent' | 'system';
  actorId: string;
  action: string;
  target: string;
  decision: AuditDecision;
  ruleId?: string | null;
  reason?: string | null;
}

/** 策略审计与审批的持久化（SQLite）。 */
export class PolicyStore {
  private readonly handle: DbHandle;
  private readonly now: () => Date;

  constructor(handle: DbHandle, now: () => Date = () => new Date()) {
    this.handle = handle;
    this.now = now;
  }

  private get sqlite() {
    return this.handle.sqlite;
  }

  recordAudit(input: CreateAuditInput): AuditEntry {
    const id = randomUUID();
    this.sqlite
      .prepare(
        `INSERT INTO policy_audit (id, run_id, actor_type, actor_id, action, target, decision, rule_id, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.runId ?? null,
        input.actorType ?? 'agent',
        input.actorId,
        input.action,
        input.target,
        input.decision,
        input.ruleId ?? null,
        input.reason ?? null,
      );
    return this.getAudit(id)!;
  }

  getAudit(id: string): AuditEntry | null {
    const row = this.sqlite.prepare('SELECT * FROM policy_audit WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? toAudit(row) : null;
  }

  listAuditByRun(runId: string): AuditEntry[] {
    const rows = this.sqlite
      .prepare('SELECT * FROM policy_audit WHERE run_id = ? ORDER BY created_at ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map(toAudit);
  }

  createApproval(input: {
    runId?: string | null;
    action: string;
    target: string;
    ruleId?: string | null;
    reason?: string | null;
    requestedById: string;
    requestedByType?: string;
    timeoutMs: number;
  }): ApprovalView {
    const id = randomUUID();
    const expiresAt = new Date(this.now().getTime() + input.timeoutMs).toISOString();
    this.sqlite
      .prepare(
        `INSERT INTO approvals (id, run_id, action, target, rule_id, reason, requested_by_type, requested_by_id, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.runId ?? null,
        input.action,
        input.target,
        input.ruleId ?? null,
        input.reason ?? null,
        input.requestedByType ?? 'agent',
        input.requestedById,
        expiresAt,
      );
    return this.getApproval(id)!;
  }

  getApproval(id: string): ApprovalView | null {
    const row = this.sqlite.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? toApproval(row) : null;
  }

  listApprovals(filter: { runId?: string; status?: string } = {}): ApprovalView[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.runId) {
      where.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    const sql = `SELECT * FROM approvals${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC`;
    return (this.sqlite.prepare(sql).all(...params) as Array<Record<string, unknown>>).map(toApproval);
  }

  decideApproval(
    id: string,
    decision: 'approved' | 'rejected' | 'session_allow',
    actor: { type: string; id: string },
  ): ApprovalView | null {
    const current = this.getApproval(id);
    if (!current) return null;
    this.sqlite
      .prepare(
        `UPDATE approvals
            SET status = ?, decided_by_type = ?, decided_by_id = ?, decided_at = ?
          WHERE id = ? AND status = 'pending'`,
      )
      .run(decision, actor.type, actor.id, this.now().toISOString(), id);
    return this.getApproval(id);
  }

  /** 超时未决策 → 置 timeout（默认拒绝），返回被处理的审批。 */
  expireStale(): ApprovalView[] {
    const nowIso = this.now().toISOString();
    const stale = this.sqlite
      .prepare("SELECT * FROM approvals WHERE status = 'pending' AND expires_at <= ?")
      .all(nowIso) as Array<Record<string, unknown>>;
    if (stale.length === 0) return [];
    const update = this.sqlite.prepare(
      "UPDATE approvals SET status = 'timeout', decided_at = ? WHERE id = ? AND status = 'pending'",
    );
    const apply = this.sqlite.transaction(() => {
      for (const row of stale) update.run(nowIso, String(row['id']));
    });
    apply();
    return stale.map((row) => this.getApproval(String(row['id']))!).filter(Boolean);
  }
}

function toAudit(row: Record<string, unknown>): AuditEntry {
  return {
    id: String(row['id']),
    runId: (row['run_id'] as string | null) ?? null,
    actorType: (row['actor_type'] as AuditEntry['actorType']) ?? 'agent',
    actorId: String(row['actor_id']),
    action: String(row['action']),
    target: String(row['target']),
    decision: row['decision'] as AuditDecision,
    ruleId: (row['rule_id'] as string | null) ?? null,
    reason: (row['reason'] as string | null) ?? null,
    createdAt: String(row['created_at']),
  };
}

function toApproval(row: Record<string, unknown>): ApprovalView {
  return {
    id: String(row['id']),
    runId: (row['run_id'] as string | null) ?? null,
    action: String(row['action']),
    target: String(row['target']),
    ruleId: (row['rule_id'] as string | null) ?? null,
    reason: (row['reason'] as string | null) ?? null,
    status: row['status'] as ApprovalView['status'],
    requestedByType: String(row['requested_by_type']),
    requestedById: String(row['requested_by_id']),
    decidedByType: (row['decided_by_type'] as string | null) ?? null,
    decidedById: (row['decided_by_id'] as string | null) ?? null,
    decidedAt: (row['decided_at'] as string | null) ?? null,
    expiresAt: String(row['expires_at']),
    createdAt: String(row['created_at']),
  };
}

export function decisionToPolicy(result: PolicyResult): AuditDecision {
  return result.decision;
}