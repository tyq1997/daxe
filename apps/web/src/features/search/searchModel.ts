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
  groups: Array<{ key: string; count: number }>;
}

export interface SavedSearch {
  id: string;
  name: string;
  query: string;
  createdAt: string;
}

export const SAVED_SEARCH_KEY = 'daex.search.saved';

/** 按 state 分组（保持服务端 groups 顺序；未知 state 归入 other）。 */
export function groupHits(hits: SearchHit[]): Array<{ key: string; hits: SearchHit[] }> {
  const order: string[] = [];
  const map = new Map<string, SearchHit[]>();
  for (const hit of hits) {
    const key = hit.group || 'other';
    if (!map.has(key)) {
      map.set(key, []);
      order.push(key);
    }
    map.get(key)!.push(hit);
  }
  return order.map((key) => ({ key, hits: map.get(key)! }));
}

/** 展平为键盘导航顺序（分组顺序 → 组内顺序）。 */
export function flatHits(hits: SearchHit[]): SearchHit[] {
  return groupHits(hits).flatMap((group) => group.hits);
}

/** 键盘上下移动（循环）。 */
export function moveActive(current: number, delta: number, length: number): number {
  if (length <= 0) return -1;
  const next = current + delta;
  if (next < 0) return length - 1;
  if (next >= length) return 0;
  return next;
}

/** 详情深链：`#/issues?issue=<identifier>`（列表页据此定位行）。 */
export function issueDetailUrl(identifier: string): string {
  return `#/issues?issue=${encodeURIComponent(identifier)}`;
}

/** 保存搜索（同名覆盖，最多 20 条）。 */
export function saveSearch(
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void },
  name: string,
  query: string,
  now: () => Date = () => new Date(),
): SavedSearch[] {
  const trimmed = name.trim();
  if (!trimmed || !query.trim()) return loadSavedSearches(storage);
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

export function loadSavedSearches(storage: {
  getItem(key: string): string | null;
}): SavedSearch[] {
  try {
    const raw = storage.getItem(SAVED_SEARCH_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as SavedSearch[]) : [];
  } catch {
    return [];
  }
}

export function removeSavedSearch(
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void },
  id: string,
): SavedSearch[] {
  const next = loadSavedSearches(storage).filter((item) => item.id !== id);
  storage.setItem(SAVED_SEARCH_KEY, JSON.stringify(next));
  return next;
}