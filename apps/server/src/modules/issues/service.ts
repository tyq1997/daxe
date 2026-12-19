import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import type { DbHandle } from '../../db/client.ts';
import { activities, comments, issueLabels, issueRelations, issues, projects } from '../../db/schema.ts';
import { allocateIssueIdentifier } from './identifier.ts';
import { IssueQueryService } from './queries.ts';
import { assertAssignee } from './assignee.ts';
import { AgentStatusService } from '../agents/status.ts';
import { assertIssueAssociations } from './associations.ts';
import { assertIssueParent, assertIssueRelation, inverseRelationType } from './relationships.ts';
import { WorkflowStateService } from '../workflow-states/service.ts';
import { WorkflowStateServiceError } from '../workflow-states/schemas.ts';
import { resolveExclusiveLabels } from '../labels/service.ts';
import { recordProgressEvent } from '../projects/progress-history.ts';
import { recordChange, listChanges, type EntityChangeView } from '../changes/ledger.ts';
import { recordTombstone } from '../sync/tombstones.ts';
import { createNotification } from '../notifications/store.ts';
import {
  IssueServiceError,
  type Actor,
  type CreateIssueInput,
  type CommentView,
  type IssueRowView,
  type IssueView,
  type RelationType,
  type RelationView,
  type ReorderIssuesInput,
  type TriageInput,
  type UpdateIssueInput,
} from './schemas.ts';

/**
 * Issue 写路径：团队编号、乐观锁、活动审计都在这里收口，路由层不写 SQL。
 * 编号规则 `<TEAM_KEY>-<n>`（团队 key=DCL 时即 DCL-1）。
 */
export class IssueService {
  private readonly handle: DbHandle;
  private readonly queries: IssueQueryService;
  private readonly workflowStates: WorkflowStateService;

  private readonly desktopStatus: AgentStatusService | undefined;

  constructor(handle: DbHandle, checkLocalCli = process.env.ELECTRON_RUN_AS_NODE === '1') {
    this.handle = handle;
    this.queries = new IssueQueryService(handle);
    this.workflowStates = new WorkflowStateService(handle);
    this.desktopStatus = checkLocalCli ? new AgentStatusService(handle, { checkLocalCli }) : undefined;
  }

  /** 事务内 UPSERT 计数器并取回旧值；并发创建由 SQLite 行锁 + RETURNING 保证唯一。 */
  private nextIdentifier(teamId: string): string {
    try {
      return allocateIssueIdentifier(this.handle.sqlite, teamId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new IssueServiceError(
        message.startsWith('team 不存在') ? 'VALIDATION_ERROR' : 'CONFLICT',
        message,
      );
    }
  }

  private record(
    actor: Actor,
    kind: string,
    issueId: string,
    changes: Array<{ field: string; from: unknown; to: unknown }>,
    metadata: Record<string, unknown> = {},
  ): void {
    this.handle.db
      .insert(activities)
      .values({
        id: randomUUID(),
        kind,
        actorType: actor.type,
        actorId: actor.id,
        issueId,
        changes: JSON.stringify(changes),
        metadata: JSON.stringify(metadata),
      })
      .run();
  }

  /** SQLite CHECK/FK 等约束错误统一成 400，避免把契约问题暴露成 500。 */
  private guard<T>(run: () => T): T {
    try {
      return run();
    } catch (error) {
      if (error instanceof IssueServiceError) throw error;
      if (error instanceof WorkflowStateServiceError) {
        throw new IssueServiceError(error.code, error.message, error.details);
      }
      const code = (error as { code?: string }).code ?? '';
      if (code.startsWith('SQLITE_CONSTRAINT')) {
        throw new IssueServiceError(
          'VALIDATION_ERROR',
          `数据不满足约束：${(error as Error).message}`,
        );
      }
      throw error;
    }
  }

  /**
   * TAN-11021：团队分诊开关。创建入队（带 triageSource）与手动 enqueue 共用此规则，
   * 避免关团队也能建出 pending 事项、随后任何分诊动作都被拒的不一致状态。
   * 使用与写事务同一连接的 handle.sqlite，事务内的可见性与 tx 一致。
   */
  private assertTriageEnabled(teamId: string): void {
    const row = this.handle.sqlite
      .prepare('SELECT triage_enabled AS triageEnabled FROM teams WHERE id = ?')
      .get(teamId) as { triageEnabled: number } | undefined;
    if (!row?.triageEnabled) {
      throw new IssueServiceError('VALIDATION_ERROR', '团队未启用分诊功能', { teamId });
    }
  }

  create(input: CreateIssueInput, actor: Actor = { type: 'user', id: 'local-user' }): IssueView {
    // 多态 assignee：指派给智能体前校验存在/启用/在线（路由会映射成 400/404）。
    assertAssignee(this.handle, input, this.desktopStatus);
    return this.guard(() =>
      this.handle.db.transaction((tx) => {
        // 项目/里程碑/标签统一按事项最终归属校验，且与写入同一事务。
        assertIssueAssociations(this.handle, input);
        assertIssueParent(this.handle, { teamId: input.teamId, parentId: input.parentId });
        // TAN-11021：带来源即入队，必须在同一事务内校验团队开关，与手动 enqueue 规则一致。
        if (input.triageSource) this.assertTriageEnabled(input.teamId);
        // TAN-11011：互斥组内只保留一个标签；其他组不受影响。
        const labelIds = resolveExclusiveLabels(this.handle, input.labelIds ?? []);
        const identifier = this.nextIdentifier(input.teamId);
        const id = randomUUID();
        // M1-11：显式 assignee > 项目默认 agent（auto_assign_new_issues）> 未指派。
        let assigneeType = input.assigneeType ?? null;
        let assigneeId = input.assigneeId ?? null;
        let inherited = false;
        if (!assigneeType && !assigneeId && input.projectId) {
          const project = tx
            .select({
              defaultAgentId: projects.defaultAgentId,
              autoAssign: projects.autoAssignNewIssues,
            })
            .from(projects)
            .where(eq(projects.id, input.projectId))
            .get() as { defaultAgentId: string | null; autoAssign: boolean } | undefined;
          if (project?.autoAssign && project.defaultAgentId) {
            assigneeType = 'agent';
            assigneeId = project.defaultAgentId;
            inherited = true;
          }
        }
        tx.insert(issues)
          .values({
            id,
            identifier,
            title: input.title,
            description: input.description ?? null,
            state: this.workflowStates.resolve(input.teamId, input.state),
            priority: input.priority ?? 'none',
            assigneeType,
            assigneeId,
            creatorType: actor.type,
            creatorId: actor.id,
            teamId: input.teamId,
            projectId: input.projectId ?? null,
            milestoneId: input.milestoneId ?? null,
            parentId: input.parentId ?? null,
            estimate: input.estimate ?? null,
            sortOrder: input.sortOrder ?? 0,
            dueAt: input.dueAt ?? null,
            // TAN-11021：仅当团队开启分诊且指定来源时，创建即进入待分诊队列。
            triageState: input.triageSource ? 'pending' : null,
            triageSource: input.triageSource ?? null,
          })
          .run();

        for (const labelId of labelIds) {
          tx.insert(issueLabels).values({ issueId: id, labelId }).run();
        }
        this.record(actor, 'issue.created', id, []);
        if (input.triageSource) {
          this.record(actor, 'issue.triage_enqueue', id, [
            { field: 'triageState', from: null, to: 'pending' },
          ], { source: input.triageSource, action: 'enqueue', via: 'create' });
        }
        if (input.parentId) {
          this.record(actor, 'issue.parent_attached', id, [
            { field: 'parentId', from: null, to: input.parentId },
          ]);
        }
        if (inherited) {
          this.record(actor, 'issue.assignee_changed', id, [
            { field: 'assigneeId', from: null, to: assigneeId },
          ]);
        }
        const row = tx.select().from(issues).where(eq(issues.id, id)).get() as IssueRowView;
        // TAN-11092：创建即写入首个真实状态点，供历史曲线回放；不推测创建前的值。
        recordProgressEvent(this.handle.sqlite, {
          id: row.id,
          teamId: row.teamId,
          projectId: row.projectId,
          milestoneId: row.milestoneId,
          state: row.state,
          archivedAt: row.archivedAt,
        }, 'issue.created', actor);
        recordChange(this.handle.sqlite, {
          entityType: 'issue',
          entityId: row.id,
          action: 'created',
          version: row.version,
          teamId: row.teamId,
          projectId: row.projectId,
          actorType: actor.type,
          actorId: actor.id,
          changes: [
            { field: 'identifier', from: null, to: row.identifier },
            { field: 'title', from: null, to: row.title },
          ],
          metadata: { milestoneId: row.milestoneId },
        });
        if (row.assigneeType === 'user' && row.assigneeId && row.assigneeId !== actor.id) {
          createNotification(this.handle, {
            userId: row.assigneeId,
            teamId: row.teamId,
            projectId: row.projectId,
            issueId: row.id,
            kind: 'issue_assigned',
            sourceKey: `issue:${row.id}:assigned`,
            targetType: 'issue',
            targetId: row.id,
            actorType: actor.type,
            actorId: actor.id,
            payload: { fields: ['assigneeId'] },
          });
        }
        return this.queries.view(row, labelIds);
      }),
    );
  }

  get(id: string): IssueView {
    const row = this.queries.findRow(id);
    if (!row) throw new IssueServiceError('NOT_FOUND', `issue 不存在：${id}`);
    return this.queries.view(row, this.queries.labelsOf(id));
  }

  update(
    id: string,
    input: UpdateIssueInput,
    actor: Actor = { type: 'user', id: 'local-user' },
    options: { silentPatrol?: boolean; allowOfflineAssignee?: boolean } = {},
  ): IssueView {
    // 指派校验使用事项所属团队。
    return this.guard(() =>
      this.handle.db.transaction((tx) => {
        const current = tx.select().from(issues).where(eq(issues.id, id)).get() as
          IssueRowView | undefined;
        if (!current) throw new IssueServiceError('NOT_FOUND', `issue 不存在：${id}`);
        assertAssignee(this.handle, { ...input, teamId: current.teamId }, this.desktopStatus,
          { allowOffline: options.allowOfflineAssignee === true });
        // 按事项「最终归属」校验：换项目但没显式换里程碑时，旧里程碑仍须属于新项目。
        // 与写入同事务，避免出现换项目后遗留跨项目里程碑的脏关联。
        assertIssueAssociations(this.handle, {
          teamId: current.teamId,
          projectId: input.projectId !== undefined ? input.projectId : current.projectId,
          milestoneId: input.milestoneId !== undefined ? input.milestoneId : current.milestoneId,
          labelIds: input.labelIds,
        });
        if (input.parentId !== undefined) {
          assertIssueParent(this.handle, {
            id,
            teamId: current.teamId,
            parentId: input.parentId,
          });
        }
        if (current.version !== input.version) {
          throw new IssueServiceError('CONFLICT', '版本冲突，请基于最新版本重试', {
            expectedVersion: current.version,
            latestVersion: current.version,
            providedVersion: input.version,
            latest: this.queries.view(current, this.queries.labelsOf(id)),
          });
        }

        const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
        const patch: Record<string, unknown> = {};

        const track = (field: keyof IssueRowView, next: unknown): void => {
          if (next === undefined) return;
          const previous = current[field];
          if (JSON.stringify(previous) === JSON.stringify(next)) return;
          changes.push({ field, from: previous, to: next });
          patch[field] = next;
        };

        track('title', input.title);
        track('description', input.description);
        if (input.state !== undefined) {
          track('state', this.workflowStates.resolve(current.teamId, input.state));
        }
        track('priority', input.priority);
        track('sortOrder', input.sortOrder);
        track('estimate', input.estimate);
        track('sortOrder', input.sortOrder);
        track('dueAt', input.dueAt);
        track('sortOrder', input.sortOrder);
        track('projectId', input.projectId);
        track('milestoneId', input.milestoneId);
        track('parentId', input.parentId);
        if (input.assigneeType !== undefined || input.assigneeId !== undefined) {
          const nextType =
            input.assigneeType === undefined ? current.assigneeType : input.assigneeType;
          const nextId = input.assigneeId === undefined ? current.assigneeId : input.assigneeId;
          if (nextType !== current.assigneeType) {
            changes.push({ field: 'assigneeType', from: current.assigneeType, to: nextType });
            patch['assigneeType'] = nextType;
          }
          if (nextId !== current.assigneeId) {
            changes.push({ field: 'assigneeId', from: current.assigneeId, to: nextId });
            patch['assigneeId'] = nextId;
          }
        }
        if (input.archived !== undefined) {
          const next = input.archived ? new Date().toISOString() : null;
          if ((current.archivedAt === null) !== (next === null)) {
            changes.push({ field: 'archivedAt', from: current.archivedAt, to: next });
            patch['archivedAt'] = next;
          }
        }

        // TAN-11088：标签也是事项属性，单独修改同样要推进 version，
        // 否则两个并发标签写入都拿旧 version，后到者会静默覆盖他人结果。
        let nextLabelIds: string[] | undefined;
        let labelIdsChanged = false;
        if (input.labelIds !== undefined) {
          nextLabelIds = resolveExclusiveLabels(this.handle, input.labelIds);
          const currentLabelIds = this.queries.labelsOf(id);
          labelIdsChanged =
            currentLabelIds.length !== nextLabelIds.length ||
            currentLabelIds.some((labelId) => !nextLabelIds!.includes(labelId));
          if (labelIdsChanged) {
            changes.push({ field: 'labelIds', from: currentLabelIds, to: nextLabelIds });
          }
        }

        if (changes.length > 0) {
          const result = tx
            .update(issues)
            .set({ ...patch, version: current.version + 1, updatedAt: new Date().toISOString() })
            .where(and(eq(issues.id, id), eq(issues.version, input.version)))
            .run();
          if (result.changes === 0) {
            throw new IssueServiceError('CONFLICT', '版本冲突，请基于最新版本重试', {
              latestVersion: (tx.select().from(issues).where(eq(issues.id, id)).get() as IssueRowView).version,
              expectedVersion: current.version,
            });
          }
        }

        if (labelIdsChanged && nextLabelIds) {
          tx.delete(issueLabels).where(eq(issueLabels.issueId, id)).run();
          for (const labelId of nextLabelIds)
            tx.insert(issueLabels).values({ issueId: id, labelId }).run();
        }

        if (changes.length > 0) {
          const stateChange = changes.find((change) => change.field === 'state');
          const priorityChange = changes.find((change) => change.field === 'priority');
          const assigneeChanges = changes.filter((change) => change.field.startsWith('assignee'));
          if (stateChange) this.record(actor, 'issue.state_changed', id, [stateChange]);
          if (priorityChange) this.record(actor, 'issue.priority_changed', id, [priorityChange]);
          if (assigneeChanges.length > 0)
            this.record(actor, 'issue.assignee_changed', id, assigneeChanges);
          const others = changes.filter(
            (change) =>
              change.field !== 'state' &&
              change.field !== 'priority' &&
              !change.field.startsWith('assignee'),
          );
          if (others.length > 0) this.record(actor, 'issue.updated', id, others);
        }

        const next = tx.select().from(issues).where(eq(issues.id, id)).get() as IssueRowView;
        if (changes.length > 0) {
          recordChange(this.handle.sqlite, {
            entityType: 'issue',
            entityId: id,
            action: next.archivedAt && !current.archivedAt ? 'archived' : 'updated',
            version: next.version,
            teamId: next.teamId,
            projectId: next.projectId,
            actorType: actor.type,
            actorId: actor.id,
            changes,
          });
          if (!options.silentPatrol) this.notifyIssueUpdate(actor, current, next, changes);
        }
        // TAN-11092：只有影响进度口径的字段才写状态点；类别按当前工作流配置解析。
        const progressRelevant = changes.some((change) =>
          ['state', 'projectId', 'milestoneId', 'archivedAt'].includes(change.field),
        );
        if (progressRelevant) {
          // 同一次更新可同时改项目和里程碑；两个来源范围都要记录，供回放同时刷新移出侧。
          const projectChange = changes.find((change) => change.field === 'projectId');
          const milestoneChange = changes.find((change) => change.field === 'milestoneId');
          const moved = projectChange ?? milestoneChange;
          recordProgressEvent(this.handle.sqlite, {
            id: next.id,
            teamId: next.teamId,
            projectId: next.projectId,
            milestoneId: next.milestoneId,
            state: next.state,
            archivedAt: next.archivedAt,
          }, moved ? 'issue.moved' : 'issue.updated', actor, undefined,
          moved ? {
            ...(projectChange ? { projectId: projectChange.from as string | null } : {}),
            ...(milestoneChange ? { milestoneId: milestoneChange.from as string | null } : {}),
          } : undefined);
        }
        return this.queries.view(next, this.queries.labelsOf(id));
      }),
    );
  }

  /**
   * TAN-10993 返修：一次拖拽把受影响列的完整顺序整单落库。
   * 版本、归属、状态合法性、列完整性都在同一事务内校验；任一失败整单回滚，
   * 不产生「被拖卡片已改、邻居没改」的中间状态。旧值重复/稀疏由服务端重新归一为 0..n-1。
   */
  reorderIssues(
    input: ReorderIssuesInput,
    actor: Actor = { type: 'user', id: 'local-user' },
  ): IssueView[] {
    return this.guard(() =>
      this.handle.db.transaction((tx) => {
        const ids = input.items.map((item) => item.id);
        const unique = new Set(ids);
        if (unique.size !== ids.length) {
          throw new IssueServiceError('VALIDATION_ERROR', '重排顺序包含重复事项');
        }
        const rows = tx.select().from(issues).where(inArray(issues.id, ids)).all() as IssueRowView[];
        if (rows.length !== unique.size) {
          throw new IssueServiceError('NOT_FOUND', '重排顺序包含不存在的事项');
        }
        const teams = new Set(rows.map((row) => row.teamId));
        if (teams.size !== 1) {
          throw new IssueServiceError('VALIDATION_ERROR', '跨团队事项不能一起重排');
        }
        const teamId = rows[0]!.teamId;
        const before = new Map(rows.map((row) => [row.id, row]));
        const resolvedStates = new Map<string, string>();
        for (const item of input.items) {
          const current = before.get(item.id)!;
          if (current.archivedAt !== null) {
            throw new IssueServiceError('VALIDATION_ERROR', '归档事项不能重排', {
              issueId: item.id,
            });
          }
          if (current.version !== item.version) {
            throw new IssueServiceError('CONFLICT', '版本冲突，请基于最新版本重试', {
              expectedVersion: current.version,
              providedVersion: item.version,
              issueId: item.id,
            });
          }
          resolvedStates.set(item.id, this.workflowStates.resolve(teamId, item.state));
        }

        // 受影响状态 = 当前状态 ∪ 目标状态；每列必须整列提交，不能漏掉隐藏/未刷新的卡片。
        const currentStates = new Set(rows.map((row) => row.state));
        const targetStates = new Set(resolvedStates.values());
        const affected = new Set([...currentStates, ...targetStates]);
        for (const state of affected) {
          const inState = tx
            .select()
            .from(issues)
            .where(and(eq(issues.teamId, teamId), eq(issues.state, state), isNull(issues.archivedAt)))
            .all() as IssueRowView[];
          const provided = new Set(
            input.items.filter((item) => resolvedStates.get(item.id) === state).map((item) => item.id),
          );
          const movingOut = new Set(
            inState
              .filter((row) => resolvedStates.has(row.id) && resolvedStates.get(row.id) !== state)
              .map((row) => row.id),
          );
          for (const row of inState) {
            if (!provided.has(row.id) && !movingOut.has(row.id)) {
              throw new IssueServiceError('VALIDATION_ERROR', `重排必须包含 ${state} 列的全部事项`, {
                missingId: row.id,
                state,
              });
            }
          }
        }

        // 不信任客户端的 sortOrder 值本身：按给定顺序重新归一为连续非负整数。
        const normalized = new Map<string, number>();
        for (const state of affected) {
          const ordered = input.items
            .filter((item) => resolvedStates.get(item.id) === state)
            .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
          ordered.forEach((item, index) => normalized.set(item.id, index));
        }

        const stamp = new Date().toISOString();
        const changesById = new Map<string, Array<{ field: string; from: unknown; to: unknown }>>();
        for (const item of input.items) {
          const current = before.get(item.id)!;
          const nextState = resolvedStates.get(item.id)!;
          const nextOrder = normalized.get(item.id)!;
          const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
          if (current.state !== nextState) {
            changes.push({ field: 'state', from: current.state, to: nextState });
          }
          if (current.sortOrder !== nextOrder) {
            changes.push({ field: 'sortOrder', from: current.sortOrder, to: nextOrder });
          }
          changesById.set(item.id, changes);
          const result = tx
            .update(issues)
            .set({
              state: nextState,
              sortOrder: nextOrder,
              version: current.version + 1,
              updatedAt: stamp,
            })
            .where(and(eq(issues.id, item.id), eq(issues.version, item.version)))
            .run();
          if (result.changes !== 1) {
            throw new IssueServiceError('CONFLICT', '版本冲突，请基于最新版本重试', {
              issueId: item.id,
              expectedVersion: current.version,
            });
          }
        }

        for (const item of input.items) {
          const changes = changesById.get(item.id) ?? [];
          const stateChange = changes.find((change) => change.field === 'state');
          const others = changes.filter((change) => change.field !== 'state');
          if (stateChange) this.record(actor, 'issue.state_changed', item.id, [stateChange]);
          if (others.length > 0) this.record(actor, 'issue.updated', item.id, others);
        }

        return input.items.map((item) => {
          const row = tx.select().from(issues).where(eq(issues.id, item.id)).get() as IssueRowView;
          return this.queries.view(row, this.queries.labelsOf(item.id));
        });
      }),
    );
  }

  /**
   * AND-13：事项变更通知创建者、当前/原负责人与订阅者。
   * 通知只带 issue 引用和变更字段名，不复制标题/描述；同一版本只发一条。
   */
  private notifyIssueUpdate(
    actor: Actor,
    before: IssueRowView,
    after: IssueRowView,
    changes: Array<{ field: string; from: unknown; to: unknown }>,
  ): void {
    const recipients = new Set<string>();
    if (after.creatorType === 'user') recipients.add(after.creatorId);
    if (after.assigneeType === 'user' && after.assigneeId) recipients.add(after.assigneeId);
    if (before.assigneeType === 'user' && before.assigneeId) recipients.add(before.assigneeId);
    const subscribers = this.handle.sqlite
      .prepare('SELECT user_id AS userId FROM issue_subscriptions WHERE issue_id = ?')
      .all(after.id) as Array<{ userId: string }>;
    for (const { userId } of subscribers) recipients.add(userId);

    const assignedTo = changes.find(
      (change) => change.field === 'assigneeId' && change.to === after.assigneeId,
    );
    const stateChanged = changes.some((change) => change.field === 'state');
    const kind = assignedTo ? 'issue_assigned' : stateChanged ? 'issue_state' : 'issue_updated';
    const fields = [...new Set(changes.map((change) => change.field))];
    for (const userId of recipients) {
      if (userId === actor.id) continue;
      createNotification(this.handle, {
        userId,
        teamId: after.teamId,
        projectId: after.projectId,
        issueId: after.id,
        kind,
        // 一次更新多个字段仍只提醒一次；下一版本才会产生新提醒。
        sourceKey: `issue:${after.id}:v${after.version}`,
        targetType: 'issue',
        targetId: after.id,
        actorType: actor.type,
        actorId: actor.id,
        payload: { fields },
      });
    }
  }

  /** TAN-11021：分诊结果通知事项创建者（user 类型且非操作者本人）。 */
  private notifyTriage(
    actor: Actor,
    current: IssueRowView,
    action: string,
    _reason: string | null,
  ): void {
    if (current.creatorType !== 'user' || current.creatorId === actor.id) return;
    const exists = this.handle.sqlite
      .prepare('SELECT id FROM users WHERE id = ?')
      .get(current.creatorId);
    if (!exists) return;
    createNotification(this.handle, {
      userId: current.creatorId,
      teamId: current.teamId,
      projectId: current.projectId,
      issueId: current.id,
      kind: `triage_${action}`,
      sourceKey: `triage:${current.id}:v${current.version + 1}:${action}`,
      targetType: 'issue',
      targetId: current.id,
      actorType: actor.type,
      actorId: actor.id,
      payload: { action },
    });
  }

  /**
   * TAN-11021：分诊动作（入队/接受/延后/标记重复/拒绝）。
   *
   * - 仅当事项所属团队开启 triage_enabled 时允许；
   * - 乐观锁版本校验与字段更新在同一事务内，活动记录同事务写入，保证「视图与活动一致」；
   * - accept 可同时设置 state/assignee/priority，复用与 update 一致的校验；
   * - duplicate 会建立 duplicate 关系并支持从当前事项跳到原事项。
   */
  triage(
    id: string,
    input: TriageInput,
    actor: Actor = { type: 'user', id: 'local-user' },
  ): IssueView {
    return this.guard(() =>
      this.handle.db.transaction((tx) => {
        const current = tx.select().from(issues).where(eq(issues.id, id)).get() as
          | IssueRowView
          | undefined;
        if (!current) throw new IssueServiceError('NOT_FOUND', `issue 不存在：${id}`);

        // 团队分诊开关：两个团队独立配置，关闭时任何分诊动作都拒绝。
        this.assertTriageEnabled(current.teamId);

        if (current.version !== input.version) {
          throw new IssueServiceError('CONFLICT', '版本冲突，请基于最新版本重试', {
            expectedVersion: current.version,
            latestVersion: current.version,
            providedVersion: input.version,
            latest: this.queries.view(current, this.queries.labelsOf(id)),
          });
        }

        // 动作 → 目标分诊状态。
        const nextState =
          input.action === 'enqueue'
            ? 'pending'
            : input.action === 'accept'
              ? 'accepted'
              : input.action === 'defer'
                ? 'deferred'
                : input.action === 'duplicate'
                  ? 'duplicate'
                  : 'rejected';

        const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
        const patch: Record<string, unknown> = {
          triageState: nextState,
          triageReason: input.reason ?? null,
        };
        if (input.action === 'enqueue' && input.source) patch['triageSource'] = input.source;
        if (current.triageState !== nextState) {
          changes.push({ field: 'triageState', from: current.triageState, to: nextState });
        }
        if (current.triageReason !== (input.reason ?? null)) {
          changes.push({ field: 'triageReason', from: current.triageReason, to: input.reason ?? null });
        }
        if (input.action === 'enqueue' && input.source && current.triageSource !== input.source) {
          changes.push({ field: 'triageSource', from: current.triageSource, to: input.source });
        }

        // accept 时可选择覆盖状态/负责人/优先级。
        if (input.action === 'accept') {
          if (input.state !== undefined) {
            const resolved = this.workflowStates.resolve(current.teamId, input.state);
            if (resolved !== current.state) {
              changes.push({ field: 'state', from: current.state, to: resolved });
              patch['state'] = resolved;
            }
          }
          if (input.priority !== undefined && input.priority !== current.priority) {
            changes.push({ field: 'priority', from: current.priority, to: input.priority });
            patch['priority'] = input.priority;
          }
          if (input.assigneeType !== undefined || input.assigneeId !== undefined) {
            assertAssignee(this.handle, { ...input, teamId: current.teamId }, this.desktopStatus);
            const nextType =
              input.assigneeType === undefined ? current.assigneeType : input.assigneeType;
            const nextId = input.assigneeId === undefined ? current.assigneeId : input.assigneeId;
            if (nextType !== current.assigneeType) {
              changes.push({ field: 'assigneeType', from: current.assigneeType, to: nextType });
              patch['assigneeType'] = nextType;
            }
            if (nextId !== current.assigneeId) {
              changes.push({ field: 'assigneeId', from: current.assigneeId, to: nextId });
              patch['assigneeId'] = nextId;
            }
          }
        }

        if (changes.length === 0) {
          // 无实际变化时仍记录一次分诊活动（例如重复点击同一动作），但不推进版本。
          this.record(actor, `issue.triage_${input.action}`, id, [], {
            reason: input.reason ?? null,
            source: input.source ?? current.triageSource,
            action: input.action,
          });
          this.notifyTriage(actor, current, input.action, input.reason ?? null);
          return this.queries.view(current, this.queries.labelsOf(id));
        }

        const result = tx
          .update(issues)
          .set({ ...patch, version: current.version + 1, updatedAt: new Date().toISOString() })
          .where(and(eq(issues.id, id), eq(issues.version, input.version)))
          .run();
        if (result.changes === 0) {
          throw new IssueServiceError('CONFLICT', '版本冲突，请基于最新版本重试', {
            expectedVersion: current.version,
          });
        }

        // duplicate：建立指向原事项的关系（支持跳转）；原事项必须存在且跨团队隔离。
        if (input.action === 'duplicate') {
          if (!input.duplicateOfId) {
            throw new IssueServiceError('VALIDATION_ERROR', '标记重复必须提供 duplicateOfId');
          }
          if (input.duplicateOfId === id) {
            throw new IssueServiceError('VALIDATION_ERROR', '不能标记为自己重复');
          }
          const original = tx
            .select({ id: issues.id, teamId: issues.teamId })
            .from(issues)
            .where(eq(issues.id, input.duplicateOfId))
            .get();
          if (!original || original.teamId !== current.teamId) {
            throw new IssueServiceError('NOT_FOUND', '原事项不存在或跨团队');
          }
          const existing = tx
            .select()
            .from(issueRelations)
            .where(
              and(
                eq(issueRelations.type, 'duplicate'),
                eq(issueRelations.issueId, id),
                eq(issueRelations.relatedIssueId, input.duplicateOfId),
              ),
            )
            .get();
          if (!existing) {
            tx.insert(issueRelations)
              .values({
                id: randomUUID(),
                type: 'duplicate',
                issueId: id,
                relatedIssueId: input.duplicateOfId,
                createdByType: actor.type,
                createdById: actor.id,
              })
              .run();
          }
          changes.push({ field: 'duplicateOf', from: null, to: input.duplicateOfId });
        }

        // 活动记录与 issue 更新同事务：分诊前后视图与活动保存一致。
        const stateChange = changes.find((change) => change.field === 'triageState');
        this.record(actor, `issue.triage_${input.action}`, id, changes, {
          reason: input.reason ?? null,
          source: input.source ?? current.triageSource,
          action: input.action,
          from: stateChange?.from ?? current.triageState,
          to: stateChange?.to ?? nextState,
        });
        this.notifyTriage(actor, current, input.action, input.reason ?? null);
        // accept 时把状态/负责人/优先级变更也拆成标准活动，便于现有时间线展示。
        if (input.action === 'accept') {
          const sc = changes.find((change) => change.field === 'state');
          const pc = changes.find((change) => change.field === 'priority');
          const ac = changes.filter((change) => change.field.startsWith('assignee'));
          if (sc) this.record(actor, 'issue.state_changed', id, [sc], { via: 'triage' });
          if (pc) this.record(actor, 'issue.priority_changed', id, [pc], { via: 'triage' });
          if (ac.length) this.record(actor, 'issue.assignee_changed', id, ac, { via: 'triage' });
        }

        const next = tx.select().from(issues).where(eq(issues.id, id)).get() as IssueRowView;
        if (changes.some((change) => change.field === 'state')) {
          recordProgressEvent(this.handle.sqlite, {
            id: next.id,
            teamId: next.teamId,
            projectId: next.projectId,
            milestoneId: next.milestoneId,
            state: next.state,
            archivedAt: next.archivedAt,
          }, 'issue.triage_accepted', actor);
        }
        return this.queries.view(next, this.queries.labelsOf(id));
      }),
    );
  }

  remove(id: string, actor: Actor = { type: 'user', id: 'local-user' }): void {
    this.guard(() =>
      this.handle.db.transaction((tx) => {
        const current = tx.select().from(issues).where(eq(issues.id, id)).get() as
          IssueRowView | undefined;
        if (!current) throw new IssueServiceError('NOT_FOUND', `issue 不存在：${id}`);
        // AND-7：删除保留墓碑（行已硬删，但同步端必须能识别删除且拒绝旧更新复活）。
        // 墓碑与删除账本/同步事件同事务提交，任一失败整笔回滚。
        const deletedVersion = current.version + 1;
        recordTombstone(this.handle.sqlite, {
          entityType: 'issue',
          entityId: id,
          teamId: current.teamId,
          version: deletedVersion,
        });
        recordChange(this.handle.sqlite, {
          entityType: 'issue',
          entityId: id,
          action: 'deleted',
          version: deletedVersion,
          teamId: current.teamId,
          projectId: current.projectId,
          actorType: actor.type,
          actorId: actor.id,
          changes: [{ field: 'deleted', from: false, to: true }],
          metadata: { identifier: current.identifier, title: current.title },
        });
        // 硬删后 FK 会把 activity.issue_id 置空，因此把 issueId 也写进 metadata，保证删除可追溯。
        this.record(actor, 'issue.deleted', id, [{ field: 'deleted', from: false, to: true }], {
          issueId: id,
          identifier: current.identifier,
          title: current.title,
        });
        // 删除后事项不再计数；事件保留 issue_id，跨日回放能看到离场。
        recordProgressEvent(this.handle.sqlite, {
          id: current.id,
          teamId: current.teamId,
          projectId: current.projectId,
          milestoneId: current.milestoneId,
          state: current.state,
          archivedAt: current.archivedAt,
          deleted: true,
        }, 'issue.deleted', actor, undefined, {
          projectId: current.projectId,
          milestoneId: current.milestoneId,
        });
        tx.delete(issues).where(eq(issues.id, id)).run();
      }),
    );
  }

  /**
   * 关系列表：带上对端 identifier/title；includeReverse 时把反向边也按当前视角归一化。
   *
   * TAN-11008 返修：旧库可能存在跨团队关系，写入时的同团队校验管不到历史数据。
   * 传入 canAccessPeer 时按对端真实归属团队过滤，避免从正向/反向列表泄露无权事项的编号与标题。
   */
  listRelations(
    issueId: string,
    includeReverse = false,
    canAccessPeer?: (peerIssueId: string) => boolean,
  ): RelationView[] {
    const sql = includeReverse
      ? `select r.id, r.type, r.issue_id as issueId, r.related_issue_id as relatedIssueId,
                r.created_at as createdAt, i.identifier as relatedIdentifier, i.title as relatedTitle,
                o.identifier as ownerIdentifier, o.title as ownerTitle
           from issue_relations r
           join issues i on i.id = r.related_issue_id
           join issues o on o.id = r.issue_id
          where (r.issue_id = ? or r.related_issue_id = ?) and r.deleted_at is null
          order by r.created_at asc, r.id asc`
      : `select r.id, r.type, r.issue_id as issueId, r.related_issue_id as relatedIssueId,
                r.created_at as createdAt, i.identifier as relatedIdentifier, i.title as relatedTitle,
                o.identifier as ownerIdentifier, o.title as ownerTitle
           from issue_relations r
           join issues i on i.id = r.related_issue_id
           join issues o on o.id = r.issue_id
          where r.issue_id = ? and r.deleted_at is null
          order by r.created_at asc, r.id asc`;
    const rows = this.handle.sqlite
      .prepare(sql)
      .all(...(includeReverse ? [issueId, issueId] : [issueId])) as Array<{
      id: string;
      type: string;
      issueId: string;
      relatedIssueId: string;
      createdAt: string | number;
      relatedIdentifier: string;
      relatedTitle: string;
      ownerIdentifier: string;
      ownerTitle: string;
    }>;
    return rows
      .map((row): RelationView => {
        const incoming = row.issueId !== issueId;
        const storedType = row.type as RelationType;
        return {
          id: row.id,
          type: incoming ? inverseRelationType(storedType) : storedType,
          issueId,
          relatedIssueId: incoming ? row.issueId : row.relatedIssueId,
          relatedIdentifier: incoming ? row.ownerIdentifier : row.relatedIdentifier,
          relatedTitle: incoming ? row.ownerTitle : row.relatedTitle,
          direction: incoming ? 'incoming' : 'outgoing',
          createdAt: String(row.createdAt),
        };
      })
      .filter((relation) => !canAccessPeer || canAccessPeer(relation.relatedIssueId));
  }

  addRelation(
    issueId: string,
    type: RelationType,
    relatedIssueId: string,
    actor: Actor = { type: 'user', id: 'local-user' },
  ): RelationView {
    return this.guard(() =>
      this.handle.db.transaction((tx) => {
        assertIssueRelation(this.handle, { issueId, type, relatedIssueId });
        const related = tx.select().from(issues).where(eq(issues.id, relatedIssueId)).get();
        const existing = tx
          .select()
          .from(issueRelations)
          .where(
            and(
              eq(issueRelations.type, type),
              eq(issueRelations.issueId, issueId),
              eq(issueRelations.relatedIssueId, relatedIssueId),
            ),
          )
          .get();
        const id = existing?.id ?? randomUUID();
        let version = 1;
        if (existing) {
          version = existing.version + 1;
          tx.update(issueRelations)
            .set({
              deletedAt: null,
              deletedBy: null,
              updatedAt: new Date().toISOString(),
              version,
            })
            .where(eq(issueRelations.id, id))
            .run();
        } else {
          tx.insert(issueRelations)
            .values({ id, type, issueId, relatedIssueId, createdByType: actor.type, createdById: actor.id })
            .run();
        }
        this.record(actor, existing ? 'issue.relation_restored' : 'issue.relation_added', issueId, [
          { field: 'relation', from: existing ? 'deleted' : null, to: `${type}:${(related as { identifier: string }).identifier}` },
        ]);
        recordChange(this.handle.sqlite, {
          entityType: 'issue_relation',
          entityId: id,
          action: existing ? 'restored' : 'created',
          version,
          teamId: (related as { teamId: string }).teamId,
          projectId: (related as { projectId: string | null }).projectId ?? null,
          actorType: actor.type,
          actorId: actor.id,
          changes: [{ field: 'relation', from: existing ? 'deleted' : null, to: `${type}:${relatedIssueId}` }],
        });
        return this.listRelations(issueId).find((relation) => relation.id === id) as RelationView;
      }),
    );
  }

  removeRelation(
    issueId: string,
    relationId: string,
    actor: Actor = { type: 'user', id: 'local-user' },
    canAccessPeer?: (peerIssueId: string) => boolean,
  ): void {
    this.guard(() =>
      this.handle.db.transaction((tx) => {
        const row = tx
          .select()
          .from(issueRelations)
          .where(
            and(
              eq(issueRelations.id, relationId),
              or(
                eq(issueRelations.issueId, issueId),
                eq(issueRelations.relatedIssueId, issueId),
              ),
            ),
          )
          .get();
        if (!row) throw new IssueServiceError('NOT_FOUND', '关系不存在');
        // TAN-11008 返修：反向删除时校验的是关系另一端，旧库的跨团队关系不能
        // 借当前事项的权限被删掉；无权统一按「不存在」处理，不泄露对端存在性。
        const peerId = row.issueId === issueId ? row.relatedIssueId : row.issueId;
        if (canAccessPeer && !canAccessPeer(peerId)) {
          throw new IssueServiceError('NOT_FOUND', '关系不存在');
        }
        const now = new Date().toISOString();
        tx.update(issueRelations)
          .set({
            deletedAt: now,
            deletedBy: actor.id,
            updatedAt: now,
            version: row.version + 1,
          })
          .where(eq(issueRelations.id, relationId))
          .run();
        this.record(actor, 'issue.relation_removed', issueId, [
          { field: 'relation', from: row.type, to: null },
        ]);
        const source = tx.select().from(issues).where(eq(issues.id, issueId)).get() as {
          teamId: string;
          projectId: string | null;
        };
        recordChange(this.handle.sqlite, {
          entityType: 'issue_relation',
          entityId: relationId,
          action: 'deleted',
          version: row.version + 1,
          teamId: source.teamId,
          projectId: source.projectId ?? null,
          actorType: actor.type,
          actorId: actor.id,
          changes: [{ field: 'deleted', from: false, to: true }],
          metadata: { peerId },
        });
      }),
    );
  }

  /** AND-6：事项与其关系/评论的变更账本，按时间倒序合并。 */
  listEntityChanges(
    issueId: string,
    query: { limit?: number; before?: string } = {},
  ): EntityChangeView[] {
    if (!this.queries.findRow(issueId)) {
      throw new IssueServiceError('NOT_FOUND', `issue 不存在：${issueId}`);
    }
    const relationIds = (
      this.handle.sqlite
        .prepare(
          `SELECT id FROM issue_relations WHERE issue_id = ? OR related_issue_id = ?`,
        )
        .all(issueId, issueId) as Array<{ id: string }>
    ).map((row) => row.id);
    const commentIds = (
      this.handle.sqlite
        .prepare('SELECT id FROM comments WHERE issue_id = ?')
        .all(issueId) as Array<{ id: string }>
    ).map((row) => row.id);
    const scoped = new Map([
      ['issue_relation', new Set(relationIds)],
      ['comment', new Set(commentIds)],
    ]);
    const items: EntityChangeView[] = listChanges(this.handle.sqlite, {
      entityType: 'issue',
      entityId: issueId,
      limit: query.limit,
      before: query.before,
    });
    for (const [entityType, ids] of scoped) {
      for (const item of listChanges(this.handle.sqlite, {
        entityType,
        limit: 500,
        before: query.before,
      })) {
        if (ids.has(item.entityId)) items.push(item);
      }
    }
    return items
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, Math.min(Math.max(query.limit ?? 100, 1), 500));
  }

  listComments(issueId: string): CommentView[] {
    return this.handle.db
      .select()
      .from(comments)
      .where(and(eq(comments.issueId, issueId), isNull(comments.deletedAt)))
      .all()
      .map((row) => ({
        id: row.id,
        issueId: row.issueId,
        authorType: row.authorType,
        authorId: row.authorId,
        body: row.body,
        createdAt: String(row.createdAt),
      }));
  }

  addComment(
    issueId: string,
    body: string,
    actor: Actor = { type: 'user', id: 'local-user' },
  ): CommentView {
    return this.guard(() =>
      this.handle.db.transaction((tx) => {
        const issue = tx.select().from(issues).where(eq(issues.id, issueId)).get();
        if (!issue) throw new IssueServiceError('NOT_FOUND', 'issue 不存在');
        const id = randomUUID();
        tx.insert(comments)
          .values({ id, issueId, authorType: actor.type, authorId: actor.id, body })
          .run();
        this.record(actor, 'issue.commented', issueId, [{ field: 'comment', from: null, to: body.slice(0, 200) }]);
        recordChange(this.handle.sqlite, {
          entityType: 'comment',
          entityId: id,
          action: 'created',
          version: 1,
          teamId: issue.teamId,
          projectId: issue.projectId,
          actorType: actor.type,
          actorId: actor.id,
          changes: [{ field: 'body', from: null, to: body.slice(0, 200) }],
          metadata: { issueId },
        });
        return {
          id,
          issueId,
          authorType: actor.type,
          authorId: actor.id,
          body,
          createdAt: new Date().toISOString(),
        };
      }),
    );
  }
}
