/**
 * TAN-11091：项目筛选状态的可序列化内部路由参数。
 *
 * URL 是唯一事实来源；容器 dataset 只用于兼容旧调用方，不再作为刷新后的状态。
 * 参数刻意与原型一致：tab / view / m。旧链接中的 milestone、milestoneId、
 * layout、data-milestone-filter 也会按 ID 读取并归一化到规范参数。
 */

export const NO_MILESTONE_FILTER = '__none__';

export type ProjectViewTab = 'overview' | 'updates' | 'issues' | 'cost';
export type ProjectIssueLayout = 'board' | 'list';
export const DEFAULT_PROJECT_ISSUE_LAYOUT: ProjectIssueLayout = 'list';
/** 空串表示「全部」；__none__ 表示「无里程碑」；其余为里程碑 ID。 */
export type ProjectMilestoneFilter = string;

export interface ProjectViewState {
  tab: ProjectViewTab;
  layout: ProjectIssueLayout;
  filter: ProjectMilestoneFilter;
}

type MilestoneLike = { id: string };

/**
 * 项目内允许跨标签/筛选继承的上下文参数。只白名单 teamId（建单上下文）与
 * update（TAN-11090 动态深链的稳定 ID），不继承 returnTo 等任意外部地址，
 * 避免把用户带出应用。返回项目动态时由 updateBackHref 显式清除 update。
 */
const ALLOWED_PROJECT_CONTEXT_KEYS = ['teamId', 'update'] as const;

function first(params: URLSearchParams, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = params.get(key);
    if (value !== null && value !== '') return value;
  }
  return null;
}

function tabValue(raw: string | null): ProjectViewTab {
  return raw === 'updates' || raw === 'issues' || raw === 'cost' ? raw : 'overview';
}

function layoutValue(raw: string | null): ProjectIssueLayout {
  return raw === 'board' ? 'board' : DEFAULT_PROJECT_ISSUE_LAYOUT;
}

/** 旧值 all / none / __none__ / 空值均可读；其他值一律按里程碑 ID 原样保留。 */
export function normalizeMilestoneValue(raw: string | null | undefined): ProjectMilestoneFilter {
  const value = (raw ?? '').trim();
  if (!value || value === 'all' || value === '*') return '';
  if (value === 'none' || value === NO_MILESTONE_FILTER) return NO_MILESTONE_FILTER;
  return value;
}

export function parseProjectViewState(search: string): ProjectViewState {
  const params = new URLSearchParams(search.replace(/^\?/, ''));
  return {
    tab: tabValue(params.get('tab')),
    layout: layoutValue(first(params, ['view', 'layout'])),
    filter: normalizeMilestoneValue(first(params, ['m', 'milestone', 'milestoneId', 'data-milestone-filter'])),
  };
}

/** 默认值不写入 URL，保证旧链接 `#/project/:id` 仍是干净的初始视图。 */
export function serializeProjectViewState(state: ProjectViewState): string {
  const params = new URLSearchParams();
  if (state.tab !== 'overview') params.set('tab', state.tab);
  if (state.layout !== DEFAULT_PROJECT_ISSUE_LAYOUT) params.set('view', state.layout);
  if (state.filter) params.set('m', state.filter);
  return params.toString();
}

export function projectHashWithState(
  currentHash: string,
  projectId: string,
  state: ProjectViewState,
): string {
  const hash = currentHash || '#/';
  const question = hash.indexOf('?');
  const pathPart = question >= 0 ? hash.slice(0, question) : hash;
  const queryPart = question >= 0 ? hash.slice(question + 1) : '';
  const path = pathPart.startsWith('#/project/')
    ? pathPart
    : `#/project/${encodeURIComponent(projectId)}`;
  const previous = new URLSearchParams(queryPart);
  const params = new URLSearchParams();
  for (const key of ALLOWED_PROJECT_CONTEXT_KEYS) {
    const value = previous.get(key);
    if (value) params.set(key, value);
  }
  const canonical = serializeProjectViewState(state);
  if (canonical) {
    for (const [key, value] of new URLSearchParams(canonical)) params.set(key, value);
  }
  const query = params.toString();
  return `${path}${query ? `?${query}` : ''}`;
}

export function buildProjectHash(projectId: string, state: ProjectViewState): string {
  return projectHashWithState('', projectId, state);
}

/** 删除、跨项目 ID、旧链接指向不存在里程碑时回退到「全部」。 */
export function normalizeProjectViewState(
  state: ProjectViewState,
  milestones: readonly MilestoneLike[],
): { state: ProjectViewState; changed: boolean } {
  if (
    state.filter &&
    state.filter !== NO_MILESTONE_FILTER &&
    !milestones.some((item) => item.id === state.filter)
  ) {
    return { state: { ...state, filter: '' }, changed: true };
  }
  return { state, changed: false };
}

/** 从当前项目 hash 读取允许继承的上下文（目前只有 teamId）。 */
export function projectContextFromHash(hash: string): { teamId?: string } {
  const question = hash.indexOf('?');
  const params = new URLSearchParams(question >= 0 ? hash.slice(question + 1) : '');
  const teamId = params.get('teamId');
  return teamId ? { teamId } : {};
}

export interface ProjectIssueLink {
  identifier: string;
  teamId?: string | null;
  /** 事项自身归属的里程碑，与来源项目筛选（m）分开编码。 */
  issueMilestoneId?: string | null;
}

/**
 * 项目问题 → 事项详情。来源项目范围（m）、布局（view）与建单上下文（teamId）
 * 单独编码；事项自身归属写 issueMilestoneId，不再污染筛选解析。
 * 全部范围显式写 m=all，保证 parseProjectViewState 能还原「全部」而非事项归属。
 * 不接收 returnTo 等任意外部地址。
 */
export function projectIssueHref(
  issue: ProjectIssueLink,
  projectId: string,
  state: ProjectViewState,
  context: { teamId?: string | null } = {},
): string {
  const params = new URLSearchParams();
  params.set('issue', issue.identifier);
  const teamId = issue.teamId ?? context.teamId;
  if (teamId) params.set('teamId', teamId);
  params.set('projectId', projectId);
  if (issue.issueMilestoneId) params.set('issueMilestoneId', issue.issueMilestoneId);
  params.set('fromProject', '1');
  const scoped = { ...state, tab: 'issues' as const };
  const query = serializeProjectViewState(scoped);
  if (query) {
    for (const [key, value] of new URLSearchParams(query)) params.set(key, value);
  }
  if (!scoped.filter) params.set('m', 'all');
  return `#/issues?${params.toString()}`;
}
