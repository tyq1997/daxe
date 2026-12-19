import type { ReactElement } from 'react';
import type { RunView } from './api.ts';
import { RUN_STATE_LABELS, summarizeRun } from './runsModel.ts';

export interface RunListProps {
  runs: readonly RunView[];
  selectedId?: string | null;
  onSelect?: (runId: string) => void;
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** 运行列表：状态、耗时、token、issue 关联。 */
export function RunList({ runs, selectedId, onSelect }: RunListProps): ReactElement {
  if (runs.length === 0) {
    return <section className="runs-empty">
      <span className="runs-empty__icon" aria-hidden="true" />
      <h2>还没有运行记录</h2>
      <p>打开任意事项的详情，点击「运行」即可启动任务。</p>
      <a className="runs-btn runs-btn--primary" href="#/issues">查看事项</a>
    </section>;
  }

  return (
    <div className="runs-table-wrap">
    <table className="runs-table" aria-label="最近运行记录">
      <thead>
        <tr>
          <th>状态</th>
          <th>运行编号</th>
          <th>事项</th>
          <th>智能体</th>
          <th>耗时</th>
          <th>Token</th>
          <th>开始时间</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((run) => {
          const summary = summarizeRun(run);
          const started = run.startedAt ? new Date(run.startedAt) : null;
          return (
            <tr
              key={run.id}
              className={run.id === selectedId ? 'is-selected' : ''}
              data-run-id={run.id}
              data-state={run.state}
              onClick={() => onSelect?.(run.id)}
            >
              <td>
                <span className={`run-state run-state--${run.state}`}>{RUN_STATE_LABELS[run.state] ?? run.state}</span>
              </td>
              <td><a className="runs-row-link mono" href={`#/run/${encodeURIComponent(run.id)}`} title={run.id}
                onClick={(event) => {
                  event.stopPropagation();
                  if (!onSelect || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  onSelect(run.id);
                }}>{run.id.slice(0, 8)}</a></td>
              <td><span className="runs-identifier" title={run.issueId ?? undefined}>{run.issueId ?? '—'}</span></td>
              <td><span className="runs-identifier" title={run.agentId}>{run.agentId}</span></td>
              <td>{summary.durationText}</td>
              <td>{summary.tokens}</td>
              <td>{started && Number.isFinite(started.getTime())
                ? <time dateTime={run.startedAt ?? undefined}>{timeFormat.format(started)}</time> : '—'}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
    </div>
  );
}
