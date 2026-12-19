import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { DbHandle } from '../../db/client.ts';
import { activities, issues, teams, workflowStates } from '../../db/schema.ts';
import { resolveSettingsSource, type SettingsSource } from '../teams/hierarchy-resolver.ts';
import { recordProgressEventsForRows } from '../projects/progress-history.ts';
import {
  WorkflowStateServiceError,
  type CreateWorkflowStateInput,
  type ListWorkflowStatesQuery,
  type UpdateWorkflowStateInput,
  type WorkflowStateCategory,
  type WorkflowStateKey,
  type WorkflowStateTransition,
  type WorkflowStateView,
} from './schemas.ts';

/** 每个新团队的默认六态；团队差异由后续配置（名称/类别/顺序/启停）产生。 */
const DEFAULT_STATES: ReadonlyArray<{
  key: WorkflowStateKey;
  name: string;
  category: WorkflowStateCategory;
  position: number;
  color: string;
}> = [
  { key: 'backlog', name: 'Backlog', category: 'backlog', position: 0, color: '#8A8F98' },
  { key: 'todo', name: 'Todo', category: 'unstarted', position: 1, color: '#6B6B72' },
  { key: 'in_progress', name: 'In Progress', category: 'started', position: 2, color: '#F2C94C' },
  { key: 'in_review', name: 'In Review', category: 'started', position: 3, color: '#5E6AD2' },
  { key: 'done', name: 'Done', category: 'completed', position: 4, color: '#27AE60' },
  { key: 'canceled', name: 'Canceled', category: 'canceled', position: 5, color: '#EB5757' },
];

function view(row: typeof workflowStates.$inferSelect): WorkflowStateView {
  return {
    id: row.id,
    teamId: row.teamId,
    key: row.key as WorkflowStateKey,
    name: row.name,
    category: row.category as WorkflowStateCategory,
    position: row.position,
    color: row.color,
    isActive: Boolean(row.isActive),
    isDefault: Boolean(row.isDefault),
    replacesKey: (row.replacesKey as WorkflowStateKey | null) ?? null,
    version: row.version,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
  };
}

/**
 * TAN-11004：团队状态配置读写 + 停用迁移。
 * 所有写路径都在一个事务内收口，停用会改写 issue.state 并留下可追溯活动。
 */
export class WorkflowStateService {
  private readonly handle: DbHandle;

  constructor(handle: DbHandle) {
    this.handle = handle;
  }

  /** 新团队（包括旧库新增团队）首次访问时补齐默认六态，幂等。 */
  ensureForTeam(teamId: string): void {
    if (!this.handle.db.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).get()) {
      throw new WorkflowStateServiceError('VALIDATION_ERROR', `团队不存在：${teamId}`);
    }
    const existing = this.handle.db
      .select({ id: workflowStates.id })
      .from(workflowStates)
      .where(eq(workflowStates.teamId, teamId))
      .limit(1)
      .get();
    if (existing) return;
    this.handle.db
      .insert(workflowStates)
      .values(
        DEFAULT_STATES.map((state) => ({
          id: `ws-${teamId}-${state.key}`,
          teamId,
          ...state,
          isActive: true,
          isDefault: state.key === 'backlog',
          replacesKey: null,
        })),
      )
      .onConflictDoNothing()
      .run();
  }

  list(query: ListWorkflowStatesQuery | string): WorkflowStateView[] {
    const requestTeamId = typeof query === 'string' ? query : query.teamId;
    // TAN-11005：该团队若从父团队继承状态，读的是父团队的配置（不复制行）。
    const teamId = this.statesOwner(requestTeamId);
    this.ensureForTeam(teamId);
    return this.handle.db
      .select()
      .from(workflowStates)
      .where(eq(workflowStates.teamId, teamId))
      .all()
      .sort((a, b) => a.position - b.position || a.key.localeCompare(b.key))
      .map(view);
  }

  /**
   * TAN-11005：状态配置的实际归属团队。
   * 继承时返回祖先团队 id；否则返回自己。
   */
  statesOwner(teamId: string): string {
    return resolveSettingsSource(this.handle.sqlite, teamId, 'states')?.sourceTeamId ?? teamId;
  }

  /** TAN-11005：当前团队的状态是否继承自父团队（用于读取展示与写入拒绝）。 */
  statesSource(teamId: string): SettingsSource | null {
    return resolveSettingsSource(this.handle.sqlite, teamId, 'states');
  }

  /** 继承来的状态是父团队的配置，禁止在子团队里改；要改需先关闭继承。 */
  private assertOwnStates(teamId: string): void {
    const source = this.statesSource(teamId);
    if (source?.inherited) {
      throw new WorkflowStateServiceError(
        'CONFLICT',
        `工作流状态继承自父团队「${source.from?.name ?? source.sourceTeamId}」，请先在团队设置中关闭继承再修改`,
        { inheritedFrom: source.from?.id ?? source.sourceTeamId, domain: 'states' },
      );
    }
  }

  get(id: string): WorkflowStateView {
    const row = this.handle.db
      .select()
      .from(workflowStates)
      .where(eq(workflowStates.id, id))
      .get();
    if (!row) throw new WorkflowStateServiceError('NOT_FOUND', `工作流状态不存在：${id}`);
    return view(row);
  }

  /**
   * 事项写路径使用：未指定时取团队默认状态；指定时必须是该团队在用状态。
   * 停用状态的旧值在建单/改单时会被拒绝，避免产生无法在界面呈现的数据。
   */
  resolve(teamId: string, requested?: string | null): WorkflowStateKey {
    const states = this.list(teamId);
    if (requested != null) {
      const match = states.find((state) => state.key === requested);
      if (!match || !match.isActive) {
        throw new WorkflowStateServiceError(
          'VALIDATION_ERROR',
          `团队 ${teamId} 未启用状态：${requested}`,
          { available: states.filter((state) => state.isActive).map((state) => state.key) },
        );
      }
      return match.key;
    }
    const fallback = states.find((state) => state.isDefault && state.isActive) ?? states.find((state) => state.isActive);
    if (!fallback) {
      throw new WorkflowStateServiceError('VALIDATION_ERROR', `团队 ${teamId} 没有可用的工作流状态`);
    }
    return fallback.key;
  }

  /** 按类别返回在用状态 key；供进度/分组按类别判断，不依赖固定 key。 */
  categories(teamId: string): Record<WorkflowStateCategory, WorkflowStateKey[]> {
    const result: Record<WorkflowStateCategory, WorkflowStateKey[]> = {
      backlog: [],
      unstarted: [],
      started: [],
      completed: [],
      canceled: [],
    };
    for (const state of this.list(teamId)) {
      if (state.isActive) result[state.category].push(state.key);
    }
    return result;
  }

  create(input: CreateWorkflowStateInput): WorkflowStateView {
    this.assertOwnStates(input.teamId);
    this.ensureForTeam(input.teamId);
    return this.handle.db.transaction((tx) => {
      const exists = tx
        .select({ id: workflowStates.id })
        .from(workflowStates)
        .where(and(eq(workflowStates.teamId, input.teamId), eq(workflowStates.key, input.key)))
        .get();
      if (exists) throw new WorkflowStateServiceError('CONFLICT', `状态 key 已存在：${input.key}`);
      if (input.replacesKey && input.replacesKey === input.key) {
        throw new WorkflowStateServiceError('VALIDATION_ERROR', '替换状态不能与自身相同');
      }
      const id = `ws-${input.teamId}-${input.key}-${randomUUID().slice(0, 8)}`;
      const isDefault = input.isDefault ?? false;
      if (isDefault) this.clearDefault(tx, input.teamId);
      tx.insert(workflowStates)
        .values({
          id,
          teamId: input.teamId,
          key: input.key,
          name: input.name,
          category: input.category,
          position: input.position,
          color: input.color ?? '#6B6B72',
          isActive: input.isActive ?? true,
          isDefault,
          replacesKey: input.replacesKey ?? null,
        })
        .run();
      return this.get(id);
    });
  }

  update(
    id: string,
    input: UpdateWorkflowStateInput,
    actor: { type: 'user' | 'agent'; id: string } = { type: 'user', id: 'local-user' },
  ): WorkflowStateView {
    const current = this.get(id);
    this.assertOwnStates(current.teamId);
    return this.handle.db.transaction((tx) => {
      const next: WorkflowStateView = { ...current };

      if (input.name !== undefined) next.name = input.name;
      if (input.category !== undefined) next.category = input.category;
      if (input.color !== undefined) next.color = input.color;
      if (input.position !== undefined && input.position !== current.position) {
        this.reorder(tx, current, input.position);
        next.position = input.position;
      }

      // 默认值：团队内唯一；取消默认后若团队无默认，则兜底第一个在用状态。
      if (input.isDefault === true) {
        this.clearDefault(tx, current.teamId, id);
        next.isDefault = true;
      } else if (input.isDefault === false) {
        next.isDefault = false;
      }
      if (input.isActive === false && current.isActive) {
        const target = input.replacesKey ?? next.replacesKey ?? this.defaultKey(tx, current.teamId, current.key);
        if (!target || target === current.key) {
          throw new WorkflowStateServiceError(
            'VALIDATION_ERROR',
            '停用状态必须指定同团队的另一个在用状态作为替换',
          );
        }
        const targetState = tx
          .select()
          .from(workflowStates)
          .where(and(eq(workflowStates.teamId, current.teamId), eq(workflowStates.key, target)))
          .get();
        if (!targetState || !targetState.isActive) {
          throw new WorkflowStateServiceError('VALIDATION_ERROR', `替换状态不可用：${target}`);
        }
        const transitions = this.migrateIssues(tx, current, target, targetState.name, actor);
        next.replacesKey = target;
        next.isActive = false;
        if (next.isDefault) {
          // 先清掉包括自身在内的所有默认值，避免部分唯一索引在中间态冲突。
          this.clearDefault(tx, current.teamId);
          next.isDefault = false;
          tx.update(workflowStates)
            .set({ isDefault: true, updatedAt: new Date().toISOString() })
            .where(eq(workflowStates.id, targetState.id))
            .run();
        }
        // 迁移摘要随状态配置返回，便于界面提示“已迁移 N 条事项”。
        next.transitions = transitions;
      } else if (input.isActive === true) {
        next.isActive = true;
      }
      if (input.replacesKey !== undefined) next.replacesKey = input.replacesKey;

      if (next.isActive && !next.isDefault && current.isDefault && input.isDefault !== false) {
        // 保持原默认值，除非显式取消。
        next.isDefault = true;
      }

      tx.update(workflowStates)
        .set({
          name: next.name,
          category: next.category,
          color: next.color,
          isActive: next.isActive,
          isDefault: next.isDefault,
          replacesKey: next.replacesKey,
          updatedAt: new Date().toISOString(),
          version: current.version + 1,
        })
        .where(and(eq(workflowStates.id, id), eq(workflowStates.version, current.version)))
        .run();
      // TAN-11092：自定义状态类别改变会改变完成/进行中计数，需补记真实快照。
      if (next.category !== current.category) {
        const rows = this.handle.sqlite
          .prepare(
            `SELECT id, team_id AS teamId, project_id AS projectId,
                    milestone_id AS milestoneId, state, archived_at AS archivedAt
               FROM issues WHERE team_id = ? AND state = ?`,
          )
          .all(current.teamId, current.key) as Array<{
          id: string; teamId: string; projectId: string | null;
          milestoneId: string | null; state: string; archivedAt: string | null;
        }>;
        recordProgressEventsForRows(
          this.handle.sqlite, rows, 'workflow_state_category_changed', actor,
        );
      }
      const result = this.get(id);
      if (next.transitions) result.transitions = next.transitions;
      return result;
    });
  }

  /** 删除仅允许未被任何事项使用的状态；在用状态请走停用替换以保留审计链。 */
  remove(id: string): void {
    const state = this.get(id);
    this.assertOwnStates(state.teamId);
    this.handle.db.transaction((tx) => {
      const used = tx
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.teamId, state.teamId), eq(issues.state, state.key)))
        .limit(1)
        .get();
      if (used) {
        throw new WorkflowStateServiceError(
          'CONFLICT',
          '仍有事项使用该状态，请先停用并迁移',
          { stateKey: state.key },
        );
      }
      tx.delete(workflowStates).where(eq(workflowStates.id, id)).run();
    });
  }

  private clearDefault(
    tx: Parameters<Parameters<DbHandle['db']['transaction']>[0]>[0],
    teamId: string,
    exceptId?: string,
  ): void {
    const rows = tx
      .select({ id: workflowStates.id })
      .from(workflowStates)
      .where(and(eq(workflowStates.teamId, teamId), eq(workflowStates.isDefault, true)))
      .all();
    for (const row of rows) {
      if (row.id === exceptId) continue;
      tx.update(workflowStates)
        .set({ isDefault: false, updatedAt: new Date().toISOString() })
        .where(eq(workflowStates.id, row.id))
        .run();
    }
  }

  private defaultKey(
    tx: Parameters<Parameters<DbHandle['db']['transaction']>[0]>[0],
    teamId: string,
    exceptKey: string,
  ): WorkflowStateKey | null {
    const rows = tx
      .select()
      .from(workflowStates)
      .where(and(eq(workflowStates.teamId, teamId), eq(workflowStates.isActive, true)))
      .all()
      .sort((a, b) => a.position - b.position);
    const row = rows.find((item) => item.isDefault && item.key !== exceptKey) ?? rows.find((item) => item.key !== exceptKey);
    return (row?.key as WorkflowStateKey | undefined) ?? null;
  }

  /** 位置重排：借用负数临时位置规避 (team_id, position) 唯一约束。 */
  private reorder(
    tx: Parameters<Parameters<DbHandle['db']['transaction']>[0]>[0],
    current: WorkflowStateView,
    targetPosition: number,
  ): void {
    const rows = tx
      .select()
      .from(workflowStates)
      .where(eq(workflowStates.teamId, current.teamId))
      .all()
      .sort((a, b) => a.position - b.position);
    const ordered = [...rows.map((row) => row.id)];
    const from = ordered.indexOf(current.id);
    if (from < 0) return;
    ordered.splice(from, 1);
    ordered.splice(Math.max(0, Math.min(targetPosition, ordered.length)), 0, current.id);
    for (const row of rows) {
      tx.update(workflowStates)
        .set({ position: -1 - row.position })
        .where(eq(workflowStates.id, row.id))
        .run();
    }
    ordered.forEach((id, index) => {
      tx.update(workflowStates).set({ position: index }).where(eq(workflowStates.id, id)).run();
    });
  }

  /** 停用迁移：批量改写事项状态 + 逐条活动记录，保证可追溯。 */
  private migrateIssues(
    tx: Parameters<Parameters<DbHandle['db']['transaction']>[0]>[0],
    from: WorkflowStateView,
    toKey: WorkflowStateKey,
    toName: string,
    actor: { type: 'user' | 'agent'; id: string },
  ): WorkflowStateTransition[] {
    const affected = tx
      .select()
      .from(issues)
      .where(and(eq(issues.teamId, from.teamId), eq(issues.state, from.key)))
      .all();
    for (const issue of affected) {
      tx.update(issues)
        .set({ state: toKey, version: issue.version + 1, updatedAt: new Date().toISOString() })
        .where(eq(issues.id, issue.id))
        .run();
      this.recordTransition(tx, actor, issue.id, from.key, toKey, from.id, toName);
      recordProgressEventsForRows(this.handle.sqlite, [{
        id: issue.id,
        teamId: issue.teamId,
        projectId: issue.projectId,
        milestoneId: issue.milestoneId,
        state: toKey,
        archivedAt: issue.archivedAt,
      }], 'workflow_state_deactivated', actor);
    }
    return affected.map((issue) => ({
      issueId: issue.id,
      identifier: issue.identifier,
      from: from.key as WorkflowStateKey,
      to: toKey,
    }));
  }

  private recordTransition(
    tx: Parameters<Parameters<DbHandle['db']['transaction']>[0]>[0],
    actor: { type: 'user' | 'agent'; id: string },
    issueId: string,
    from: WorkflowStateKey,
    to: WorkflowStateKey,
    workflowStateId: string,
    toName: string,
  ): void {
    tx.insert(activities)
      .values({
        id: randomUUID(),
        kind: 'issue.state_changed',
        actorType: actor.type,
        actorId: actor.id,
        issueId,
        changes: JSON.stringify([{ field: 'state', from, to }]),
        metadata: JSON.stringify({
          reason: 'workflow_state_deactivated',
          workflowStateId,
          from,
          to,
          toName,
        }),
      })
      .run();
  }
}
