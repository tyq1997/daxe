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

const DAY_MS = 86_400_000;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

function utcMs(key: string): number {
  const ms = Date.parse(`${key}T00:00:00.000Z`);
  return Number.isNaN(ms) ? Number.NaN : ms;
}

/** 把 ISO 时间戳或纯日期统一成 UTC 日历日；非法值视为无日期。 */
export function toDateKey(value: string | null | undefined): string | null {
  if (!value) return null;
  if (DATE_KEY.test(value)) {
    return Number.isNaN(utcMs(value)) ? null : value;
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

/** 日期输入框的值按 UTC 零点写入，保证任意时区回读仍是同一天。 */
export function fromDateKey(key: string): string {
  return `${key}T00:00:00.000Z`;
}

export function shiftDateKey(key: string, days: number): string {
  return new Date(utcMs(key) + days * DAY_MS).toISOString().slice(0, 10);
}

export function todayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

function addMonths(key: string, months: number): string {
  const date = new Date(utcMs(key));
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date.toISOString().slice(0, 10);
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

/** 延期规则：目标日期早于今天（UTC 日期），且项目未完成/取消。 */
export function isOverdueByDate(project: DateLike, today = todayKey()): boolean {
  const target = toDateKey(project.targetAt);
  if (!target) return false;
  if (['done', 'completed', 'canceled'].includes(project.state)) return false;
  return target < today;
}

/** 缺日期规则：未排期的项目仍保留在时间线底部的可搜索清单中。 */
export function missingDateReason(project: DateLike): string | null {
  const start = toDateKey(project.startAt);
  const target = toDateKey(project.targetAt);
  if (!start && !target) return '缺少开始日期与目标日期';
  if (!start) return '缺少开始日期';
  if (!target) return '缺少目标日期';
  return null;
}

/** 列表与时间线共用同一套搜索/状态/排序，切换布局不会改变筛选结果。 */
export function filterAndSortProjects<T extends DateLike & { id: string }>(
  projects: readonly T[],
  filters: ProjectFilters,
): T[] {
  const query = filters.query.trim().toLocaleLowerCase();
  const visible = projects.filter((project) =>
    (!query || project.name.toLocaleLowerCase().includes(query))
    && (filters.state === 'all' || project.state === filters.state));
  const priorityRank: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 };
  return visible.sort((left, right) => {
    if (filters.sort === 'target') {
      return (toDateKey(left.targetAt) ?? '9999-12-31').localeCompare(toDateKey(right.targetAt) ?? '9999-12-31')
        || left.name.localeCompare(right.name, 'zh-CN');
    }
    if (filters.sort === 'priority') {
      return (priorityRank[left.priority ?? 'none'] ?? 4) - (priorityRank[right.priority ?? 'none'] ?? 4)
        || left.name.localeCompare(right.name, 'zh-CN');
    }
    return left.name.localeCompare(right.name, 'zh-CN');
  });
}

function spanFromBounds(range: TimelineRange, startKey: string, endKey: string, ticks: TimelineTick[], label: string): TimelineSpan {
  return {
    range,
    startKey,
    endKey: shiftDateKey(endKey, -1),
    startMs: utcMs(startKey),
    endMs: utcMs(endKey),
    ticks,
    label,
  };
}

/** 锚点归一到周期起点：周一 / 月初 / 季度初。 */
export function normalizeAnchor(anchorKey: string, range: TimelineRange): string {
  const key = toDateKey(anchorKey) ?? todayKey();
  if (range === 'week') {
    const weekday = new Date(utcMs(key)).getUTCDay();
    return shiftDateKey(key, -((weekday + 6) % 7));
  }
  if (range === 'month') return `${key.slice(0, 7)}-01`;
  const month = Number(key.slice(5, 7)) - 1;
  return `${key.slice(0, 4)}-${String(Math.floor(month / 3) * 3 + 1).padStart(2, '0')}-01`;
}

export function rangeSpan(anchorKey: string, range: TimelineRange): TimelineSpan {
  const startKey = normalizeAnchor(anchorKey, range);
  if (range === 'week') {
    const ticks = Array.from({ length: 7 }, (_, index) => {
      const key = shiftDateKey(startKey, index);
      return { key, label: ['一', '二', '三', '四', '五', '六', '日'][index] ?? '', detail: key.slice(5) };
    });
    const endKey = shiftDateKey(startKey, 7);
    return spanFromBounds(range, startKey, endKey, ticks, `${startKey} ~ ${shiftDateKey(endKey, -1)}`);
  }
  if (range === 'month') {
    const nextMonth = addMonths(startKey, 1);
    const ticks: TimelineTick[] = [];
    for (let cursor = startKey; cursor < nextMonth; cursor = shiftDateKey(cursor, 7)) {
      ticks.push({ key: cursor, label: `W${ticks.length + 1}`, detail: cursor.slice(5) });
    }
    return spanFromBounds(range, startKey, nextMonth, ticks, startKey.slice(0, 7));
  }
  const nextQuarter = addMonths(startKey, 3);
  const ticks = Array.from({ length: 3 }, (_, index) => {
    const key = addMonths(startKey, index);
    return { key, label: `${Number(key.slice(5, 7))}月`, detail: key.slice(0, 4) };
  });
  return spanFromBounds(range, startKey, nextQuarter, ticks, `${startKey.slice(0, 7)} ~ ${shiftDateKey(nextQuarter, -1).slice(0, 7)}`);
}

/** 上一周期 / 下一周期；delta 为 -1 或 +1。 */
export function shiftRange(anchorKey: string, range: TimelineRange, delta: number): string {
  const start = normalizeAnchor(anchorKey, range);
  if (range === 'week') return shiftDateKey(start, delta * 7);
  return normalizeAnchor(addMonths(start, delta * (range === 'quarter' ? 3 : 1)), range);
}

export function positionForKey(key: string, span: TimelineSpan): number {
  const ms = utcMs(key);
  if (Number.isNaN(ms)) return 0;
  return clampPercent(((ms - span.startMs) / (span.endMs - span.startMs)) * 100);
}

export interface BarGeometry {
  left: number;
  width: number;
  startKey: string;
  endKey: string;
}

/** 单点日期画成窄条；跨天日期画成区间条；右侧按包含当天计算。 */
export function barGeometry(project: DateLike, span: TimelineSpan): BarGeometry | null {
  const start = toDateKey(project.startAt) ?? toDateKey(project.targetAt);
  if (!start) return null;
  const end = toDateKey(project.targetAt) ?? start;
  const left = positionForKey(start, span);
  const right = positionForKey(shiftDateKey(end, 1), span);
  return { left, width: Math.max(1.5, right - left), startKey: start, endKey: end };
}

export function milestoneGeometry(targetAt: string | null | undefined, span: TimelineSpan): number | null {
  const key = toDateKey(targetAt);
  return key ? positionForKey(key, span) : null;
}

export interface DependencyPair {
  id: string;
  fromId: string;
  toId: string;
}

/**
 * TAN-11016 已提供两端一致的依赖关系：blocked_by 表示对端阻塞当前项目，
 * blocks 表示当前项目阻塞对端。只保留两端都在当前筛选结果中的边。
 */
export function dependencyPairs(
  visibleIds: readonly string[],
  detailsById: Readonly<Record<string, { dependencies?: { items: Array<{ id: string; projectId: string; relatedProjectId: string; direction: string }> } }>>,
): DependencyPair[] {
  const visible = new Set(visibleIds);
  const pairs: DependencyPair[] = [];
  const seen = new Set<string>();
  for (const id of visibleIds) {
    for (const edge of detailsById[id]?.dependencies?.items ?? []) {
      const fromId = edge.direction === 'blocked_by' ? edge.relatedProjectId : edge.projectId;
      const toId = edge.direction === 'blocked_by' ? edge.projectId : edge.relatedProjectId;
      if (!visible.has(fromId) || !visible.has(toId)) continue;
      const key = `${fromId}->${toId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ id: edge.id, fromId, toId });
    }
  }
  return pairs;
}
