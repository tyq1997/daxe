import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ApiClient } from '../../lib/api.ts';
import { formatPatrolDate, type PatrolLog, type PatrolLogPage } from './patrol-api.ts';

export function PatrolLogPanel({ latest, api, path, issueLabels, exportLog }: {
  latest: PatrolLogPage;
  api: ApiClient;
  path: string;
  issueLabels: ReadonlyMap<string, string>;
  exportLog: () => Promise<void>;
}) {
  const [logs, setLogs] = useState(() => [...latest.logs].reverse());
  const [hasOlder, setHasOlder] = useState(latest.hasOlderLogs);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [liveError, setLiveError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const follow = useRef(true);
  const newest = useRef(latest.logs[0]?.id);
  const anchor = useRef<{ element: Element; top: number } | null>(null);
  const touchY = useRef(0);

  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    const head = latest.logs[0]?.id;
    const previous = newest.current;
    if (head === undefined || (previous !== undefined && head <= previous)) return;
    const controller = new AbortController();
    async function append() {
      const incoming: PatrolLog[] = [...latest.logs];
      let more = latest.hasOlderLogs;
      // A busy round can write more than one server page between two refreshes.
      while (previous !== undefined && more && incoming.at(-1)!.id > previous) {
        const before = incoming.at(-1)!.id;
        const page = await api.get<PatrolLogPage>(path + '/logs', { query: { before }, signal: controller.signal });
        if (!page.logs.length || page.logs.at(-1)!.id >= before) break;
        incoming.push(...page.logs);
        more = page.hasOlderLogs;
      }
      if (controller.signal.aborted) return;
      const additions = incoming.filter((row) => previous === undefined || row.id > previous).reverse();
      newest.current = head;
      setLiveError('');
      if (previous === undefined) setHasOlder(more);
      setLogs((rows) => [...rows, ...additions]);
    }
    void append().catch((cause) => {
      if (!controller.signal.aborted) setLiveError(cause instanceof Error ? cause.message : '读取最新日志失败');
    });
    return () => controller.abort();
  }, [api, path, latest.logs, latest.hasOlderLogs]);

  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const saved = anchor.current;
    if (saved && el.contains(saved.element)) {
      el.scrollTop += saved.element.getBoundingClientRect().top - saved.top;
    } else if (follow.current) {
      el.scrollTop = el.scrollHeight;
    }
    anchor.current = null;
  }, [logs]);

  async function older() {
    const before = logs[0]?.id;
    if (!hasOlder || before === undefined || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    follow.current = false;
    setBusy(true);
    setError('');
    try {
      const page = await api.get<PatrolLogPage>(path + '/logs', { query: { before }, signal: controller.signal });
      if (controller.signal.aborted) return;
      const additions = page.logs.filter((row) => row.id < before).reverse();
      setHasOlder(additions.length > 0 && page.hasOlderLogs);
      if (additions.length) {
        const first = list.current?.firstElementChild;
        if (first) anchor.current = { element: first, top: first.getBoundingClientRect().top };
        setLogs((rows) => [...additions.filter((log) => log.id < (rows[0]?.id ?? Infinity)), ...rows]);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '读取历史日志失败');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      pending.current = null;
    }
  }

  useEffect(() => {
    const el = list.current;
    if (!el || !hasOlder) return;
    const wheel = (event: WheelEvent) => {
      if ((event.target as HTMLElement | null)?.closest('.patrol__log-content')) return;
      if (event.ctrlKey || event.deltaY >= -Math.abs(event.deltaX) || el.scrollTop > 1) return;
      event.preventDefault();
      void older();
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  });

  return <section className="lw-card patrol__panel patrol__log-panel">
    <header className="patrol__header">
      <h2>轮巡日志</h2>
      <div className="patrol__actions">
        {busy && <small className="lw-muted" role="status">正在加载更早的日志…</small>}
        <button type="button" className="lw-secondary" disabled={!logs.length} onClick={() => void exportLog()}>下载日志文件</button>
      </div>
    </header>
    {(error || liveError) && <p className="lw-error" role="alert">{error || liveError}</p>}
    {logs.length ? <ul className="patrol__logs" ref={list} tabIndex={0} aria-label="轮巡日志记录" aria-busy={busy}
      onScroll={({ currentTarget: el }) => {
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
        if (el.scrollTop <= 1 && !follow.current) void older();
      }}
      onTouchStart={(event) => { touchY.current = event.touches[0]?.clientY ?? 0; }}
      onTouchMove={(event) => {
        if ((event.touches[0]?.clientY ?? 0) > touchY.current + 4 && event.currentTarget.scrollTop <= 1) void older();
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && ['ArrowUp', 'PageUp', 'Home'].includes(event.key) &&
          event.currentTarget.scrollTop <= 1 && hasOlder) {
          event.preventDefault();
          void older();
        }
      }}>
      {logs.map((log) => {
        const detail = log.detail.trim();
        const firstLine = detail.split(/\r?\n/, 1)[0] ?? '';
        const collapsible = detail.length > 110 || firstLine !== detail;
        const preview = firstLine.length > 105 ? firstLine.slice(0, 105) + '…' : firstLine + (firstLine !== detail ? '…' : '');
        return <li key={log.id} data-log-id={log.id}>
          <time dateTime={log.createdAt}>{formatPatrolDate(log.createdAt)}</time>
          <strong>{log.action}{log.issueId && issueLabels.has(log.issueId) ? ' · ' + issueLabels.get(log.issueId) : ''}</strong>
          {collapsible ? <details className="patrol__log-detail">
            <summary><span>{preview}</span><span className="patrol__log-toggle">详情</span></summary>
            <pre className="patrol__log-content" tabIndex={0} aria-label="完整日志">{log.detail}</pre>
          </details> : <span>{log.detail}</span>}
        </li>;
      })}
    </ul> : <p className="lw-muted">暂无轮巡日志。</p>}
  </section>;
}
