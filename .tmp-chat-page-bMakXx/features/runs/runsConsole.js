import { mountReact } from "../../lib/mount-react.js";
import { createElement, useEffect, useMemo, useRef, useState } from 'react';
import { createRunApi } from "./api.js";
import { RunList } from "./RunList.js";
import { RunDetail } from "./RunDetail.js";
import { groupToolCalls, mergeEvents, toLogLines } from "./runsModel.js";
/**
 * 运行控制台容器：
 * - 列表：GET /api/runs
 * - 详情：GET /api/runs/:id/events 补历史 → SSE /stream 持续追加；结束时刷新汇总
 * - 取消/重试：POST 对应接口后刷新
 */
export function RunsConsole({ runId, api: apiProp, onOpenRun }) {
    const api = useMemo(() => apiProp ?? createRunApi(), [apiProp]);
    const [runs, setRuns] = useState([]);
    const [run, setRun] = useState(null);
    const [events, setEvents] = useState([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const controllerRef = useRef(null);
    const open = (id) => {
        if (onOpenRun)
            onOpenRun(id);
        else
            location.hash = `#/run/${encodeURIComponent(id)}`;
    };
    const loadList = () => {
        void api
            .list(100)
            .then((items) => setRuns(items))
            .catch((cause) => setError(cause instanceof Error ? cause.message : '加载运行列表失败'));
    };
    useEffect(() => {
        loadList();
        const timer = window.setInterval(loadList, 5000);
        return () => window.clearInterval(timer);
    }, [api]);
    useEffect(() => {
        if (!runId)
            return;
        controllerRef.current?.abort();
        setRun(null);
        setEvents([]);
        setError(null);
        let cancelled = false;
        void api
            .get(runId)
            .then((detail) => {
            if (cancelled)
                return;
            setRun(detail);
            return api.events(runId, 0).then((page) => {
                if (cancelled)
                    return;
                setEvents((current) => mergeEvents(current, page.events));
                const after = page.lastSeq;
                const controller = api.stream(runId, {
                    onEvent: (event) => setEvents((current) => mergeEvents(current, [event])),
                    onDone: (final) => {
                        if (cancelled)
                            return;
                        setRun(final);
                        setEvents((current) => mergeEvents(current, []));
                        void api.get(runId).then((fresh) => !cancelled && setRun(fresh));
                    },
                    onError: (streamError) => setError(streamError.message),
                }, after);
                controllerRef.current = controller;
            });
        })
            .catch((cause) => setError(cause instanceof Error ? cause.message : '加载运行详情失败'));
        return () => {
            cancelled = true;
            controllerRef.current?.abort();
        };
    }, [api, runId]);
    const cancel = (id) => {
        setBusy(true);
        void api
            .cancel(id)
            .then((next) => {
            setRun(next);
            loadList();
        })
            .catch((cause) => setError(cause instanceof Error ? cause.message : '取消失败'))
            .finally(() => setBusy(false));
    };
    const retry = (id) => {
        setBusy(true);
        void api
            .retry(id)
            .then((next) => {
            setBusy(false);
            open(next.id);
        })
            .catch((cause) => {
            setError(cause instanceof Error ? cause.message : '重试失败');
            setBusy(false);
        });
    };
    if (runId) {
        if (!run) {
            return createElement('p', { className: 'runs-loading' }, error ?? '加载中…');
        }
        const lines = toLogLines(events);
        const tools = groupToolCalls(events);
        return createElement('div', { className: 'runs-console' }, createElement(RunDetail, {
            run,
            lines,
            tools,
            busy,
            onCancel: cancel,
            onRetry: retry,
        }), error ? createElement('p', { className: 'runs-error' }, error) : null);
    }
    return createElement('div', { className: 'runs-console' }, createElement('header', { className: 'runs-head' }, createElement('h1', null, '运行控制台'), createElement('button', { type: 'button', onClick: loadList }, '刷新')), error ? createElement('p', { className: 'runs-error' }, error) : null, createElement(RunList, { runs, onSelect: open }));
}
/** 在给定容器挂载独立 React 根（与现有原生页面互不干扰）。 */
export function mountRunsConsole(container, runId) {
    // 统一入口：渲染异常由 ErrorBoundary 兜底并写本地日志。
    return mountReact(container, createElement(RunsConsole, { ...(runId ? { runId } : {}) }));
}
//# sourceMappingURL=runsConsole.js.map