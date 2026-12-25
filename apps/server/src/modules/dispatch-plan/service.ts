/**
 * TAN-11028：调度 Agent 按目标分析并增删改查事项。
 *
 * 职责边界：
 * - 只读分析：按目标/状态/优先级/阻塞/重复/在途/已完成筛选出可执行项，并给出理由；
 * - 只经现有 IssueService 写库（创建/更新/归档/恢复/永久删除），不新造数据源；
 * - 计划与去重台账落库：同一份计划重放不会重复写，同一 dedupeKey 不会重复建单；
 * - 版本以计划生成时看到的 version 为契约，被改动即 conflict，需重算后再应用。
 *
 * 不支持的平台能力（明确不做，而不是假装做过）：
 * - 没有「按目标自动生成任务拆解」的语义模型：objective.goal 只作为分析依据记录；
 * - 没有条目级权限模型：永久删除只复用 teams.roles 的 issue.delete 权限；
 * - 没有跨团队批量迁移：跨团队成员的事项一律 blocked(cross_team)。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { appError, AppError } from '../../http/errors.ts';
import { PRIORITY_RANK, TERMINAL_STATES } from '../dispatcher/schemas.ts';
import { canClaimTriageState, CreateIssueSchema, UpdateIssueSchema } from '../issues/schemas.ts';
import { IssueService } from '../issues/service.ts';
import { createTeamStateRules, type TeamStateRules } from '../workflow-states/resolver.ts';
import type {
  DispatchAnalysis,
  DispatchOperation,
  DispatchOperationReason,
  DispatchOperationResult,
  DispatchPlanInput,
  DispatchPlanState,
  DispatchPlanView,
  DispatchSelectedItem,
  DispatchSelection,
  DispatchSkippedItem,
  DispatchSkipReason,
} from './schemas.ts';

export interface DispatchPlanActor {
  type: 'user' | 'agent';
  id: string;
}

export interface DispatchPlanOptions {
  now?: () => Date;
  /** 团队状态规则：与派单/回写共用，保证「未开始」「终态」口径一致。 */
  stateRules?: TeamStateRules;
}

interface IssueRow {
  id: string;
  identifier: string;
  title: string;
  state: string;
  priority: string;
  version: number;
  archivedAt: string | null;
  triageState: string | null;
  projectId: string | null;
  assigneeType: string | null;
  assigneeId: string | null;
  createdAt: string;
}

interface PlanRow {
  id: string;
  teamId: string;
  planKey: string;
  objective: string;
  selection: string;
  request: string;
  state: DispatchPlanState;
  analysis: string;
  preview: string;
  operations: string;
  results: string;
  recomputeOf: string | null;
  createdAt: string;
  appliedAt: string | null;
  version: number;
}

const PLAN_COLUMNS = `id, team_id AS teamId, plan_key AS planKey, objective, selection, request, state,
  analysis, preview, operations, results, recompute_of AS recomputeOf, created_at AS createdAt,
  applied_at AS appliedAt, version`;

const DEFAULT_MAX_ITEMS = 20;

/** 键顺序无关的规范化序列化，用于生成稳定 planKey。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

/** 标题规范化：用于重复事项识别与默认建单去重键。 */
export function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

function defaultDedupeKey(title: string): string {
  return `title:${normalizeTitle(title)}`;
}

export class DispatchPlanService {
  private readonly handle: DbHandle;
  private readonly now: () => Date;
  private readonly stateRules: TeamStateRules;

  constructor(handle: DbHandle, options: DispatchPlanOptions = {}) {
    this.handle = handle;
    this.now = options.now ?? (() => new Date());
    this.stateRules = options.stateRules ?? createTeamStateRules(handle);
  }

  private get sqlite() {
    return this.handle.sqlite;
  }

  private iso(): string {
    return this.now().toISOString();
  }

  // ---------------------------------------------------------------- 读取

  get(planId: string): DispatchPlanView {
    const row = this.sqlite.prepare(`SELECT ${PLAN_COLUMNS} FROM dispatch_plans WHERE id = ?`).get(planId) as
      | PlanRow
      | undefined;
    if (!row) throw appError('NOT_FOUND', `调度计划不存在：${planId}`);
    return this.view(row);
  }

  list(teamId: string, limit = 50): DispatchPlanView[] {
    const rows = this.sqlite
      .prepare(`SELECT ${PLAN_COLUMNS} FROM dispatch_plans WHERE team_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(teamId, Math.min(Math.max(limit, 1), 200)) as PlanRow[];
    return rows.map((row) => this.view(row));
  }

  private view(row: PlanRow): DispatchPlanView {
    return {
      id: row.id,
      teamId: row.teamId,
      planKey: row.planKey,
      state: row.state,
      objective: JSON.parse(row.objective) as DispatchPlanView['objective'],
      analysis: JSON.parse(row.analysis) as DispatchAnalysis,
      operations: JSON.parse(row.operations) as DispatchOperation[],
      preview: JSON.parse(row.preview) as DispatchOperationResult[],
      results: JSON.parse(row.results) as DispatchOperationResult[],
      recomputeOf: row.recomputeOf,
      createdAt: row.createdAt,
      appliedAt: row.appliedAt,
      version: row.version,
    };
  }

  private assertTeam(teamId: string): string {
    const row = this.sqlite.prepare('SELECT key FROM teams WHERE id = ?').get(teamId) as { key: string } | undefined;
    if (!row) throw appError('NOT_FOUND', `团队不存在：${teamId}`);
    return row.key;
  }

  // ---------------------------------------------------------------- 分析

  /**
   * 按目标筛选可执行项。只读；所有出局项都带真实原因，便于人工复核分析依据。
   */
  analyze(teamId: string, selection: DispatchSelection = {}, maxItems = DEFAULT_MAX_ITEMS): DispatchAnalysis {
    const teamKey = this.assertTeam(teamId);
    const terminalKeys = this.stateRules.terminalKeys(teamId);
    const claimKeys = this.stateRules.claimKeys(teamId);
    const isTerminal = (state: string): boolean =>
      terminalKeys.includes(state) || (TERMINAL_STATES as readonly string[]).includes(state);

    const rows = this.sqlite
      .prepare(
        `SELECT id, identifier, title, state, priority, version, archived_at AS archivedAt,
                triage_state AS triageState, project_id AS projectId, assignee_type AS assigneeType,
                assignee_id AS assigneeId, created_at AS createdAt
           FROM issues WHERE team_id = ?`,
      )
      .all(teamId) as IssueRow[];
    const byId = new Map(rows.map((row) => [row.id, row]));

    const live = rows.filter((row) => row.archivedAt === null);
    // 重复只在「未归档且未完成」的事项之间判定：已完成事项允许同一标题重做。
    const liveOpen = live.filter((row) => !isTerminal(row.state));
    const canonical = new Map<string, IssueRow>();
    const duplicates = new Map<string, IssueRow>();
    for (const row of [...liveOpen].sort((a, b) =>
      a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt))) {
      const key = normalizeTitle(row.title);
      const first = canonical.get(key);
      if (!first) canonical.set(key, row);
      else duplicates.set(row.id, first);
    }

    // 阻塞关系两个方向都要看：blocked_by 的 related 是阻塞方，blocks 的 issue 是阻塞方。
    const blockedBy = new Map<string, Array<{ identifier: string; done: boolean }>>();
    const relationRows = this.sqlite
      .prepare(
        `SELECT r.type AS type, r.issue_id AS issueId, r.related_issue_id AS relatedId,
                bi.identifier AS blockerIdentifier, bi.state AS blockerState
           FROM issue_relations r
           JOIN issues bi ON bi.id = CASE WHEN r.type = 'blocked_by' THEN r.related_issue_id ELSE r.issue_id END
          WHERE r.deleted_at IS NULL
            AND bi.archived_at IS NULL
            AND ((r.type = 'blocked_by' AND r.issue_id IN (SELECT id FROM issues WHERE team_id = ?))
              OR (r.type = 'blocks' AND r.related_issue_id IN (SELECT id FROM issues WHERE team_id = ?)))`,
      )
      .all(teamId, teamId) as Array<{
      type: string;
      issueId: string;
      relatedId: string;
      blockerIdentifier: string;
      blockerState: string;
    }>;
    const duplicateRelations = new Map<string, IssueRow>();
    for (const rel of relationRows) {
      if (rel.type === 'duplicate') {
        const target = byId.get(rel.relatedId);
        if (target) duplicateRelations.set(rel.issueId, target);
        continue;
      }
      const blockedId = rel.type === 'blocked_by' ? rel.issueId : rel.relatedId;
      const list = blockedBy.get(blockedId) ?? [];
      list.push({ identifier: rel.blockerIdentifier, done: isTerminal(rel.blockerState) });
      blockedBy.set(blockedId, list);
    }

    const inFlight = this.inFlightIds();

    const considered = rows.filter((row) => this.matches(row, selection));
    const skipped: DispatchSkippedItem[] = [];
    const candidates: Array<{ row: IssueRow; rationale: string }> = [];

    for (const row of considered) {
      const push = (reason: DispatchSkipReason, detail?: string, relatedIdentifiers?: string[]) =>
        skipped.push({
          issueId: row.id,
          identifier: row.identifier,
          title: row.title,
          state: row.state,
          reason,
          ...(detail ? { detail } : {}),
          ...(relatedIdentifiers?.length ? { relatedIdentifiers } : {}),
        });

      if (row.archivedAt !== null) {
        push('archived', '已归档，需先恢复后才会进入调度');
        continue;
      }
      if (isTerminal(row.state)) {
        push('completed', `状态 ${row.state} 属于终态`);
        continue;
      }
      const dupRelation = duplicateRelations.get(row.id);
      if (dupRelation) {
        push('duplicate_relation', `已标记为 ${dupRelation.identifier} 的重复项`, [dupRelation.identifier]);
        continue;
      }
      const dupTitle = duplicates.get(row.id);
      if (dupTitle) {
        push('duplicate', `标题与 ${dupTitle.identifier} 相同`, [dupTitle.identifier]);
        continue;
      }
      if (!canClaimTriageState(row.triageState)) {
        push('not_claimable', `分诊状态 ${row.triageState} 不允许调度认领`);
        continue;
      }
      // 与派单口径一致：只有团队配置的「未开始」状态才算可执行项。
      if (!claimKeys.includes(row.state)) {
        push(
          'state_not_claimable',
          claimKeys.length === 0
            ? '团队没有配置可领取的未开始状态'
            : `状态 ${row.state} 不在未开始集合（${claimKeys.join('、')}）`,
        );
        continue;
      }
      if (inFlight.has(row.id)) {
        push('in_flight', '已有排队/运行中的调度任务');
        continue;
      }
      const blockers = blockedBy.get(row.id) ?? [];
      const open = blockers.filter((blocker) => !blocker.done);
      if (open.length > 0) {
        push(
          'blocked',
          `阻塞未解除：${open.map((blocker) => blocker.identifier).join('、')}`,
          open.map((blocker) => blocker.identifier),
        );
        continue;
      }
      const rationale = [
        `状态 ${row.state} 属于未开始（${claimKeys.join('/') || '无配置'}）`,
        `优先级 ${row.priority}`,
        blockers.length === 0 ? '无阻塞前置' : `阻塞已全部解除（${blockers.map((b) => b.identifier).join('、')}）`,
      ].join('；');
      candidates.push({ row, rationale });
    }

    candidates.sort((a, b) => {
      const rank = (PRIORITY_RANK[a.row.priority] ?? 9) - (PRIORITY_RANK[b.row.priority] ?? 9);
      if (rank !== 0) return rank;
      if (a.row.createdAt !== b.row.createdAt) return a.row.createdAt.localeCompare(b.row.createdAt);
      return a.row.id.localeCompare(b.row.id);
    });

    const selected: DispatchSelectedItem[] = [];
    for (const candidate of candidates) {
      if (selected.length >= maxItems) {
        skipped.push({
          issueId: candidate.row.id,
          identifier: candidate.row.identifier,
          title: candidate.row.title,
          state: candidate.row.state,
          reason: 'limit_exceeded',
          detail: `超过本轮上限 ${maxItems} 项`,
        });
        continue;
      }
      selected.push({
        issueId: candidate.row.id,
        identifier: candidate.row.identifier,
        title: candidate.row.title,
        state: candidate.row.state,
        priority: candidate.row.priority,
        version: candidate.row.version,
        rationale: candidate.rationale,
      });
    }

    const count = (reason: DispatchSkipReason): number => skipped.filter((item) => item.reason === reason).length;
    return {
      scanned: rows.length,
      considered: considered.length,
      selected,
      skipped,
      counts: {
        blocked: count('blocked'),
        completed: count('completed'),
        duplicate: count('duplicate') + count('duplicate_relation'),
        // 归档事项默认不进入考察范围，这里报告团队内的归档总数；
        // 显式 includeArchived 时它们同时出现在 skipped 里。
        archived: rows.filter((row) => row.archivedAt !== null).length,
        notClaimable: count('not_claimable'),
        stateNotClaimable: count('state_not_claimable'),
        inFlight: count('in_flight'),
        limitExceeded: count('limit_exceeded'),
      },
      scope: {
        teamId,
        teamKey,
        states: selection.states ?? null,
        priorities: selection.priorities ?? null,
        query: selection.query ?? null,
        maxItems,
      },
      stateRules: { claimKeys, terminalKeys },
      analyzedAt: this.iso(),
    };
  }

  private matches(row: IssueRow, selection: DispatchSelection): boolean {
    if (selection.states?.length && !selection.states.includes(row.state)) return false;
    // priorities 是字面量枚举，事项行的 priority 是数据库字符串，比较时统一按取值集合处理。
    if (selection.priorities?.length && !(selection.priorities as readonly string[]).includes(row.priority)) return false;
    if (selection.assigneeType && row.assigneeType !== selection.assigneeType) return false;
    if (selection.assigneeId && row.assigneeId !== selection.assigneeId) return false;
    if (selection.projectId && row.projectId !== selection.projectId) return false;
    if (row.archivedAt !== null && !selection.includeArchived) return false;
    if (selection.query) {
      const needle = selection.query.toLowerCase();
      if (!row.title.toLowerCase().includes(needle)) return false;
    }
    if (selection.labelIds?.length) {
      const labels = this.sqlite
        .prepare('SELECT label_id AS labelId FROM issue_labels WHERE issue_id = ?')
        .all(row.id) as Array<{ labelId: string }>;
      const owned = new Set(labels.map((entry) => entry.labelId));
      if (!selection.labelIds.some((labelId) => owned.has(labelId))) return false;
    }
    return true;
  }

  /** 已有调度任务或活跃运行的事项不再重复选中。 */
  private inFlightIds(): Set<string> {
    const jobs = this.sqlite
      .prepare("SELECT issue_id AS issueId FROM dispatch_jobs WHERE state IN ('queued', 'running')")
      .all() as Array<{ issueId: string }>;
    const runs = this.sqlite
      .prepare("SELECT issue_id AS issueId FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval') AND issue_id IS NOT NULL")
      .all() as Array<{ issueId: string }>;
    return new Set([...jobs, ...runs].map((row) => row.issueId));
  }

  // ---------------------------------------------------------------- 计划

  /**
   * 生成并持久化计划。同一 (teamId, 输入) 已存在时直接回放，不重复分析、不重复建单。
   */
  plan(input: DispatchPlanInput, actor: DispatchPlanActor): DispatchPlanView {
    const teamId = input.teamId;
    this.assertTeam(teamId);
    const maxItems = input.limits?.maxItems ?? DEFAULT_MAX_ITEMS;
    const operations = input.operations ?? [];
    const planKey = createHash('sha256').update(stableStringify({ ...input, teamId })).digest('hex');

    const existing = this.sqlite
      .prepare(`SELECT ${PLAN_COLUMNS} FROM dispatch_plans WHERE team_id = ? AND plan_key = ?`)
      .get(teamId, planKey) as PlanRow | undefined;
    if (existing) {
      // 带写入意图的计划必须回放原结果（幂等，不重复建单）；
      // 纯分析计划则原地刷新分析依据，避免同一个查询目标永远拿到第一份快照。
      if (existing.state === 'planned' && (JSON.parse(existing.operations) as DispatchOperation[]).length === 0) {
        const refreshed = this.analyze(teamId, input.objective.selection ?? {}, maxItems);
        this.sqlite
          .prepare('UPDATE dispatch_plans SET analysis = ?, version = version + 1 WHERE id = ?')
          .run(JSON.stringify(refreshed), existing.id);
        return this.get(existing.id);
      }
      return this.view(existing);
    }

    const analysis = this.analyze(teamId, input.objective.selection ?? {}, maxItems);
    const preview = this.runOperations({
      planId: '',
      teamId,
      planKey,
      items: operations.map((operation, index) => ({ operation, opId: `op-${index + 1}` })),
      permissions: input.permissions,
      actor,
      dryRun: true,
    });

    const id = randomUUID();
    const at = this.iso();
    this.sqlite
      .prepare(
        `INSERT INTO dispatch_plans (id, team_id, plan_key, objective, selection, request, state, analysis,
           preview, operations, results, recompute_of, created_by_type, created_by_id, created_at, applied_at, version)
         VALUES (?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, '[]', ?, ?, ?, ?, NULL, 1)`,
      )
      .run(
        id,
        teamId,
        planKey,
        JSON.stringify(input.objective),
        JSON.stringify(input.objective.selection ?? {}),
        JSON.stringify(input),
        JSON.stringify(analysis),
        JSON.stringify(preview),
        JSON.stringify(operations),
        input.recomputeOf ?? null,
        actor.type,
        actor.id,
        at,
      );
    return this.get(id);
  }

  /**
   * 试运行：用真实分析口径和预校验返回会发生什么，但不持久化计划、不写事项。
   * 与 plan() 共用 analyze()/runOperations(dryRun)，避免两条口径分叉。
   */
  preview(input: DispatchPlanInput, actor: DispatchPlanActor): {
    analysis: DispatchAnalysis;
    preview: DispatchOperationResult[];
    operations: DispatchOperation[];
  } {
    this.assertTeam(input.teamId);
    const maxItems = input.limits?.maxItems ?? DEFAULT_MAX_ITEMS;
    const operations = input.operations ?? [];
    return {
      analysis: this.analyze(input.teamId, input.objective.selection ?? {}, maxItems),
      preview: this.runOperations({
        planId: '',
        teamId: input.teamId,
        planKey: '',
        items: operations.map((operation, index) => ({ operation, opId: `op-${index + 1}` })),
        permissions: input.permissions,
        actor,
        dryRun: true,
      }),
      operations,
    };
  }

  /**
   * 应用计划。已 applied/no_op 的计划直接回放；partially_applied 只补做未成功的操作，
   * 因此重复调用同一计划不会重复建单或重复写入。
   */
  apply(planId: string, actor: DispatchPlanActor, applyPermissions?: { permanentDelete?: boolean }): DispatchPlanView {
    const row = this.sqlite.prepare(`SELECT ${PLAN_COLUMNS} FROM dispatch_plans WHERE id = ?`).get(planId) as
      | PlanRow
      | undefined;
    if (!row) throw appError('NOT_FOUND', `调度计划不存在：${planId}`);
    if (row.state === 'applied' || row.state === 'no_op') return this.view(row);

    const request = JSON.parse(row.request) as DispatchPlanInput;
    const operations = JSON.parse(row.operations) as DispatchOperation[];
    if (operations.length === 0) {
      this.sqlite
        .prepare("UPDATE dispatch_plans SET state = 'no_op', applied_at = ?, version = version + 1 WHERE id = ?")
        .run(this.iso(), planId);
      return this.get(planId);
    }

    const previous = JSON.parse(row.results) as DispatchOperationResult[];
    const done = new Set(
      previous.filter((item) => item.status === 'applied' || item.status === 'deduplicated').map((item) => item.opId),
    );
    const items = operations
      .map((operation, index) => ({ operation, opId: `op-${index + 1}` }))
      .filter((entry) => !done.has(entry.opId));

    const permissions = {
      // 计划内声明意图 + 应用时显式确认，缺一不可。
      permanentDelete: request.permissions?.permanentDelete === true && applyPermissions?.permanentDelete === true,
    };
    const results = this.runOperations({
      planId,
      teamId: row.teamId,
      planKey: row.planKey,
      items,
      permissions,
      actor,
      dryRun: false,
    });

    const merged = new Map(previous.map((item) => [item.opId, item]));
    for (const item of results) merged.set(item.opId, item);
    const all = [...merged.values()].sort((a, b) => a.opId.localeCompare(b.opId, 'en', { numeric: true }));
    const succeeded = all.filter((item) => item.status === 'applied' || item.status === 'deduplicated').length;
    const state: DispatchPlanState = succeeded === all.length ? 'applied' : succeeded === 0 ? 'failed' : 'partially_applied';

    this.sqlite
      .prepare(
        "UPDATE dispatch_plans SET state = ?, results = ?, applied_at = ?, version = version + 1 WHERE id = ?",
      )
      .run(state, JSON.stringify(all), this.iso(), planId);
    return this.get(planId);
  }

  // ---------------------------------------------------------------- 执行

  private runOperations(context: {
    planId: string;
    teamId: string;
    planKey: string;
    items: Array<{ operation: DispatchOperation; opId: string }>;
    permissions?: { permanentDelete?: boolean };
    actor: DispatchPlanActor;
    dryRun: boolean;
  }): DispatchOperationResult[] {
    return context.items.map(({ operation, opId }) => {
      try {
        return this.executeOperation(operation, opId, context);
      } catch (error) {
        if (error instanceof AppError) {
          return { opId, kind: operation.kind, status: 'failed', reason: 'service_error', detail: error.message };
        }
        const code = (error as { code?: string }).code;
        const message = error instanceof Error ? error.message : String(error);
        if (code === 'CONFLICT') {
          const details = (error as { details?: { expectedVersion?: number } }).details;
          return {
            opId,
            kind: operation.kind,
            status: 'conflict',
            reason: 'version_conflict',
            ...(typeof details?.expectedVersion === 'number' ? { currentVersion: details.expectedVersion } : {}),
            detail: message,
          };
        }
        if (code === 'NOT_FOUND') return { opId, kind: operation.kind, status: 'blocked', reason: 'missing_issue', detail: message };
        if (code === 'VALIDATION_ERROR') return { opId, kind: operation.kind, status: 'blocked', reason: 'invalid_target', detail: message };
        return { opId, kind: operation.kind, status: 'failed', reason: 'service_error', detail: message };
      }
    });
  }

  private executeOperation(
    operation: DispatchOperation,
    opId: string,
    context: {
      planId: string;
      teamId: string;
      planKey: string;
      permissions?: { permanentDelete?: boolean };
      actor: DispatchPlanActor;
      dryRun: boolean;
    },
  ): DispatchOperationResult {
    if (operation.kind === 'create') return this.executeCreate(operation, opId, context);

    const target = this.resolveIssue(operation.issueId);
    if (!target) {
      return { opId, kind: operation.kind, status: 'blocked', reason: 'missing_issue', issueId: operation.issueId };
    }
    // 团队范围校验：跨团队事项一律拒绝，不做隐式迁移。
    if (target.teamId !== context.teamId) {
      return {
        opId,
        kind: operation.kind,
        status: 'blocked',
        reason: 'cross_team',
        issueId: target.id,
        identifier: target.identifier,
        detail: `事项属于其它团队（${target.teamId}）`,
      };
    }
    const base = { opId, kind: operation.kind, issueId: target.id, identifier: target.identifier };
    const expected = operation.expectedVersion;
    if (expected !== undefined && expected !== target.version) {
      return {
        ...base,
        status: 'conflict',
        reason: 'version_conflict',
        currentVersion: target.version,
        detail: `计划基于版本 ${expected}，当前为 ${target.version}`,
      };
    }
    const version = expected ?? target.version;

    if (operation.kind === 'delete') {
      if (operation.permanent !== true) {
        return { ...base, status: 'blocked', reason: 'permanent_delete_flag_required', detail: '移除事项默认走归档；永久删除需要 permanent=true' };
      }
      if (context.permissions?.permanentDelete !== true) {
        return {
          ...base,
          status: 'blocked',
          reason: 'permanent_delete_requires_permission',
          detail: '计划与应用都需要显式 permanentDelete 权限',
        };
      }
      if (context.dryRun) return { ...base, status: 'applied', detail: '预校验通过（未执行）' };
      new IssueService(this.handle).remove(target.id, context.actor);
      return { ...base, status: 'applied', detail: '已永久删除' };
    }

    if (operation.kind === 'archive' || operation.kind === 'restore') {
      const wantArchived = operation.kind === 'archive';
      if (wantArchived && target.archivedAt !== null) {
        return { ...base, status: 'applied', detail: '已归档（无变化）' };
      }
      if (!wantArchived && target.archivedAt === null) {
        return { ...base, status: 'applied', detail: '未归档（无变化）' };
      }
      if (context.dryRun) return { ...base, status: 'applied', detail: '预校验通过（未执行）' };
      const updated = new IssueService(this.handle).update(
        target.id,
        UpdateIssueSchema.parse({ version, archived: wantArchived }),
        context.actor,
      );
      this.recordApplied(context, target.id, opId, operation.kind, updated.version);
      return { ...base, status: 'applied', detail: wantArchived ? '已归档（可恢复）' : '已恢复' };
    }

    if (target.archivedAt !== null) {
      return { ...base, status: 'blocked', reason: 'invalid_target', detail: '事项已归档，请先恢复再修改' };
    }
    if (context.dryRun) return { ...base, status: 'applied', detail: '预校验通过（未执行）' };
    const updated = new IssueService(this.handle).update(
      target.id,
      UpdateIssueSchema.parse({ ...operation.patch, version }),
      context.actor,
    );
    this.recordApplied(context, target.id, opId, operation.kind, updated.version);
    return { ...base, status: 'applied' };
  }

  private executeCreate(
    operation: Extract<DispatchOperation, { kind: 'create' }>,
    opId: string,
    context: {
      planId: string;
      teamId: string;
      planKey: string;
      actor: DispatchPlanActor;
      dryRun: boolean;
    },
  ): DispatchOperationResult {
    const dedupeKey = operation.dedupeKey ?? defaultDedupeKey(operation.draft.title);
    const base = { opId, kind: 'create' as const, dedupeKey };

    if (operation.draft.projectId) {
      const project = this.sqlite
        .prepare('SELECT id FROM projects WHERE id = ?')
        .get(operation.draft.projectId) as { id: string } | undefined;
      if (!project) {
        return { ...base, status: 'blocked', reason: 'invalid_target', detail: `项目不存在：${operation.draft.projectId}` };
      }
    }

    const ledger = this.sqlite
      .prepare(
        `SELECT l.issue_id AS issueId, i.identifier AS identifier, i.archived_at AS archivedAt
           FROM dispatch_create_ledger l JOIN issues i ON i.id = l.issue_id
          WHERE l.team_id = ? AND l.dedupe_key = ?`,
      )
      .get(context.teamId, dedupeKey) as { issueId: string; identifier: string; archivedAt: string | null } | undefined;
    if (ledger && ledger.archivedAt === null) {
      return {
        ...base,
        status: 'deduplicated',
        issueId: ledger.issueId,
        identifier: ledger.identifier,
        detail: `命中建单台账，复用 ${ledger.identifier}`,
      };
    }
    if (context.dryRun) return { ...base, status: 'applied', detail: '预校验通过（未执行）' };

    const created = new IssueService(this.handle).create(
      CreateIssueSchema.parse({
        teamId: context.teamId,
        ...operation.draft,
        // CreateIssueSchema 里 description 只接受字符串或省略，null 在这里归一为省略。
        ...(operation.draft.description === null ? { description: undefined } : {}),
      }),
      context.actor,
    );
    this.sqlite
      .prepare(
        `INSERT INTO dispatch_create_ledger (team_id, dedupe_key, issue_id, plan_id, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(team_id, dedupe_key) DO UPDATE SET issue_id = excluded.issue_id,
           plan_id = excluded.plan_id, created_at = excluded.created_at`,
      )
      .run(context.teamId, dedupeKey, created.id, context.planId, this.iso());
    return { ...base, status: 'applied', issueId: created.id, identifier: created.identifier };
  }

  /** 事项外部 ID（uuid 或 identifier）→ 事项行；团队归属由调用方校验。 */
  private resolveIssue(ref: string): {
    id: string;
    identifier: string;
    version: number;
    archivedAt: string | null;
    teamId: string;
  } | undefined {
    return this.sqlite
      .prepare(
        `SELECT id, identifier, version, archived_at AS archivedAt, team_id AS teamId
           FROM issues WHERE id = ? OR identifier = ?`,
      )
      .get(ref, ref) as
      | { id: string; identifier: string; version: number; archivedAt: string | null; teamId: string }
      | undefined;
  }

  /** 应用结果写进事项活动流，便于在事项详情里追溯「哪份计划改了什么」。 */
  private recordApplied(
    context: { planId: string; planKey: string; actor: DispatchPlanActor },
    issueId: string,
    opId: string,
    kind: DispatchOperation['kind'],
    resultingVersion: number,
  ): void {
    this.sqlite
      .prepare(
        `INSERT INTO activities (id, kind, actor_type, actor_id, issue_id, changes, metadata, created_at)
         VALUES (?, 'issue.dispatch_applied', ?, ?, ?, '[]', ?, ?)`,
      )
      .run(
        randomUUID(),
        context.actor.type,
        context.actor.id,
        issueId,
        JSON.stringify({ planId: context.planId, planKey: context.planKey, opId, operation: kind, resultingVersion }),
        this.iso(),
      );
  }
}

/** 供 MCP/REST 层复用的原因文案，避免各处各写一套。 */
export const DISPATCH_OPERATION_REASON_TEXT: Record<DispatchOperationReason, string> = {
  permanent_delete_requires_permission: '未授予永久删除权限',
  permanent_delete_flag_required: '永久删除需要显式 permanent=true',
  cross_team: '目标事项不属于该团队',
  version_conflict: '版本冲突，需要重算计划',
  missing_issue: '事项不存在',
  invalid_target: '目标不合法',
  service_error: '写入失败',
};
