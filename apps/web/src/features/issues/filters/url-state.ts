import {
  DEFAULT_VIEW,
  EMPTY_FILTERS,
  type Density,
  type FilterState,
  type GroupBy,
  type IssuePriority,
  type IssueState,
  type SortBy,
  type ViewConfig,
} from '../types.ts';

/**
 * 视图状态 ⇄ URL 查询串。
 *
 * 刷新后筛选/分组/密度保持，靠的就是这里：URL 是唯一事实来源，
 * 任何视图变化都 pushState，首屏从 location.search 还原。
 * 用逗号分隔多值，空值不写进 URL，保证「干净视图 = 无参数」。
 */
export function parseFilters(params: URLSearchParams): FilterState {
  const list = (key: string): string[] => {
    const raw = params.get(key);
    return raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  };
  return {
    search: params.get('q') ?? '',
    states: list('state') as IssueState[],
    priorities: list('priority') as IssuePriority[],
    assigneeIds: list('assignee'),
    labelIds: list('label'),
    projectIds: list('project'),
  };
}

export function parseView(params: URLSearchParams): ViewConfig {
  const groupBy = (params.get('group') ?? DEFAULT_VIEW.groupBy) as GroupBy;
  const sortBy = (params.get('sort') ?? DEFAULT_VIEW.sortBy) as SortBy;
  const density = (params.get('density') ?? DEFAULT_VIEW.density) as Density;
  const columns = params.get('columns');

  return {
    groupBy: isGroupBy(groupBy) ? groupBy : DEFAULT_VIEW.groupBy,
    sortBy: isSortBy(sortBy) ? sortBy : DEFAULT_VIEW.sortBy,
    density: density === 'compact' || density === 'comfortable' ? density : DEFAULT_VIEW.density,
    columns: columns ? columns.split(',').filter(Boolean) : [...DEFAULT_VIEW.columns],
    filters: parseFilters(params),
  };
}

export function toSearchParams(view: ViewConfig): URLSearchParams {
  const params = new URLSearchParams();
  if (view.filters.search.trim()) params.set('q', view.filters.search.trim());
  if (view.filters.states.length) params.set('state', view.filters.states.join(','));
  if (view.filters.priorities.length) params.set('priority', view.filters.priorities.join(','));
  if (view.filters.assigneeIds.length) params.set('assignee', view.filters.assigneeIds.join(','));
  if (view.filters.labelIds.length) params.set('label', view.filters.labelIds.join(','));
  if (view.filters.projectIds.length) params.set('project', view.filters.projectIds.join(','));
  if (view.groupBy !== DEFAULT_VIEW.groupBy) params.set('group', view.groupBy);
  if (view.sortBy !== DEFAULT_VIEW.sortBy) params.set('sort', view.sortBy);
  if (view.density !== DEFAULT_VIEW.density) params.set('density', view.density);
  if (view.columns.join(',') !== DEFAULT_VIEW.columns.join(',')) {
    params.set('columns', view.columns.join(','));
  }
  return params;
}

const GROUP_BYS: GroupBy[] = ['status', 'priority', 'assignee', 'label', 'project', 'none'];
const SORT_BYS: SortBy[] = ['manual', 'priority', 'updated', 'created'];

function isGroupBy(value: string): value is GroupBy {
  return (GROUP_BYS as string[]).includes(value);
}

function isSortBy(value: string): value is SortBy {
  return (SORT_BYS as string[]).includes(value);
}

export function defaultFilters(): FilterState {
  return { ...EMPTY_FILTERS };
}