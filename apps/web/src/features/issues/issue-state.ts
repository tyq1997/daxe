/**
 * Issue 状态纯函数（优先级/标签）：不碰 DOM，便于 Node 单测。
 */

import type { IssuePriority, LabelRecord } from '../labels/types.ts';

export interface IssueLike {
  id: string;
  priority: IssuePriority;
  labels: string[];
}

/** 改某条 issue 的优先级（返回新数组，不改入参）。 */
export function setIssuePriority<T extends IssueLike>(
  list: T[],
  id: string,
  priority: IssuePriority,
): T[] {
  return list.map((issue) => (issue.id === id ? { ...issue, priority } : issue));
}

/** 整组覆盖某条 issue 的标签。 */
export function setIssueLabels<T extends IssueLike>(
  list: T[],
  id: string,
  labelIds: string[],
): T[] {
  return list.map((issue) => (issue.id === id ? { ...issue, labels: [...labelIds] } : issue));
}

/** 标签 id → 标签对象（未知 id 忽略，避免旧数据炸页面）。 */
export function resolveLabels(ids: string[], all: LabelRecord[]): LabelRecord[] {
  return ids
    .map((id) => all.find((label) => label.id === id))
    .filter((label): label is LabelRecord => Boolean(label));
}
