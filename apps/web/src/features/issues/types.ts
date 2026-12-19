/** Issue 列表视图的类型与常量：分组/排序/密度/筛选模型。 */

/** TAN-11004 返修：状态 key 由团队配置决定，旧六态只作为回退值。 */
export type IssueState = string;
export type IssuePriority = 'none' | 'low' | 'medium' | 'high' | 'urgent';
export type IssueAssigneeType = 'user' | 'agent';

export interface IssueRow {
  id: string;
  identifier: string;
  title: string;
  state: IssueState;
  priority: IssuePriority;
  assignee?: { type: IssueAssigneeType; id: string; name?: string } | null;
  labelIds?: string[];
  projectId?: string | null;
  /** TAN-11019：事项当前所属里程碑；null 表示未分配。 */
  milestoneId?: string | null;
  /** TAN-11009：来自服务端 issue 行，用于团队隔离与「已创建」筛选。 */
  teamId?: string;
  creatorType?: string;
  creatorId?: string;
  /** 乐观锁版本；优先级/标签 PATCH 必带。 */
  version?: number;
  updatedAt: string;
  createdAt: string;
  /** TAN-11008：归档事项在子事项/选择器中仍可见，但禁止新增关联。 */
  archivedAt?: string | null;
  /** manual 排序用；缺省按 updatedAt。 */
  sortOrder?: number;
  /** TAN-11022：所属团队周期。 */
  cycleId?: string | null;
  /** TAN-11021：分诊状态；undefined/null 表示非分诊项。 */
  triageState?: string | null;
  triageSource?: string | null;
  triageReason?: string | null;
}

export type GroupBy = 'status' | 'priority' | 'assignee' | 'label' | 'project' | 'none';
export type SortBy = 'manual' | 'priority' | 'updated' | 'created';
export type Density = 'compact' | 'comfortable';

export interface ViewConfig {
  groupBy: GroupBy;
  sortBy: SortBy;
  density: Density;
  /** 显示的列（列显示菜单）。 */
  columns: string[];
  filters: FilterState;
}

export interface FilterState {
  search: string;
  states: IssueState[];
  priorities: IssuePriority[];
  assigneeIds: string[];
  labelIds: string[];
  projectIds: string[];
}

export const EMPTY_FILTERS: FilterState = {
  search: '',
  states: [],
  priorities: [],
  assigneeIds: [],
  labelIds: [],
  projectIds: [],
};

export const DEFAULT_VIEW: ViewConfig = {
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
] as const;

export const STATE_LABEL: Record<string, string> = {
  backlog: '待办池',
  todo: '待办',
  in_progress: '进行中',
  in_review: '评审中',
  done: '已完成',
  canceled: '已取消',
};

export const STATE_ORDER: IssueState[] = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'canceled',
];

export const PRIORITY_ORDER: IssuePriority[] = ['urgent', 'high', 'medium', 'low', 'none'];

export const PRIORITY_LABEL: Record<IssuePriority, string> = {
  urgent: '紧急',
  high: '高',
  medium: '中',
  low: '低',
  none: '无优先级',
};
