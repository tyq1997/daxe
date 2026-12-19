/** 看板纯逻辑（TAN-9829）：列/泳道、拖拽移动、键盘移动。 */
import { PRIORITY_LABEL, STATE_LABEL, STATE_ORDER, type IssuePriority, type IssueRow, type IssueState } from '../types.ts';
import { boardColumns, nextStateKey } from '../../workflow-states/model.ts';
import type { WorkflowState } from '../../workflow-states/types.ts';

export const BOARD_COLUMNS = STATE_ORDER.map((state) => ({
  state, label: STATE_LABEL[state] ?? state,
}));

export type Swimlane = 'none' | 'priority' | 'assignee' | 'label';

export interface BoardCard extends IssueRow {
  sortOrder: number;
}

export interface BoardColumn {
  state: IssueState;
  label: string;
  color: string;
  cards: BoardCard[];
}

export interface BoardLane {
  key: string;
  label: string;
  columns: BoardColumn[];
}

export function visibleBoardColumns(issues: readonly IssueRow[], states?: readonly WorkflowState[] | null) {
  const columns = boardColumns(states).map((column) => ({
    ...column,
    label: states?.length ? column.label : STATE_LABEL[column.state] ?? column.label,
  }));
  const known = new Set(columns.map((column) => column.state));
  for (const state of new Set(issues.map((issue) => issue.state))) {
    if (!known.has(state)) columns.push({ state, label: STATE_LABEL[state] ?? state, color: '' });
  }
  return columns;
}

/**
 * 看板唯一排序规则：sortOrder 优先，其次 updatedAt，最后 id 兜底。
 * buildBoard / moveIssue / resolveDrop / planReorder 必须共用，避免重复或稀疏旧值下顺序漂移。
 */
export function compareBoardCards(a: IssueRow, b: IssueRow): number {
  const ao = a.sortOrder ?? Number.MAX_SAFE_INTEGER;
  const bo = b.sortOrder ?? Number.MAX_SAFE_INTEGER;
  if (ao !== bo) return ao - bo;
  const byTime = a.updatedAt.localeCompare(b.updatedAt);
  return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
}

export function toCard(issue: IssueRow, index: number): BoardCard {
  return { ...issue, sortOrder: issue.sortOrder ?? index };
}

function laneKey(issue: IssueRow, swimlane: Swimlane): { key: string; label: string } {
  if (swimlane === 'priority') return { key: issue.priority, label: PRIORITY_LABEL[issue.priority] };
  if (swimlane === 'assignee') {
    const key = issue.assignee ? `${issue.assignee.type}:${issue.assignee.id}` : 'unassigned';
    return { key, label: issue.assignee?.name ?? issue.assignee?.id ?? '未指派' };
  }
  if (swimlane === 'label') {
    const key = issue.labelIds?.[0] ?? 'no-label';
    return { key, label: key === 'no-label' ? '无标签' : key };
  }
  return { key: 'all', label: '' };
}

/** 按泳道分组后再按状态分列；隐藏列不输出。 */
export function buildBoard(
  issues: readonly IssueRow[],
  options: {
    swimlane?: Swimlane;
    hidden?: readonly IssueState[];
    pinnedIds?: ReadonlySet<string>;
    /** TAN-11004：按团队配置决定列名与顺序；缺省使用内置六态。 */
    states?: readonly WorkflowState[] | null;
  } = {},
): BoardLane[] {
  const swimlane = options.swimlane ?? 'none';
  const hidden = new Set(options.hidden ?? []);
  const lanes = new Map<string, { label: string; issues: IssueRow[] }>();
  issues.forEach((issue) => {
    const lane = laneKey(issue, swimlane);
    const entry = lanes.get(lane.key) ?? { label: lane.label, issues: [] };
    entry.issues.push(issue);
    lanes.set(lane.key, entry);
  });
  if (lanes.size === 0) lanes.set('all', { label: '', issues: [] });

  return [...lanes.entries()].map(([key, lane]) => ({
    key,
    label: lane.label,
    columns: visibleBoardColumns(issues, options.states)
      .filter((column) => !hidden.has(column.state))
      .map((column) => ({
      state: column.state,
      label: column.label,
      color: column.color,
      cards: lane.issues
        .filter((issue) => issue.state === column.state)
        .sort((a, b) => Number(options.pinnedIds?.has(b.id) ?? false) -
          Number(options.pinnedIds?.has(a.id) ?? false) || compareBoardCards(a, b))
        .map((issue, index) => toCard(issue, index)),
    })),
  }));
}

/**
 * 把 issue 移到目标列/位置；返回新数组。
 * 目标列（含跨列的源列）都会按 0..n-1 重新编号；旧值重复/稀疏也按同一比较器归一。
 * 纯函数：调用方负责乐观更新/失败回滚。
 */
export function moveIssue(
  issues: readonly IssueRow[],
  issueId: string,
  toState: IssueState,
  toIndex: number,
): IssueRow[] {
  const target = issues.find((issue) => issue.id === issueId);
  if (!target) return [...issues];
  const fromState = target.state;
  const targetOthers = issues
    .filter((issue) => issue.state === toState && issue.id !== issueId)
    .sort(compareBoardCards);
  const clamped = Math.max(0, Math.min(toIndex, targetOthers.length));
  const nextOrder = [...targetOthers];
  nextOrder.splice(clamped, 0, { ...target, state: toState });
  const targetIndex = new Map(nextOrder.map((item, index) => [item.id, index]));

  // 跨列时源列也要去掉空档/重复，否则刷新后 sortCards 会按旧值重排出另一个顺序。
  const sourceRemaining =
    fromState === toState
      ? []
      : issues
          .filter((issue) => issue.state === fromState && issue.id !== issueId)
          .sort(compareBoardCards);
  const sourceIndex = new Map(sourceRemaining.map((item, index) => [item.id, index]));

  return issues.map((issue) => {
    if (issue.id === issueId) return { ...issue, state: toState, sortOrder: clamped };
    const inTarget = targetIndex.get(issue.id);
    if (inTarget !== undefined) return { ...issue, state: toState, sortOrder: inTarget };
    const inSource = sourceIndex.get(issue.id);
    if (inSource !== undefined) return { ...issue, sortOrder: inSource };
    return issue;
  });
}

/**
 * 把看板的乐观顺序投影到完整事项列表（含被筛选/隐藏而未显示在看板上的卡片）。
 * 受影响列统一生成 0..n-1 的 sortOrder，供一次批量持久化请求使用。
 */
export function planReorder(
  all: readonly IssueRow[],
  optimistic: readonly IssueRow[],
  states: readonly IssueState[],
): IssueRow[] {
  const byId = new Map(optimistic.map((issue) => [issue.id, issue]));
  const merged = all.map((issue) => {
    const next = byId.get(issue.id);
    return next ? { ...issue, state: next.state } : issue;
  });
  const result = [...merged];
  for (const state of new Set(states)) {
    // optimistic 数组沿用列表的优先级/更新时间顺序；整列顺序必须按看板比较器重算。
    const visibleIds = optimistic
      .filter((issue) => issue.state === state)
      .sort(compareBoardCards)
      .map((issue) => issue.id);
    const visible = new Set(visibleIds);
    const hiddenIds = merged
      .filter((issue) => issue.state === state && !visible.has(issue.id))
      .sort(compareBoardCards)
      .map((issue) => issue.id);
    const indexById = new Map([...visibleIds, ...hiddenIds].map((id, index) => [id, index]));
    for (let index = 0; index < result.length; index += 1) {
      const item = result[index];
      if (!item) continue;
      const order = indexById.get(item.id);
      if (item.state === state && order !== undefined) {
        result[index] = { ...item, sortOrder: order };
      }
    }
  }
  return result;
}

/** 拖拽落点解析：overId 可以是列（col:state）或卡片 id。 */
export function resolveDrop(
  issues: readonly IssueRow[],
  activeId: string,
  overId: string,
  pinnedIds?: ReadonlySet<string>,
): { issue: IssueRow; toState: IssueState; index: number } | null {
  const issue = issues.find((item) => item.id === activeId);
  if (!issue) return null;
  if (overId.startsWith('col:') || overId.startsWith('tail:')) {
    const toState = overId.slice(overId.indexOf(':') + 1) as IssueState;
    const cards = issues.filter((item) => item.state === toState && item.id !== activeId);
    return { issue, toState, index: cards.length };
  }
  const over = issues.find((item) => item.id === overId);
  if (!over) return null;
  const cards = issues
    .filter((item) => item.state === over.state && item.id !== activeId)
    .sort(compareBoardCards);
  // Keep the stored manual order independent of temporary pins. A drop across
  // the visual boundary goes to the nearest edge of the dragged card's group.
  if (pinnedIds && pinnedIds.has(activeId) !== pinnedIds.has(overId)) {
    const index = pinnedIds.has(activeId)
      ? cards.reduce((end, card, i) => pinnedIds.has(card.id) ? i + 1 : end, 0)
      : cards.findIndex((card) => !pinnedIds.has(card.id));
    return { issue, toState: over.state, index: index < 0 ? cards.length : index };
  }
  const index = Math.max(0, cards.findIndex((item) => item.id === over.id));
  return { issue, toState: over.state, index };
}

/** 键盘移动：左右切列，返回目标状态（已在边界返回 null）。 */
export function nextStateFor(
  state: IssueState,
  direction: -1 | 1,
  states?: readonly WorkflowState[] | null,
): IssueState | null {
  return nextStateKey(state, direction, states);
}

export function countByColumn(lane: BoardLane): Record<string, number> {
  return Object.fromEntries(lane.columns.map((column) => [column.state, column.cards.length]));
}

export function priorityLabel(priority: IssuePriority): string {
  return priority;
}
