import { type FilterState, type ViewConfig } from '../types.ts';
/**
 * 视图状态 ⇄ URL 查询串。
 *
 * 刷新后筛选/分组/密度保持，靠的就是这里：URL 是唯一事实来源，
 * 任何视图变化都 pushState，首屏从 location.search 还原。
 * 用逗号分隔多值，空值不写进 URL，保证「干净视图 = 无参数」。
 */
export declare function parseFilters(params: URLSearchParams): FilterState;
export declare function parseView(params: URLSearchParams): ViewConfig;
export declare function toSearchParams(view: ViewConfig): URLSearchParams;
export declare function defaultFilters(): FilterState;
