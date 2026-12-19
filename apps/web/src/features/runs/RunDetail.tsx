import type { ReactElement } from 'react';
import type { RunView } from './api.ts';
import { LogStream } from './LogStream.tsx';
import { RUN_STATE_LABELS, formatCost, isTerminal, summarizeRun, type LogLine, type ToolCallCard } from './runsModel.ts';

export interface RunDetailProps {
  run: RunView;
  lines: readonly LogLine[];
  tools?: readonly ToolCallCard[];
  busy?: boolean;
  onCancel?: (runId: string) => void;
  onRetry?: (runId: string) => void;
}

/** 运行详情：汇总（状态/耗时/token/费用/退出码）、取消/重试、日志与产物。 */
export function RunDetail({ run, lines, tools = [], busy = false, onCancel, onRetry }: RunDetailProps): ReactElement {
  const summary = summarizeRun(run);
  const live = !isTerminal(run.state);

  return (
    <section className="run-detail" data-run-id={run.id} data-state={run.state}>
      <header className="runs-head">
        <div>
          <h1>运行详情</h1>
          <div className="run-detail__identity">
            <span className={`run-state run-state--${run.state}`}>{RUN_STATE_LABELS[run.state] ?? run.state}</span>
            <span className="mono" title={run.id}>{run.id.slice(0, 8)}</span>
          </div>
        </div>
        <div className="run-detail__actions">
          {live && (
            <button className="runs-btn runs-btn--danger" type="button" disabled={busy} onClick={() => onCancel?.(run.id)}>
              取消运行
            </button>
          )}
          {!live && (
            <button className="runs-btn" type="button" disabled={busy} onClick={() => onRetry?.(run.id)}>
              重试
            </button>
          )}
        </div>
      </header>

      <dl className="run-summary">
        <div>
          <dt>耗时</dt>
          <dd>{summary.durationText}</dd>
        </div>
        <div>
          <dt>Token</dt>
          <dd>
            {summary.tokens}
            {run.inputTokens !== undefined && (
              <small>
                （入 {run.inputTokens} / 出 {run.outputTokens ?? 0}）
              </small>
            )}
          </dd>
        </div>
        <div>
          <dt>费用</dt>
          <dd>{formatCost(summary.costYuan)}</dd>
        </div>
        <div>
          <dt>退出码</dt>
          <dd>{run.exitCode ?? '—'}</dd>
        </div>
        <div>
          <dt>事项</dt>
          <dd className="runs-identifier" title={run.issueId ?? undefined}>{run.issueId ?? '—'}</dd>
        </div>
      </dl>

      {run.errorMessage && (
        <p className="runs-error" role="alert">
          {run.errorCode ? `${run.errorCode}: ` : ''}
          {run.errorMessage}
        </p>
      )}

      <LogStream lines={lines} tools={tools} />

      {run.diff && (
        <details className="run-artifacts">
          <summary>运行产物</summary>
          <pre>{run.diff}</pre>
        </details>
      )}
    </section>
  );
}
