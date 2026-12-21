/** Issue 列表视图的类型与常量：分组/排序/密度/筛选模型。 */
export const EMPTY_FILTERS = {
    search: '',
    states: [],
    priorities: [],
    assigneeIds: [],
    labelIds: [],
    projectIds: [],
};
export const DEFAULT_VIEW = {
    groupBy: 'status',
    sortBy: 'priority',
    density: 'comfortable',
    columns: ['id', 'status', 'title', 'labels', 'priority', 'assignee', 'updated'],
    filters: EMPTY_FILTERS,
};
export const ALL_COLUMNS = [
    { key: 'id', label: 'ID' },
    { key: 'title', label: '标题' },
    { key: 'status', label: '状态' },
    { key: 'labels', label: '标签' },
    { key: 'priority', label: '优先级' },
    { key: 'assignee', label: '负责人' },
    { key: 'updated', label: '更新时间' },
];
export const STATE_LABEL = {
    backlog: '待办池',
    todo: '待办',
    in_progress: '进行中',
    in_review: '评审中',
    done: '已完成',
    canceled: '已取消',
};
export const STATE_ORDER = [
    'backlog',
    'todo',
    'in_progress',
    'in_review',
    'done',
    'canceled',
];
export const PRIORITY_ORDER = ['urgent', 'high', 'medium', 'low', 'none'];
export const PRIORITY_LABEL = {
    urgent: '紧急',
    high: '高',
    medium: '中',
    low: '低',
    none: '无优先级',
};
//# sourceMappingURL=types.js.map