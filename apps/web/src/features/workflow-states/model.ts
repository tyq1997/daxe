/**
 * TAN-11004：按团队状态配置驱动列表/看板/进度/指派。
 * 配置缺失时退回内置六态，保证旧页面与未配置团队仍能工作。
 */
import { STATE_LABEL, STATE_ORDER, type IssueState } from '../issues/types.ts';
import type { WorkflowState, WorkflowStateCategory } from './types.ts';

const LEGACY_CATEGORY: Record<IssueState, WorkflowStateCategory> = {
  backlog: 'backlog',
  todo: 'unstarted',
  in_progress: 'started',
  in_review: 'started',
  done: 'completed',
  canceled: 'canceled',
};

const DEFAULT_COLORS: Record<string, string> = {
  backlog: '#8A8F98',
  todo: '#6B6B72',
  in_progress: '#F2C94C',
  in_review: '#5E6AD2',
  done: '#27AE60',
  canceled: '#EB5757',
};

export const LEGACY_STATES: WorkflowState[] = STATE_ORDER.map((key, position) => ({
  id: `legacy-${key}`,
  teamId: 'legacy',
  key,
  name: STATE_LABEL[key] ?? key,
  category: LEGACY_CATEGORY[key] ?? 'unstarted',
  position,
  color: DEFAULT_COLORS[key] ?? '#6B6B72',
  isActive: true,
  isDefault: key === 'backlog',
  replacesKey: null,
  version: 1,
}));

/** 启用中的状态，按团队配置顺序；无配置时返回内置六态。 */
export function activeStates(states?: readonly WorkflowState[] | null): WorkflowState[] {
  if (!states || states.length === 0) return LEGACY_STATES;
  const active = states.filter((state) => state.isActive);
  return active.length > 0
    ? [...active].sort((a, b) => a.position - b.position || a.key.localeCompare(b.key))
    : LEGACY_STATES;
}

export function stateRank(states?: readonly WorkflowState[] | null): string[] {
  return activeStates(states).map((state) => state.key);
}

const DEFAULT_ENGLISH: Record<string, string> = {
  backlog: 'backlog', todo: 'todo', in_progress: 'in progress',
  in_review: 'in review', done: 'done', canceled: 'canceled',
};

export function workflowStateName(key: string, name?: string): string {
  if (name && name.trim().toLowerCase() !== DEFAULT_ENGLISH[key]) return name;
  return STATE_LABEL[key] ?? name ?? key;
}

export function stateLabel(key: string, states?: readonly WorkflowState[] | null): string {
  return workflowStateName(key, activeStates(states).find((state) => state.key === key)?.name);
}

export function stateCategory(key: string, states?: readonly WorkflowState[] | null): WorkflowStateCategory {
  return activeStates(states).find((state) => state.key === key)?.category ?? LEGACY_CATEGORY[key as IssueState] ?? 'unstarted';
}

export function isCompletedState(key: string, states?: readonly WorkflowState[] | null): boolean {
  return stateCategory(key, states) === 'completed';
}

export function isCanceledState(key: string, states?: readonly WorkflowState[] | null): boolean {
  return stateCategory(key, states) === 'canceled';
}

/** 看板列：列顺序与列名都来自团队配置。 */
export function boardColumns(
  states?: readonly WorkflowState[] | null,
): Array<{ state: IssueState; label: string; color: string }> {
  return activeStates(states).map((state) => ({
    state: state.key as IssueState,
    label: workflowStateName(state.key, state.name),
    color: state.color,
  }));
}

/** 键盘左右移动：按团队列顺序，停用状态不会成为落点。 */
export function nextStateKey(
  key: string,
  direction: -1 | 1,
  states?: readonly WorkflowState[] | null,
): IssueState | null {
  const columns = boardColumns(states);
  const index = columns.findIndex((column) => column.state === key);
  if (index < 0) return null;
  return columns[index + direction]?.state ?? null;
}
