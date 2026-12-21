import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { IssueListView } from "../features/issues/IssueListView.js";
import { ApiIssueSource, generateSeedIssues } from "../features/issues/data.js";
/**
 * 演示/截图用数据源：`?demo=empty|error|loading`。
 *
 * 为什么放在路由层而不是视图里：视图只依赖 `IssueSource` 接口，
 * 演示数据不该污染组件逻辑；这样「空态/错误态/加载态」也能被任何人用浏览器复现并截图。
 */
function demoSource(kind) {
    if (kind === 'empty')
        return { load: async () => [] };
    if (kind === 'seed')
        return { load: async () => generateSeedIssues() };
    if (kind === 'error') {
        return {
            load: async () => {
                throw new Error('示例错误：事项服务暂时不可用（demo=error）');
            },
        };
    }
    if (kind === 'loading') {
        return {
            load: () => new Promise(() => { }),
        };
    }
    return undefined;
}
export function mountIssuesRoute(host, options = {}) {
    const params = new URLSearchParams(options.initialSearch ?? (typeof location === 'undefined' ? '' : location.search));
    const demo = params.get('demo');
    // 默认真实接口；只有显式 ?demo=seed 才用 1 万条假数据（性能验收/演示）。
    const source = options.source ?? (demo ? demoSource(demo) : new ApiIssueSource());
    const root = createRoot(host);
    root.render(createElement(IssueListView, {
        ...(source ? { source } : {}),
        ...(options.initialSearch !== undefined ? { initialSearch: options.initialSearch } : {}),
        ...(options.teamId ? { teamId: options.teamId } : {}),
    }));
    startFrameProbe();
    return {
        unmount() {
            root.unmount();
        },
    };
}
function startFrameProbe() {
    if (typeof window === 'undefined' || typeof requestAnimationFrame === 'undefined')
        return;
    if (window.__issuesPerf)
        return; // 已启动，避免重复采样
    const samples = [];
    let last = performance.now();
    const tick = (now) => {
        const delta = now - last;
        last = now;
        if (delta > 0 && delta < 100)
            samples.push(delta);
        if (samples.length > 10_000)
            samples.splice(0, samples.length - 10_000);
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const percentile = (values, p) => {
        if (values.length === 0)
            return 0;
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
//# sourceMappingURL=issues.js.map