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
    assignee?: {
        type: IssueAssigneeType;
        id: string;
        name?: string;
    } | null;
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
export declare const EMPTY_FILTERS: FilterState;
export declare const DEFAULT_VIEW: ViewConfig;
export declare const ALL_COLUMNS: readonly [{
    readonly key: "id";
    readonly label: "ID";
}, {
    readonly key: "title";
    readonly label: "标题";
}, {
    readonly key: "status";
    readonly label: "状态";
}, {
    readonly key: "labels";
    readonly label: "标签";
}, {
    readonly key: "priority";
    readonly label: "优先级";
}, {
    readonly key: "assignee";
    readonly label: "负责人";
}, {
    readonly key: "updated";
    readonly label: "更新时间";
}];
export declare const STATE_LABEL: Record<string, string>;
export declare const STATE_ORDER: IssueState[];
export declare const PRIORITY_ORDER: IssuePriority[];
export declare const PRIORITY_LABEL: Record<IssuePriority, string>;
