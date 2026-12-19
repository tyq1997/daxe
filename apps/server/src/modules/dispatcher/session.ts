/**
 * TAN-11078 [中转接入 E05]：标签/能力/设备/ACL/优先级派单后的会话绑定与恢复。
 *
 * 边界：
 * - 候选、租约、并发抢占与结果回写仍由既有 DispatcherService 负责，不在本模块重写第二套状态机；
 * - 本模块把「设备/ACL 门禁 → 真实认领 → issue-run-session 绑定 → 结果落库 → 恢复」串成一条链路；
 * - 只保存设备/注册/账号的 ID 或引用，不保存令牌、Worker key 或 JWT；
 * - 会话状态不是事项状态：回报成功只进入团队审核态，是否完成由人工审批决定。
 */
import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import type { AgentConnectionService } from '../agent-connections/service.ts';
import type { WorkerAccessService, WorkerRegistrationView } from '../agent-worker/service.ts';
import type { DispatcherService } from './service.ts';

export type IssueSessionStatus =
  | 'running'
  | 'recovering'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'revoked'
  | 'released';

export interface SessionAccessInput {
  agentId: string;
  teamId: string;
  deviceId?: string;
  cwd?: string;
  sessionKey?: string;
  accountRef?: string;
  platformId?: string;
}

export type ClaimSessionInput = SessionAccessInput;

export interface ReportSessionInput extends SessionAccessInput {
  runId: string;
  outcome: 'succeeded' | 'failed' | 'canceled';
  summary: string;
}

export interface IssueSessionView {
  id: string;
  issueId: string;
  runId: string;
  agentId: string;
  teamId: string;
  connectionId: string | null;
  sessionKey: string;
  deviceId: string;
  registrationId: string | null;
  accountRef: string;
  platformId: string;
  priority: string;
  claimSource: string;
  selection: Record<string, unknown>;
  status: IssueSessionStatus;
  claimVersion: number | null;
  claimHash: string | null;
  outcome: string | null;
  result: string | null;
  leaseUntil: string | null;
  recoveredFrom: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  version: number;
}

interface SessionRow {
  id: string;
  issue_id: string;
  run_id: string;
  agent_id: string;
  team_id: string;
  connection_id: string | null;
  session_key: string;
  device_id: string;
  registration_id: string | null;
  account_ref: string;
  platform_id: string;
  priority: string;
  claim_source: string;
  selection: string;
  status: string;
  claim_version: number | null;
  claim_hash: string | null;
  outcome: string | null;
  result: string | null;
  lease_until: string | null;
  recovered_from: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  version: number;
}

export interface DispatchSessionServiceOptions {
  handle: DbHandle;
  dispatcher: DispatcherService;
  access: WorkerAccessService;
  /** 可选：C01 原生会话绑定；未注入时仍保存 issue-run-session，但 connection_id 为空。 */
  connections?: AgentConnectionService;
  now?: () => Date;
}

const ACTIVE = ['running', 'recovering'];

export class DispatchSessionService {
  private readonly handle: DbHandle;
  private readonly dispatcher: DispatcherService;
  private readonly access: WorkerAccessService;
  private readonly connections?: AgentConnectionService;
  private readonly now: () => Date;

  constructor(options: DispatchSessionServiceOptions) {
    this.handle = options.handle;
    this.dispatcher = options.dispatcher;
    this.access = options.access;
    this.connections = options.connections;
    this.now = options.now ?? (() => new Date());
  }

  private get sqlite() {
    return this.handle.sqlite;
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  /**
   * 真实认领一条事项并保存绑定。
   * 设备/ACL 在认领前过门禁；标签/能力/优先级由 dispatch.claimExternal 按真实候选判定；
   * dispatch_jobs 主键 + 事务保证两个 Agent 同抢只有一人拿到 run。
   */
  claim(input: ClaimSessionInput): { task: NonNullable<ReturnType<DispatcherService['claimExternal']>>; session: IssueSessionView } | null {
    const registration = this.permit(input);
    const task = this.dispatcher.claimExternal(input.agentId, input.teamId);
    if (!task) return null;

    const issueId = this.issueIdOfRun(task.runId);
    const issue = this.sqlite.prepare('SELECT priority FROM issues WHERE id = ?')
      .get(issueId) as { priority: string } | undefined;
    const priority = issue?.priority ?? 'none';
    const deviceId = input.deviceId ?? registration?.deviceId ?? '';
    const connection = this.bindConnection(task.runId, input, registration, task.issue.identifier, deviceId);
    const selection = {
      // 标签命中来自 Worker 实际收到的载荷，不是从配置里猜的。
      labels: task.issue.labels.map((label) => ({ id: label.id, name: label.name })),
      // 执行能力来自真实平台注册信息。
      capability: { adapterType: task.executor.adapterType, connection: task.executor.connection },
      // 设备与 ACL：只记 ID/引用和授权能力，不记令牌或完整目录。
      deviceId,
      registrationId: registration?.id ?? null,
      acl: {
        accountRef: registration?.accountRef ?? input.accountRef ?? '',
        platformId: task.executor.platformId,
        capabilities: registration?.capabilities ?? [],
      },
      priority,
      version: task.issue.version,
    };
    const now = this.nowIso();
    const id = randomUUID();
    try {
      this.sqlite.transaction(() => {
        // 同一事项的旧活跃会话（断线/重启后处于 recovering）必须先让位，
        // 否则部分唯一索引会拒绝新会话，导致恢复后的任务无法继续。
        this.sqlite.prepare(
          `UPDATE dispatch_issue_sessions
              SET status = 'released', recovered_from = 'superseded', updated_at = ?, version = version + 1
            WHERE issue_id = ? AND status IN ('running', 'recovering') AND run_id <> ?`,
        ).run(now, issueId, task.runId);
        this.sqlite.prepare(
          `INSERT INTO dispatch_issue_sessions
             (id, issue_id, run_id, agent_id, team_id, connection_id, session_key, device_id,
              registration_id, account_ref, platform_id, priority, claim_source, selection,
              status, claim_version, claim_hash, lease_until, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'worker', ?, 'running', ?, ?, ?, ?, ?)`,
        ).run(
          id,
          issueId,
          task.runId,
          input.agentId,
          input.teamId,
          connection?.id ?? null,
          input.sessionKey ?? task.issue.identifier,
          deviceId,
          registration?.id ?? null,
          registration?.accountRef ?? input.accountRef ?? '',
          task.executor.platformId ?? '',
          priority,
          JSON.stringify(selection),
          task.issue.version,
          task.issue.contentHash,
          task.leaseUntil,
          now,
          now,
        );
      }).immediate();
    } catch (error) {
      // 绑定失败时不能留下「已认领但没有会话」的孤儿任务：释放刚拿到的 run。
      this.dispatcher.releaseStale(issueId, task.runId, 'session-binding-failed');
      if (String((error as Error).message).includes('UNIQUE')) {
        throw appError('CONFLICT', '该事项已有活跃会话，重复认领被拒绝');
      }
      throw error;
    }
    this.access.recordRun(registration?.id, 'task_claimed', task.runId, {
      deviceId,
      cwd: input.cwd ?? null,
      issueId,
    });
    return { task, session: this.byRun(task.runId)! };
  }

  /** 续租；断线重连后同一 run 仍可恢复到 running。 */
  heartbeat(input: SessionAccessInput & { runId: string }) {
    this.permit(input);
    const session = this.byRun(input.runId);
    if (session && (session.agentId !== input.agentId || session.teamId !== input.teamId)) {
      throw appError('CONFLICT', 'run 不属于当前 Agent/团队');
    }
    const result = this.dispatcher.heartbeatExternal(input.agentId, input.teamId, input.runId);
    if (session) {
      const status = session.status === 'recovering' ? 'running' : session.status;
      if (ACTIVE.includes(status)) {
        this.sqlite.prepare(
          "UPDATE dispatch_issue_sessions SET status = ?, lease_until = ?, recovered_from = NULL, updated_at = ?, version = version + 1 WHERE id = ?",
        ).run(status, result.leaseUntil, this.nowIso(), session.id);
      }
    }
    return { ...result, session: this.byRun(input.runId) };
  }

  /**
   * TAN-11067 返修：给 RunService.cancel 的定向停止回调。
   * 只写本 run 的取消指令与 Worker 可见回执事件，不撤销整条注册、不影响其它 run。
   */
  requestCancellation(runId: string): boolean {
    const session = this.byRun(runId);
    const result = this.dispatcher.requestCancelExternal(runId);
    if (!result) return false;
    this.access.recordRun(session?.registrationId, 'cancel_requested', runId, {
      issueId: result.issueId,
    });
    return true;
  }

  /**
   * 回写结果：重复回执不重复落库、不重复写评论；不同 outcome 重放一律拒绝。
   * 撤销过的 Worker 不能补回报，但历史会话与回执仍可读。
   * 取消后的 canceled 是停止确认；迟到结果标记为 late，不改写已取消状态。
   */
  report(input: ReportSessionInput): {
    runId: string;
    issueId: string;
    outcome: 'succeeded' | 'failed' | 'canceled';
    duplicate: boolean;
    session: IssueSessionView;
    acknowledged?: boolean;
    late?: boolean;
  } {
    const registration = this.permit(input);
    const session = this.byRun(input.runId);
    if (session && (session.agentId !== input.agentId || session.teamId !== input.teamId)) {
      throw appError('CONFLICT', 'run 不属于当前 Agent/团队');
    }
    if (session?.status === 'revoked') {
      throw appError('FORBIDDEN', 'Worker 注册已撤销，不能再回报该任务', { kind: 'worker-revoked' });
    }
    if (session && !ACTIVE.includes(session.status)) {
      if (session.outcome === input.outcome) {
        return {
          runId: input.runId, issueId: session.issueId, outcome: input.outcome,
          duplicate: true, session, late: session.status === 'canceled' && input.outcome !== 'canceled',
        };
      }
      // 已取消会话收到迟到结果：不覆盖终态，从 dispatch 侧留一条 late_result 事件。
      if (session.status === 'canceled') {
        const late = this.dispatcher.reportExternal(
          input.agentId, input.teamId, input.runId, input.outcome, input.summary,
        );
        this.access.recordRun(registration?.id, 'task_late_report', input.runId, {
          issueId: late.issueId, outcome: input.outcome,
        });
        return {
          runId: input.runId, issueId: late.issueId, outcome: input.outcome,
          duplicate: false, session, late: true,
        };
      }
      throw appError('CONFLICT', '同一 run 已有不同结果的回执，不能覆盖');
    }

    const result = this.dispatcher.reportExternal(
      input.agentId, input.teamId, input.runId, input.outcome, input.summary,
    );
    // 取消已下发、Worker 还没确认停止就来报结果：按迟到处理，不推进会话到成功/失败。
    if ('late' in result && result.late) {
      this.access.recordRun(registration?.id, 'task_late_report', input.runId, {
        issueId: result.issueId, outcome: input.outcome,
      });
      return {
        runId: input.runId, issueId: result.issueId, outcome: input.outcome,
        duplicate: false, session: session ?? this.byRun(input.runId)!, late: true,
      };
    }
    const now = this.nowIso();
    const detail = redactSecrets(input.summary).slice(0, 6000);
    const status: IssueSessionStatus =
      input.outcome === 'succeeded' ? 'completed' : input.outcome === 'canceled' ? 'canceled' : 'failed';
    const kind = input.outcome === 'succeeded'
      ? 'task_completed' : input.outcome === 'canceled' ? 'task_canceled' : 'task_failed';
    this.access.recordRun(registration?.id, kind, input.runId, { issueId: result.issueId });
    if (session) {
      this.sqlite.prepare(
        `UPDATE dispatch_issue_sessions
            SET status = ?, outcome = ?, result = ?, finished_at = ?, updated_at = ?, version = version + 1
          WHERE id = ?`,
      ).run(status, input.outcome, detail, now, now, session.id);
    } else {
      // 兼容旧 run：补建绑定，保证结果仍可从 issue-run-session 维度查询。
      this.sqlite.prepare(
        `INSERT INTO dispatch_issue_sessions
           (id, issue_id, run_id, agent_id, team_id, session_key, device_id, account_ref, platform_id,
            status, outcome, result, selection, created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, '{}', ?, ?, ?)`,
      ).run(
        randomUUID(), result.issueId, input.runId, input.agentId, input.teamId,
        input.sessionKey ?? '', input.deviceId ?? '', input.accountRef ?? '',
        status, input.outcome, detail, now, now, now,
      );
    }
    if (this.connections && !('late' in result && result.late)) {
      // 只记事件，不改事项状态；事项是否完成由人工审批决定。
      this.connections.recordRunEvent(input.runId, {
        type: input.outcome === 'succeeded'
          ? 'worker-done' : input.outcome === 'canceled' ? 'worker-canceled' : 'worker-failed',
        seq: 2,
        payload: { status: input.outcome },
      });
    }
    return {
      runId: input.runId,
      issueId: result.issueId,
      outcome: input.outcome,
      duplicate: false,
      session: this.byRun(input.runId)!,
      ...('acknowledged' in result ? { acknowledged: result.acknowledged } : {}),
      ...('late' in result ? { late: result.late } : {}),
    };
  }

  /**
   * 启动/断线/重启后的恢复：先回收过期租约，再把会话与 run/job 现状对齐；
   * 已成功的 run 落回结果，撤销/崩溃的 run 释放给另一台授权设备重领。
   * 幂等，可反复调用。
   */
  recover(): { recovered: number; released: number; rebuilt: number } {
    this.dispatcher.reapExpiredLeases();
    const rows = this.sqlite.prepare(
      `SELECT s.*, j.state AS job_state, j.lease_until AS job_lease, r.status AS run_status
         FROM dispatch_issue_sessions s
         LEFT JOIN dispatch_jobs j ON j.issue_id = s.issue_id
         LEFT JOIN runs r ON r.id = s.run_id
        WHERE s.status IN ('running', 'recovering')`,
    ).all() as Array<SessionRow & { job_state: string | null; job_lease: string | null; run_status: string | null }>;
    let recovered = 0;
    let released = 0;

    for (const row of rows) {
      const now = this.nowIso();
      const registration = row.registration_id
        ? this.sqlite.prepare('SELECT status FROM agent_worker_registrations WHERE id = ?')
            .get(row.registration_id) as { status: string } | undefined
        : undefined;
      if (registration?.status === 'revoked') {
        if (row.run_status === 'running' || row.run_status === 'queued' || row.run_status === 'awaiting_approval') {
          if (this.dispatcher.releaseStale(row.issue_id, row.run_id, 'worker-revoked')) released += 1;
        } else {
          this.dispatcher.clearAutoAssignment(row.issue_id, row.run_id, row.agent_id);
        }
        this.sqlite.prepare(
          "UPDATE dispatch_issue_sessions SET status = 'revoked', recovered_from = 'registration-revoked', updated_at = ?, version = version + 1 WHERE id = ?",
        ).run(now, row.id);
        recovered += 1;
        continue;
      }

      if (row.run_status === 'succeeded') {
        const done = this.sqlite.prepare(
          "SELECT payload FROM run_events WHERE run_id = ? AND seq = 2 AND type = 'done'",
        ).get(row.run_id) as { payload: string } | undefined;
        let result = row.result;
        if (!result && done) {
          try {
            const payload = JSON.parse(done.payload) as { summary?: string };
            result = payload.summary ? redactSecrets(payload.summary).slice(0, 6000) : null;
          } catch {
            result = null;
          }
        }
        this.sqlite.prepare(
          "UPDATE dispatch_issue_sessions SET status = 'completed', outcome = 'succeeded', result = COALESCE(?, result), finished_at = COALESCE(finished_at, ?), recovered_from = 'run-succeeded', updated_at = ?, version = version + 1 WHERE id = ?",
        ).run(result, now, now, row.id);
        recovered += 1;
        continue;
      }

      const runActive = row.run_status === 'running' || row.run_status === 'queued' || row.run_status === 'awaiting_approval';
      const leaseActive = Boolean(row.job_lease && Date.parse(row.job_lease) > this.now().getTime());
      if (row.job_state === 'running' && runActive && leaseActive) continue;
      // 已经恢复过的会话（job 已回队列）不再重复改写，保证 recover() 幂等。
      if (row.status === 'recovering' && row.job_state !== 'running') continue;

      if (row.job_state === 'running') {
        if (this.dispatcher.releaseStale(row.issue_id, row.run_id, 'lease-expired-or-run-terminal')) released += 1;
      } else {
        // reapExpiredLeases 已把 job 放回队列：仍需按不可变回执撤销该 run 自动产生的指派，
        // 否则旧执行者会一直占着 assignee，其它设备永远领不到。
        this.dispatcher.clearAutoAssignment(row.issue_id, row.run_id, row.agent_id);
      }
      this.sqlite.prepare(
        "UPDATE dispatch_issue_sessions SET status = 'recovering', recovered_from = ?, updated_at = ?, version = version + 1 WHERE id = ?",
      ).run(row.job_state === 'running' ? 'lease-expired' : 'job-requeued', now, row.id);
      recovered += 1;
    }

    // 进程在「真实认领成功」与「写会话行」之间崩溃时，run/job 仍在但会话缺失：按不可变回执补建。
    const orphans = this.sqlite.prepare(
      `SELECT j.issue_id, j.run_id, j.agent_id, j.lease_until, i.team_id, i.priority
         FROM dispatch_jobs j
         JOIN runs r ON r.id = j.run_id
         JOIN issues i ON i.id = j.issue_id
        WHERE j.state = 'running' AND r.id LIKE 'external-%'
          AND NOT EXISTS (SELECT 1 FROM dispatch_issue_sessions s WHERE s.run_id = r.id)`,
    ).all() as Array<{ issue_id: string; run_id: string; agent_id: string; lease_until: string | null; team_id: string; priority: string }>;
    const eventStmt = this.sqlite.prepare(
      "SELECT payload FROM run_events WHERE run_id = ? AND seq = 1 AND type = 'status'",
    );
    for (const orphan of orphans) {
      const event = eventStmt.get(orphan.run_id) as { payload: string } | undefined;
      let claim: { claimVersion?: number; claimHash?: string } = {};
      try {
        claim = event ? JSON.parse(event.payload) as typeof claim : {};
      } catch {
        claim = {};
      }
      const now = this.nowIso();
      this.sqlite.prepare(
        `INSERT INTO dispatch_issue_sessions
           (id, issue_id, run_id, agent_id, team_id, priority, selection, status, claim_version,
            claim_hash, lease_until, recovered_from, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'recovering', ?, ?, ?, 'restart-rebuild', ?, ?)`,
      ).run(
        randomUUID(), orphan.issue_id, orphan.run_id, orphan.agent_id, orphan.team_id,
        orphan.priority, JSON.stringify({ rebuilt: true, source: 'restart-rebuild' }),
        claim.claimVersion ?? null, claim.claimHash ?? null, orphan.lease_until, now, now,
      );
    }
    return { recovered, released, rebuilt: orphans.length };
  }

  /** 管理端撤销注册时调用：拒绝新任务，并释放该注册下的活跃 run 供其它设备重领。 */
  revoke(registrationId: string): number {
    const rows = this.sqlite.prepare(
      `SELECT issue_id, run_id, agent_id FROM dispatch_issue_sessions
        WHERE registration_id = ? AND status IN ('running', 'recovering')`,
    ).all(registrationId) as Array<{ issue_id: string; run_id: string; agent_id: string }>;
    let released = 0;
    for (const row of rows) {
      if (!this.dispatcher.releaseStale(row.issue_id, row.run_id, 'worker-revoked')) {
        this.dispatcher.clearAutoAssignment(row.issue_id, row.run_id, row.agent_id);
      } else {
        released += 1;
      }
      this.sqlite.prepare(
        "UPDATE dispatch_issue_sessions SET status = 'revoked', recovered_from = 'registration-revoked', updated_at = ?, version = version + 1 WHERE run_id = ?",
      ).run(this.nowIso(), row.run_id);
    }
    return released;
  }

  byRun(runId: string): IssueSessionView | null {
    const row = this.sqlite.prepare('SELECT * FROM dispatch_issue_sessions WHERE run_id = ?')
      .get(runId) as SessionRow | undefined;
    return row ? this.view(row) : null;
  }

  list(filter: { teamId?: string; issueId?: string; agentId?: string; limit?: number } = {}): IssueSessionView[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.teamId) { clauses.push('team_id = ?'); params.push(filter.teamId); }
    if (filter.issueId) { clauses.push('issue_id = ?'); params.push(filter.issueId); }
    if (filter.agentId) { clauses.push('agent_id = ?'); params.push(filter.agentId); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.sqlite.prepare(
      `SELECT * FROM dispatch_issue_sessions ${where} ORDER BY created_at DESC LIMIT ?`,
    ).all(...params, Math.min(500, Math.max(1, filter.limit ?? 100))) as SessionRow[];
    return rows.map((row) => this.view(row));
  }

  private permit(input: SessionAccessInput): WorkerRegistrationView | null {
    return this.access.assertAllowed(
      { id: input.agentId, teamId: input.teamId },
      {
        ...(input.deviceId ? { deviceId: input.deviceId } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        capability: 'dispatcher',
      },
    );
  }

  private bindConnection(
    runId: string,
    input: SessionAccessInput,
    registration: WorkerRegistrationView | null,
    sessionKey: string,
    deviceId: string,
  ): { id: string } | null {
    if (!this.connections) return null;
    try {
      const connection = this.connections.bind({
        agentId: input.agentId,
        platformId: input.platformId ?? registration?.platformId ?? '',
        deviceId,
        accountRef: input.accountRef ?? registration?.accountRef ?? '',
        cwd: input.cwd ?? '',
        sessionKey: input.sessionKey ?? sessionKey,
      });
      this.connections.startRun(connection.id, { runId });
      return connection;
    } catch {
      // C01 会话绑定失败（例如需要 rebind）不能吞掉已真实领取的 run；
      // 会话行仍会落库，connection_id 留空，后续由人工重新绑定。
      return null;
    }
  }

  private issueIdOfRun(runId: string): string {
    const row = this.sqlite.prepare('SELECT issue_id AS issueId FROM runs WHERE id = ?')
      .get(runId) as { issueId: string } | undefined;
    if (!row) throw appError('NOT_FOUND', 'run 不存在');
    return row.issueId;
  }

  private view(row: SessionRow): IssueSessionView {
    let selection: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.selection) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        selection = parsed as Record<string, unknown>;
      }
    } catch {
      selection = {};
    }
    return {
      id: row.id,
      issueId: row.issue_id,
      runId: row.run_id,
      agentId: row.agent_id,
      teamId: row.team_id,
      connectionId: row.connection_id,
      sessionKey: row.session_key,
      deviceId: row.device_id,
      registrationId: row.registration_id,
      accountRef: row.account_ref,
      platformId: row.platform_id,
      priority: row.priority,
      claimSource: row.claim_source,
      selection,
      status: row.status as IssueSessionStatus,
      claimVersion: row.claim_version,
      claimHash: row.claim_hash,
      outcome: row.outcome,
      result: row.result,
      leaseUntil: row.lease_until,
      recoveredFrom: row.recovered_from,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at,
      version: row.version,
    };
  }
}
