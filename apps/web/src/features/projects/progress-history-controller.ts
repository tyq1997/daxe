/**
 * TAN-11093（UX07）：侧栏历史趋势的异步控制器。
 * 请求序号 + AbortController 双保险：A→B 切换时旧请求被取消，即便迟到也不能覆盖 B。
 * 失败只替换历史区，当前分布摘要保留；模拟夹具只用于测试，不在生产生成数据。
 */
import { ApiError } from '../../lib/api.ts';
import type { ProjectProgressHistoryDto, ProjectsApi } from './api.ts';
import {
  PROGRESS_TIMEZONE,
  PROGRESS_WINDOW_DAYS,
  progressHistoryWindow,
  renderProgressHistory,
  renderProgressHistoryError,
  renderProgressHistoryLoading,
} from './progress-history-view.ts';

const PROJECT_KEY = '__project__';

export interface ProgressChartOptions {
  /** 复用项目模块自己的 API 客户端（含登录态、团队头与同源 /api/projects）。 */
  api: Pick<ProjectsApi, 'progressHistory'>;
  projectId: string;
  timezone?: string;
  days?: number;
  now?: () => Date | number;
}

export interface ProgressChartController {
  setScope(filter: string, force?: boolean): void;
  dispose(): void;
}

export function createProjectProgressChart(
  host: HTMLElement,
  options: ProgressChartOptions,
): ProgressChartController {
  const timezone = options.timezone ?? PROGRESS_TIMEZONE;
  const days = options.days ?? PROGRESS_WINDOW_DAYS;
  const now = options.now ?? (() => new Date());
  const cache = new Map<string, ProjectProgressHistoryDto>();
  let requestSeq = 0;
  let currentKey = PROJECT_KEY;
  let currentFilter = '';
  let loadingKey: string | null = null;
  let inflight: AbortController | null = null;

  const keyOf = (filter: string): string => filter || PROJECT_KEY;
  const today = (): string => progressHistoryWindow(now(), timezone, days).today;
  /** 只替换历史槽位，保留外层当前分布摘要。 */
  const slot = (): HTMLElement => host.querySelector<HTMLElement>('[data-project-history]') ?? host;

  /**
   * 折叠状态以当前 DOM 为准：原生 toggle 是异步任务，响应可能先于事件到达。
   * 直接读取 details.open 才能拿到用户的最新操作；捕获到的 toggle 只作为无 DOM 时的兜底。
   */
  const currentOpen = (): boolean => {
    const live = slot().querySelector<HTMLDetailsElement>('[data-role="history"]');
    if (live) return live.open;
    const stored = host.dataset['historyOpen'];
    return stored === undefined ? true : stored !== 'false';
  };

  const paint = (history: ProjectProgressHistoryDto, key: string): void => {
    if (!host.isConnected) return;
    const filter = key === PROJECT_KEY ? '' : key;
    // 重绘时重新读取，绝不使用请求开始时的闭包值。
    slot().innerHTML = renderProgressHistory(history, filter, currentOpen(), today());
  };

  const onPointer = (event: Event): void => {
    const button = (event.target as HTMLElement).closest<HTMLElement>('[data-role="point"]');
    if (!button) return;
    const detail = host.querySelector<HTMLElement>('[data-role="detail"]');
    if (detail) detail.textContent = button.getAttribute('aria-label') ?? '';
    for (const point of host.querySelectorAll<HTMLElement>('[data-role="point"]')) {
      point.classList.toggle('is-active', point === button);
    }
  };

  const onClick = (event: Event): void => {
    const target = event.target as HTMLElement;
    if (target.closest('[data-role="retry"]')) {
      setScope(currentFilter, true);
      return;
    }
    onPointer(event);
  };

  const onToggle = (event: Event): void => {
    const details = event.target as HTMLElement;
    // toggle 不冒泡：只在捕获阶段能由宿主收到；且只跟踪历史区本身，明细表/其他侧栏互不影响。
    if (details.matches?.('[data-role="history"]')) host.dataset['historyOpen'] = String((details as HTMLDetailsElement).open);
  };

  host.addEventListener('pointerover', onPointer);
  host.addEventListener('focusin', onPointer);
  host.addEventListener('click', onClick);
  host.addEventListener('toggle', onToggle, true);

  function setScope(filter: string, force = false): void {
    const key = keyOf(filter);
    currentFilter = filter;
    if (!force && key === currentKey && (cache.has(key) || loadingKey === key)) {
      const cached = cache.get(key);
      if (cached) paint(cached, key);
      return;
    }

    currentKey = key;
    const seq = ++requestSeq;
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    loadingKey = key;
    const target = slot();
    if (!target.isConnected) return;
    target.innerHTML = renderProgressHistoryLoading(currentOpen());

    const window = progressHistoryWindow(now(), timezone, days);
    const scopeQuery = filter === '__none__'
      ? { groupBy: 'milestone' as const }
      : filter
        ? { milestoneId: filter }
        : {};
    options.api
      .progressHistory(
        options.projectId,
        { from: window.from, to: window.to, timezone, ...scopeQuery },
        controller.signal,
      )
      .then((history) => {
        if (seq !== requestSeq || controller.signal.aborted) return;
        loadingKey = null;
        cache.set(key, history);
        paint(history, key);
      })
      .catch((cause: unknown) => {
        if (seq !== requestSeq || controller.signal.aborted) return;
        loadingKey = null;
        const error = ApiError.from(cause);
        if (error.code === 'ABORTED') return;
        const target = slot();
        if (target.isConnected) target.innerHTML = renderProgressHistoryError(error.message, currentOpen());
      });
  }

  return {
    setScope,
    dispose() {
      requestSeq += 1;
      inflight?.abort();
      inflight = null;
      loadingKey = null;
      host.removeEventListener('pointerover', onPointer);
      host.removeEventListener('focusin', onPointer);
      host.removeEventListener('click', onClick);
      host.removeEventListener('toggle', onToggle, true);
    },
  };
}
