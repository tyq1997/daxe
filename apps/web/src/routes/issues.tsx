import { createElement, lazy, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ApiIssueSource, generateSeedIssues } from '../features/issues/data.ts';
import type { IssueSource } from '../features/issues/data.ts';
import type { IssueRow } from '../features/issues/types.ts';

// 旧版列表路由：IssueListView 及其标签/筛选组件仅在 #/issues/legacy 首次渲染时下载。
const IssueListView = lazy(() =>
  import('../features/issues/IssueListView.tsx').then((module) => ({ default: module.IssueListView })),
);

/**
 * Issue 列表路由入口。
 *
 * 与现有 Shell/标签栏解耦：`mountIssuesRoute(host)` 把 React 根挂到指定容器，
 * 返回卸载函数。main.ts 在 `#/` 路由里调用它即可（保持原有 hash 路由不变）。
 */
export interface MountOptions {
  source?: IssueSource;
  initialSearch?: string;
  /** 团队入口：团队视图按此 teamId 过滤；工作区入口可传当前团队。 */
  teamId?: string | null;
}

export interface MountedRoute {
  unmount(): void;
}

/**
 * 演示/截图用数据源：`?demo=empty|error|loading`。
 *
 * 为什么放在路由层而不是视图里：视图只依赖 `IssueSource` 接口，
 * 演示数据不该污染组件逻辑；这样「空态/错误态/加载态」也能被任何人用浏览器复现并截图。
 */
function demoSource(kind: string): IssueSource | undefined {
  if (kind === 'empty') return { load: async () => [] };
  if (kind === 'seed') return { load: async () => generateSeedIssues() };
  if (kind === 'error') {
    return {
      load: async () => {
        throw new Error('示例错误：事项服务暂时不可用（demo=error）');
      },
    };
  }
  if (kind === 'loading') {
    return {
      load: () => new Promise<IssueRow[]>(() => {}),
    };
  }
  return undefined;
}

export function mountIssuesRoute(host: HTMLElement, options: MountOptions = {}): MountedRoute {
  const params = new URLSearchParams(options.initialSearch ?? (typeof location === 'undefined' ? '' : location.search));
  const demo = params.get('demo');
  // 默认真实接口；只有显式 ?demo=seed 才用 1 万条假数据（性能验收/演示）。
  const source = options.source ?? (demo ? demoSource(demo) : new ApiIssueSource());

  const root: Root = createRoot(host);
  root.render(
    createElement(
      Suspense,
      {
        fallback: createElement(
          'div',
          { className: 'route-lazy-state', role: 'status', 'data-route-lazy-state': 'loading' },
          '正在加载事项列表…',
        ),
      },
      createElement(IssueListView, {
        ...(source ? { source } : {}),
        ...(options.initialSearch !== undefined ? { initialSearch: options.initialSearch } : {}),
        ...(options.teamId ? { teamId: options.teamId } : {}),
      }),
    ),
  );

  startFrameProbe();
  return {
    unmount() {
      root.unmount();
    },
  };
}

/**
 * 帧时长探针（验收「P95 帧 < 20ms」用）。
 *
 * 浏览器里执行：
 *   __issuesPerf.reset(); 滚动列表; __issuesPerf.report()
 * 返回 { samples, p50, p95, max }，单位毫秒。
 *
 * 采样用 requestAnimationFrame 的相邻时间差；100ms 以上的间隔视为「页面不可见」
 * 丢弃，避免切标签页导致的假长帧污染 P95。
 */
interface FrameProbe {
  samples: number[];
  reset(): void;
  report(): { samples: number; p50: number; p95: number; max: number };
}

declare global {
  interface Window {
    __issuesPerf?: FrameProbe;
  }
}

function startFrameProbe(): void {
  if (typeof window === 'undefined' || typeof requestAnimationFrame === 'undefined') return;
  if (window.__issuesPerf) return; // 已启动，避免重复采样

  const samples: number[] = [];
  let last = performance.now();
  const tick = (now: number) => {
    const delta = now - last;
    last = now;
    if (delta > 0 && delta < 100) samples.push(delta);
    if (samples.length > 10_000) samples.splice(0, samples.length - 10_000);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  const percentile = (values: number[], p: number): number => {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return Math.round((sorted[idx] ?? 0) * 100) / 100;
  };

  window.__issuesPerf = {
    samples,
    reset() {
      samples.length = 0;
      last = performance.now();
    },
    report() {
      return {
        samples: samples.length,
        p50: percentile(samples, 50),
        p95: percentile(samples, 95),
        max: Math.round(Math.max(0, ...samples) * 100) / 100,
      };
    },
  };
}
