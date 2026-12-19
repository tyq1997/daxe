/**
 * TAN-11077：周期快照 → 事项变更/派单提案 → 人工审批。
 *
 * 生成阶段只读取固定快照并做试运行/预校验，不写事项、不推进游标；
 * 只有审批通过（或人工明确驳回）后才落快照并推进游标。
 * 所有失败都有可机读原因：timeout / incomplete_output / producer_error / paused / no_changes。
 */
import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import type {
  DispatchAnalysis,
  DispatchOperation,
  DispatchOperationResult,
  DispatchPlanInput,
  DispatchSelection,
} from '../dispatch-plan/schemas.ts';
import type { DispatchPlanActor, DispatchPlanService } from '../dispatch-plan/service.ts';
import type { ScheduleConfigView, ScheduleScope, ScheduleService, ScheduleSnapshot } from '../schedule/service.ts';
import {
  ScheduleProposalOutputSchema,
  type DecideProposalInput,
  type GenerateProposalInput,
  type ScheduleProposalOutput,
  type ScheduleProposalReason,
  type ScheduleProposalState,
} from './schemas.ts';

export interface BlockedItem {
  issueId: string;
  identifier: string;
  reason: 'blocked' | 'in_flight';
  detail: string;
  relatedIdentifiers?: string[];
}

export interface ProposalContext {
  config: ScheduleConfigView;
  teamId: string;
  snapshot: ScheduleSnapshot;
  blocked: BlockedItem[];
}

export type ProposalProducer = (context: ProposalContext) => Promise<ScheduleProposalOutput> | ScheduleProposalOutput;

export interface ScheduleProposalView {
  id: string;
  configId: string;
  scope: ScheduleScope;
  refId: string;
  teamId: string;
  snapshotKey: string;
  snapshot: ScheduleSnapshot;
  state: ScheduleProposalState;
  reason: ScheduleProposalReason | null;
  planId: string | null;
  planState: string | null;
  operations: DispatchOperation[];
  analysis: DispatchAnalysis | null;
  preview: DispatchOperationResult[];
  blocked: BlockedItem[];
  detail: string | null;
  decisionBy: string | null;
  decisionNote: string | null;
  decisionAt: string | null;
  dryRun: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface ScheduleProposalDeps {
  handle: DbHandle;
  schedule: ScheduleService;
  plans: DispatchPlanService;
  /** 写/读权限门禁；未实现时一律拒绝（fail-closed）。 */
  authorize: (request: unknown, teamId: string, permission: 'read' | 'write') => DispatchPlanActor;
  /** 调度 Agent 的结构化输出；缺省时只从真实快照生成派单提案，不臆造增删改。 */
  producer?: ProposalProducer;
  now?: () => Date;
  timeoutMs?: number;
}

const COLUMNS = `id, config_id AS configId, scope, ref_id AS refId, team_id AS teamId,
  snapshot_key AS snapshotKey, snapshot, plan_id AS planId, state, reason, blocked, analysis, preview,
  detail, decision_by AS decisionBy, decision_note AS decisionNote, decision_at AS decisionAt,
  created_at AS createdAt, updated_at AS updatedAt, version`;

interface ProposalRow {
  id: string; configId: string; scope: ScheduleScope; refId: string; teamId: string;
  snapshotKey: string; snapshot: string; planId: string | null; state: ScheduleProposalState;
  reason: ScheduleProposalReason | null; blocked: string; analysis: string; preview: string;
  detail: string | null; decisionBy: string | null; decisionNote: string | null; decisionAt: string | null;
  createdAt: string; updatedAt: string; version: number;
}

class ProposalTimeoutError extends Error {
  readonly code = 'timeout';
}

/** 缺省输出：只派发固定快照中的事项；增删改必须由调度 Agent 显式给出结构化操作。 */
export const defaultProposalProducer: ProposalProducer = ({ config, snapshot, blocked }) => {
  const excluded = new Set(blocked.map((item) => item.issueId));
  return {
    operations: snapshot.items
      .filter((item) => !excluded.has(item.issueId))
      .map((item) => ({
        kind: 'update' as const,
        issueId: item.issueId,
        expectedVersion: item.version,
        patch: { assigneeType: 'agent' as const, assigneeId: config.agentId },
      })),
    note: '默认提案：仅将固定快照中的事项派给调度 Agent；增删改需调度 Agent 显式输出',
  };
};

export class ScheduleProposalService {
  private readonly handle: DbHandle;
  private readonly schedule: ScheduleService;
  private readonly plans: DispatchPlanService;
  private readonly authorize: ScheduleProposalDeps['authorize'];
  private readonly producer: ProposalProducer;
  private readonly now: () => Date;
  private readonly timeoutMs: number;

  constructor(deps: ScheduleProposalDeps) {
    this.handle = deps.handle;
    this.schedule = deps.schedule;
    this.plans = deps.plans;
    this.authorize = deps.authorize;
    this.producer = deps.producer ?? defaultProposalProducer;
    this.now = deps.now ?? (() => new Date());
    this.timeoutMs = Math.min(Math.max(deps.timeoutMs ?? 5000, 1), 300_000);
  }

  private get sqlite() {
    return this.handle.sqlite;
  }

  private iso(): string {
    return this.now().toISOString();
  }

  private teamId(config: ScheduleConfigView): string {
    if (config.scope === 'team') return config.refId;
    const row = this.sqlite.prepare(
      `SELECT COALESCE(p.team_id, (SELECT pt.team_id FROM project_teams pt WHERE pt.project_id = p.id LIMIT 1)) AS teamId
         FROM projects p WHERE p.id = ?`,
    ).get(config.refId) as { teamId: string | null } | undefined;
    if (!row?.teamId) throw appError('VALIDATION_ERROR', '项目未归属团队，无法生成提案');
    return row.teamId;
  }

  private rowById(id: string): ProposalRow {
    const row = this.sqlite.prepare(`SELECT ${COLUMNS} FROM schedule_proposals WHERE id = ?`).get(id) as
      | ProposalRow
      | undefined;
    if (!row) throw appError('NOT_FOUND', `调度提案不存在：${id}`);
    return row;
  }

  private rowByKey(configId: string, snapshotKey: string): ProposalRow | undefined {
    return this.sqlite.prepare(
      `SELECT ${COLUMNS} FROM schedule_proposals WHERE config_id = ? AND snapshot_key = ?`,
    ).get(configId, snapshotKey) as ProposalRow | undefined;
  }

  private view(row: ProposalRow): ScheduleProposalView {
    let planState: string | null = null;
    let operations: DispatchOperation[] = [];
    if (row.planId) {
      try {
        const plan = this.plans.get(row.planId);
        planState = plan.state;
        operations = plan.operations;
      } catch {
        // 计划被外部清理时保留提案审计，不把读取失败伪装成审批失败。
      }
    }
    return {
      id: row.id,
      configId: row.configId,
      scope: row.scope,
      refId: row.refId,
      teamId: row.teamId,
      snapshotKey: row.snapshotKey,
      snapshot: JSON.parse(row.snapshot) as ScheduleSnapshot,
      state: row.state,
      reason: row.reason,
      planId: row.planId,
      planState,
      operations,
      analysis: JSON.parse(row.analysis) as DispatchAnalysis,
      preview: JSON.parse(row.preview) as DispatchOperationResult[],
      blocked: JSON.parse(row.blocked) as BlockedItem[],
      detail: row.detail,
      decisionBy: row.decisionBy,
      decisionNote: row.decisionNote,
      decisionAt: row.decisionAt,
      dryRun: false,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      version: row.version,
    };
  }

  private persist(input: {
    id: string;
    config: ScheduleConfigView;
    teamId: string;
    snapshot: ScheduleSnapshot;
    state: ScheduleProposalState;
    reason?: ScheduleProposalReason | null;
    planId?: string | null;
    blocked?: BlockedItem[];
    analysis?: DispatchAnalysis | null;
    preview?: DispatchOperationResult[];
    detail?: string | null;
  }): ProposalRow {
    const at = this.iso();
    this.sqlite.prepare(
      `INSERT INTO schedule_proposals
         (id, config_id, scope, ref_id, team_id, snapshot_key, snapshot, plan_id, state, reason,
          blocked, analysis, preview, detail, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(config_id, snapshot_key) DO UPDATE SET
         plan_id = excluded.plan_id, state = excluded.state, reason = excluded.reason,
         blocked = excluded.blocked, analysis = excluded.analysis, preview = excluded.preview,
         detail = excluded.detail, updated_at = excluded.updated_at, version = schedule_proposals.version + 1`,
    ).run(
      input.id,
      input.config.id,
      input.config.scope,
      input.config.refId,
      input.teamId,
      input.snapshot.key,
      JSON.stringify(input.snapshot),
      input.planId ?? null,
      input.state,
      input.reason ?? null,
      JSON.stringify(input.blocked ?? []),
      JSON.stringify(input.analysis ?? {}),
      JSON.stringify(input.preview ?? []),
      input.detail ?? null,
      at,
      at,
    );
    return this.rowByKey(input.config.id, input.snapshot.key)!;
  }

  /** 生成或回放提案。同一固定快照不会生成第二份提案，也不会重复建单。 */
  async generate(request: unknown, input: GenerateProposalInput): Promise<ScheduleProposalView> {
    const config = this.schedule.get(input.scope, input.refId);
    if (!config) throw appError('NOT_FOUND', '调度配置不存在');
    const teamId = this.teamId(config);
    const actor = this.authorize(request, teamId, 'write');
    const snapshot = this.schedule.snapshot(input.scope, input.refId);
    const existing = this.rowByKey(config.id, snapshot.key);
    if (existing && existing.state !== 'failed') return this.view(existing);

    const dryRun = input.dryRun === true;
    const dryId = `dry-${snapshot.key.slice(0, 16)}`;
    const analysis = this.plans.analyze(teamId, selectionOf(config.conditions), maxItemsOf(config.conditions));
    const skipped = new Map(analysis.skipped.map((item) => [item.issueId, item]));
    const blocked: BlockedItem[] = [];
    for (const item of snapshot.items) {
      const reason = skipped.get(item.issueId);
      if (!reason || (reason.reason !== 'blocked' && reason.reason !== 'in_flight')) continue;
      blocked.push({
        issueId: item.issueId,
        identifier: item.identifier,
        reason: reason.reason,
        detail: reason.detail ?? '存在阻塞或在途事项',
        ...(reason.relatedIdentifiers?.length ? { relatedIdentifiers: reason.relatedIdentifiers } : {}),
      });
    }
    const excluded = new Set(blocked.map((item) => item.issueId));
    const dispatchable: ScheduleSnapshot = {
      ...snapshot,
      items: snapshot.items.filter((item) => !excluded.has(item.issueId)),
    };

    if (config.paused) {
      return this.failure({
        dryRun, dryId, config, teamId, snapshot, actor, analysis, blocked,
        reason: 'paused', detail: '调度配置已暂停，恢复后才能生成提案',
      });
    }
    if (snapshot.items.length === 0) {
      if (dryRun) {
        return {
          id: dryId, configId: config.id, scope: config.scope, refId: config.refId, teamId,
          snapshotKey: snapshot.key, snapshot, state: 'no_op', reason: 'no_changes',
          planId: null, planState: null, operations: [], analysis, preview: [], blocked,
          detail: '试运行：固定快照无变化，不生成提案',
          decisionBy: null, decisionNote: null, decisionAt: null, dryRun: true,
          createdAt: this.iso(), updatedAt: this.iso(), version: 0,
        };
      }
      const row = this.persist({
        id: existing?.id ?? randomUUID(), config, teamId, snapshot, state: 'no_op',
        reason: 'no_changes', analysis, blocked, detail: '固定快照无变化，不生成提案',
      });
      return this.view(row);
    }

    let output: unknown;
    try {
      output = await this.invoke({ config, teamId, snapshot: dispatchable, blocked });
    } catch (error) {
      const reason: ScheduleProposalReason = error instanceof ProposalTimeoutError ? 'timeout' : 'producer_error';
      return this.failure({
        dryRun, dryId, config, teamId, snapshot, actor, analysis, blocked, reason,
        detail: redactSecrets(error instanceof Error ? error.message : '调度 Agent 未返回输出').slice(0, 500),
      });
    }
    const parsed = ScheduleProposalOutputSchema.safeParse(output);
    if (!parsed.success) {
      return this.failure({
        dryRun, dryId, config, teamId, snapshot, actor, analysis, blocked,
        reason: 'incomplete_output',
        detail: `调度 Agent 输出不完整：${parsed.error.issues.map((issue) => issue.path.join('.') || 'root').slice(0, 5).join('、')}`,
      });
    }

    const operations = this.withDispatchOperations(parsed.data, dispatchable, config);
    const planInput: DispatchPlanInput = {
      teamId,
      objective: {
        goal: config.goal?.trim() || '按周期快照推进事项',
        selection: selectionOf(config.conditions),
      },
      limits: { maxItems: maxItemsOf(config.conditions) },
      operations,
      // 永久删除必须显式授权，本链路默认关闭。
      permissions: { permanentDelete: false },
    };

    if (dryRun) {
      const preview = this.plans.preview(planInput, actor);
      return {
        id: dryId, configId: config.id, scope: config.scope, refId: config.refId, teamId,
        snapshotKey: snapshot.key, snapshot, state: 'pending', reason: null,
        planId: null, planState: null, operations, analysis: preview.analysis,
        preview: preview.preview, blocked, detail: parsed.data.note ?? '试运行：未落库、未写事项',
        decisionBy: null, decisionNote: null, decisionAt: null, dryRun: true,
        createdAt: this.iso(), updatedAt: this.iso(), version: 0,
      };
    }

    const plan = this.plans.plan(planInput, actor);
    const row = this.persist({
      id: existing?.id ?? randomUUID(), config, teamId, snapshot, state: 'pending',
      planId: plan.id, analysis: plan.analysis, preview: plan.preview,
      blocked, detail: parsed.data.note ?? '等待人工审批',
    });
    return this.view(row);
  }

  /** 人工审批：通过才写事项并推进游标；驳回只推进游标避免无限重提。 */
  decide(request: unknown, proposalId: string, input: DecideProposalInput): ScheduleProposalView {
    const row = this.rowById(proposalId);
    const actor = this.authorize(request, row.teamId, 'write');
    if (row.state === 'applied' || row.state === 'no_op' || row.state === 'rejected' || row.state === 'partially_applied') {
      return this.view(row);
    }
    if (row.state === 'failed' || !row.planId) {
      throw appError('CONFLICT', '失败的提案不能审批，请用同一快照重新生成');
    }

    const snapshot = JSON.parse(row.snapshot) as ScheduleSnapshot;
    const at = this.iso();
    if (input.decision === 'reject') {
      this.schedule.completeSnapshot(row.configId, snapshot);
      return this.view(this.updateDecision(row, {
        state: 'rejected', reason: null, detail: '人工驳回，未写入事项',
        decisionBy: actor.id, decisionNote: input.note ?? null, decisionAt: at,
      }));
    }

    const plan = this.plans.apply(row.planId, actor);
    const state: ScheduleProposalState = plan.state === 'applied' ? 'applied'
      : plan.state === 'no_op' ? 'no_op'
        : plan.state === 'partially_applied' ? 'partially_applied'
          : 'failed';
    // 只有全部成功才推进游标；部分失败保留快照，避免跳过未应用的事项。
    if (state === 'applied' || state === 'no_op') this.schedule.completeSnapshot(row.configId, snapshot);
    return this.view(this.updateDecision(row, {
      state, reason: null, detail: `人工通过，计划状态 ${plan.state}`,
      decisionBy: actor.id, decisionNote: input.note ?? null, decisionAt: at,
    }));
  }

  private updateDecision(
    row: ProposalRow,
    input: { state: ScheduleProposalState; reason: ScheduleProposalReason | null; detail: string; decisionBy: string; decisionNote: string | null; decisionAt: string },
  ): ProposalRow {
    this.sqlite.prepare(
      `UPDATE schedule_proposals SET state = ?, reason = ?, detail = ?, decision_by = ?, decision_note = ?,
         decision_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
    ).run(
      input.state, input.reason, input.detail, input.decisionBy, input.decisionNote,
      input.decisionAt, this.iso(), row.id,
    );
    return this.rowById(row.id);
  }

  private failure(input: {
    dryRun: boolean; dryId: string; config: ScheduleConfigView; teamId: string;
    snapshot: ScheduleSnapshot; actor: DispatchPlanActor; analysis: DispatchAnalysis;
    blocked: BlockedItem[]; reason: ScheduleProposalReason; detail: string;
  }): ScheduleProposalView {
    const common = {
      config: input.config, teamId: input.teamId, snapshot: input.snapshot, state: 'failed' as const,
      reason: input.reason, analysis: input.analysis, blocked: input.blocked, detail: input.detail,
    };
    if (input.dryRun) {
      return {
        id: input.dryId, configId: input.config.id, scope: input.config.scope, refId: input.config.refId,
        teamId: input.teamId, snapshotKey: input.snapshot.key, snapshot: input.snapshot,
        state: 'failed', reason: input.reason, planId: null, planState: null, operations: [],
        analysis: input.analysis, preview: [], blocked: input.blocked, detail: input.detail,
        decisionBy: null, decisionNote: null, decisionAt: null, dryRun: true,
        createdAt: this.iso(), updatedAt: this.iso(), version: 0,
      };
    }
    const row = this.persist({ ...common, id: this.rowByKey(input.config.id, input.snapshot.key)?.id ?? randomUUID() });
    return this.view(row);
  }

  private withDispatchOperations(
    output: ScheduleProposalOutput,
    snapshot: ScheduleSnapshot,
    config: ScheduleConfigView,
  ): DispatchOperation[] {
    const operations = [...(output.operations ?? [])];
    const targeted = new Set(
      operations.map((operation) => ('issueId' in operation ? operation.issueId : '')).filter(Boolean),
    );
    for (const item of snapshot.items) {
      if (targeted.has(item.issueId)) continue;
      operations.push({
        kind: 'update',
        issueId: item.issueId,
        expectedVersion: item.version,
        patch: { assigneeType: 'agent', assigneeId: config.agentId },
      });
    }
    return operations.slice(0, 50);
  }

  private async invoke(context: ProposalContext): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      // 不 unref：超时计时器必须独立于上游 Promise 推动事件循环，
      // 否则上游永不返回时进程会先退出，超时分支永远观测不到。
      timer = setTimeout(
        () => reject(new ProposalTimeoutError(`调度 Agent 输出超时（${this.timeoutMs}ms）`)),
        this.timeoutMs,
      );
    });
    try {
      return await Promise.race([Promise.resolve().then(() => this.producer(context)), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 列表必须显式给范围，避免跨团队泄漏提案。 */
  list(request: unknown, scope: ScheduleScope, refId: string, limit = 50): ScheduleProposalView[] {
    const config = this.schedule.get(scope, refId);
    if (!config) throw appError('NOT_FOUND', '调度配置不存在');
    this.authorize(request, this.teamId(config), 'read');
    const rows = this.sqlite.prepare(
      `SELECT ${COLUMNS} FROM schedule_proposals WHERE config_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).all(config.id, Math.min(Math.max(limit, 1), 200)) as ProposalRow[];
    return rows.map((row) => this.view(row));
  }

  get(request: unknown, id: string): ScheduleProposalView {
    const row = this.rowById(id);
    this.authorize(request, row.teamId, 'read');
    return this.view(row);
  }
}

function stringsOf(raw: Record<string, unknown>, key: string): string[] {
  const value = raw[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function selectionOf(raw: Record<string, unknown>): DispatchSelection {
  const selection: DispatchSelection = {};
  const states = stringsOf(raw, 'states');
  const priorities = stringsOf(raw, 'priorities');
  const labelIds = stringsOf(raw, 'labelIds');
  const projectId = typeof raw['projectId'] === 'string' ? raw['projectId'] : null;
  const query = typeof raw['query'] === 'string' ? raw['query'] : null;
  if (states.length) selection.states = states as DispatchSelection['states'];
  if (priorities.length) selection.priorities = priorities as DispatchSelection['priorities'];
  if (labelIds.length) selection.labelIds = labelIds;
  if (projectId) selection.projectId = projectId;
  if (query) selection.query = query;
  return selection;
}

function maxItemsOf(raw: Record<string, unknown>): number {
  const value = raw['maxItems'];
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 50 ? value : 20;
}
