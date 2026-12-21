/** 搜索页纯逻辑（TAN-9835）：分组、键盘导航、高亮、保存搜索、详情链接。 */
export interface SearchHit {
    issueId: string;
    identifier: string;
    title: string;
    state: string;
    priority: string;
    updatedAt: string;
    snippet: string;
    source: 'title' | 'description' | 'comment';
    group: string;
    score: number;
}
export interface SearchResponse {
    hits: SearchHit[];
    total: number;
    tookMs: number;
    groups: Array<{
        key: string;
        count: number;
    }>;
}
export interface SavedSearch {
    id: string;
    name: string;
    query: string;
    createdAt: string;
}
export declare const SAVED_SEARCH_KEY = "daex.search.saved";
/** 按 state 分组（保持服务端 groups 顺序；未知 state 归入 other）。 */
export declare function groupHits(hits: SearchHit[]): Array<{
    key: string;
    hits: SearchHit[];
}>;
/** 展平为键盘导航顺序（分组顺序 → 组内顺序）。 */
export declare function flatHits(hits: SearchHit[]): SearchHit[];
/** 键盘上下移动（循环）。 */
export declare function moveActive(current: number, delta: number, length: number): number;
/** 详情深链：`#/issues?issue=<identifier>`（列表页据此定位行）。 */
export declare function issueDetailUrl(identifier: string): string;
/** 保存搜索（同名覆盖，最多 20 条）。 */
export declare function saveSearch(storage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}, name: string, query: string, now?: () => Date): SavedSearch[];
export declare function loadSavedSearches(storage: {
    getItem(key: string): string | null;
}): SavedSearch[];
export declare function removeSavedSearch(storage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}, id: string): SavedSearch[];
