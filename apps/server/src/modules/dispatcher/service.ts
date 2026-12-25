import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import type { RunService } from '../runs/service.ts';
import type { McpDispatchGateDecision } from '../agent-connections/mcp-dispatch-gate.ts';
import { canClaimTriageState } from '../issues/schemas.ts';
import { recordProgressEvent } from '../projects/progress-history.ts';
import { createTeamStateRules, type TeamStateRules } from '../workflow-states/resolver.ts';
import {
  issueContentVersion,
  workerClaimReceipt,
  type IssueContentVersion,
  type WorkerClaimReceipt,
} from '../schedule/fingerprint.ts';
import {
  DEFAULT_CONFIG,
  PRIORITY_RANK,
  TERMINAL_STATES,
  type AutoProcessMode,
  type DispatchAuditView,
  type DispatchJobView,
  type DispatcherConfig,
} from './schemas.ts';
import { renderTaskBrief, type TaskBrief } from './brief.ts';
import {
  dedupeReasons,
  evaluateExecutor,
  executorMode,
  executorCanServeTeam,
  hasExecutorCapacity,
  parseJsonArray,
  rankExecutors,
  type DispatchReason,
  type SelectableAgent,
} from './selector.ts';

export interface DispatcherOptions {
  runService: Pick<RunService, 'start' | 'get' | 'cancel'>;
  config?: Partial<DispatcherConfig>;
  now?: () => Date;
  /** TAN-11004：按团队配置解析可领取/审核/终态；缺省从 workflow_states 读取。 */
  stateRules?: TeamStateRules;
  /**
   * TAN-11173（M03）：派单前只校验本任务必需的 MCP 能力。
   * 自动轮巡、手动派单、MCP 派单与 Worker 认领共用同一实现。
   */
  capabilityGate?: (issueId: string, agentId: string) => McpDispatchGateDecision;
}

/**
 * TAN-11029：执行者来源。
 * - assignee：人手动指派；project：项目默认 Agent；两者都不会被失败重派改掉；
 * - label/all/schedule：调度器自动匹配出来的，失败后允许换执行者（失败重派）。
 */
export type AssignmentSource = 'assignee' | 'project' | 'label' | 'all' | 'schedule';
const SOFT_ASSIGNMENT_SOURCES: ReadonlySet<string> = new Set(['label', 'all', 'schedule']);

/**
 * TAN-11128：派单模型的来源。
 * - user：用户在派单时显式指定，执行端不得擅自换模型；
 * - automatic：Daxe 按难度/成本自动选型，只是建议，本机没有时允许换用本机可用模型。
 */
export type ModelSelection = 'user' | 'automatic';

interface CandidateRow {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  teamId: string;
  priority: string;
  assigneeType: string | null;
  assigneeId: string | null;
  projectId: string | null;
  createdAt: string;
  /** TAN-11021 返修：业务分诊状态，与操作状态 state 分离。 */
  triageState: string | null;
}

/** TAN-11029：选择器需要的全部真实字段（enabled 在 SQL 层过滤，running 单列统计）。 */
interface AgentRow extends SelectableAgent {
  enabled: boolean;
}

type Resolution = { agentId: string; source: 'assignee' | 'project' | 'label' | 'all'; explicit: boolean };

/** 一条事项的派单决策：选中的执行者，或为什么选不出来。 */
export interface ExecutorDecision {
  choice: { agentId: string; source: AssignmentSource; explicit: boolean; previousAgentId?: string } | null;
  agent: AgentRow | null;
  reasons: DispatchReason[];
  /** 命中的执行者只能由 Worker 主动认领：服务端不推，不算阻塞。 */
  pullOnly: boolean;
}

/** TAN-11029：队列里待派事项的阻塞原因（验收：无可用执行者时展示原因）。 */
export interface BlockedIssueView {
  issueId: string;
  identifier: string;
  title: string;
  reasons: DispatchReason[];
}

export interface ScheduleDeliveryReceipt {
  issueId: string;
  agentId: string;
  external: boolean;
  /** true 表示只登记了待领任务，run 必须由 Worker 从真实入口领取后创建。 */
  pending: boolean;
  runId?: string;
}

const ACTIVE_RUN_STATES = ['queued', 'running', 'awaiting_approval'];

/**
 * 自动派单引擎。
 *
 * 一轮 tick 的职责：
 * 1. 回收过期租约（进程崩了也不会把 issue 锁死）；
 * 2. 把运行中的 job 与 run 状态对账（成功/失败/重试/needs-human）；
 * 3. 挑选候选 issue（Todo、无活跃 run、blocks / blocked_by 两方向的 blocker 都未完成）→ 解析指派 → 抢占（事务）→ 起 run。
 *
 * 「同一个 issue 只跑一次」由 dispatch_jobs 主键 + runs 的部分唯一索引双重保证。
 */
export class DispatcherService {
  private readonly handle: DbHandle;
  private readonly runService: Pick<RunService, 'start' | 'get'> & Partial<Pick<RunService, 'cancel'>>;
  private readonly config: DispatcherConfig;
  private readonly now: () => Date;
  private readonly stateRules: TeamStateRules;
  private readonly capabilityGate?: (issueId: string, agentId: string) => McpDispatchGateDecision;
  private tickTimer: ReturnType<typeof setInterval> | undefined;

  constructor(handle: DbHandle, options: DispatcherOptions) {
    this.handle = handle;
    this.runService = options.runService;
    this.config = { ...DEFAULT_CONFIG, ...options.config };
    this.now = options.now ?? (() => new Date());
    this.stateRules = options.stateRules ?? createTeamStateRules(handle);
    this.capabilityGate = options.capabilityGate;
  }

  get settings(): DispatcherConfig {
    return this.config;
  }

  private get sqlite() {
    return this.handle.sqlite;
  }

  // ---------------------------------------------------------------- 暂停控制

  isPaused(scope: 'global' | 'agent' | 'project', refId = ''): boolean {
    const row = this.sqlite
      .prepare('SELECT paused FROM dispatch_control WHERE scope = ? AND ref_id = ?')
      .get(scope, refId) as { paused: number } | undefined;
    return row?.paused === 1;
  }

  setPaused(scope: 'global' | 'agent' | 'project', refId: string, paused: boolean): void {
    this.sqlite
      .prepare(
        `INSERT INTO dispatch_control (scope, ref_id, paused, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope, ref_id) DO UPDATE SET paused = excluded.paused, updated_at = excluded.updated_at`,
      )
      .run(scope, refId, paused ? 1 : 0, this.nowIso());
    this.audit(null, null, paused ? 'pause' : 'resume', `${scope}:${refId || '*'}`);
  }

  // ---------------------------------------------------------------- agent 配置

  setAgentMode(agentId: string, mode: AutoProcessMode, labelIds?: string[]): void {
    this.sqlite
      .prepare('UPDATE agents SET auto_process_mode = ?, auto_process_labels = ?, version = version + 1, updated_at = ? WHERE id = ?')
      .run(mode, JSON.stringify(labelIds ?? []), this.nowIso(), agentId);
    this.audit(null, agentId, 'mode', mode);
  }

  getAgentMode(agentId: string): { mode: AutoProcessMode; labelIds: string[] } | null {
    const row = this.sqlite
      .prepare('SELECT auto_process_mode AS mode, auto_process_labels AS labels FROM agents WHERE id = ?')
      .get(agentId) as { mode: AutoProcessMode; labels: string } | undefined;
    if (!row) return null;
    return { mode: row.mode, labelIds: parseJsonArray(row.labels) };
  }

  // ---------------------------------------------------------------- 查询视图

  queue(): DispatchJobView[] {
    return this.rows(
      "SELECT * FROM dispatch_jobs WHERE state IN ('queued', 'running') ORDER BY updated_at ASC",
    );
  }

  recent(limit = 50): DispatchJobView[] {
    return this.rows('SELECT * FROM dispatch_jobs ORDER BY updated_at DESC LIMIT ?', [limit]);
  }

  auditLog(limit = 100): DispatchAuditView[] {
    const rows = this.sqlite
      .prepare('SELECT * FROM dispatch_audit ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row['id']),
      issueId: (row['issue_id'] as string | null) ?? null,
      agentId: (row['agent_id'] as string | null) ?? null,
      action: String(row['action']),
      detail: (row['detail'] as string | null) ?? null,
      createdAt: String(row['created_at']),
    }));
  }

  // ---------------------------------------------------------------- 调度

  /** 跑一轮调度；返回本轮新起的 run 数。 */
  tick(): { claimed: number; paused: boolean; blocked: number; skipped: BlockedIssueView[] } {
    // 暂停只阻止「领新单」：租约回收与 run 对账必须继续，
    // 否则暂停时运行中的 job 会永远停在 running（验收 3）。
    // 顺序很重要：先对账终态 run，再给仍活跃的 run 续租，最后才回收真正过期的租约。
    this.expireExternalRuns();
    this.syncRunningJobs();
    this.renewActiveLeases();
    this.reapExpiredLeases();
    if (this.isPaused('global')) return { claimed: 0, paused: true, blocked: 0, skipped: [] };

    const candidates = this.candidates();
    let claimed = 0;
    let blocked = 0;
    const skipped: BlockedIssueView[] = [];

    for (const issue of candidates) {
      if (this.isPaused('global')) break;
      // TAN-11029：派单决策收敛到 decide()，把「显式指派 / 项目默认 / 标签 / 能力 / 可用性」
      // 与「为什么选不出来」放在同一处，tick 只负责执行结果。
      const decision = this.decide(issue);
      if (!decision.choice || !decision.agent) {
        if (decision.reasons.length > 0) {
          blocked += 1;
          if (skipped.length < 50) {
            skipped.push({ issueId: issue.id, identifier: issue.identifier, title: issue.title, reasons: decision.reasons });
          }
        }
        continue;
      }

      const agent = decision.agent;
      const gate = this.capabilityGate?.(issue.id, agent.id);
      if (gate && !gate.allowed) {
        this.recordGateBlock(issue, agent.id, gate);
        blocked += 1;
        if (skipped.length < 50) {
          skipped.push({
            issueId: issue.id,
            identifier: issue.identifier,
            title: issue.title,
            reasons: [{
              code: gate.status === 'repairing' ? 'mcp-repairing' : 'mcp-blocked',
              message: `${gate.message}${gate.nextStep ? ` · ${gate.nextStep}` : ''}`,
              agentId: agent.id,
            }],
          });
        }
        continue;
      }
      // 桥接型 Agent（含所有 Worker 平台）由 Worker 主动认领，服务端不替它起 run。
      if (decision.pullOnly) continue;
      if (issue.projectId && this.isPaused('project', issue.projectId)) continue;
      if (this.hasActiveRun(issue.id)) continue;
      if (!hasExecutorCapacity(agent)) {
        blocked += 1;
        if (skipped.length < 50) {
          skipped.push({
            issueId: issue.id,
            identifier: issue.identifier,
            title: issue.title,
            reasons: [{ code: 'capacity-full', message: `并发已满（${agent.running}/${agent.maxConcurrentRuns}）`, agentId: agent.id }],
          });
        }
        continue;
      }

      // 候选选出后事项可能已被归档、阻塞或退分诊；启动前实时复核，失败不写队列。
      if (!this.claimEligible(issue)) continue;

      // 载荷先组装（目标/上下文/验收条件），失败时不留下「已认领但没起 run」的残缺状态。
      const brief = this.taskBrief(issue.id, decision.choice.source, decision.choice.explicit);

      // 事务内抢占：dispatch_jobs 主键保证同一 issue 只会被一个 tick 抢到。
      const claimedJob = this.claim(issue.id, agent.id, decision.choice.source);
      if (!claimedJob) continue;

      try {
        const run = this.runService.start(issue.id, {
          agentId: agent.id,
          prompt: brief.promptText,
        });
        this.sqlite
          .prepare('UPDATE dispatch_jobs SET run_id = ?, updated_at = ? WHERE issue_id = ?')
          .run(run.id, this.nowIso(), issue.id);
        this.assignClaim(issue, agent.id, decision.choice.source);
        this.audit(
          issue.id,
          agent.id,
          'dispatch',
          `run=${run.id} source=${decision.choice.source}${decision.choice.previousAgentId ? ` failoverFrom=${decision.choice.previousAgentId}` : ''}`,
        );
        if (decision.choice.previousAgentId) {
          this.reassign(issue.id, decision.choice.previousAgentId, agent.id);
        }
        claimed += 1;
      } catch (error) {
        this.markFailure(issue.id, agent.id, error instanceof Error ? error.message : String(error));
      }
    }

    this.syncRunningJobs();
    return { claimed, paused: false, blocked, skipped };
  }


  /**
   * TAN-11027：把指定事项交付给指定调度 Agent（周期同步的真实投递入口）。
   *
   * 本机 Agent 起一条真实 run。外部 Agent 只登记待领任务，不预先创建 run：
   * Worker 必须从 /api/agent-worker/claim（或 /api/agent-worker/mcp 的
   * claim_issue）真实领取，由 claimExternal 创建 external run 并返回 runId；
   * 服务端收到该 runId 后才算确认交付、允许推进游标。
   * 返回 null 表示本轮未交付（暂停/满负荷/被抢占/已指派给其他 Agent）。
   */
  deliverToAgent(
    issueId: string,
    agentId: string,
    source: Resolution['source'] | 'schedule' = 'schedule',
    configId?: string,
    model?: string,
    // TAN-11128：'user' = 用户在派单时显式指定；'automatic' = Daxe 自动选型。
    // 只有显式指定才对执行端构成「不许换模型」的硬约束。
    modelSelection?: ModelSelection,
  ): ScheduleDeliveryReceipt | null {
    const issue = this.sqlite.prepare(
      `SELECT id, identifier, title, description, team_id AS teamId, project_id AS projectId,
              assignee_type AS assigneeType, assignee_id AS assigneeId
         FROM issues WHERE id = ?`,
    ).get(issueId) as {
      id: string; identifier: string; title: string; description: string | null;
      teamId: string | null; projectId: string | null;
      assigneeType: string | null; assigneeId: string | null;
    } | undefined;
    const agent = this.agentRow(agentId);
    if (!issue || !agent) return null;
    if (!executorCanServeTeam(agent, issue.teamId)) return null;
    if (issue.assigneeType && (issue.assigneeType !== 'agent' || issue.assigneeId !== agentId)) return null;
    if (this.isPaused('global') || this.isPaused('agent', agentId)) return null;
    if (issue.projectId && this.isPaused('project', issue.projectId)) return null;

    const existing = this.sqlite.prepare(
      "SELECT status, run_id AS runId, model_id AS model FROM schedule_dispatches WHERE issue_id = ? AND agent_id = ?",
    ).get(issueId, agentId) as { status: string; runId: string | null; model: string | null } | undefined;
    if (model && (existing?.status === 'claimed' || existing?.status === 'pending') && existing.model !== model) return null;
    if (existing?.status === 'claimed' && existing.runId) {
      const confirmed = this.confirmScheduleDelivery(issueId, agentId);
      if (confirmed) return { issueId, agentId, external: true, pending: false, runId: confirmed };
    }
    const gate = this.capabilityGate?.(issueId, agentId);
    if (gate && !gate.allowed) {
      this.recordGateBlock({ id: issueId, identifier: issue.identifier }, agentId, gate);
      return null;
    }
    // 登记/启动入口实时复核：无资格时不写指派、run、队列或调度状态。
    // 已由真实 Worker 认领的 run 走上面的确认分支，不受确认后状态变化影响。
    if (!this.claimEligible(issue, { allowReview: true })) return null;
    if (existing?.status === 'pending') {
      return { issueId, agentId, external: true, pending: true };
    }
    if (this.hasActiveRun(issueId)) return null;

    // 新派单的 DSH 和 WorkBuddy 会话由原生适配器启动，可自行定位已安装的 CLI。
    const nativeModelRun = model && agent.scope === 'local' && ['dsh', 'workbuddy'].includes(agent.adapterType);
    const mode = nativeModelRun ? 'local' : executorMode(agent).mode;
    if (mode === 'unrunnable') {
      // 能力不足不是「本轮没轮到」：留一条审计，便于解释为什么这条始终没派出去。
      this.audit(issueId, agentId, 'delivery-rejected', `reason=${executorMode(agent).reason?.code ?? 'unrunnable'}`);
      return null;
    }

    if (mode === 'local') {
      // 本机启动前再复核一次，避免登记到起 run 之间状态变化。
      if (!this.claimEligible(issue, { allowReview: true })) return null;
      if (!hasExecutorCapacity(agent)) return null;
      const claimed = this.claim(issueId, agentId, source);
      if (!claimed) return null;
      const now = this.nowIso();
      try {
        const brief = this.taskBrief(issueId, source, false,
          source === 'schedule' && configId ? { configId, agentId } : undefined);
        const run = this.runService.start(issueId, {
          agentId,
          prompt: brief.promptText,
          ...(model ? { model, sessionMode: 'new' as const, delegated: true } : {}),
        });
        this.sqlite.prepare('UPDATE dispatch_jobs SET run_id = ?, updated_at = ? WHERE issue_id = ?')
          .run(run.id, now, issueId);
        this.assignClaim(issue as CandidateRow, agentId, source);
        this.audit(issueId, agentId, 'dispatch', `run=${run.id} source=${source}${model ? ' model=' + JSON.stringify(model) : ''}`);
        return { issueId, agentId, external: false, pending: false, runId: run.id };
      } catch (error) {
        this.markFailure(issueId, agentId, error instanceof Error ? error.message : String(error));
        return null;
      }
    }

    // 外部 Agent：只登记待领任务。dispatch_jobs 保持 queued，Worker 的
    // claimExternal 才会把它当作可领取候选；run 不能在服务端凭空创建。
    // 这里不能用服务端并发上限拒绝登记：Worker 会在前一条完成后再领取剩余事项。
    const now = this.nowIso();
    const queued = this.sqlite.prepare(
      `INSERT INTO dispatch_jobs (issue_id, agent_id, state, attempts, lease_until, next_attempt_at, assignment_source, created_at, updated_at)
       VALUES (?, ?, 'queued', 0, NULL, NULL, ?, ?, ?)
       ON CONFLICT(issue_id) DO UPDATE SET
         agent_id = excluded.agent_id,
         state = 'queued',
         attempts = 0,
         run_id = NULL,
         lease_until = NULL,
         next_attempt_at = NULL,
         assignment_source = excluded.assignment_source,
         updated_at = excluded.updated_at
       WHERE dispatch_jobs.state <> 'running'`,
    ).run(issueId, agentId, source, now, now);
    if (!queued.changes) return null;
    this.assignClaim(issue as CandidateRow, agentId, source);
    const offered = this.sqlite.prepare(
      `INSERT INTO schedule_dispatches (id, config_id, issue_id, agent_id, status, created_at, model_id, model_selection)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
       ON CONFLICT(issue_id, agent_id) DO UPDATE SET
         config_id = excluded.config_id,
         model_id = excluded.model_id,
         model_selection = excluded.model_selection,
         status = 'pending',
         run_id = NULL,
         claimed_at = NULL,
         confirmed_at = NULL,
         claimed_version = NULL,
         claimed_hash = NULL,
         claimed_payload_hash = NULL
       WHERE schedule_dispatches.status <> 'claimed'`,
    ).run(randomUUID(), configId ?? null, issueId, agentId, now, model ?? null,
      model ? (modelSelection ?? 'automatic') : null);
    if (!offered.changes) return null;
    this.audit(issueId, agentId, 'schedule-offer', `config=${configId ?? '-'} source=${source}${model ? ' model=' + JSON.stringify(model) : ''}`);
    return { issueId, agentId, external: true, pending: true };
  }

  /**
   * 服务端确认 Worker 已从真实入口领到任务：runId 由 claimExternal 写入。
   * 只接受两类版本：领取回执本身；或同一 run 自身推进状态后记录的后继版本。
   * 回报时从数据库重新读出的任意版本一律不能证明已交付。
   */
  confirmScheduleDelivery(issueId: string, agentId: string): string | null {
    return this.sqlite.transaction(() => {
      const row = this.sqlite.prepare(
        `SELECT d.run_id AS runId, d.claimed_version AS claimedVersion, d.claimed_hash AS claimedHash
           FROM schedule_dispatches d
           JOIN runs r ON r.id = d.run_id
          WHERE d.issue_id = ? AND d.agent_id = ? AND d.status = 'claimed'`,
      ).get(issueId, agentId) as {
        runId: string; claimedVersion: number | null; claimedHash: string | null;
      } | undefined;
      if (!row?.runId || row.claimedVersion === null || row.claimedHash === null) return null;

      const issue = this.sqlite.prepare('SELECT id, state, version FROM issues WHERE id = ?')
        .get(issueId) as { id: string; state: string; version: number } | undefined;
      if (!issue) return null;
      const current = issueContentVersion(this.sqlite, issue);
      const claim: WorkerClaimReceipt = {
        version: row.claimedVersion, hash: row.claimedHash, payloadHash: '',
      };
      const matchesClaim = row.claimedVersion === current.version && row.claimedHash === current.hash;
      const matchesReceipt = !matchesClaim && this.matchesRunProof(row.runId, claim, current);
      if (!matchesClaim && !matchesReceipt) {
        // Worker 收到的是旧版本，或当前版本不是该 run 自己推进出来的：
        // 作废旧 run 并退回待领，让变化后的版本保持重投资格。
        this.invalidateStaleScheduleClaim(issueId, agentId, row.runId, current.version);
        return null;
      }

      const updated = this.sqlite.prepare(
        "UPDATE schedule_dispatches SET status = 'confirmed', confirmed_at = ? WHERE issue_id = ? AND agent_id = ? AND status = 'claimed'",
      ).run(this.nowIso(), issueId, agentId);
      if (!updated.changes) return null;
      this.audit(issueId, agentId, 'schedule-confirmed', `run=${row.runId} version=${current.version}`);
      return row.runId;
    }).immediate();
  }

  /**
   * 只有同一 run 的不可变领取回执 + 该 run 自身造成的状态推进，才能替另一个版本背书。
   * 回报事件不记录「回报时读到的当前版本」，因此用户编辑不会被当成 run 的交付物。
   */
  private matchesRunProof(
    runId: string,
    claim: WorkerClaimReceipt,
    current: IssueContentVersion,
  ): boolean {
    const event = this.sqlite.prepare(
      "SELECT payload FROM run_events WHERE run_id = ? AND seq = 2 AND type = 'done'",
    ).get(runId) as { payload: string } | undefined;
    if (!event) return false;
    const payload = JSON.parse(event.payload) as {
      claimVersion?: number | null;
      claimHash?: string | null;
      stale?: boolean;
      producedVersion?: number | null;
      producedHash?: string | null;
    };
    if (payload.claimVersion !== claim.version || payload.claimHash !== claim.hash) return false;
    if (payload.stale) return false;
    return payload.producedVersion === current.version && payload.producedHash === current.hash;
  }

  /** 领取后内容已变化：旧 run 作废，登记退回待领，不写失败退避以免阻塞新版重投。 */
  private invalidateStaleScheduleClaim(issueId: string, agentId: string, runId: string, version: number): void {
    const now = this.nowIso();
    this.sqlite.prepare(
      `UPDATE runs SET status = 'failed', finished_at = ?, updated_at = ?, error_message = ?
        WHERE id = ? AND status IN ('queued', 'running', 'awaiting_approval')`,
    ).run(now, now, '领取后事项内容已变更，旧版运行作废', runId);
    this.sqlite.prepare(
      `UPDATE dispatch_jobs
          SET state = 'queued', run_id = NULL, lease_until = NULL, next_attempt_at = NULL, updated_at = ?
        WHERE issue_id = ? AND run_id = ?`,
    ).run(now, issueId, runId);
    this.sqlite.prepare(
      `UPDATE schedule_dispatches
          SET status = 'pending', run_id = NULL, claimed_at = NULL, confirmed_at = NULL,
              claimed_version = NULL, claimed_hash = NULL, claimed_payload_hash = NULL
        WHERE issue_id = ? AND agent_id = ? AND status = 'claimed' AND run_id = ?`,
    ).run(issueId, agentId, runId);
    this.audit(issueId, agentId, 'schedule-stale', `run=${runId} version=${version}`);
  }

  startLoop(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      try {
        this.tick();
      } catch {
        // 单轮失败不影响下一轮
      }
    }, this.config.tickMs);
    this.tickTimer.unref?.();
  }

  stopLoop(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = undefined;
  }

  // ---------------------------------------------------------------- 内部

  /** 续租：运行中的 job 每轮 tick 续到 now + leaseMs。 */
  renewLease(issueId: string): void {
    this.sqlite
      .prepare("UPDATE dispatch_jobs SET lease_until = ?, updated_at = ? WHERE issue_id = ? AND state = 'running'")
      .run(this.iso(this.now().getTime() + this.config.leaseMs), this.nowIso(), issueId);
  }

  /**
   * 给「仍在运行」的 job 续租。
   *
   * 没有这一步时，运行超过 leaseExpireMs 的 run 会被误判为进程崩溃：
   * job 被放回队列、run 还在跑，随后同一个 issue 会被再次领取 → 违反「每条恰好执行一次」。
   */
  renewActiveLeases(): number {
    const jobs = this.rows("SELECT * FROM dispatch_jobs WHERE state = 'running' AND run_id IS NOT NULL");
    let renewed = 0;
    for (const job of jobs) {
      if (job.runId?.startsWith('external-')) continue;
      let run;
      try {
        run = this.runService.get(job.runId!);
      } catch {
        continue;
      }
      // run 已终态：交给 syncRunningJobs 处理，不续租（否则会掩盖失败）。
      if (!ACTIVE_RUN_STATES.includes(run.state)) continue;
      this.renewLease(job.issueId);
      renewed += 1;
    }
    return renewed;
  }

  /** 过期租约回收：进程崩溃后 10min 内自动放回队列（不算新尝试）。 */
  reapExpiredLeases(): number {
    const cutoff = this.iso(this.now().getTime() - this.config.leaseExpireMs);
    const stale = this.sqlite
      .prepare("SELECT issue_id FROM dispatch_jobs WHERE state = 'running' AND lease_until IS NOT NULL AND lease_until < ?")
      .all(cutoff) as Array<{ issue_id: string }>;
    let reaped = 0;
    for (const row of stale) {
      // 租约过期但 run 还活着：说明只是续租没跑（例如进程卡顿），不能把 job 放回队列，
      // 否则会重复派单。留着并续租，等 run 终态后由 syncRunningJobs 收尾。
      const job = this.job(row.issue_id);
      if (job?.runId) {
        try {
          const run = this.runService.get(job.runId);
          if (ACTIVE_RUN_STATES.includes(run.state)) {
            this.renewLease(row.issue_id);
            this.audit(row.issue_id, null, 'lease-renewed-after-expiry', `cutoff=${cutoff}`);
            continue;
          }
        } catch {
          // run 不存在 → 当作崩溃，继续回收
        }
      }
      this.sqlite
        .prepare("UPDATE dispatch_jobs SET state = 'queued', lease_until = NULL, run_id = NULL, updated_at = ? WHERE issue_id = ?")
        .run(this.nowIso(), row.issue_id);
      this.audit(row.issue_id, null, 'lease-expired', `cutoff=${cutoff}`);
      reaped += 1;
    }
    return reaped;
  }

  /** 与 run 状态对账：成功 → succeeded；失败 → 退避重试或 needs-human；取消 → failed。 */
  syncRunningJobs(): void {
    const jobs = this.rows(
      "SELECT * FROM dispatch_jobs WHERE state = 'running' AND run_id IS NOT NULL",
    );
    for (const job of jobs) {
      let run;
      try {
        run = this.runService.get(job.runId!);
      } catch {
        continue;
      }
      if (run.state === 'succeeded') {
        this.sqlite
          .prepare("UPDATE dispatch_jobs SET state = 'succeeded', lease_until = NULL, updated_at = ? WHERE issue_id = ?")
          .run(this.nowIso(), job.issueId);
        this.audit(job.issueId, job.agentId, 'succeeded', `run=${job.runId}`);
        continue;
      }
      if (run.state === 'failed' || run.state === 'canceled') {
        this.markFailure(job.issueId, job.agentId, run.errorMessage ?? run.errorCode ?? run.state);
      }
    }
  }

  /** 失败处理：attempts 已在认领时 +1；未超限则指数退避，超限则 needs-human 并停止。 */
  markFailure(issueId: string, agentId: string, error: string): void {
    const job = this.job(issueId);
    const attempts = job?.attempts ?? 1;

    // 语义：maxAttempts 是「允许的尝试次数」；第 maxAttempts 次失败就停。
    if (attempts >= this.config.maxAttempts) {
      this.sqlite
        .prepare("UPDATE dispatch_jobs SET state = 'failed', last_error = ?, lease_until = NULL, updated_at = ? WHERE issue_id = ?")
        .run(error.slice(0, 500), this.nowIso(), issueId);
      this.addNeedsHuman(issueId);
      this.commentFailure(issueId, job?.runId ?? null, attempts, error, true);
      this.audit(issueId, agentId, 'needs-human', `attempts=${attempts} error=${error.slice(0, 200)}`);
      return;
    }

    const delay = this.config.backoffBaseMs * 2 ** (attempts - 1);
    this.sqlite
      .prepare(
        `UPDATE dispatch_jobs
            SET state = 'queued', last_error = ?, lease_until = NULL, run_id = NULL,
                next_attempt_at = ?, updated_at = ?
          WHERE issue_id = ?`,
      )
      .run(error.slice(0, 500), this.iso(this.now().getTime() + delay), this.nowIso(), issueId);
    this.commentFailure(issueId, job?.runId ?? null, attempts, error, false, delay);
    this.audit(issueId, agentId, 'retry', `attempts=${attempts} delayMs=${delay}`);
  }

  /**
   * 领取资格唯一实现：每次从库里读取实时状态，避免候选选出后事项被归档、阻塞、
   * 退分诊或被改成不可派状态时仍然登记/启动/认领。
   * - 归档、保留事项 TAN-10100、未接受分诊、阻塞未解除一律排除；
   * - 普通派单只接受团队配置的「未开始」状态；
   * - 显式调度登记的重投额外接受团队启用的审核状态（缺省 in_review），
   *   且只有 allowReview 的调度路径能放行。
   */
  private claimEligible(
    issue: Pick<CandidateRow, 'id'>,
    options: { allowReview?: boolean } = {},
  ): boolean {
    const current = this.sqlite.prepare(
      `SELECT identifier, team_id AS teamId, state, triage_state AS triageState, archived_at AS archivedAt
         FROM issues WHERE id = ?`,
    ).get(issue.id) as {
      identifier: string; teamId: string | null; state: string;
      triageState: string | null; archivedAt: string | null;
    } | undefined;
    if (!current || current.archivedAt || current.identifier === 'TAN-10100') return false;
    const patrol = this.sqlite.prepare(`SELECT 1 FROM automation_patrol_tasks t
      JOIN automation_patrol_configs c ON c.team_id=t.team_id WHERE t.issue_id=?
      AND (t.phase IN ('working','reviewing') OR (c.enabled=1 AND t.phase IN ('ready','rework','awaiting_review','approved')))`).get(issue.id);
    if (patrol) return false;
    if (!canClaimTriageState(current.triageState)) return false;
    if (!this.blockersDone(issue.id)) return false;
    if (this.stateRules.claimKeys(current.teamId ?? '').includes(current.state)) return true;
    if (!options.allowReview) return false;
    const review = this.stateRules.reviewKey(current.teamId ?? '');
    return review !== null && current.state === review;
  }

  /** 调度层据此区分「无资格跳过」与「真正投递失败」，判定与登记/认领完全一致。 */
  eligibleForSchedule(issueId: string): boolean {
    return !this.hasActiveRun(issueId) && this.claimEligible({ id: issueId }, { allowReview: true });
  }

  /**
   * TAN-11128：派单提示词里的模型指令。
   *
   * 回归事故：自动选型的 model 也曾被渲染成「使用派单指定模型 X。无法使用该模型时报告失败，
   * 不要切换模型。」，远程 Worker 本机没有该模型名时据此直接放弃，一个文件都没建。
   * 自动选型只是 Daxe 的成本/难度偏好，不是用户命令；只有用户显式指定才构成硬约束。
   */
  private modelDirective(model: string, selection: ModelSelection | null | undefined): string {
    if (selection === 'user') {
      return `使用派单指定模型 ${JSON.stringify(model)}。无法使用该模型时报告失败，不要切换模型。`;
    }
    return `Daxe 为本任务建议模型 ${JSON.stringify(model)}（自动选型，非用户强制指定）。`
      + '若你的运行环境没有该模型，请改用本机可用的模型继续完成任务，并在回报中写明实际使用的模型；'
      + '不要仅因模型名称不同就放弃执行。';
  }

  /**
   * 候选：团队配置中「未开始」类别、分诊已接受、未归档、无活跃 run、两方向 blocker
   * （`blocks` / `blocked_by`）全部完成。tick()/claimExternal() 共用，
   * 资格细节由 claimEligible() 实时判定。
   */
  candidates(): CandidateRow[] {
    const rows = this.sqlite
      .prepare(
        `SELECT id, identifier, title, description, team_id AS teamId, priority, assignee_type AS assigneeType,
                assignee_id AS assigneeId, project_id AS projectId, created_at AS createdAt, state,
                triage_state AS triageState
           FROM issues
          WHERE archived_at IS NULL AND identifier <> 'TAN-10100'
          ORDER BY created_at ASC`,
      )
      .all() as Array<CandidateRow & { state: string }>;

    return rows
      .filter((issue) => this.claimEligible(issue))
      .filter((issue) => !this.hasActiveRun(issue.id))
      .filter((issue) => { const state = this.job(issue.id)?.state; return !state || state === 'queued'; })
      .filter((issue) => this.retryDue(issue.id))
      .sort((a, b) => {
        const rank = (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9);
        if (rank !== 0) return rank;
        return a.createdAt.localeCompare(b.createdAt);
      });
  }

  /** 指派解析：显式 assignee > 项目默认智能体（项目开关开）> null。 */
  resolveAssignee(issue: CandidateRow): Resolution | null {
    if (issue.assigneeType === 'agent' && issue.assigneeId) {
      return { agentId: issue.assigneeId, source: 'assignee', explicit: true };
    }
    if (issue.assigneeType && issue.assigneeType !== 'agent') return null;
    if (!issue.projectId) return null;

    const project = this.sqlite
      .prepare('SELECT default_agent_id AS defaultAgentId, auto_assign_new_issues AS autoAssign FROM projects WHERE id = ?')
      .get(issue.projectId) as { defaultAgentId: string | null; autoAssign: number } | undefined;
    if (!project?.defaultAgentId || project.autoAssign !== 1) return null;

    return { agentId: project.defaultAgentId, source: 'project', explicit: true };
  }

  /**
   * 自动认领指派：仅当事项原本未指派时写入。返回是否真的写入了指派 ——
   * 释放租约时据此判断该指派是「本次认领产生的」，可以安全撤销；
   * 认领前就存在的手动指派不会被这里覆盖，也不会被释放撤销。
   */
  private assignClaim(issue: CandidateRow, agentId: string, source: Resolution['source'] | 'schedule'): boolean {
    const assigned = this.sqlite
      .prepare("UPDATE issues SET assignee_type = 'agent', assignee_id = ?, version = version + 1, updated_at = ? WHERE id = ? AND assignee_id IS NULL AND assignee_type IS NULL")
      .run(agentId, this.nowIso(), issue.id);
    if (!assigned.changes) return false;
    this.sqlite
      .prepare(
        `INSERT INTO activities (id, kind, actor_type, actor_id, issue_id, changes)
         VALUES (?, 'issue.updated', 'agent', 'dispatcher', ?, ?)`,
      )
      .run(
        randomUUID(),
        issue.id,
        JSON.stringify([{ field: 'assigneeId', from: null, to: agentId }]),
      );
    this.audit(issue.id, agentId, 'assign', source);
    return true;
  }

  private modeAllows(
    agent: { autoProcessMode: AutoProcessMode; autoProcessLabels: string },
    labels: Array<{ labelId: string; name: string }>,
    explicit: boolean,
  ): boolean {
    if (explicit) return agent.autoProcessMode !== 'off';
    switch (agent.autoProcessMode) {
      case 'off':
        return false;
      case 'assigned':
        return false;
      case 'labeled': {
        const allowed = parseJsonArray(agent.autoProcessLabels);
        if (allowed.length === 0) return false;
        // 兼容 labelId 与标签名（表单填 `backend` 或标签选择器给的 uuid 都能命中）。
        return labels.some((row) => allowed.includes(row.labelId) || allowed.includes(row.name));
      }
      case 'all':
      default:
        return true;
    }
  }

  /** 事项标签（labelId + 名字），派单规则与载荷共用一次查询结果。 */
  private issueLabelRows(issueId: string): Array<{ labelId: string; name: string }> {
    return this.sqlite
      .prepare(
        'SELECT il.label_id AS labelId, l.name AS name FROM issue_labels il JOIN labels l ON l.id = il.label_id WHERE il.issue_id = ?',
      )
      .all(issueId) as Array<{ labelId: string; name: string }>;
  }

  /** 本机执行：平台/适配器必须能真正跑起来，且不是桥接或外部 Worker 通路。 */
  private canStartLocally(agent: AgentRow): boolean {
    return agent.scope === 'local' && executorMode(agent).mode === 'local';
  }

  // ---------------------------------------------------------------- 执行者选择（TAN-11029）

  /**
   * 派单决策：谁执行这条事项，或为什么没有执行者。
   *
   * 顺序（与 docs/auto-dispatch.md 一致）：
   * 1. 人手动指派 / 项目默认 Agent（显式，永不被失败重派改写）；
   * 2. 标签规则（auto_process_mode=labeled 且标签命中）；
   * 3. 全部可处理（auto_process_mode=all）；
   * 4/5. 同层内按「执行能力 + 可用性」排序：健康度 → 负载 → 心跳 → 创建时间。
   *
   * 失败重派：只有调度器自动匹配出来的指派（label/all/schedule）带上一轮失败时，
   * 才把它当作软指派，优先换到另一个可用执行者；换不动时回到原执行者重试。
   */
  decide(issue: CandidateRow): ExecutorDecision {
    if (this.isPaused('global')) {
      return {
        choice: null,
        agent: null,
        reasons: [{ code: 'dispatch-paused', message: '全局自动派单已暂停' }],
        pullOnly: false,
      };
    }
    if (issue.projectId && this.isPaused('project', issue.projectId)) {
      return {
        choice: null,
        agent: null,
        reasons: [{ code: 'project-paused', message: '所属项目的自动派单已暂停' }],
        pullOnly: false,
      };
    }

    const agents = this.selectableAgents(issue.teamId);
    const byId = new Map(agents.map((agent) => [agent.id, agent] as const));
    const labels = this.issueLabelRows(issue.id);
    const job = this.job(issue.id);

    // 软指派：调度器自动匹配 + 已失败过。人手动指派（assignee/project）不在其中。
    const soft = Boolean(
      job && job.state === 'queued' && job.lastError && SOFT_ASSIGNMENT_SOURCES.has(job.assignmentSource ?? ''),
    );
    const previousAgentId = soft ? job!.agentId : null;

    // 1) 显式指派：软指派的原执行者不再当作「显式」，进入下面的换人排序。
    const explicit = this.resolveAssignee(issue);
    if (explicit && !(previousAgentId && previousAgentId === explicit.agentId)) {
      return this.explicitDecision(issue, explicit, byId);
    }

    // 指派给了人（例如人工接管后）：自动派单不得抢回去。
    if (issue.assigneeType && issue.assigneeType !== 'agent' && issue.assigneeId) {
      return {
        choice: null,
        agent: null,
        reasons: [{ code: 'assigned-to-human', message: '事项已由人工接管，自动派单不再介入' }],
        pullOnly: false,
      };
    }

    // 2/3) 标签规则优先于「全部可处理」，同层内按能力与可用性排序。
    const matched: Array<{ agent: AgentRow; source: 'label' | 'all' }> = [];
    const mismatchReasons: DispatchReason[] = [];
    for (const agent of agents) {
      if (agent.autoProcessMode === 'labeled') {
        if (this.modeAllows(agent, labels, false)) matched.push({ agent, source: 'label' });
        else mismatchReasons.push({
          code: 'agent-mode-off',
          message: '标签规则未命中该事项的标签',
          agentId: agent.id,
        });
      } else if (agent.autoProcessMode === 'all') {
        matched.push({ agent, source: 'all' });
      } else {
        mismatchReasons.push({
          code: agent.autoProcessMode === 'off' ? 'agent-mode-off' : 'no-agent-matched',
          message:
            agent.autoProcessMode === 'off'
              ? '自动处理模式已关闭'
              : '自动处理模式为「仅指派」，不参与未被指派事项的自动匹配',
          agentId: agent.id,
        });
      }
    }

    const evaluated = matched.map(({ agent, source }) => {
      const evaluation = evaluateExecutor(agent, { teamId: issue.teamId, allowMode: true });
      const extra: DispatchReason[] = [];
      if (this.isPaused('agent', agent.id)) {
        extra.push({ code: 'agent-paused', message: '该 Agent 的自动派单已暂停', agentId: agent.id });
      }
      if (evaluation.mode === 'local' && agent.scope !== 'local') {
        extra.push({
          code: 'agent-scope-unsupported',
          message: '该 Agent 绑定远端设备，调度器只在本机起 run；请由设备端自行领取',
          agentId: agent.id,
        });
      }
      const reasons = dedupeReasons([...evaluation.reasons, ...extra]);
      return { agent, source, evaluation, eligible: reasons.length === 0, reasons };
    });

    const eligible = evaluated.filter((item) => item.eligible);
    if (eligible.length === 0) {
      const reasons = dedupeReasons([
        ...evaluated.flatMap((item) => item.reasons),
        ...mismatchReasons,
      ]);
      return {
        choice: null,
        agent: null,
        reasons:
          reasons.length > 0
            ? reasons.slice(0, 12)
            : [{ code: 'no-agent-matched', message: '没有可领取这条事项的 Agent：未被指派，也没有命中标签或全部可处理规则' }],
        pullOnly: false,
      };
    }

    const ranked = rankExecutors(eligible.map((item) => item.evaluation));
    const sourceOf = new Map(eligible.map((item) => [item.agent.id, item.source] as const));
    const ordered = ranked.map((evaluation) => ({
      agent: evaluation.agent as AgentRow,
      source: sourceOf.get(evaluation.agent.id) ?? 'all',
      pullOnly: evaluation.mode !== 'local',
    }));
    // 标签规则优先；失败重派时优先换人，换不动才回到原执行者。
    const tiered = [
      ...ordered.filter((item) => item.source === 'label'),
      ...ordered.filter((item) => item.source === 'all'),
    ];
    const preferred = previousAgentId
      ? [
          ...tiered.filter((item) => item.agent.id !== previousAgentId),
          ...tiered.filter((item) => item.agent.id === previousAgentId),
        ]
      : tiered;
    const picked = preferred[0]!;

    return {
      choice: {
        agentId: picked.agent.id,
        source: picked.source,
        explicit: false,
        ...(previousAgentId && previousAgentId !== picked.agent.id ? { previousAgentId } : {}),
      },
      agent: picked.agent,
      reasons: [],
      pullOnly: picked.pullOnly,
    };
  }

  /** 显式指派（人 / 项目默认）的可行性判定。 */
  private explicitDecision(
    issue: CandidateRow,
    resolved: Resolution,
    byId: Map<string, AgentRow>,
  ): ExecutorDecision {
    const agent = byId.get(resolved.agentId);
    if (!agent) {
      return {
        choice: null,
        agent: null,
        reasons: [
          {
            code: 'no-agent-matched',
            message: `指派对象 ${resolved.agentId} 不存在、已停用或不属于该团队`,
          },
        ],
        pullOnly: false,
      };
    }
    const evaluation = evaluateExecutor(agent, {
      teamId: issue.teamId,
      allowMode: agent.autoProcessMode !== 'off',
    });
    const reasons = [...evaluation.reasons];
    if (this.isPaused('agent', agent.id)) {
      reasons.push({ code: 'agent-paused', message: '该 Agent 的自动派单已暂停', agentId: agent.id });
    }
    if (evaluation.mode === 'local' && agent.scope !== 'local') {
      reasons.push({
        code: 'agent-scope-unsupported',
        message: '该 Agent 绑定远端设备，调度器只在本机起 run；请由设备端自行领取',
        agentId: agent.id,
      });
    }
    const unique = dedupeReasons(reasons);
    if (unique.length > 0) {
      return { choice: null, agent: null, reasons: unique, pullOnly: false };
    }
    return {
      choice: {
        agentId: agent.id,
        source: resolved.source === 'project' ? 'project' : 'assignee',
        explicit: true,
      },
      agent,
      reasons: [],
      // 桥接型 Agent 由 Worker 主动认领：服务端不替它起 run。
      pullOnly: evaluation.mode !== 'local',
    };
  }

  /** 无可用执行者时逐条说明原因（验收：展示原因而不是静默跳过）。 */
  explain(issueId: string): BlockedIssueView & { dispatchable: boolean } {
    const issue = this.sqlite
      .prepare(
        `SELECT id, identifier, title, description, team_id AS teamId, priority,
                assignee_type AS assigneeType, assignee_id AS assigneeId,
                project_id AS projectId, created_at AS createdAt, triage_state AS triageState
           FROM issues WHERE id = ?`,
      )
      .get(issueId) as (CandidateRow & { state?: string }) | undefined;
    if (!issue) throw appError('NOT_FOUND', '事项不存在');
    const archived = this.sqlite.prepare('SELECT archived_at AS archivedAt FROM issues WHERE id = ?')
      .get(issueId) as { archivedAt: string | null } | undefined;

    const reasons: DispatchReason[] = [];
    if (archived?.archivedAt) reasons.push({ code: 'issue-archived', message: '事项已归档' });
    if (!canClaimTriageState(issue.triageState)) {
      reasons.push({ code: 'issue-triage-pending', message: `分诊状态为 ${issue.triageState}，尚未接受` });
    }
    if (this.hasActiveRun(issueId)) {
      reasons.push({ code: 'issue-already-running', message: '该事项已有活跃 run，重复派单不会重跑' });
    }
    if (!this.blockersDone(issueId)) {
      reasons.push({ code: 'issue-blocked', message: '存在未完成的阻塞事项' });
    }
    const decision = this.decide(issue);
    return {
      issueId: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      reasons: dedupeReasons([...reasons, ...decision.reasons]),
      dispatchable: Boolean(decision.choice) && reasons.length === 0,
    };
  }

  /** 待派队列里每条领不到的事项 + 原因；用于面板展示与运维排查。 */
  blockers(limit = 50): { items: BlockedIssueView[]; total: number } {
    const rows = this.sqlite
      .prepare(
        `SELECT id, identifier, title, description, team_id AS teamId, priority,
                assignee_type AS assigneeType, assignee_id AS assigneeId,
                project_id AS projectId, created_at AS createdAt, triage_state AS triageState
           FROM issues
          WHERE archived_at IS NULL AND identifier <> 'TAN-10100'
          ORDER BY created_at ASC`,
      )
      .all() as Array<CandidateRow & { state: string }>;

    const items: BlockedIssueView[] = [];
    let total = 0;
    for (const issue of rows) {
      // 只看「本轮本该能派」的事项：可领取状态 + 无活跃 run；其余交给 explain。
      if (!this.claimEligible(issue)) continue;
      if (this.hasActiveRun(issue.id)) continue;
      const decision = this.decide(issue);
      if (decision.choice) continue;
      total += 1;
      if (items.length < limit) {
        items.push({
          issueId: issue.id,
          identifier: issue.identifier,
          title: issue.title,
          reasons: decision.reasons,
        });
      }
    }
    return { items, total };
  }

  /**
   * 人工接管：停止该事项的自动执行，把指派转给人，保留审计。
   * 接管后 dispatch_jobs 落为 failed，自动派单不会再抢回（assignee_type=user）。
   */
  takeover(
    issueId: string,
    options: { actorId: string; assigneeId?: string | null; note?: string },
  ): {
    issueId: string;
    previousAgentId: string | null;
    runId: string | null;
    canceledRun: boolean;
    assignee: { type: string; id: string } | null;
  } {
    return this.sqlite.transaction(() => {
      const issue = this.sqlite
        .prepare('SELECT id, assignee_type AS assigneeType, assignee_id AS assigneeId FROM issues WHERE id = ?')
        .get(issueId) as { id: string; assigneeType: string | null; assigneeId: string | null } | undefined;
      if (!issue) throw appError('NOT_FOUND', '事项不存在');

      const job = this.job(issueId);
      const now = this.nowIso();
      let canceledRun = false;

      if (job?.runId) {
        if (job.runId.startsWith('external-')) {
          this.sqlite
            .prepare(
              "UPDATE runs SET status = 'failed', finished_at = ?, updated_at = ?, error_message = ? WHERE id = ? AND status IN ('queued', 'running', 'awaiting_approval')",
            )
            .run(now, now, '人工接管：租约已由人工终止', job.runId);
          this.recordExternalEvent(job.runId, 2, 'done', { status: 'takeover', actor: options.actorId });
          canceledRun = true;
        } else {
          try {
            if (!this.runService.cancel) throw new Error('RunService 未提供取消能力');
            this.runService.cancel(job.runId);
            canceledRun = true;
          } catch {
            // run 已终态：接管仍然有效，只是没有可取消的运行。
          }
        }
      }

      this.sqlite
        .prepare(
          "UPDATE dispatch_jobs SET state = 'failed', lease_until = NULL, last_error = ?, updated_at = ? WHERE issue_id = ?",
        )
        .run(`人工接管：${options.note ?? options.actorId}`.slice(0, 500), now, issueId);

      const assigneeId = options.assigneeId ?? options.actorId;
      this.sqlite
        .prepare("UPDATE issues SET assignee_type = 'user', assignee_id = ?, version = version + 1, updated_at = ? WHERE id = ?")
        .run(assigneeId, now, issueId);
      this.sqlite
        .prepare(
          `INSERT INTO activities (id, kind, actor_type, actor_id, issue_id, changes)
           VALUES (?, 'issue.updated', 'user', ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          options.actorId,
          issueId,
          JSON.stringify([{ field: 'assigneeId', from: issue.assigneeId, to: assigneeId }]),
        );
      this.audit(
        issueId,
        job?.agentId ?? null,
        'takeover',
        `by=${options.actorId} run=${job?.runId ?? '-'} canceled=${canceledRun}${options.note ? ` note=${options.note}` : ''}`,
      );

      return {
        issueId,
        previousAgentId: job?.agentId ?? null,
        runId: job?.runId ?? null,
        canceledRun,
        assignee: { type: 'user', id: assigneeId },
      };
    }).immediate();
  }

  /**
   * 组装派单载荷：目标 + 上下文 + 验收条件。
   * 验收条件当前数据模型没有结构化字段，brief 里会显式标注「暂不支持」并给原因。
   */
  taskBrief(issueId: string, source: AssignmentSource, explicit: boolean,
    schedule?: { configId: string; agentId: string }): TaskBrief {
    const issue = this.sqlite
      .prepare(
        `SELECT id, identifier, title, description, state, priority,
                team_id AS teamId, project_id AS projectId, parent_id AS parentId
           FROM issues WHERE id = ?`,
      )
      .get(issueId) as {
        id: string; identifier: string; title: string; description: string | null;
        state: string; priority: string; teamId: string | null; projectId: string | null; parentId: string | null;
      } | undefined;
    if (!issue) throw appError('NOT_FOUND', '事项不存在');

    const team = issue.teamId
      ? (this.sqlite.prepare('SELECT id, name, key FROM teams WHERE id = ?').get(issue.teamId) as
          | { id: string; name: string; key: string }
          | undefined) ?? null
      : null;
    const project = issue.projectId
      ? (this.sqlite.prepare('SELECT id, name FROM projects WHERE id = ?').get(issue.projectId) as
          | { id: string; name: string }
          | undefined) ?? null
      : null;
    const labels = this.sqlite
      .prepare(
        'SELECT l.id AS id, l.name AS name FROM issue_labels il JOIN labels l ON l.id = il.label_id WHERE il.issue_id = ? ORDER BY l.name ASC',
      )
      .all(issueId) as Array<{ id: string; name: string }>;
    const parent = issue.parentId
      ? (this.sqlite.prepare('SELECT identifier, title FROM issues WHERE id = ?').get(issue.parentId) as
          | { identifier: string; title: string }
          | undefined) ?? null
      : null;
    const blockedBy = (
      this.sqlite
        .prepare(
          `SELECT i.identifier AS identifier, i.title AS title, i.state AS state, i.team_id AS teamId
             FROM issue_relations r
             JOIN issues i ON i.id = CASE WHEN r.type = 'blocked_by' THEN r.related_issue_id ELSE r.issue_id END
            WHERE r.deleted_at IS NULL
              AND i.archived_at IS NULL
              AND ((r.type = 'blocked_by' AND r.issue_id = ?)
                OR (r.type = 'blocks' AND r.related_issue_id = ?))`,
        )
        .all(issueId, issueId) as Array<{ identifier: string; title: string; state: string; teamId: string }>
    ).map((row) => ({
      identifier: row.identifier,
      title: row.title,
      state: row.state,
      done:
        this.stateRules.terminalKeys(row.teamId).includes(row.state) ||
        (TERMINAL_STATES as readonly string[]).includes(row.state),
    }));

    const config = schedule && this.sqlite.prepare(
      `SELECT goal FROM schedule_configs WHERE id = ? AND agent_id = ? AND paused = 0
         AND ((scope = 'team' AND ref_id = ?) OR (scope = 'project' AND ref_id = ?))`,
    ).get(schedule.configId, schedule.agentId, issue.teamId, issue.projectId) as { goal: string | null } | undefined;
    return renderTaskBrief({
      scheduleGoal: config?.goal?.trim(),
      issue,
      team,
      project,
      labels,
      parent,
      blockedBy,
      assignment: { source, explicit },
    });
  }

  /** 失败重派换人后同步事项指派与活动流（只改调度器自己写的指派）。 */
  private reassign(issueId: string, fromAgentId: string, toAgentId: string): void {
    const now = this.nowIso();
    const changed = this.sqlite
      .prepare(
        "UPDATE issues SET assignee_type = 'agent', assignee_id = ?, version = version + 1, updated_at = ? WHERE id = ? AND assignee_type = 'agent' AND assignee_id = ?",
      )
      .run(toAgentId, now, issueId, fromAgentId);
    if (!changed.changes) return;
    this.sqlite
      .prepare(
        `INSERT INTO activities (id, kind, actor_type, actor_id, issue_id, changes)
         VALUES (?, 'issue.updated', 'agent', 'dispatcher', ?, ?)`,
      )
      .run(randomUUID(), issueId, JSON.stringify([{ field: 'assigneeId', from: fromAgentId, to: toAgentId }]));
    this.audit(issueId, toAgentId, 'failover', `from=${fromAgentId} to=${toAgentId}`);
  }

  private hasActiveRun(issueId: string): boolean {
    const row = this.sqlite
      .prepare(
        `SELECT COUNT(*) AS n FROM runs WHERE issue_id = ? AND status IN (${ACTIVE_RUN_STATES.map(() => '?').join(',')})`,
      )
      .get(issueId, ...ACTIVE_RUN_STATES) as { n: number };
    return row.n > 0;
  }

  private hasPendingScheduleDispatch(issueId: string, agentId: string): boolean {
    const row = this.sqlite.prepare(
      "SELECT 1 FROM schedule_dispatches WHERE issue_id = ? AND agent_id = ? AND status = 'pending'",
    ).get(issueId, agentId);
    return Boolean(row);
  }

  /** 退避未到期的 job 不重复领取。 */
  private retryDue(issueId: string): boolean {
    const job = this.job(issueId);
    if (!job?.nextAttemptAt) return true;
    return Date.parse(job.nextAttemptAt) <= this.now().getTime();
  }

  /**
   * 阻塞关系有两种存储方向，只要对应阻塞方没完成就不可认领：
   * - blocked_by: 当前事项是 source，related_issue_id 是阻塞方；
   * - blocks: 当前事项是 target，issue_id 是阻塞方。
   *
   * TAN-11008 返修②：UI 默认写入 `blocks`（A blocks B），旧记录也可能写成
   * `blocked_by`（B blocked_by A）。两者语义相同，必须产生相同派单结果。
   */
  private blockersDone(issueId: string): boolean {
    const rows = this.sqlite
      .prepare(
        `SELECT i.state AS state, i.team_id AS teamId
           FROM issue_relations r
           JOIN issues i ON i.id = CASE WHEN r.type = 'blocked_by' THEN r.related_issue_id ELSE r.issue_id END
          WHERE r.deleted_at IS NULL
            AND i.archived_at IS NULL
            AND ((r.type = 'blocked_by' AND r.issue_id = ?)
              OR (r.type = 'blocks' AND r.related_issue_id = ?))`,
      )
      .all(issueId, issueId) as Array<{ state: string; teamId: string }>;
    return rows.every((row) => {
      const keys = this.stateRules.terminalKeys(row.teamId);
      const fallback = (TERMINAL_STATES as readonly string[]).includes(row.state);
      return keys.includes(row.state) || fallback;
    });
  }

  private claim(issueId: string, agentId: string, assignmentSource: AssignmentSource | null = null): boolean {
    const existing = this.job(issueId);
    if (existing && existing.state === 'running') return false;

    const now = this.nowIso();
    const attempts = (existing?.attempts ?? 0) + 1;
    // assignment_source 只在「新建/换人」时写入：失败重派据此判断能否换执行者，
    // 人手动指派的 assignee/project 永不被调度器改写。
    const result = this.sqlite
      .prepare(
        `INSERT INTO dispatch_jobs (issue_id, agent_id, state, attempts, lease_until, next_attempt_at, assignment_source, created_at, updated_at)
         VALUES (?, ?, 'running', ?, ?, NULL, ?, ?, ?)
         ON CONFLICT(issue_id) DO UPDATE
           SET agent_id = excluded.agent_id,
               state = 'running',
               attempts = excluded.attempts,
               lease_until = excluded.lease_until,
               next_attempt_at = NULL,
               assignment_source = COALESCE(excluded.assignment_source, dispatch_jobs.assignment_source),
               updated_at = excluded.updated_at
         WHERE dispatch_jobs.state = 'queued' AND (dispatch_jobs.next_attempt_at IS NULL OR dispatch_jobs.next_attempt_at <= excluded.updated_at)`,
      )
      .run(
        issueId,
        agentId,
        attempts,
        this.iso(this.now().getTime() + this.config.leaseMs),
        assignmentSource,
        now,
        now,
      );
    return result.changes > 0;
  }

  /** 失败时在 issue 下写评论（交付物要求：评论错误、attempts、runId）。 */
  private commentFailure(
    issueId: string,
    runId: string | null,
    attempts: number,
    error: string,
    final: boolean,
    retryDelayMs?: number,
  ): void {
    const lines = [
      final
        ? `自动派单连续失败 ${attempts} 次，已停止并标记 needs-human。`
        : `自动派单第 ${attempts} 次失败，将退避重试（${Math.round((retryDelayMs ?? 0) / 1000)}s 后）。`,
      `- run：${runId ?? '（未启动）'}`,
      `- attempts：${attempts}`,
      `- 错误：${error.slice(0, 500)}`,
    ];
    this.sqlite
      .prepare(
        `INSERT INTO comments (id, issue_id, author_type, author_id, body)
         VALUES (?, ?, 'agent', 'dispatcher', ?)`,
      )
      .run(randomUUID(), issueId, lines.join('\n'));
  }

  private addNeedsHuman(issueId: string): void {
    const labelId = this.ensureLabel(this.config.needsHumanLabel);
    this.sqlite
      .prepare('INSERT OR IGNORE INTO issue_labels (issue_id, label_id) VALUES (?, ?)')
      .run(issueId, labelId);
  }

  private ensureLabel(name: string): string {
    const existing = this.sqlite.prepare('SELECT id FROM labels WHERE name = ?').get(name) as
      | { id: string }
      | undefined;
    if (existing) return existing.id;
    const team = this.sqlite.prepare('SELECT id FROM teams LIMIT 1').get() as { id: string } | undefined;
    const id = `label-${randomUUID()}`;
    this.sqlite
      .prepare('INSERT INTO labels (id, name, color, team_id) VALUES (?, ?, ?, ?)')
      .run(id, name, '#EB5757', team?.id ?? null);
    return id;
  }

  private job(issueId: string): DispatchJobView | null {
    return this.rows('SELECT * FROM dispatch_jobs WHERE issue_id = ?', [issueId])[0] ?? null;
  }


  /**
   * 无指派、无项目默认智能体时，按 agent 的 auto_process_mode 兜底：
   * - `labeled`：issue 的标签名/labelId 命中 auto_process_labels；
   * - `all`：任意 issue。
   * 这样表单里「按标签领取 / 全部」才真正让 dispatcher 领取未指派任务。
   */
  private resolveByAutoMode(issue: CandidateRow, available: (agent: AgentRow) => boolean): Resolution | null {
    if (issue.assigneeId || issue.assigneeType) return null;
    const rows = this.sqlite
      .prepare(
        `SELECT a.id AS id, a.auto_process_mode AS mode, a.auto_process_labels AS labels
           FROM agents a
          WHERE a.enabled = 1 AND a.auto_process_mode IN ('labeled', 'all')
            AND (a.seed_source IS NULL OR a.seed_source <> 'seed')
          ORDER BY CASE a.auto_process_mode WHEN 'labeled' THEN 0 ELSE 1 END, a.created_at ASC, a.id ASC`,
      )
      .all() as Array<{ id: string; mode: AutoProcessMode; labels: string }>;
    const issueLabels =
      rows.some((row) => row.mode === 'labeled')
        ? (this.sqlite
            .prepare(
              'SELECT il.label_id AS labelId, l.name AS name FROM issue_labels il JOIN labels l ON l.id = il.label_id WHERE il.issue_id = ?',
            )
            .all(issue.id) as Array<{ labelId: string; name: string }>)
        : [];
    for (const row of rows) {
      const agent = this.agentRow(row.id);
      if (!agent || !executorCanServeTeam(agent, issue.teamId) || !available(agent)) continue;
      if (row.mode === 'all') return { agentId: row.id, source: 'all', explicit: false };
      const allowed = parseJsonArray(row.labels);
      if (allowed.length === 0) continue;
      if (issueLabels.some((label) => allowed.includes(label.labelId) || allowed.includes(label.name))) {
        return { agentId: row.id, source: 'label', explicit: false };
      }
    }
    return null;
  }
  /** TAN-11029：单查一个 Agent（停用的不返回，用于调度执行路径）。 */
  private agentRow(agentId: string): AgentRow | null {
    const row = this.sqlite
      .prepare(
        `${SELECTABLE_AGENT_SQL}
          WHERE a.id = ? AND a.enabled = 1
            AND (a.seed_source IS NULL OR a.seed_source <> 'seed')`,
      )
      .get(agentId) as RawAgentRow | undefined;
    return row ? toAgentRow(row) : null;
  }

  /**
   * TAN-11029：一次取全团队可选执行者（含停用，用于给出停用原因），
   * 避免每条事项重复查 Agent 造成 N+1。
   */
  private selectableAgents(teamId: string): AgentRow[] {
    const rows = this.sqlite
      .prepare(
        `${SELECTABLE_AGENT_SQL}
          WHERE (a.seed_source IS NULL OR a.seed_source <> 'seed')
            AND (a.team_id IS NULL OR a.team_id = ? OR EXISTS (
              SELECT 1 FROM agent_team_memberships atm WHERE atm.agent_id = a.id AND atm.team_id = ?
            ))
          ORDER BY a.created_at ASC, a.id ASC`,
      )
      .all(teamId, teamId) as RawAgentRow[];
    return rows.map(toAgentRow);
  }

  claimExternal(agentId: string, teamId: string) {
    return this.sqlite.transaction(() => {
      this.expireExternalRuns();
      this.syncRunningJobs();
      this.touchExternal(agentId);
      const agent = this.agentRow(agentId);
      // TAN-11029：认领入口按「执行通路」判定，而不是只看 adapter_type=external，
      // 桥接型平台（含历史 external）都从 Worker 入口领取；本机 CLI Agent 走服务端起 run。
      if (!agent || agent.teamId !== teamId || executorMode(agent).mode !== 'bridge' ||
          this.isPaused('global') || this.isPaused('agent', agentId) || !hasExecutorCapacity(agent)) return null;
      const candidates = this.candidates();
      // 调度登记过的任务优先，避免 Worker 先领到普通派单而让已登记事项继续等待。
      // 其中事项可能已进入 in_review 而不再属于普通候选：显式登记的任务仍需能从 Worker 入口领取，
      // 否则同一轮次确认后修改的事项无法重新交付。
      const pending = this.sqlite.prepare(
        `SELECT i.id, i.identifier, i.title, i.description, i.team_id AS teamId, i.priority,
                i.assignee_type AS assigneeType, i.assignee_id AS assigneeId,
                i.project_id AS projectId, i.created_at AS createdAt, i.state, d.config_id AS configId, d.model_id AS model,
                d.model_selection AS modelSelection
           FROM schedule_dispatches d JOIN issues i ON i.id = d.issue_id
          WHERE d.agent_id = ? AND d.status = 'pending' AND i.team_id = ?`,
      ).all(agentId, teamId) as Array<CandidateRow & {
        state: string; configId: string; model: string | null; modelSelection: string | null;
      }>;
      // 恢复登记同样受资格约束：归档、保留事项、阻塞中的事项不得重新进入 Worker 队列。
      // 审核中事项仅在显式调度登记（pending）且处于团队启用的审核状态时可重投。
      const rescheduled = pending.filter((issue) => !candidates.some((candidate) => candidate.id === issue.id)
        && !this.hasActiveRun(issue.id) && this.retryDue(issue.id)
        && (!this.job(issue.id) || this.job(issue.id)?.state === 'queued')
        && this.claimEligible(issue, { allowReview: true }));
      const scheduled = [
        ...candidates.filter((issue) => this.hasPendingScheduleDispatch(issue.id, agentId)),
        ...rescheduled,
      ];
      const ordered = [...scheduled, ...candidates.filter((issue) => !scheduled.includes(issue))];
      for (const issue of ordered) {
        if (issue.teamId !== teamId || (issue.projectId && this.isPaused('project', issue.projectId))) continue;
        // 实际认领再校验一次：登记后到认领前事项可能已归档、被阻塞或被标记为保留事项。
        if (!this.claimEligible(issue, { allowReview: true })) continue;
        const resolved = this.resolveAssignee(issue) ?? this.resolveByAutoMode(issue, (row) => row.id === agentId);
        const issueLabels = this.issueLabelRows(issue.id);
        if (resolved?.agentId === agentId) {
          const gate = this.capabilityGate?.(issue.id, agentId);
          if (gate && !gate.allowed) {
            this.recordGateBlock(issue, agentId, gate);
            continue;
          }
        }
        if (resolved?.agentId !== agentId || !this.modeAllows(agent, issueLabels, resolved.explicit)
            || !this.claim(issue.id, agentId, resolved.source)) continue;
        // 先完成领取事务内的全部副作用（自动指派会改 version 并写活动），
        // 再按「实际发给 Worker 的载荷 + 最终版本」生成不可变回执，避免回执版本被领取自己改掉。
        const autoAssigned = this.assignClaim(issue, agentId, resolved.source);
        const labels = issueLabels.map((row) => ({ id: row.labelId, name: row.name }));
        const payload = {
          id: issue.id,
          identifier: issue.identifier,
          title: issue.title,
          description: issue.description,
          projectId: issue.projectId,
          labels,
        };
        const claimedIssue = this.sqlite.prepare('SELECT id, state, version FROM issues WHERE id = ?')
          .get(issue.id) as { id: string; state: string; version: number } | undefined;
        if (!claimedIssue) continue;
        const offer = pending.find((row) => row.id === issue.id);
        const brief = this.taskBrief(issue.id, resolved.source, resolved.explicit,
          offer ? { configId: offer.configId, agentId } : undefined);
        const receipt = workerClaimReceipt(this.sqlite, claimedIssue, { ...payload, scheduleGoal: brief.context.scheduleGoal });
        const runId = `external-${randomUUID()}`;
        const now = this.nowIso();
        this.sqlite.prepare("INSERT INTO runs (id, issue_id, agent_id, status, started_at) VALUES (?, ?, ?, 'running', ?)")
          .run(runId, issue.id, agentId, now);
        this.sqlite.prepare('UPDATE dispatch_jobs SET run_id = ?, updated_at = ? WHERE issue_id = ?')
          .run(runId, now, issue.id);
        // seq=1 固化领取回执；供回报与释放共用，回报时不再重新读库证明版本。
        this.recordExternalEvent(runId, 1, 'status', {
          status: 'running',
          autoAssigned,
          claimVersion: receipt.version,
          claimHash: receipt.hash,
          claimPayloadHash: receipt.payloadHash,
        });
        // Worker 真正领取后留下 runId + 不可变回执；服务端不会凭空写 running run。
        this.sqlite.prepare(
          `UPDATE schedule_dispatches
              SET status = 'claimed', run_id = ?, claimed_at = ?,
                  claimed_version = ?, claimed_hash = ?, claimed_payload_hash = ?
            WHERE issue_id = ? AND agent_id = ? AND status = 'pending'`,
        ).run(
          runId, now, receipt.version, receipt.hash, receipt.payloadHash, issue.id, agentId,
        );
        this.audit(issue.id, agentId, 'dispatch', `run=${runId} source=${resolved.source} external`);
        // TAN-11029：目标 / 上下文 / 验收条件随领取回执一起下发（验收条件暂不支持结构化，见 brief.ts）。
        const leaseUntil = this.job(issue.id)?.leaseUntil ?? null;
        return {
          runId,
          leaseUntil,
          lease: {
            runId,
            leaseSeconds: Math.round(this.config.leaseMs / 1000),
            renewPath: '/api/agent-worker/heartbeat',
            reportPath: '/api/agent-worker/report',
          },
          executor: {
            agentId: agent.id,
            name: agent.name,
            platformId: agent.platformId,
            adapterType: agent.adapterType,
            connection: 'bridge',
          },
          issue: {
            ...payload,
            version: receipt.version,
            contentHash: receipt.hash,
            payloadHash: receipt.payloadHash,
            goal: brief.goal,
            context: brief.context,
            acceptance: brief.acceptance,
            ...(offer?.model ? { model: offer.model } : {}),
            ...(offer?.model ? { modelSelection: offer.modelSelection ?? 'automatic' } : {}),
            promptText: offer?.model
              ? `${this.modelDirective(offer.model, offer.modelSelection === 'user' ? 'user' : 'automatic')}\n\n${brief.promptText}`
              : brief.promptText,
          },
        };
      }
      return null;
    }).immediate();
  }

  /**
   * TAN-11067 返修：把取消指令写成 run 自身的不可变事件，按 runId 定向。
   * 不修改其它 run、不撤销 Worker 注册；重复请求幂等。
   */
  requestCancelExternal(runId: string): { runId: string; issueId: string; agentId: string } | null {
    return this.sqlite.transaction(() => {
      if (!runId.startsWith('external-')) return null;
      const row = this.sqlite.prepare(
        `SELECT j.issue_id AS issueId, j.agent_id AS agentId, j.state AS jobState, r.status AS runStatus
           FROM dispatch_jobs j JOIN runs r ON r.id = j.run_id
          WHERE j.run_id = ?`,
      ).get(runId) as { issueId: string; agentId: string; jobState: string; runStatus: string } | undefined;
      if (!row || row.jobState !== 'running' || row.runStatus !== 'running') return null;
      const now = this.nowIso();
      // seq=2 是回报终态回执（reportExternal/RunService.finish 会写）；取消指令从 3 起，取当前最大 seq+1 避免撞号。
      const max = this.sqlite
        .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?')
        .get(runId) as { seq: number };
      this.recordExternalEvent(runId, max.seq + 1, 'cancel_request', {
        requestedAt: now,
        reason: '用户取消',
      });
      this.audit(row.issueId, row.agentId, 'cancel-request', `run=${runId}`);
      return { runId, issueId: row.issueId, agentId: row.agentId };
    }).immediate();
  }

  /** Worker 心跳读取取消指令；只认本 run 的事件，不会波及其它 run。 */
  private cancelDirective(runId: string): { requestedAt: string } | null {
    const row = this.sqlite
      .prepare("SELECT payload FROM run_events WHERE run_id = ? AND type = 'cancel_request' ORDER BY seq DESC LIMIT 1")
      .get(runId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as { requestedAt: string }) : null;
  }

  /**
   * 取消后的 run 不再是 running，但目标 Worker 仍需能读到指令并用 canceled 回报。
   * 这里只做「runId + agentId + teamId + external- 前缀 + 指派归属」的宽松校验，
   * 不要求有效租约；其余回报仍走 requireExternalRun 的严格校验。
   */
  private requireCancelableRun(agentId: string, teamId: string, runId: string): string {
    const row = this.sqlite.prepare(
      `SELECT r.issue_id AS issueId FROM runs r
         JOIN issues i ON i.id = r.issue_id
        WHERE r.id = ? AND r.agent_id = ? AND i.team_id = ?
          AND i.assignee_type = 'agent' AND i.assignee_id = r.agent_id`,
    ).get(runId, agentId, teamId) as { issueId: string } | undefined;
    if (!runId.startsWith('external-') || !row) {
      throw appError('CONFLICT', '当前 Agent 没有此任务的执行记录');
    }
    return row.issueId;
  }

  heartbeatExternal(agentId: string, teamId: string, runId: string) {
    return this.sqlite.transaction(() => {
      const directive = this.cancelDirective(runId);
      if (directive) {
        this.requireCancelableRun(agentId, teamId, runId);
        this.touchExternal(agentId);
        // 有取消指令时不再续租：给 Worker 留出回报 canceled 的窗口，随后由 reaper 兜底。
        return {
          runId,
          leaseUntil: this.job(this.jobIdForRun(runId) ?? '')?.leaseUntil ?? null,
          cancelRequested: true,
          cancelRequestedAt: directive.requestedAt,
        };
      }
      const issueId = this.requireExternalRun(agentId, teamId, runId);
      this.touchExternal(agentId);
      this.renewLease(issueId);
      return { runId, leaseUntil: this.job(issueId)?.leaseUntil, cancelRequested: false };
    }).immediate();
  }

  private jobIdForRun(runId: string): string | null {
    const row = this.sqlite
      .prepare('SELECT issue_id AS issueId FROM dispatch_jobs WHERE run_id = ? AND state = ?')
      .get(runId, 'running') as { issueId: string } | undefined;
    return row?.issueId ?? null;
  }

  /**
   * TAN-11000：Agent 主动释放租约。任务回到 queued，可被本团队其他 Agent 重新认领；
   * 原 run 标记为 failed 并留一条 done 事件，保证租约状态与审计可追溯。
   */
  releaseExternal(agentId: string, teamId: string, runId: string) {
    return this.sqlite.transaction(() => {
      const issueId = this.requireExternalRun(agentId, teamId, runId);
      const now = this.nowIso();
      this.sqlite.prepare(
        "UPDATE runs SET status = 'failed', error_message = ?, finished_at = ?, updated_at = ? WHERE id = ?",
      ).run('外部 Agent 主动释放租约', now, now, runId);
      this.sqlite.prepare(
        "UPDATE dispatch_jobs SET state = 'queued', run_id = NULL, lease_until = NULL, next_attempt_at = ?, updated_at = ? WHERE issue_id = ?",
      ).run(now, now, issueId);
      // 只撤销「本次自动认领产生」的指派，保留认领前的手动指派。
      // 标记随 run 事件落库；老数据没有该事件时按旧语义不清指派，避免误删人工指派。
      const event = this.sqlite
        .prepare("SELECT payload FROM run_events WHERE run_id = ? AND seq = 1 AND type = 'status'")
        .get(runId) as { payload: string } | undefined;
      const autoAssigned = event ? Boolean((JSON.parse(event.payload) as { autoAssigned?: boolean }).autoAssigned) : false;
      if (autoAssigned) {
        this.sqlite.prepare(
          "UPDATE issues SET assignee_type = NULL, assignee_id = NULL, version = version + 1, updated_at = ? WHERE id = ? AND assignee_type = 'agent' AND assignee_id = ?",
        ).run(now, issueId, agentId);
        this.sqlite
          .prepare(
            `INSERT INTO activities (id, kind, actor_type, actor_id, issue_id, changes)
             VALUES (?, 'issue.updated', 'agent', ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            agentId,
            issueId,
            JSON.stringify([{ field: 'assigneeId', from: agentId, to: null }]),
          );
      }
      this.recordExternalEvent(runId, 2, 'done', { status: 'released', autoAssigned });
      this.audit(issueId, agentId, 'lease-released', `run=${runId}`);
      return { runId, issueId, released: true, autoAssignedCleared: autoAssigned };
    }).immediate();
  }

  /**
   * TAN-11078：会话级恢复用的强制释放。
   * 与 releaseExternal 的区别：不要求 Worker 仍持有有效租约——断线/撤销/重启后租约可能已经过期，
   * 此时必须允许服务端把 job 放回队列，让另一台已授权设备重新认领。只释放指定 run，避免误伤新会话。
   */
  releaseStale(issueId: string, runId: string, reason: string): boolean {
    return this.sqlite.transaction(() => {
      const job = this.job(issueId);
      if (!job || job.runId !== runId || job.state !== 'running') return false;
      const now = this.nowIso();
      const updated = this.sqlite.prepare(
        "UPDATE runs SET status = 'failed', error_message = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'running', 'awaiting_approval')",
      ).run(reason.slice(0, 500), now, now, runId);
      if (!updated.changes) return false;
      this.sqlite.prepare(
        "UPDATE dispatch_jobs SET state = 'queued', run_id = NULL, lease_until = NULL, next_attempt_at = NULL, updated_at = ? WHERE issue_id = ? AND run_id = ?",
      ).run(now, issueId, runId);
      // 与主动释放一致：只撤销「本次自动认领产生」的指派，保留认领前的手动指派。
      const autoAssigned = this.clearAutoAssignment(issueId, runId, job.agentId);
      this.recordExternalEvent(runId, 2, 'done', { status: 'released', reason, autoAssigned });
      this.audit(issueId, job.agentId, 'lease-released', `run=${runId} reason=${reason.slice(0, 120)}`);
      return true;
    }).immediate();
  }

  /**
   * TAN-11078：租约被其它路径回收（如 reapExpiredLeases）后，撤销该 run 自动产生的指派。
   * 只认 run 的不可变领取回执，不撤销认领前就存在的手动指派；可重复调用。
   */
  clearAutoAssignment(issueId: string, runId: string, agentId: string): boolean {
    const claimEvent = this.sqlite
      .prepare("SELECT payload FROM run_events WHERE run_id = ? AND seq = 1 AND type = 'status'")
      .get(runId) as { payload: string } | undefined;
    const autoAssigned = claimEvent
      ? Boolean((JSON.parse(claimEvent.payload) as { autoAssigned?: boolean }).autoAssigned)
      : false;
    if (!autoAssigned) return false;
    const now = this.nowIso();
    const changed = this.sqlite.prepare(
      "UPDATE issues SET assignee_type = NULL, assignee_id = NULL, version = version + 1, updated_at = ? WHERE id = ? AND assignee_type = 'agent' AND assignee_id = ?",
    ).run(now, issueId, agentId);
    if (!changed.changes) return false;
    this.sqlite.prepare(
      `INSERT INTO activities (id, kind, actor_type, actor_id, issue_id, changes)
       VALUES (?, 'issue.updated', 'agent', ?, ?, ?)`,
    ).run(
      randomUUID(),
      agentId,
      issueId,
      JSON.stringify([{ field: 'assigneeId', from: agentId, to: null }]),
    );
    return true;
  }

  reportExternal(
    agentId: string,
    teamId: string,
    runId: string,
    outcome: 'succeeded' | 'failed' | 'canceled',
    summary: string,
  ) {
    return this.sqlite.transaction(() => {
      const directive = this.cancelDirective(runId);
      if (directive) {
        // 目标 run 已被定向取消：Worker 只能以 canceled 确认停止，或上报迟到结果。
        const issueId = this.requireCancelableRun(agentId, teamId, runId);
        const doneRows = this.sqlite
          .prepare("SELECT payload FROM run_events WHERE run_id = ? AND type = 'done'")
          .all(runId) as Array<{ payload: string }>;
        const acked = doneRows.some(
          (row) => (JSON.parse(row.payload) as { acknowledged?: boolean }).acknowledged === true,
        );
        if (outcome === 'canceled') {
          if (!acked) {
            const now = this.nowIso();
            const detail = redactSecrets(summary);
            const max = this.sqlite
              .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?')
              .get(runId) as { seq: number };
            this.sqlite
              .prepare('INSERT INTO comments (id, issue_id, author_type, author_id, body) VALUES (?, ?, ?, ?, ?)')
              .run(randomUUID(), issueId, 'agent', agentId, detail);
            this.recordExternalEvent(runId, max.seq + 1, 'done', {
              status: 'canceled',
              acknowledged: true,
              summary: detail,
              requestedAt: directive.requestedAt,
              at: now,
            });
            this.touchExternal(agentId);
            // 取消确认后把本次租约放回队列，事项可被其它 Worker 重新认领。
            this.sqlite
              .prepare(
                "UPDATE dispatch_jobs SET state = 'queued', run_id = NULL, lease_until = NULL, updated_at = ? WHERE issue_id = ? AND run_id = ?",
              )
              .run(now, issueId, runId);
            this.audit(issueId, agentId, 'cancel-ack', `run=${runId}`);
          }
          return { runId, outcome, issueId, acknowledged: true, late: false };
        }
        // 迟到结果：每次都留一条可追溯事件，不改写 run 状态、不推进事项状态。
        const max = this.sqlite
          .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?')
          .get(runId) as { seq: number };
        this.recordExternalEvent(runId, max.seq + 1, 'late_result', {
          outcome,
          summary: redactSecrets(summary),
          requestedAt: directive.requestedAt,
        });
        this.audit(issueId, agentId, 'late-result', `run=${runId} outcome=${outcome}`);
        return { runId, outcome, issueId, acknowledged: acked, late: true, runStatus: 'canceled' };
      }

      const delivered = this.sqlite.prepare(
        `SELECT r.issue_id AS issueId, r.status FROM runs r
         JOIN issues i ON i.id = r.issue_id
         JOIN run_events e ON e.run_id = r.id AND e.seq = 2 AND e.type = 'done'
         WHERE r.id = ? AND r.agent_id = ? AND i.team_id = ?`,
      ).get(runId, agentId, teamId) as { issueId: string; status: string } | undefined;
      if (delivered && runId.startsWith('external-') && delivered.status === outcome) {
        return { runId, outcome, issueId: delivered.issueId };
      }
      const issueId = this.requireExternalRun(agentId, teamId, runId);
      const now = this.nowIso();
      const detail = redactSecrets(summary);
      this.sqlite.prepare("UPDATE runs SET status = ?, finished_at = ?, updated_at = ?, error_message = ? WHERE id = ?")
        .run(outcome, now, now, outcome === 'failed' ? detail.slice(0, 500) : null, runId);
      this.sqlite.prepare("INSERT INTO comments (id, issue_id, author_type, author_id, body) VALUES (?, ?, 'agent', ?, ?)")
        .run(randomUUID(), issueId, agentId, detail);
      this.touchExternal(agentId);

      // 不可变领取回执来自领取事件；回报时读到的当前版本只能用于判断是否仍在同一版本，
      // 绝不能作为该 run 已交付的证明。
      const claimEvent = this.sqlite.prepare(
        "SELECT payload FROM run_events WHERE run_id = ? AND seq = 1 AND type = 'status'",
      ).get(runId) as { payload: string } | undefined;
      const claim = claimEvent ? JSON.parse(claimEvent.payload) as {
        claimVersion?: number | null; claimHash?: string | null; claimPayloadHash?: string | null;
      } : null;
      const currentRow = this.sqlite.prepare('SELECT id, state, version FROM issues WHERE id = ?')
        .get(issueId) as { id: string; state: string; version: number } | undefined;
      const current = currentRow ? issueContentVersion(this.sqlite, currentRow) : null;
      const onClaimedVersion = Boolean(
        claim && claim.claimVersion != null && claim.claimHash != null && current
        && current.version === claim.claimVersion && current.hash === claim.claimHash,
      );

      // 只有确认仍在领取版本上时，状态推进才算由本 run 产生；用户先编辑的内容不替它背书。
      let produced: IssueContentVersion | null = null;
      if (outcome === 'succeeded' && onClaimedVersion) {
        this.sendToReview(issueId, agentId);
        const afterRow = this.sqlite.prepare('SELECT id, state, version FROM issues WHERE id = ?')
          .get(issueId) as { id: string; state: string; version: number } | undefined;
        produced = afterRow ? issueContentVersion(this.sqlite, afterRow) : null;
      }
      this.syncRunningJobs();
      this.recordExternalEvent(runId, 2, 'done', {
        status: outcome,
        summary: detail,
        claimVersion: claim?.claimVersion ?? null,
        claimHash: claim?.claimHash ?? null,
        claimPayloadHash: claim?.claimPayloadHash ?? null,
        stale: !onClaimedVersion,
        producedVersion: produced?.version ?? null,
        producedHash: produced?.hash ?? null,
      });
      return { runId, outcome, issueId };
    }).immediate();
  }

  private recordExternalEvent(runId: string, seq: number, type: string, payload: unknown): void {
    this.sqlite.prepare('INSERT INTO run_events (id, run_id, seq, type, payload) VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), runId, seq, type, JSON.stringify(payload));
  }

  private requireExternalRun(agentId: string, teamId: string, runId: string): string {
    const row = this.sqlite.prepare(
      `SELECT j.issue_id AS issueId FROM dispatch_jobs j
       JOIN runs r ON r.id = j.run_id JOIN issues i ON i.id = j.issue_id
       WHERE j.run_id = ? AND j.agent_id = ? AND i.team_id = ? AND j.state = 'running'
         AND r.status = 'running' AND j.lease_until > ? AND i.archived_at IS NULL
         AND i.assignee_type = 'agent' AND i.assignee_id = j.agent_id`,
    ).get(runId, agentId, teamId, this.nowIso()) as { issueId: string } | undefined;
    if (!runId.startsWith('external-') || !row) throw appError('CONFLICT', '当前 Agent 没有此任务的有效租约');
    return row.issueId;
  }

  private expireExternalRuns(): void {
    const now = this.nowIso();
    this.sqlite.prepare(
      `UPDATE runs SET status = 'failed', finished_at = ?, updated_at = ?, error_message = '外部 Agent 租约过期'
       WHERE status = 'running' AND id LIKE 'external-%' AND id IN (
         SELECT run_id FROM dispatch_jobs WHERE state = 'running' AND lease_until <= ?
       )`,
    ).run(now, now, now);
  }

  private touchExternal(agentId: string): void {
    this.sqlite.prepare("UPDATE agents SET health = 'connected', last_heartbeat_at = ? WHERE id = ?")
      .run(this.nowIso(), agentId);
  }

  private sendToReview(issueId: string, agentId: string): void {
    const issue = this.sqlite
      .prepare(
        `SELECT team_id AS teamId, state, project_id AS projectId,
                milestone_id AS milestoneId, archived_at AS archivedAt
           FROM issues WHERE id = ?`,
      )
      .get(issueId) as {
        teamId: string; state: string; projectId: string | null;
        milestoneId: string | null; archivedAt: string | null;
      } | undefined;
    if (!issue) return;
    const target = this.stateRules.reviewKey(issue.teamId);
    // 团队没有启用中的「进行中」状态时，保留当前状态并只留下完成评论。
    if (!target) return;
    const params = this.stateRules.claimKeys(issue.teamId);
    const placeholders = params.map(() => '?').join(',');
    const whereState = params.length > 0 ? `AND state IN (${placeholders})` : '';
    const at = this.nowIso();
    const changed = this.sqlite.prepare(
      `UPDATE issues SET state = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND archived_at IS NULL ${whereState}
          AND assignee_type = 'agent' AND assignee_id = ?`,
    ).run(target, at, issueId, ...params, agentId);
    if (!changed.changes) return;
    this.sqlite.prepare(
      "INSERT INTO activities (id, kind, actor_type, actor_id, issue_id, changes) VALUES (?, 'issue.state_changed', 'agent', ?, ?, ?)",
    ).run(randomUUID(), agentId, issueId, JSON.stringify([{ field: 'state', from: issue.state, to: target }]));
    // TAN-11092 返修：调度器正常提交进入审核也是一次真实状态写入，
    // 必须与人工改状态写入同一条进度事件，否则历史最新点与当前统计会分叉。
    recordProgressEvent(this.sqlite, {
      id: issueId,
      teamId: issue.teamId,
      projectId: issue.projectId,
      milestoneId: issue.milestoneId,
      state: target,
      archivedAt: issue.archivedAt,
    }, 'issue.dispatched_to_review', { type: 'agent', id: agentId }, at);
  }

  private rows(sql: string, params: unknown[] = []): DispatchJobView[] {
    const rows = this.sqlite.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      issueId: String(row['issue_id']),
      agentId: String(row['agent_id']),
      state: row['state'] as DispatchJobView['state'],
      attempts: Number(row['attempts'] ?? 0),
      leaseUntil: (row['lease_until'] as string | null) ?? null,
      nextAttemptAt: (row['next_attempt_at'] as string | null) ?? null,
      runId: (row['run_id'] as string | null) ?? null,
      lastError: (row['last_error'] as string | null) ?? null,
      assignmentSource: (row['assignment_source'] as string | null) ?? null,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }));
  }

  private audit(issueId: string | null, agentId: string | null, action: string, detail: string | null): void {
    this.sqlite
      .prepare('INSERT INTO dispatch_audit (id, issue_id, agent_id, action, detail) VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), issueId, agentId, action, detail);
  }

  /** M03：暂缓与阻塞分开记账，便于回查“为什么没有重复开会话”。 */
  private recordGateBlock(
    issue: { id: string; identifier?: string },
    agentId: string,
    gate: McpDispatchGateDecision,
  ): void {
    const action = gate.status === 'repairing' ? 'delivery-deferred' : 'delivery-rejected';
    this.audit(
      issue.id,
      agentId,
      action,
      `reason=mcp_${gate.reason} status=${gate.status} attempts=${gate.attempts}/${gate.maxAttempts}`,
    );
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private iso(ms: number): string {
    return new Date(ms).toISOString();
  }
}

/** TAN-11029：选择器所需的 Agent 列（running 由子查询统计活跃 run）。 */
const SELECTABLE_AGENT_SQL = `SELECT a.id, a.name, a.team_id AS teamId, a.platform_id AS platformId,
       (SELECT json_group_array(atm.team_id) FROM agent_team_memberships atm
          WHERE atm.agent_id = a.id) AS additionalTeamIds,
       a.adapter_type AS adapterType, a.scope, a.command, a.enabled, a.health,
       CASE WHEN a.unlimited_concurrency = 1 THEN NULL ELSE a.max_concurrent_runs END AS maxConcurrentRuns,
       a.auto_process_mode AS autoProcessMode,
       a.auto_process_labels AS autoProcessLabels, a.last_heartbeat_at AS lastHeartbeatAt,
       a.created_at AS createdAt,
       (SELECT COUNT(*) FROM runs r WHERE r.agent_id = a.id
          AND r.status IN ('queued', 'running', 'awaiting_approval')) AS running
  FROM agents a`;

interface RawAgentRow {
  id: string;
  name: string;
  teamId: string | null;
  additionalTeamIds: string;
  platformId: string | null;
  adapterType: string;
  scope: string;
  command: string | null;
  enabled: number | boolean;
  health: string;
  maxConcurrentRuns: number | null;
  autoProcessMode: AutoProcessMode;
  autoProcessLabels: string;
  lastHeartbeatAt: string | null;
  createdAt: string;
  running: number;
}

function toAgentRow(row: RawAgentRow): AgentRow {
  return {
    id: row.id,
    name: row.name,
    teamId: row.teamId,
    additionalTeamIds: parseJsonArray(row.additionalTeamIds),
    platformId: row.platformId,
    adapterType: row.adapterType,
    scope: row.scope,
    command: row.command,
    enabled: Boolean(row.enabled),
    health: row.health,
    maxConcurrentRuns: row.maxConcurrentRuns,
    autoProcessMode: row.autoProcessMode,
    autoProcessLabels: row.autoProcessLabels,
    lastHeartbeatAt: row.lastHeartbeatAt,
    createdAt: row.createdAt,
    running: Number(row.running ?? 0),
  };
}
