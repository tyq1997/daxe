/** Issue 关系（M1-4）：类型、视图模型与四类关系的中文标签。 */

export const RELATION_TYPES = ['blocks', 'blocked_by', 'related', 'duplicate'] as const;
export type RelationType = (typeof RELATION_TYPES)[number];

export const RELATION_LABEL: Record<RelationType, string> = {
  blocks: '阻塞',
  blocked_by: '被阻塞',
  related: '相关',
  duplicate: '重复',
};

export interface RelationView {
  id: string;
  type: RelationType;
  issueId: string;
  relatedIssueId: string;
  relatedIdentifier: string;
  relatedTitle: string;
  /** outgoing=本事项发出；incoming=对方发出（类型已按当前视角取反）。 */
  direction: 'outgoing' | 'incoming';
  createdAt: string;
}

/** 从当前事项视角取反关系类型；related/duplicate 自身对称。 */
export function inverseRelationType(type: RelationType): RelationType {
  if (type === 'blocks') return 'blocked_by';
  if (type === 'blocked_by') return 'blocks';
  return type;
}

/** 关系去重键：blocking 按有向边，related/duplicate 按无向对。 */
export function relationCanonicalKey(
  type: RelationType,
  issueId: string,
  relatedIssueId: string,
): string {
  if (type === 'blocks') return `blocking:${issueId}:${relatedIssueId}`;
  if (type === 'blocked_by') return `blocking:${relatedIssueId}:${issueId}`;
  const pair = [issueId, relatedIssueId].sort();
  return `${type}:${pair[0]}:${pair[1]}`;
}

export interface CommentView {
  id: string;
  issueId: string;
  authorType: string;
  authorId: string;
  body: string;
  createdAt: string;
}

/**
 * 子 issue 完成进度。
 *
 * 口径按验收「done / total」：
 * - 只有 `state === 'done'` 计入完成；
 * - `canceled` 不计完成，也从 total 中排除（不拿取消项抬高或拉低进度）；
 * - 空集合返回 0/0/0。
 */
export function subtaskProgress(subtasks: Array<{ state: string }>): {
  done: number;
  total: number;
  percent: number;
} {
  const active = subtasks.filter((task) => task.state !== 'canceled');
  const total = active.length;
  const done = active.filter((task) => task.state === 'done').length;
  return { done, total, percent: total === 0 ? 0 : Math.round((done / total) * 100) };
}
/**
 * TAN-11008：按团队状态类别统计子事项进度。
 * 归档项不计入 total；completed 计入完成，canceled 从 total 排除。
 */
export function subtaskProgressByState(
  subtasks: ReadonlyArray<{ state: string; archivedAt?: string | null }>,
  isCompleted: (state: string) => boolean,
  isCanceled: (state: string) => boolean,
): { done: number; total: number; percent: number } {
  const active = subtasks.filter((task) => !task.archivedAt && !isCanceled(task.state));
  const total = active.length;
  const done = active.filter((task) => isCompleted(task.state)).length;
  return { done, total, percent: total === 0 ? 0 : Math.round((done / total) * 100) };
}

/** 关系去重键：同一对 issue 的同一类型只允许一条。 */
export function relationKey(type: RelationType, relatedIssueId: string): string {
  return `${type}:${relatedIssueId}`;
}
