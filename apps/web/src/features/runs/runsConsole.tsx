import { mountReact } from '../../lib/mount-react.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Root } from 'react-dom/client';
import { defaultToken } from '../../lib/api.ts';
import { useVisibilityInterval } from '../../lib/visibility-poll.ts';
import { createRunApi, type RunEvent, type RunView } from './api.ts';
import { RunList } from './RunList.tsx';
import { RunDetail } from './RunDetail.tsx';
import { RUN_STATE_LABELS, groupToolCalls, mergeEvents, toLogLines } from './runsModel.ts';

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
export function RunsConsole({ runId, api: apiProp, onOpenRun }: RunsConsoleProps) {
  const api = useMemo(() => apiProp ?? createRunApi({ token: defaultToken }), [apiProp]);
  const [runs, setRuns] = useState<RunView[]>([]);
  const [run, setRun] = useState<RunView | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const listRequest = useRef<Promise<void>>();
  const controllerRef = useRef<AbortController | null>(null);

  const open = (id: string): void => {
    if (onOpenRun) onOpenRun(id);
    else location.hash = `#/run/${encodeURIComponent(id)}`;
  };

  const loadList = useCallback((showProgress = false): void => {
    if (listRequest.current) return;
    if (showProgress) setListLoading(true);
    listRequest.current = api
      .list(100)
      .then((items) => {
        setRuns(items);
        setListError(null);
      })
      .catch((cause: unknown) => setListError(cause instanceof Error ? cause.message : '加载运行列表失败'))
      .finally(() => {
        listRequest.current = undefined;
        setListLoading(false);
      });
  }, [api]);

  const listPoller = useVisibilityInterval(() => loadList(), 5_000, {
    enabled: !runId,
    runOnStart: false,
  });

  useEffect(() => {
    if (runId) return;
    setListLoading(true);
    listPoller.refresh();
  }, [listPoller, runId]);

  useEffect(() => {
    if (!runId) return;
    controllerRef.current?.abort();
    setRun(null);
    setEvents([]);
    setError(null);

    let cancelled = false;
    void api
      .get(runId)
      .then((detail) => {
        if (cancelled) return;
        setRun(detail);
        return api.events(runId, 0).then((page) => {
          if (cancelled) return;
          setEvents((current) => mergeEvents(current, page.events));
          const after = page.lastSeq;
          const controller = api.stream(runId, {
            onEvent: (event) => setEvents((current) => mergeEvents(current, [event])),
            onDone: (final) => {
              if (cancelled) return;
              setRun(final);
              setEvents((current) => mergeEvents(current, []));
              void api.get(runId).then((fresh) => !cancelled && setRun(fresh)).catch(() => undefined);
            },
            onError: (streamError) => setError(streamError.message),
          }, after);
          controllerRef.current = controller;
        });
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '加载运行详情失败');
      });

    return () => {
      cancelled = true;
      controllerRef.current?.abort();
    };
  }, [api, runId]);

  const cancel = (id: string): void => {
    setBusy(true);
    void api
      .cancel(id)
      .then((next) => setRun(next))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '取消失败'))
      .finally(() => setBusy(false));
  };

  const retry = (id: string): void => {
    setBusy(true);
    void api
      .retry(id)
      .then((next) => {
        setBusy(false);
        open(next.id);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : '重试失败');
        setBusy(false);
      });
  };

  if (runId) {
    return <div className="runs-console">
      <a className="runs-back" href="#/runs"><span aria-hidden="true">←</span> 返回任务运行</a>
      {error && <p className="runs-error" role="alert">{error}</p>}
      {run ? <RunDetail run={run} lines={toLogLines(events)} tools={groupToolCalls(events)}
        busy={busy} onCancel={cancel} onRetry={retry} />
        : !error && <p className="runs-loading" role="status">正在读取运行详情…</p>}
    </div>;
  }

  const counts = { queued: 0, running: 0, succeeded: 0, failed: 0, canceled: 0 };
  for (const { state } of runs) {
    if (Object.hasOwn(counts, state)) counts[state]++;
  }
  return <div className="runs-console">
    <header className="runs-head">
      <div>
        <h1>任务运行</h1>
        <p>查看智能体执行事项的进度、日志和产物。</p>
      </div>
      <button className="runs-btn" type="button" onClick={() => loadList(true)} disabled={listLoading}>
        {listLoading ? '正在刷新…' : '刷新'}
      </button>
    </header>
    {listError && <p className="runs-error" role="alert">{listError}</p>}
    {runs.length > 0 ? <section className="runs-history" aria-labelledby="runs-history-title">
      <h2 id="runs-history-title">最近运行</h2>
      <dl className="runs-metrics">
        {(Object.keys(counts) as Array<keyof typeof counts>).map((state) => <div key={state}>
          <dt><span className={`run-state run-state--${state}`}>{RUN_STATE_LABELS[state]}</span></dt>
          <dd>{counts[state]}</dd>
        </div>)}
      </dl>
      <RunList runs={runs} onSelect={open} />
    </section> : listLoading ? <p className="runs-loading" role="status">正在读取运行记录…</p>
      : !listError && <RunList runs={runs} onSelect={open} />}
  </div>;
}

/** 在给定容器挂载独立 React 根（与现有原生页面互不干扰）。 */
export function mountRunsConsole(container: HTMLElement, runId?: string): Root {
  // 统一入口：渲染异常由 ErrorBoundary 兜底并写本地日志。
  return mountReact(container, <RunsConsole runId={runId} />);
}
