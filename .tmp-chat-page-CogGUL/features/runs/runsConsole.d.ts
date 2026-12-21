import type { Root } from 'react-dom/client';
import { createRunApi } from './api.ts';
export interface RunsConsoleProps {
    runId?: string;
    api?: ReturnType<typeof createRunApi>;
    /** 选中某次运行时回调（默认写 hash）。 */
    onOpenRun?: (runId: string) => void;
}
/**
 * 运行控制台容器：
 * - 列表：GET /api/runs
 * - 详情：GET /api/runs/:id/events 补历史 → SSE /stream 持续追加；结束时刷新汇总
 * - 取消/重试：POST 对应接口后刷新
 */
export declare function RunsConsole({ runId, api: apiProp, onOpenRun }: RunsConsoleProps): import("react").DetailedReactHTMLElement<{
    className: string;
}, HTMLElement>;
/** 在给定容器挂载独立 React 根（与现有原生页面互不干扰）。 */
export declare function mountRunsConsole(container: HTMLElement, runId?: string): Root;
