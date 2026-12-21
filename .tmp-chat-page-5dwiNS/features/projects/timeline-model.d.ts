/**
 * TAN-11018：项目时间线的纯计算层。
 *
 * 日期在服务端以带偏移的 ISO 时间戳存储；界面只使用 UTC 日历日（YYYY-MM-DD）定位，
 * 避免浏览器本地时区把同一天显示成相邻日期。里程碑联动留给 TAN-11019，本层只读取
 * 已有里程碑日期用于展示。
 */
export type TimelineRange = 'week' | 'month' | 'quarter';
export type ProjectSort = 'name' | 'target' | 'priority';
export interface ProjectFilters {
    query: string;
    state: string;
    sort: ProjectSort;
}
export interface TimelineTick {
    key: string;
    label: string;
    detail: string;
}
export interface TimelineSpan {
    range: TimelineRange;
    startKey: string;
    endKey: string;
    startMs: number;
    endMs: number;
    ticks: TimelineTick[];
    label: string;
}
export interface DateLike {
    startAt?: string | null;
    targetAt: string | null;
    state: string;
    name: string;
    priority?: string | null;
}
/** 把 ISO 时间戳或纯日期统一成 UTC 日历日；非法值视为无日期。 */
export declare function toDateKey(value: string | null | undefined): string | null;
/** 日期输入框的值按 UTC 零点写入，保证任意时区回读仍是同一天。 */
export declare function fromDateKey(key: string): string;
export declare function shiftDateKey(key: string, days: number): string;
export declare function todayKey(now?: number): string;
/** 延期规则：目标日期早于今天（UTC 日期），且项目未完成/取消。 */
export declare function isOverdueByDate(project: DateLike, today?: string): boolean;
/** 缺日期规则：未排期的项目仍保留在时间线底部的可搜索清单中。 */
export declare function missingDateReason(project: DateLike): string | null;
/** 列表与时间线共用同一套搜索/状态/排序，切换布局不会改变筛选结果。 */
export declare function filterAndSortProjects<T extends DateLike & {
    id: string;
}>(projects: readonly T[], filters: ProjectFilters): T[];
/** 锚点归一到周期起点：周一 / 月初 / 季度初。 */
export declare function normalizeAnchor(anchorKey: string, range: TimelineRange): string;
export declare function rangeSpan(anchorKey: string, range: TimelineRange): TimelineSpan;
/** 上一周期 / 下一周期；delta 为 -1 或 +1。 */
export declare function shiftRange(anchorKey: string, range: TimelineRange, delta: number): string;
export declare function positionForKey(key: string, span: TimelineSpan): number;
export interface BarGeometry {
    left: number;
    width: number;
    startKey: string;
    endKey: string;
}
/** 单点日期画成窄条；跨天日期画成区间条；右侧按包含当天计算。 */
export declare function barGeometry(project: DateLike, span: TimelineSpan): BarGeometry | null;
export declare function milestoneGeometry(targetAt: string | null | undefined, span: TimelineSpan): number | null;
export interface DependencyPair {
    id: string;
    fromId: string;
    toId: string;
}
/**
 * TAN-11016 已提供两端一致的依赖关系：blocked_by 表示对端阻塞当前项目，
 * blocks 表示当前项目阻塞对端。只保留两端都在当前筛选结果中的边。
 */
export declare function dependencyPairs(visibleIds: readonly string[], detailsById: Readonly<Record<string, {
    dependencies?: {
        items: Array<{
            id: string;
            projectId: string;
            relatedProjectId: string;
            direction: string;
        }>;
    };
}>>): DependencyPair[];
