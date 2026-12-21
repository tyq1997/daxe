import type { IssueSource } from '../features/issues/data.ts';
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
export declare function mountIssuesRoute(host: HTMLElement, options?: MountOptions): MountedRoute;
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
    report(): {
        samples: number;
        p50: number;
        p95: number;
        max: number;
    };
}
declare global {
    interface Window {
        __issuesPerf?: FrameProbe;
    }
}
export {};
