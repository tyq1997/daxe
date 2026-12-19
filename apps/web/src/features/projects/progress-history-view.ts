/**
 * TAN-11093（UX07）：项目/里程碑真实历史进度的纯展示逻辑。
 * 所有数值来自 GET /api/projects/:id/progress-history 的 points/current；
 * 本文件不推算过去、不补造未来、不把 continued 当成当天新测量。
 */
import type {
  ProjectProgressHistoryDto,
  ProjectProgressPointDto,
  ProjectProgressScopeDto,
} from './api.ts';
import { escapeProjectText } from './sidebar.ts';

export interface ProgressWindow {
  from: string;
  to: string;
  today: string;
}

/** 查询时区与服务端默认一致；日期为查询时区的本地日历日。 */
export const PROGRESS_TIMEZONE = 'Asia/Shanghai';
export const PROGRESS_WINDOW_DAYS = 14;

export function localCalendarDate(value: Date | number, timezone: string = PROGRESS_TIMEZONE): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(value));
  const year = parts.find((part) => part.type === 'year')?.value ?? '0000';
  const month = parts.find((part) => part.type === 'month')?.value ?? '01';
  const day = parts.find((part) => part.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

/** 有界窗口：从今天往前 days-1 天，止于今天；未来日交给服务端判定，前端不画点。 */
export function progressHistoryWindow(
  now: Date | number = new Date(),
  timezone: string = PROGRESS_TIMEZONE,
  days: number = PROGRESS_WINDOW_DAYS,
): ProgressWindow {
  const today = localCalendarDate(now, timezone);
  const start = Date.parse(`${today}T00:00:00Z`) - (Math.max(1, days) - 1) * 86_400_000;
  return {
    from: new Date(start).toISOString().slice(0, 10),
    to: today,
    today,
  };
}

export function selectProgressScope(
  history: ProjectProgressHistoryDto,
  filter: string,
): ProjectProgressScopeDto | null {
  const scopes = history.scopes ?? [];
  if (!filter) {
    return scopes.find((scope) => scope.key === 'project' || scope.type === 'project') ?? scopes[0] ?? null;
  }
  if (filter === '__none__') {
    return scopes.find((scope) => scope.key === 'milestone:__none__' || scope.type === 'unassigned') ?? null;
  }
  return scopes.find((scope) => scope.id === filter || scope.key === `milestone:${filter}`) ?? null;
}

export type ProgressHistoryState =
  | 'future-only'
  | 'no-history'
  | 'single-point'
  | 'true-zero'
  | 'partial'
  | 'measured';

export interface ProgressHistoryClassification {
  state: ProgressHistoryState;
  label: string;
}

/** 五类边界互斥呈现：纯未来 / 无历史 / 单点 / 真实零 / 部分覆盖 / 正常。 */
export function classifyProgressHistory(
  history: ProjectProgressHistoryDto,
  scope: ProjectProgressScopeDto | null,
  today: string,
): ProgressHistoryClassification {
  const points = scope?.points ?? [];
  if (history.from > today) {
    return { state: 'future-only', label: '所选日期都在未来，尚无测量' };
  }
  if (points.length === 0) {
    return { state: 'no-history', label: '无可靠历史记录，不显示推测值' };
  }
  const last = points[points.length - 1]!;
  if (points.length === 1) {
    return { state: 'single-point', label: '仅一个测量点，暂不足以形成趋势' };
  }
  if (scope?.partialCoverage || history.partialCoverage) {
    return { state: 'partial', label: '部分覆盖：覆盖起点之前留空，不补造数值' };
  }
  if (last.measurement === 'measured' && last.total === 0) {
    return { state: 'true-zero', label: '范围内实测为 0 项（不是缺历史）' };
  }
  return { state: 'measured', label: `${points.length} 天真实历史序列` };
}

export function progressPointDetail(point: ProjectProgressPointDto): string {
  const suffix = point.measurement === 'continued'
    ? `（${point.date} 无新写入，沿用 ${point.measuredAt?.slice(0, 10) ?? '上次'} 的实测）`
    : '';
  return `${point.date} · 范围内 ${point.total} 项 · 进行中 ${point.started} · 已完成 ${point.done}${suffix}`;
}

function measurementLabel(point: ProjectProgressPointDto): string {
  return point.measurement === 'measured' ? '实测' : '延续';
}

function doneDelta(points: readonly ProjectProgressPointDto[], index: number): string {
  if (index === 0) return '—';
  const delta = points[index]!.done - points[index - 1]!.done;
  if (delta === 0) return '持平';
  return `${delta > 0 ? '↑' : '↓'}${Math.abs(delta)}`;
}

function seriesPath(points: readonly ProjectProgressPointDto[], key: 'total' | 'started' | 'done', max: number): string {
  return points
    .map((point, index) => {
      const x = points.length === 1 ? 128 : 12 + (index * 232) / (points.length - 1);
      const y = 82 - (point[key] / max) * 62;
      return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(' ');
}

function chartSvg(points: readonly ProjectProgressPointDto[]): string {
  const max = Math.max(1, ...points.map((point) => point.total));
  const totalPath = seriesPath(points, 'total', max);
  const startedPath = seriesPath(points, 'started', max);
  const donePath = seriesPath(points, 'done', max);
  const last = points[points.length - 1]!;
  const lastX = points.length === 1 ? 128 : 244;
  const lastY = 82 - (last.total / max) * 62;
  return `<svg class="project-history-chart__svg" viewBox="0 0 260 96" preserveAspectRatio="none" aria-hidden="true" focusable="false">
    <path class="project-history-chart__grid" d="M12 20H248 M12 51H248 M12 82H248" />
    <path class="project-history-chart__line is-total" d="${totalPath}" />
    <path class="project-history-chart__line is-started" d="${startedPath}" />
    <path class="project-history-chart__line is-done" d="${donePath}" />
    <circle class="project-history-chart__marker ${last.measurement === 'measured' ? 'is-measured' : 'is-continued'}" cx="${lastX}" cy="${lastY.toFixed(1)}" r="3.5" />
  </svg>`;
}

function pointButtons(points: readonly ProjectProgressPointDto[]): string {
  return points.map((point, index) => {
    const detail = progressPointDetail(point);
    const escaped = escapeProjectText(detail);
    return `<button type="button" class="project-history-point" data-role="point" data-index="${index}"
      data-measurement="${point.measurement}" aria-label="${escaped}" title="${escaped}"
      ${index === points.length - 1 ? 'aria-current="true"' : ''}>
      <span>${escapeProjectText(point.date.slice(5))}</span><b>${point.done}</b>
    </button>`;
  }).join('');
}

function tableHtml(history: ProjectProgressHistoryDto, scope: ProjectProgressScopeDto): string {
  const rows = scope.points.map((point, index) => `<tr data-date="${escapeProjectText(point.date)}">
    <th scope="row">${escapeProjectText(point.date)}</th>
    <td>${point.total}</td><td>${point.started}</td><td>${point.done}</td>
    <td>${measurementLabel(point)}</td><td>${escapeProjectText(doneDelta(scope.points, index))}</td>
    <td>${escapeProjectText(point.measuredAt ?? '—')}</td>
  </tr>`).join('');
  return `<details class="project-history-table" data-role="table">
    <summary>明细表格 · ${scope.points.length} 天</summary>
    <div class="project-history-table__scroll">
      <table>
        <caption>${escapeProjectText(scope.name)} · 查询时区 ${escapeProjectText(history.timezone)}</caption>
        <thead><tr><th scope="col">日期</th><th scope="col">范围内事项</th><th scope="col">进行中</th><th scope="col">已完成</th><th scope="col">测量</th><th scope="col">完成变化</th><th scope="col">实测时刻</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </details>`;
}

/** 生成可折叠的历史区；open 状态由控制器在替换 DOM 时保留。 */
export function renderProgressHistory(
  history: ProjectProgressHistoryDto,
  filter: string,
  open: boolean,
  today: string = localCalendarDate(new Date(), history.timezone),
): string {
  const scope = selectProgressScope(history, filter);
  const classification = classifyProgressHistory(history, scope, today);
  const points = scope?.points ?? [];
  const scopeName = scope?.name ?? (filter === '__none__' ? '无里程碑' : '项目范围');
  const note = history.coverageNote ? `<p class="project-history-note">${escapeProjectText(history.coverageNote)}</p>` : '';
  const body = points.length === 0
    ? `<p class="project-history-empty" data-state="${classification.state}">${escapeProjectText(classification.label)}</p>${note}`
    : `<div class="project-history-chart" role="group" aria-label="${escapeProjectText(scopeName)}真实进度趋势">
        ${chartSvg(points)}
        ${scope?.partialCoverage ? '<span class="project-history-gap">…覆盖缺口</span>' : ''}
        <div class="project-history-points">${pointButtons(points)}</div>
        <p class="project-history-detail" data-role="detail" aria-live="polite">${escapeProjectText(progressPointDetail(points[points.length - 1]!))}</p>
        <p class="project-history-legend"><i class="is-total"></i>范围内 <i class="is-started"></i>进行中 <i class="is-done"></i>已完成 · 空心点为延续值</p>
        <p class="project-history-state" data-state="${classification.state}">${escapeProjectText(classification.label)}</p>
        ${note}
      </div>
      ${scope ? tableHtml(history, scope) : ''}`;
  return `<details class="project-history" data-role="history" data-state="${classification.state}" ${open ? 'open' : ''}>
    <summary>历史趋势 <span>${escapeProjectText(scopeName)} · ${points.length} 天</span></summary>
    ${body}
  </details>`;
}

export function renderProgressHistoryLoading(open: boolean): string {
  return `<details class="project-history" data-role="history" data-state="loading" ${open ? 'open' : ''}>
    <summary>历史趋势 <span>加载中…</span></summary>
    <p class="project-history-empty" data-state="loading">正在读取服务端历史序列…</p>
  </details>`;
}

export function renderProgressHistoryError(message: string, open: boolean): string {
  return `<details class="project-history" data-role="history" data-state="error" ${open ? 'open' : ''}>
    <summary>历史趋势 <span>加载失败</span></summary>
    <div class="project-history-error" role="alert">
      <p>历史加载失败：${escapeProjectText(message)}。当前摘要仍是最新快照，未用旧结果覆盖。</p>
      <button type="button" data-role="retry">重试历史</button>
    </div>
  </details>`;
}
