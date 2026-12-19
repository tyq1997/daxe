import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { actorTeamIds, projectTeamIds, type ProjectActor } from './teams.ts';

type Sqlite = DbHandle['sqlite'];

export const DEFAULT_PROGRESS_TIMEZONE = 'Asia/Shanghai';
export const MAX_PROGRESS_DAYS = 366;

/** 测试专用固定时钟；生产始终用真实 UTC 时间。 */
let testClock: (() => string) | null = null;
export function setProgressClockForTests(clock: (() => string) | null): void {
  testClock = clock;
}
export function progressNow(): string {
  return testClock ? testClock() : new Date().toISOString();
}

export class ProgressHistoryError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND';

  constructor(code: 'VALIDATION' | 'NOT_FOUND', message: string) {
    super(message);
    this.code = code;
  }
}

export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year = 0, month = 0, day = 0] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function isValidTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
/** 事件时间戳（UTC）→ 查询时区的本地日期，用于日期边界而不补造任何值。 */
function localDate(iso: string, timezone: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso.slice(0, 10);
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatters.set(timezone, formatter);
  }
  const parts = formatter.formatToParts(new Date(time));
  const year = parts.find((part) => part.type === 'year')?.value ?? '0000';
  const month = parts.find((part) => part.type === 'month')?.value ?? '01';
  const day = parts.find((part) => part.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

function legacyCategory(state: string): string {
  if (state === 'in_progress' || state === 'in_review') return 'started';
  if (state === 'done') return 'completed';
  if (state === 'canceled') return 'canceled';
  return 'unstarted';
}

/** 工作流自定义状态按 category 计数；与 projects.service.ts 的当前统计口径一致。 */
export function progressCategory(sqlite: Sqlite, teamId: string, state: string): string {
  const row = sqlite
    .prepare('SELECT category FROM workflow_states WHERE team_id = ? AND key = ?')
    .get(teamId, state) as { category: string } | undefined;
  return row?.category ?? legacyCategory(state);
}

export interface ProgressIssueState {
  id: string;
  teamId: string;
  projectId: string | null;
  milestoneId: string | null;
  state: string;
  archivedAt?: string | null;
  deleted?: boolean;
}

export interface ProgressActor {
  type: string;
  id: string;
}

/**
 * 在同一事务内追加一条真实状态快照；previous_* 记录移出范围，供跨项目/里程碑回放。
 * seq 按事务内单调递增的提交序号分配，确保同一毫秒连续写入的回放顺序稳定且可重放，
 * 不依赖随机 UUID 的字典序。
 */
export function recordProgressEvent(
  sqlite: Sqlite,
  issue: ProgressIssueState,
  kind: string,
  actor?: ProgressActor | null,
  occurredAt: string = progressNow(),
  previous?: { projectId?: string | null; milestoneId?: string | null } | null,
): void {
  const { next: seq } = sqlite
    .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM project_progress_events')
    .get() as { next: number };
  // previous 未给出的字段表示「未发生归属变化」，真实前置归属就是当前归属；
  // 显式 null 表示事项原本就不属于该范围（例如从「未分配里程碑」移出）。
  const previousProjectId = previous == null || previous.projectId === undefined
    ? issue.projectId
    : previous.projectId;
  const previousMilestoneId = previous == null || previous.milestoneId === undefined
    ? issue.milestoneId
    : previous.milestoneId;
  sqlite
    .prepare(
      `INSERT INTO project_progress_events (
         id, issue_id, team_id, project_id, previous_project_id,
         milestone_id, previous_milestone_id, state_category,
         archived, deleted, occurred_at, seq, kind, actor_type, actor_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      randomUUID(),
      issue.id,
      issue.teamId,
      issue.projectId,
      previousProjectId,
      issue.milestoneId,
      previousMilestoneId,
      progressCategory(sqlite, issue.teamId, issue.state),
      issue.archivedAt ? 1 : 0,
      issue.deleted ? 1 : 0,
      occurredAt,
      seq,
      kind,
      actor?.type ?? null,
      actor?.id ?? null,
    );
}

/** 批量变更（移除团队、删除里程碑/项目、状态停用）后为受影响事项补记快照。 */
export function recordProgressEventsForRows(
  sqlite: Sqlite,
  rows: ProgressIssueState[],
  kind: string,
  actor?: ProgressActor | null,
  occurredAt: string = progressNow(),
  previous?: (row: ProgressIssueState) => { projectId?: string | null; milestoneId?: string | null } | null,
): void {
  for (const row of rows) {
    recordProgressEvent(sqlite, row, kind, actor, occurredAt, previous?.(row) ?? null);
  }
}

export interface ProgressCounts {
  total: number;
  done: number;
  started: number;
  canceled: number;
  progressPercent: number;
}

/**
 * measured：当天有真实事件作用于该范围，数值就是当天实测结果。
 * continued：当天没有事件，数值沿用上一次实测；measuredAt 指向那次实测的 UTC 时刻。
 * 覆盖之前与查询时区的未来日不产出点（无覆盖 / 不预测）。
 */
export type ProgressMeasurement = 'measured' | 'continued';

export interface ProgressPoint extends ProgressCounts {
  date: string;
  measurement: ProgressMeasurement;
  measuredAt: string | null;
}

export interface ProgressScope {
  key: string;
  type: 'project' | 'milestone' | 'unassigned';
  id: string | null;
  name: string;
  coverageStart: string | null;
  partialCoverage: boolean;
  points: ProgressPoint[];
  current: ProgressCounts;
}

export interface ProgressHistory {
  projectId: string;
  timezone: string;
  from: string;
  to: string;
  generatedAt: string;
  coverageStart: string | null;
  partialCoverage: boolean;
  coverageNote: string | null;
  scopes: ProgressScope[];
}

export interface ProgressHistoryQuery {
  projectId: string;
  from: string;
  to: string;
  timezone?: string;
  milestoneId?: string;
  groupBy?: 'milestone';
  viewer?: ProjectActor | null;
}

interface EventRow {
  id: string;
  issue_id: string;
  team_id: string;
  project_id: string | null;
  previous_project_id: string | null;
  milestone_id: string | null;
  previous_milestone_id: string | null;
  state_category: string;
  archived: number;
  deleted: number;
  occurred_at: string;
  seq: number;
  kind: string;
  day: string;
}

interface ScopeDef {
  key: string;
  type: ProgressScope['type'];
  id: string | null;
  name: string;
  milestoneId?: string;
}

function countsOf(rows: Map<string, EventRow>, scope: ScopeDef, projectId: string): ProgressCounts {
  let done = 0;
  let started = 0;
  let canceled = 0;
  let total = 0;
  for (const row of rows.values()) {
    if (row.deleted || row.archived || row.project_id !== projectId) continue;
    if (scope.type === 'unassigned' && row.milestone_id !== null) continue;
    if (scope.type === 'milestone' && row.milestone_id !== scope.id) continue;
    total += 1;
    if (row.state_category === 'completed') done += 1;
    else if (row.state_category === 'started') started += 1;
    else if (row.state_category === 'canceled') canceled += 1;
  }
  total = Math.max(0, total - canceled);
  done = Math.min(total, done);
  return {
    total,
    done,
    started,
    canceled,
    progressPercent: total > 0 ? Math.round((done / total) * 100) : 0,
  };
}

/** 当前统计直接读事项表，口径与 ProjectService.counters 一致，用于和最新序列点对比。 */
function liveCounts(
  sqlite: Sqlite,
  projectId: string,
  scope: ScopeDef,
  teamIds: string[] | null,
): ProgressCounts {
  const where = ['i.project_id = ?', 'i.archived_at IS NULL'];
  const params: unknown[] = [projectId];
  if (scope.type === 'unassigned') where.push('i.milestone_id IS NULL');
  if (scope.type === 'milestone') {
    where.push('i.milestone_id = ?');
    params.push(scope.id);
  }
  if (teamIds !== null) {
    if (teamIds.length === 0) {
      return { total: 0, done: 0, started: 0, canceled: 0, progressPercent: 0 };
    }
    where.push(`i.team_id IN (${teamIds.map(() => '?').join(', ')})`);
    params.push(...teamIds);
  }
  const row = sqlite
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN COALESCE(ws.category, CASE i.state WHEN 'done' THEN 'completed' WHEN 'canceled' THEN 'canceled' ELSE 'unstarted' END) = 'completed' THEN 1 ELSE 0 END) AS done,
         SUM(CASE WHEN COALESCE(ws.category, CASE WHEN i.state IN ('in_progress', 'in_review') THEN 'started' ELSE 'unstarted' END) = 'started' THEN 1 ELSE 0 END) AS started,
         SUM(CASE WHEN COALESCE(ws.category, CASE WHEN i.state = 'canceled' THEN 'canceled' ELSE 'unstarted' END) = 'canceled' THEN 1 ELSE 0 END) AS canceled
       FROM issues i
       LEFT JOIN workflow_states ws ON ws.team_id = i.team_id AND ws.key = i.state
       WHERE ${where.join(' AND ')}`,
    )
    .get(...params) as { total: number; done: number | null; started: number | null; canceled: number | null };
  const canceled = row.canceled ?? 0;
  const total = Math.max(0, (row.total ?? 0) - canceled);
  const done = Math.min(total, row.done ?? 0);
  return {
    total,
    done,
    started: row.started ?? 0,
    canceled,
    progressPercent: total > 0 ? Math.round((done / total) * 100) : 0,
  };
}

function visibleTeamIds(
  sqlite: Sqlite,
  projectId: string,
  viewer?: ProjectActor | null,
): string[] | null {
  if (!viewer || viewer.admin) return null;
  const owners = projectTeamIds(sqlite, projectId);
  if (owners.length === 0) return null;
  const allowed = new Set(actorTeamIds(viewer));
  return owners.filter((teamId) => allowed.has(teamId));
}

/**
 * TAN-11092：按项目/里程碑回放真实状态快照，返回有界日期内的测量点。
 * 覆盖日期只按影响当前范围的事件计算；覆盖之前与未来日不产出点，也不推测、不回填。
 */
export function buildProgressHistory(
  sqlite: Sqlite,
  query: ProgressHistoryQuery,
): ProgressHistory {
  const { projectId, from, to } = query;
  const timezone = query.timezone ?? DEFAULT_PROGRESS_TIMEZONE;
  if (!isIsoDate(from) || !isIsoDate(to)) {
    throw new ProgressHistoryError('VALIDATION', 'from/to 必须是 YYYY-MM-DD');
  }
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (end < start) throw new ProgressHistoryError('VALIDATION', 'from 不能晚于 to');
  const days = Math.floor((end - start) / 86_400_000) + 1;
  if (days > MAX_PROGRESS_DAYS) {
    throw new ProgressHistoryError('VALIDATION', `日期范围不能超过 ${MAX_PROGRESS_DAYS} 天`);
  }
  if (!isValidTimezone(timezone)) {
    throw new ProgressHistoryError('VALIDATION', `未知时区：${timezone}`);
  }
  const project = sqlite
    .prepare('SELECT id, name FROM projects WHERE id = ?')
    .get(projectId) as { id: string; name: string } | undefined;
  if (!project) throw new ProgressHistoryError('NOT_FOUND', `项目不存在：${projectId}`);

  const milestones = sqlite
    .prepare('SELECT id, name FROM milestones WHERE project_id = ? ORDER BY position, created_at, id')
    .all(projectId) as Array<{ id: string; name: string }>;
  let scopes: ScopeDef[];
  if (query.groupBy === 'milestone') {
    scopes = [
      ...milestones.map((milestone) => ({
        key: `milestone:${milestone.id}`,
        type: 'milestone' as const,
        id: milestone.id,
        name: milestone.name,
        milestoneId: milestone.id,
      })),
      { key: 'milestone:__none__', type: 'unassigned' as const, id: null, name: '未分配里程碑' },
    ];
  } else if (query.milestoneId) {
    const milestone = milestones.find((item) => item.id === query.milestoneId);
    if (!milestone) {
      throw new ProgressHistoryError('NOT_FOUND', `里程碑不属于项目：${query.milestoneId}`);
    }
    scopes = [{
      key: `milestone:${milestone.id}`,
      type: 'milestone',
      id: milestone.id,
      name: milestone.name,
      milestoneId: milestone.id,
    }];
  } else {
    scopes = [{ key: 'project', type: 'project', id: projectId, name: project.name }];
  }

  const teamIds = visibleTeamIds(sqlite, projectId, query.viewer);
  const issueIds = sqlite
    .prepare(
      `SELECT DISTINCT issue_id AS id FROM project_progress_events
        WHERE project_id = ? OR previous_project_id = ?`,
    )
    .all(projectId, projectId) as Array<{ id: string }>;
  const events: EventRow[] = [];
  if (issueIds.length > 0) {
    const placeholders = issueIds.map(() => '?').join(', ');
    const rows = sqlite
      .prepare(
        `SELECT id, issue_id, team_id, project_id, previous_project_id,
                milestone_id, previous_milestone_id, state_category,
                archived, deleted, occurred_at,
                COALESCE(seq, rowid) AS seq, kind
           FROM project_progress_events
          WHERE issue_id IN (${placeholders})
          ORDER BY occurred_at, seq`,
      )
      .all(...issueIds.map((item) => item.id)) as EventRow[];
    for (const row of rows) {
      if (teamIds !== null && !teamIds.includes(row.team_id)) continue;
      events.push({ ...row, day: localDate(row.occurred_at, timezone) });
    }
  }

  const today = localDate(progressNow(), timezone);
  const effectiveTo = to < today ? to : today;
  // 请求区间必须与实际可测日期（查询时区的今天之前）有交集，否则不能把未来的 from 当作覆盖起点。
  const hasMeasurableRange = from <= effectiveTo;

  /** 移出与移入都是对各自范围的真实测：previous_* 是被移出的范围，project/milestone 是移入范围。 */
  const affectsScope = (row: EventRow, scope: ScopeDef): boolean => {
    if (scope.type === 'project') {
      return row.project_id === projectId || row.previous_project_id === projectId;
    }
    const entered = row.project_id === projectId;
    const left = row.previous_project_id === projectId;
    if (scope.type === 'milestone') {
      return (entered && row.milestone_id === scope.id) ||
        (left && row.previous_milestone_id === scope.id);
    }
    return (entered && row.milestone_id === null) ||
      (left && row.previous_milestone_id === null);
  };

  /**
   * 覆盖元数据必须只按「影响当前查询范围」的事件计算：events 保留全部相关事项事件供回放，
   * 但进入本项目之前的事件不能把 coverageStart 提前，也不能污染 partialCoverage。
   */
  const coverageOf = (scope: ScopeDef): { start: string | null; partial: boolean } => {
    if (!hasMeasurableRange) return { start: null, partial: false };
    const relevant = events.filter((row) => affectsScope(row, scope));
    const first = relevant[0];
    if (!first || first.day > effectiveTo) return { start: null, partial: false };
    let partial = false;
    if (first.kind === 'snapshot') {
      const ids = [...new Set(relevant.map((row) => row.issue_id))];
      if (ids.length > 0) {
        const older = sqlite
          .prepare(
            `SELECT 1 FROM issues WHERE id IN (${ids.map(() => '?').join(', ')}) AND created_at < ? LIMIT 1`,
          )
          .get(...ids, first.occurred_at);
        partial = Boolean(older);
      }
    }
    return { start: first.day < from ? from : first.day, partial };
  };

  const coverageByScope = new Map<string, { start: string | null; partial: boolean }>();
  for (const scope of scopes) coverageByScope.set(scope.key, coverageOf(scope));
  const covered = scopes
    .map((scope) => coverageByScope.get(scope.key)!)
    .filter((coverage) => coverage.start !== null);
  // 项目查询取项目范围；指定里程碑取该范围；groupBy 取所有范围中最早的覆盖作为根。
  const coverageStart = covered.length > 0
    ? covered.map((coverage) => coverage.start!).sort()[0]!
    : null;
  const partialCoverage = covered.some((coverage) => coverage.partial);
  const coverageNote = !coverageStart
    ? '该范围没有可靠历史记录，不返回推测值。'
    : partialCoverage
      ? '旧数据不可回放；曲线从首个可靠快照 coverageStart 开始，之前不补造数值。'
      : null;

  const state = new Map<string, EventRow>();
  const measuredAt = new Map<string, string | null>();
  const measuredToday = new Set<string>();
  for (const scope of scopes) measuredAt.set(scope.key, null);
  let cursor = 0;

  const applyThrough = (date: string): void => {
    while (cursor < events.length && events[cursor]!.day <= date) {
      const row = events[cursor++]!;
      state.set(row.issue_id, row);
      for (const scope of scopes) {
        if (!affectsScope(row, scope)) continue;
        measuredAt.set(scope.key, row.occurred_at);
        measuredToday.add(scope.key);
      }
    }
  };

  const results: ProgressScope[] = scopes.map((scope) => {
    const coverage = coverageByScope.get(scope.key)!;
    return {
      key: scope.key,
      type: scope.type,
      id: scope.id,
      name: scope.name,
      coverageStart: coverage.start,
      partialCoverage: coverage.partial,
      points: [],
      current: liveCounts(sqlite, projectId, scope, teamIds),
    };
  });

  // 先应用范围起点之前的状态，保证 from 当天的点包含更早的真实测量。
  if (start <= Date.parse(`${today}T00:00:00Z`)) {
    applyThrough(new Date(start - 86_400_000).toISOString().slice(0, 10));
  }
  for (let index = 0; index < days; index += 1) {
    const date = new Date(start + index * 86_400_000).toISOString().slice(0, 10);
    if (date > today) break; // 未来日没有真实测量，不预测、不产出点。
    measuredToday.clear();
    applyThrough(date);
    for (let scopeIndex = 0; scopeIndex < scopes.length; scopeIndex += 1) {
      const scope = scopes[scopeIndex]!;
      const result = results[scopeIndex]!;
      if (measuredAt.get(scope.key) === null) continue;
      const at = measuredAt.get(scope.key) ?? null;
      const point: ProgressPoint = {
        date,
        ...countsOf(state, scope, projectId),
        measurement: measuredToday.has(scope.key) ? 'measured' : 'continued',
        measuredAt: at,
      };
      result.points.push(point);
    }
  }

  return {
    projectId,
    timezone,
    from,
    to,
    generatedAt: progressNow(),
    coverageStart,
    partialCoverage,
    coverageNote,
    scopes: results,
  };
}
