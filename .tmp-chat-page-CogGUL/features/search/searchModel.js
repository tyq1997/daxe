/** 搜索页纯逻辑（TAN-9835）：分组、键盘导航、高亮、保存搜索、详情链接。 */
export const SAVED_SEARCH_KEY = 'daex.search.saved';
/** 按 state 分组（保持服务端 groups 顺序；未知 state 归入 other）。 */
export function groupHits(hits) {
    const order = [];
    const map = new Map();
    for (const hit of hits) {
        const key = hit.group || 'other';
        if (!map.has(key)) {
            map.set(key, []);
            order.push(key);
        }
        map.get(key).push(hit);
    }
    return order.map((key) => ({ key, hits: map.get(key) }));
}
/** 展平为键盘导航顺序（分组顺序 → 组内顺序）。 */
export function flatHits(hits) {
    return groupHits(hits).flatMap((group) => group.hits);
}
/** 键盘上下移动（循环）。 */
export function moveActive(current, delta, length) {
    if (length <= 0)
        return -1;
    const next = current + delta;
    if (next < 0)
        return length - 1;
    if (next >= length)
        return 0;
    return next;
}
/** 详情深链：`#/issues?issue=<identifier>`（列表页据此定位行）。 */
export function issueDetailUrl(identifier) {
    return `#/issues?issue=${encodeURIComponent(identifier)}`;
}
/** 保存搜索（同名覆盖，最多 20 条）。 */
export function saveSearch(storage, name, query, now = () => new Date()) {
    const trimmed = name.trim();
    if (!trimmed || !query.trim())
        return loadSavedSearches(storage);
    const list = loadSavedSearches(storage).filter((item) => item.name !== trimmed);
    list.unshift({
        id: `saved-${trimmed}`,
        name: trimmed,
        query: query.trim(),
        createdAt: now().toISOString(),
    });
    const capped = list.slice(0, 20);
    storage.setItem(SAVED_SEARCH_KEY, JSON.stringify(capped));
    return capped;
}
export function loadSavedSearches(storage) {
    try {
        const raw = storage.getItem(SAVED_SEARCH_KEY);
        if (!raw)
            return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    }
    catch {
        return [];
    }
}
export function removeSavedSearch(storage, id) {
    const next = loadSavedSearches(storage).filter((item) => item.id !== id);
    storage.setItem(SAVED_SEARCH_KEY, JSON.stringify(next));
    return next;
}
//# sourceMappingURL=searchModel.js.map