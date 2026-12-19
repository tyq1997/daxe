import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, like, or } from 'drizzle-orm';
import type { DbHandle } from '../../db/client.ts';
import { issueLabels, issues, labelGroups, labels } from '../../db/schema.ts';
import { resolveSettingsSource, type SettingsSource } from '../teams/hierarchy-resolver.ts';
import {
  DEFAULT_LABEL_COLOR,
  LabelServiceError,
  type CreateLabelInput,
  type LabelView,
  type ListLabelsQuery,
  type MergeLabelResult,
  type UpdateLabelInput,
} from './schemas.ts';

interface LabelRow {
  id: string;
  name: string;
  color: string;
  description: string | null;
  teamId: string | null;
  groupId: string | null;
  groupName: string | null;
  isExclusive: boolean | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

const LABEL_COLUMNS = {
  id: labels.id,
  name: labels.name,
  color: labels.color,
  description: labels.description,
  teamId: labels.teamId,
  groupId: labels.groupId,
  groupName: labelGroups.name,
  isExclusive: labelGroups.isExclusive,
  createdAt: labels.createdAt,
  updatedAt: labels.updatedAt,
  version: labels.version,
};

function selectLabels(handle: DbHandle) {
  return handle.db
    .select(LABEL_COLUMNS)
    .from(labels)
    .leftJoin(labelGroups, eq(labelGroups.id, labels.groupId));
}

function sourceOf(row: LabelRow, viewTeamId?: string, inheritTeamId?: string | null): LabelView['source'] {
  if (viewTeamId) {
    if (row.teamId === viewTeamId) return 'team';
    if (row.teamId === null) return 'inherited';
    // TAN-11005：父团队的标签在子团队视图里也是继承来的。
    if (inheritTeamId && row.teamId === inheritTeamId) return 'inherited';
    return 'unknown';
  }
  return row.teamId === null ? 'global' : 'team';
}

function toView(row: LabelRow, issueCount: number, viewTeamId?: string, inheritTeamId?: string | null): LabelView {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    description: row.description,
    teamId: row.teamId,
    groupId: row.groupId,
    groupName: row.groupName,
    isExclusive: row.isExclusive === true,
    source: sourceOf(row, viewTeamId, inheritTeamId),
    issueCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: row.version,
  };
}

/**
 * TAN-11011：互斥组归一。同一互斥组内保留最后勾选的标签，其他组不受影响。
 * 查询/筛选仍使用 label id，不改写历史事项的 labelId。
 */
export function resolveExclusiveLabels(handle: DbHandle, labelIds: string[]): string[] {
  const unique = [...new Set(labelIds)];
  if (unique.length === 0) return [];
  const rows = handle.db
    .select({ id: labels.id, groupId: labels.groupId, isExclusive: labelGroups.isExclusive })
    .from(labels)
    .leftJoin(labelGroups, eq(labelGroups.id, labels.groupId))
    .where(inArray(labels.id, unique))
    .all();
  const exclusiveGroup = new Map(
    rows
      .filter((row) => row.groupId && row.isExclusive === true)
      .map((row) => [row.id, row.groupId as string]),
  );

  const kept: string[] = [];
  const groupSlot = new Map<string, number>();
  for (const id of unique) {
    if (kept.includes(id)) continue;
    const groupId = exclusiveGroup.get(id);
    if (groupId) {
      const slot = groupSlot.get(groupId);
      if (slot !== undefined) {
        kept[slot] = id;
        continue;
      }
      groupSlot.set(groupId, kept.length);
    }
    kept.push(id);
  }
  return kept;
}

/** TAN-11011：标签作用域必须与组一致；全局组被所有团队继承，其它团队标签跨团队拒绝。 */
export function assertLabelScope(handle: DbHandle, labelIds: string[], teamId: string): void {
  for (const labelId of new Set(labelIds)) {
    const row = handle.db
      .select({ teamId: labels.teamId })
      .from(labels)
      .where(eq(labels.id, labelId))
      .get();
    if (!row) {
      // 保持既有 PUT 语义：未知 labelId 属于入参错误（400），不是资源 404。
      throw new LabelServiceError('VALIDATION_ERROR', `标签不存在：${labelId}`, { labelId });
    }
    if (row.teamId && row.teamId !== teamId) {
      throw new LabelServiceError('VALIDATION_ERROR', `标签 ${labelId} 属于其它团队`, {
        labelId,
        teamId,
        labelTeamId: row.teamId,
      });
    }
  }
}

function assertGroupForLabel(handle: DbHandle, groupId: string | null, teamId: string | null): void {
  if (groupId === null) return;
  const group = handle.db.select().from(labelGroups).where(eq(labelGroups.id, groupId)).get();
  if (!group) throw new LabelServiceError('NOT_FOUND', `标签组不存在：${groupId}`);
  if (!group.isActive) {
    throw new LabelServiceError('VALIDATION_ERROR', `标签组已停用：${group.name}`);
  }
  if (group.teamId !== teamId) {
    throw new LabelServiceError('VALIDATION_ERROR', '标签与标签组的作用域不一致');
  }
}

/** 标签体系：CRUD、合并、删除、标签组归属与 issue 多选关联。 */
export class LabelService {
  private readonly handle: DbHandle;

  constructor(handle: DbHandle) {
    this.handle = handle;
  }

  private countOf(labelId: string): number {
    return this.handle.db
      .select({ issueId: issueLabels.issueId })
      .from(issueLabels)
      .where(eq(issueLabels.labelId, labelId))
      .all().length;
  }

  private findRow(id: string): LabelRow | undefined {
    return selectLabels(this.handle).where(eq(labels.id, id)).get() as LabelRow | undefined;
  }

  private requireRow(id: string): LabelRow {
    const row = this.findRow(id);
    if (!row) throw new LabelServiceError('NOT_FOUND', `标签不存在：${id}`);
    return row;
  }

  /** TAN-11005：该团队的标签配置来源（inherited=读父团队标签）。 */
  labelsSource(teamId: string): SettingsSource | null {
    return resolveSettingsSource(this.handle.sqlite, teamId, 'labels');
  }

  /** 继承来的标签属于父团队，子团队不能再往里加标签；要加需先关闭继承。 */
  private assertOwnLabels(teamId: string | null): void {
    if (!teamId) return; // 全局标签（team_id IS NULL）不受团队继承影响
    const source = this.labelsSource(teamId);
    if (source?.inherited) {
      throw new LabelServiceError(
        'CONFLICT',
        `标签继承自父团队「${source.from?.name ?? source.sourceTeamId}」，请先在团队设置中关闭继承再新增团队标签`,
        { inheritedFrom: source.from?.id ?? source.sourceTeamId, domain: 'labels' },
      );
    }
  }

  list(query: ListLabelsQuery = {}): LabelView[] {
    const filters = [];
    // TAN-11005：effective 视图额外包含父团队的标签（当该团队继承标签时）。
    const inherited = query.teamId ? this.labelsSource(query.teamId) : null;
    const inheritTeamId = inherited?.inherited ? inherited.sourceTeamId : null;
    if (query.teamId) {
      if (query.scope === 'effective') {
        const owners = [eq(labels.teamId, query.teamId), isNull(labels.teamId)];
        if (inheritTeamId) owners.push(eq(labels.teamId, inheritTeamId));
        filters.push(or(...owners));
      } else {
        filters.push(eq(labels.teamId, query.teamId));
      }
    }
    if (query.query) filters.push(like(labels.name, `%${query.query}%`));
    if (query.groupId) filters.push(eq(labels.groupId, query.groupId));
    const rows = selectLabels(this.handle)
      .where(filters.length ? and(...filters) : undefined)
      .all() as LabelRow[];
    return rows.map((row) => toView(row, this.countOf(row.id), query.teamId, inheritTeamId));
  }

  get(id: string): LabelView {
    const row = this.requireRow(id);
    return toView(row, this.countOf(id));
  }

  create(input: CreateLabelInput): LabelView {
    const teamId = input.teamId ?? null;
    this.assertOwnLabels(teamId);
    const groupId = input.groupId ?? null;
    assertGroupForLabel(this.handle, groupId, teamId);
    const duplicate = this.handle.db
      .select({ id: labels.id })
      .from(labels)
      .where(
        and(
          eq(labels.name, input.name),
          teamId ? eq(labels.teamId, teamId) : isNull(labels.teamId),
        ),
      )
      .all();
    if (duplicate.length > 0) {
      throw new LabelServiceError('CONFLICT', `已存在同名标签：${input.name}`);
    }

    const id = `label-${randomUUID()}`;
    this.handle.db
      .insert(labels)
      .values({
        id,
        name: input.name,
        color: input.color ?? DEFAULT_LABEL_COLOR,
        description: input.description ?? null,
        teamId,
        groupId,
      })
      .run();
    return this.get(id);
  }

  update(id: string, input: UpdateLabelInput): LabelView {
    const current = this.requireRow(id);
    if (current.version !== input.version) {
      throw new LabelServiceError('CONFLICT', '版本冲突，请刷新后重试', {
        expectedVersion: current.version,
      });
    }
    if (input.groupId !== undefined) {
      assertGroupForLabel(this.handle, input.groupId, current.teamId);
    }
    const patch: Record<string, unknown> = {};
    if (input.name !== undefined) patch['name'] = input.name;
    if (input.color !== undefined) patch['color'] = input.color;
    if (input.description !== undefined) patch['description'] = input.description;
    if (input.groupId !== undefined) patch['groupId'] = input.groupId;
    if (Object.keys(patch).length === 0) return toView(current, this.countOf(id));

    try {
      const result = this.handle.db
        .update(labels)
        .set({ ...patch, version: current.version + 1, updatedAt: new Date().toISOString() })
        .where(and(eq(labels.id, id), eq(labels.version, input.version)))
        .run();
      // 乐观锁以数据库 affectedRows 为准（并发下内存里的 version 可能已过期）。
      if (result.changes === 0) {
        throw new LabelServiceError('CONFLICT', '版本冲突，请刷新后重试', {
          expectedVersion: current.version,
        });
      }
    } catch (error) {
      if ((error as { code?: string }).code?.startsWith('SQLITE_CONSTRAINT')) {
        throw new LabelServiceError('CONFLICT', '同名标签已存在');
      }
      throw error;
    }
    return this.get(id);
  }

  /** 合并：把 source 的 issue 关联搬到 target，再删除 source（不删 issue）。 */
  merge(sourceId: string, targetId: string): MergeLabelResult {
    if (sourceId === targetId) {
      throw new LabelServiceError('VALIDATION_ERROR', '不能把标签合并到自身');
    }
    this.requireRow(sourceId);
    this.requireRow(targetId);

    return this.handle.db.transaction((tx) => {
      const linked = tx
        .select({ issueId: issueLabels.issueId })
        .from(issueLabels)
        .where(eq(issueLabels.labelId, sourceId))
        .all();

      let moved = 0;
      for (const row of linked) {
        const exists = tx
          .select({ issueId: issueLabels.issueId })
          .from(issueLabels)
          .where(and(eq(issueLabels.issueId, row.issueId), eq(issueLabels.labelId, targetId)))
          .get();
        if (exists) continue;
        tx.insert(issueLabels).values({ issueId: row.issueId, labelId: targetId }).run();
        moved += 1;
      }
      // 先断开 source 的关联，再删标签（FK 也配了 cascade，这里显式做一遍便于计数/可读）。
      tx.delete(issueLabels).where(eq(issueLabels.labelId, sourceId)).run();
      tx.delete(labels).where(eq(labels.id, sourceId)).run();
      return { sourceId, targetId, moved };
    });
  }

  /** 删除标签：issue_labels 由 FK cascade 清理，issue 本身不动。 */
  remove(id: string): void {
    this.requireRow(id);
    this.handle.db.transaction((tx) => {
      tx.delete(issueLabels).where(eq(issueLabels.labelId, id)).run();
      tx.delete(labels).where(eq(labels.id, id)).run();
    });
  }

  /** 供路由门禁使用：事项的归属团队是标签作用域校验的基准。 */
  issueTeamId(issueId: string): string {
    const row = this.handle.db
      .select({ teamId: issues.teamId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .get();
    if (!row) throw new LabelServiceError('NOT_FOUND', `issue 不存在：${issueId}`);
    return row.teamId;
  }

  issueLabels(issueId: string): LabelView[] {
    this.requireIssue(issueId);
    const rows = selectLabels(this.handle)
      .innerJoin(issueLabels, eq(issueLabels.labelId, labels.id))
      .where(eq(issueLabels.issueId, issueId))
      .all() as LabelRow[];
    return rows.map((row) => toView(row, this.countOf(row.id)));
  }

  /**
   * 整组覆盖 issue 的标签：未知 id 400、跨团队 400、互斥组只留一个。
   * 这是 web popover 的 PUT 路径，与 issues create/update 共用同一套规则。
   */
  setIssueLabels(issueId: string, labelIds: string[]): LabelView[] {
    const issue = this.handle.db
      .select({ id: issues.id, teamId: issues.teamId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .get();
    if (!issue) throw new LabelServiceError('NOT_FOUND', `issue 不存在：${issueId}`);
    const unique = [...new Set(labelIds)];
    assertLabelScope(this.handle, unique, issue.teamId);
    const finalIds = resolveExclusiveLabels(this.handle, unique);

    this.handle.db.transaction((tx) => {
      tx.delete(issueLabels).where(eq(issueLabels.issueId, issueId)).run();
      for (const labelId of finalIds) {
        tx.insert(issueLabels).values({ issueId, labelId }).run();
      }
    });
    return this.issueLabels(issueId);
  }

  private requireIssue(issueId: string): void {
    const row = this.handle.db
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.id, issueId))
      .get();
    if (!row) throw new LabelServiceError('NOT_FOUND', `issue 不存在：${issueId}`);
  }
}
