import { randomUUID } from 'node:crypto';
import { and, eq, isNull, like, or } from 'drizzle-orm';
import type { DbHandle } from '../../db/client.ts';
import { labelGroups, labels, teams } from '../../db/schema.ts';
import {
  LabelServiceError,
  type CreateLabelGroupInput,
  type GroupDeactivationResult,
  type GroupMergeResult,
  type LabelGroupView,
  type ListLabelGroupsQuery,
  type UpdateLabelGroupInput,
} from './schemas.ts';

interface GroupRow {
  id: string;
  name: string;
  teamId: string | null;
  position: number;
  isExclusive: boolean;
  isActive: boolean;
  replacesGroupId: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

type Tx = Parameters<Parameters<DbHandle['db']['transaction']>[0]>[0];

function toView(row: GroupRow, labelCount: number, viewTeamId?: string): LabelGroupView {
  return {
    ...row,
    labelCount,
    source: row.teamId === null ? (viewTeamId ? 'inherited' : 'global') : 'team',
  };
}

/**
 * TAN-11011：标签组配置。组的重命名/移动/停用替换/合并沿用 workflow_states 的模式，
 * 但只改 labels.group_id 归属，不改 label id 或 issue_labels.label_id，保证历史事项标识不变。
 */
export class LabelGroupService {
  private readonly handle: DbHandle;

  constructor(handle: DbHandle) {
    this.handle = handle;
  }

  private countOf(groupId: string): number {
    return this.handle.db
      .select({ id: labels.id })
      .from(labels)
      .where(eq(labels.groupId, groupId))
      .all().length;
  }

  private findRow(id: string): GroupRow | undefined {
    return this.handle.db.select().from(labelGroups).where(eq(labelGroups.id, id)).get() as
      GroupRow | undefined;
  }

  private requireRow(id: string): GroupRow {
    const row = this.findRow(id);
    if (!row) throw new LabelServiceError('NOT_FOUND', `标签组不存在：${id}`);
    return row;
  }

  private scopeFilter(teamId?: string, scope?: ListLabelGroupsQuery['scope']) {
    if (!teamId) return undefined;
    return scope === 'effective'
      ? or(eq(labelGroups.teamId, teamId), isNull(labelGroups.teamId))
      : eq(labelGroups.teamId, teamId);
  }

  list(query: ListLabelGroupsQuery = {}): LabelGroupView[] {
    const filters = [this.scopeFilter(query.teamId, query.scope)];
    if (query.query) filters.push(like(labelGroups.name, `%${query.query}%`));
    const rows = this.handle.db
      .select()
      .from(labelGroups)
      .where(and(...filters.filter(Boolean)))
      .all() as GroupRow[];
    return rows
      .sort((a, b) => a.position - b.position)
      .map((row) => toView(row, this.countOf(row.id), query.teamId));
  }

  get(id: string): LabelGroupView {
    const row = this.requireRow(id);
    return toView(row, this.countOf(id));
  }

  create(input: CreateLabelGroupInput): LabelGroupView {
    const teamId = input.teamId ?? null;
    if (teamId) {
      const team = this.handle.db.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).get();
      if (!team) throw new LabelServiceError('NOT_FOUND', `团队不存在：${teamId}`);
    }
    const duplicate = this.handle.db
      .select({ id: labelGroups.id })
      .from(labelGroups)
      .where(
        and(
          eq(labelGroups.name, input.name),
          teamId ? eq(labelGroups.teamId, teamId) : isNull(labelGroups.teamId),
        ),
      )
      .get();
    if (duplicate) throw new LabelServiceError('CONFLICT', `已存在同名标签组：${input.name}`);

    const position =
      input.position ??
      (this.handle.db
        .select({ position: labelGroups.position })
        .from(labelGroups)
        .where(teamId ? eq(labelGroups.teamId, teamId) : isNull(labelGroups.teamId))
        .all()
        .reduce((max, row) => Math.max(max, row.position), -1) + 1);
    const id = `lgrp-${randomUUID()}`;
    this.handle.db
      .insert(labelGroups)
      .values({
        id,
        name: input.name,
        teamId,
        position,
        isExclusive: input.isExclusive ?? false,
      })
      .run();
    return this.get(id);
  }

  /** 重命名、移动、切换互斥、停用迁移；停用必须给出同作用域的替换组。 */
  update(id: string, input: UpdateLabelGroupInput): LabelGroupView {
    const current = this.requireRow(id);
    if (current.version !== input.version) {
      throw new LabelServiceError('CONFLICT', '版本冲突，请刷新后重试', {
        expectedVersion: current.version,
      });
    }
    const next = {
      name: input.name ?? current.name,
      position: input.position ?? current.position,
      isExclusive: input.isExclusive ?? current.isExclusive,
      isActive: input.isActive ?? current.isActive,
      replacesGroupId: input.replacesGroupId ?? current.replacesGroupId,
    };

    return this.handle.db.transaction((tx) => {
      let deactivation: GroupDeactivationResult | undefined;
      if (input.isActive === false && current.isActive) {
        const targetId = input.replacesGroupId ?? current.replacesGroupId;
        if (!targetId || targetId === id) {
          throw new LabelServiceError(
            'VALIDATION_ERROR',
            '停用标签组必须指定同作用域的另一个在用组作为替换',
          );
        }
        const target = this.requireRow(targetId);
        if (!target.isActive || target.teamId !== current.teamId) {
          throw new LabelServiceError('VALIDATION_ERROR', '替换标签组不可用或作用域不一致');
        }
        const moved = this.moveLabels(tx, id, targetId);
        deactivation = { groupId: id, targetGroupId: targetId, moved };
        next.replacesGroupId = targetId;
        next.isActive = false;
      } else if (input.isActive === true) {
        next.isActive = true;
      }
      if (input.replacesGroupId !== undefined) next.replacesGroupId = input.replacesGroupId;

      if (input.name !== undefined && input.name !== current.name) {
        const duplicate = tx
          .select({ id: labelGroups.id })
          .from(labelGroups)
          .where(
            and(
              eq(labelGroups.name, input.name),
              current.teamId ? eq(labelGroups.teamId, current.teamId) : isNull(labelGroups.teamId),
            ),
          )
          .get();
        if (duplicate && duplicate.id !== id) {
          throw new LabelServiceError('CONFLICT', `已存在同名标签组：${input.name}`);
        }
      }
      if (input.position !== undefined && input.position !== current.position) {
        this.reorder(tx, current, input.position);
      }

      const result = tx
        .update(labelGroups)
        .set({
          name: next.name,
          position: next.position,
          isExclusive: next.isExclusive,
          isActive: next.isActive,
          replacesGroupId: next.replacesGroupId,
          version: current.version + 1,
          updatedAt: new Date().toISOString(),
        })
        .where(and(eq(labelGroups.id, id), eq(labelGroups.version, current.version)))
        .run();
      if (result.changes === 0) {
        throw new LabelServiceError('CONFLICT', '版本冲突，请刷新后重试', {
          expectedVersion: current.version,
        });
      }
      const view = this.get(id);
      if (deactivation) view.deactivation = deactivation;
      return view;
    });
  }

  /** 合并组：把组内标签搬到目标组后删除源组；label id 与 issue 关联都不变。 */
  merge(sourceId: string, targetId: string): GroupMergeResult {
    if (sourceId === targetId) {
      throw new LabelServiceError('VALIDATION_ERROR', '不能把标签组合并到自身');
    }
    const source = this.requireRow(sourceId);
    const target = this.requireRow(targetId);
    if (source.teamId !== target.teamId) {
      throw new LabelServiceError('VALIDATION_ERROR', '不能跨团队合并标签组');
    }
    return this.handle.db.transaction((tx) => {
      const moved = this.moveLabels(tx, sourceId, targetId);
      tx.update(labelGroups)
        .set({ replacesGroupId: targetId, updatedAt: new Date().toISOString() })
        .where(eq(labelGroups.replacesGroupId, sourceId))
        .run();
      tx.delete(labelGroups).where(eq(labelGroups.id, sourceId)).run();
      return { sourceId, targetId, moved };
    });
  }

  /** 删除仅允许空组；在用组请走停用替换或合并，避免历史标签丢失归属。 */
  remove(id: string): void {
    this.requireRow(id);
    this.handle.db.transaction((tx) => {
      const used = tx.select({ id: labels.id }).from(labels).where(eq(labels.groupId, id)).get();
      if (used) {
        throw new LabelServiceError(
          'CONFLICT',
          '组内仍有标签，请先停用迁移或合并后再删除',
          { groupId: id },
        );
      }
      tx.update(labelGroups)
        .set({ replacesGroupId: null, updatedAt: new Date().toISOString() })
        .where(eq(labelGroups.replacesGroupId, id))
        .run();
      tx.delete(labelGroups).where(eq(labelGroups.id, id)).run();
    });
  }

  /** 把单个标签移动到另一个组（作用域必须一致）。 */
  moveLabel(labelId: string, groupId: string | null): void {
    const label = this.handle.db
      .select({ id: labels.id, teamId: labels.teamId, version: labels.version })
      .from(labels)
      .where(eq(labels.id, labelId))
      .get();
    if (!label) throw new LabelServiceError('NOT_FOUND', `标签不存在：${labelId}`);
    if (groupId) {
      const group = this.requireRow(groupId);
      if (!group.isActive) {
        throw new LabelServiceError('VALIDATION_ERROR', `标签组已停用：${group.name}`);
      }
      if (group.teamId !== label.teamId) {
        throw new LabelServiceError('VALIDATION_ERROR', '标签与标签组的作用域不一致');
      }
    }
    const result = this.handle.db
      .update(labels)
      .set({ groupId, version: label.version + 1, updatedAt: new Date().toISOString() })
      .where(and(eq(labels.id, labelId), eq(labels.version, label.version)))
      .run();
    if (result.changes === 0) {
      throw new LabelServiceError('CONFLICT', '版本冲突，请刷新后重试');
    }
  }

  private moveLabels(tx: Tx, sourceId: string, targetId: string): number {
    const rows = tx.select({ id: labels.id }).from(labels).where(eq(labels.groupId, sourceId)).all();
    for (const row of rows) {
      tx.update(labels)
        .set({ groupId: targetId, updatedAt: new Date().toISOString() })
        .where(eq(labels.id, row.id))
        .run();
    }
    return rows.length;
  }

  /** 位置重排：借用负数临时位置规避 (team_id, position) 唯一约束。 */
  private reorder(tx: Tx, current: GroupRow, targetPosition: number): void {
    const rows = tx
      .select()
      .from(labelGroups)
      .where(
        current.teamId
          ? eq(labelGroups.teamId, current.teamId)
          : isNull(labelGroups.teamId),
      )
      .all() as GroupRow[];
    const ordered = [...rows.sort((a, b) => a.position - b.position).map((row) => row.id)];
    const from = ordered.indexOf(current.id);
    if (from < 0) return;
    ordered.splice(from, 1);
    ordered.splice(Math.max(0, Math.min(targetPosition, ordered.length)), 0, current.id);
    for (const row of rows) {
      tx.update(labelGroups)
        .set({ position: -1 - row.position })
        .where(eq(labelGroups.id, row.id))
        .run();
    }
    ordered.forEach((id, index) => {
      tx.update(labelGroups).set({ position: index }).where(eq(labelGroups.id, id)).run();
    });
  }
}
