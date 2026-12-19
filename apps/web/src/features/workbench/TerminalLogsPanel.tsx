import { memo, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  filterTerminalLogs,
  type DeliveryTestReport,
  type TerminalLogLine,
} from './workbench-model.ts';

export interface TerminalLogsPanelProps {
  lines: readonly TerminalLogLine[];
  testReport?: DeliveryTestReport | null;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
}

function lineClass(line: TerminalLogLine): string {
  if (line.level === 'error') return 'wb-term-line wb-term-err';
  if (line.level === 'warn') return 'wb-term-line wb-term-warn';
  if (/^\s*[✓✔]|passed\b|success\b/i.test(line.text)) return 'wb-term-line wb-term-ok';
  if (line.text.startsWith('$ ') || line.text.startsWith('[')) return 'wb-term-line wb-term-dim';
  return 'wb-term-line';
}

function copyToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => undefined);
  }
  return Promise.resolve();
}

export const TerminalLogsPanel = memo(function TerminalLogsPanel({
  lines,
  testReport,
  loading = false,
  error = '',
  onRetry,
}: TerminalLogsPanelProps): ReactElement {
  const [filterMode, setFilterMode] = useState<'all' | 'err'>('all');
  const [query, setQuery] = useState('');
  const [followBottom, setFollowBottom] = useState(true);
  const [copied, setCopied] = useState(false);
  const boxRef = useRef<HTMLDivElement | null>(null);

  const visible = useMemo(() => filterTerminalLogs(lines, filterMode, query), [lines, filterMode, query]);
  const errCount = useMemo(() => lines.filter((l) => l.level === 'error').length, [lines]);

  useEffect(() => {
    if (!followBottom) return;
    const el = boxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visible, followBottom]);

  const handleCopy = () => {
    const content = visible.map((l) => l.text).join('\n');
    void copyToClipboard(content).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  if (loading && lines.length === 0) {
    return (
      <div className="wb-empty" role="status" data-testid="wb-term-loading">
        <div className="lw-skeleton w80" style={{ width: '85%' }} />
        <span>正在加载终端与验证输出日志…</span>
      </div>
    );
  }

  if (error && lines.length === 0) {
    return (
      <div className="wb-error-box" role="alert" data-testid="wb-term-error">
        <strong>无法读取终端日志</strong>
        <span>{error}</span>
        {onRetry && (
          <div>
            <button type="button" className="wb-btn wb-btn-sm" onClick={onRetry}>
              重试
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div style={{ display: 'grid', gap: 8 }} data-testid="wb-terminal-panel">
      {testReport && (
        <div className="wb-row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
          <div className="wb-row" style={{ gap: 6 }}>
            <span
              className="wb-pill"
              data-tone={
                testReport.status === 'passed'
                  ? 'done'
                  : testReport.status === 'failed'
                    ? 'blocked'
                    : 'wait'
              }
            >
              {testReport.status === 'passed' ? '验证通过' : testReport.status === 'failed' ? '验证失败' : '结果未知'}
            </span>
            {testReport.total != null && (
              <span className="mono" style={{ color: 'var(--muted)' }}>
                {testReport.passed ?? 0}/{testReport.total}
              </span>
            )}
            {testReport.durationMs != null && (
              <span className="mono" style={{ color: 'var(--subtle)' }}>
                {(testReport.durationMs / 1000).toFixed(2)}s
              </span>
            )}
          </div>
          {testReport.command && (
            <span className="mono" style={{ fontSize: 11, color: 'var(--subtle)' }}>
              {testReport.command}
            </span>
          )}
        </div>
      )}

      <div className="wb-row" style={{ justifyContent: 'space-between', gap: 6 }}>
        <div className="wb-seg" role="group" aria-label="日志筛选">
          <button
            type="button"
            className={filterMode === 'all' ? 'is-active' : ''}
            onClick={() => setFilterMode('all')}
          >
            全部输出 ({lines.length})
          </button>
          <button
            type="button"
            className={filterMode === 'err' ? 'is-active' : ''}
            onClick={() => setFilterMode('err')}
          >
            仅看错误 ({errCount})
          </button>
        </div>
        <div className="wb-row" style={{ gap: 6 }}>
          <button
            type="button"
            className={`wb-btn wb-btn-sm ${followBottom ? 'wb-btn-primary' : ''}`}
            aria-pressed={followBottom}
            onClick={() => setFollowBottom((v) => !v)}
          >
            {followBottom ? '滚底已锁' : '锁定滚底'}
          </button>
          <button type="button" className="wb-btn wb-btn-sm" onClick={handleCopy} disabled={visible.length === 0}>
            {copied ? '已复制' : '复制日志'}
          </button>
        </div>
      </div>

      <input
        type="search"
        className="wb-input"
        aria-label="关键字过滤日志"
        placeholder="关键字过滤终端输出…"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />

      <div
        ref={boxRef}
        className="wb-terminal-box"
        role="log"
        aria-live="polite"
        onScroll={() => {
          const el = boxRef.current;
          if (!el) return;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          if (!atBottom && followBottom) setFollowBottom(false);
        }}
      >
        {visible.length === 0 ? (
          <span className="wb-term-dim">
            {lines.length === 0
              ? '当前事项暂无终端或验证输出日志。'
              : filterMode === 'err'
                ? '[筛选：仅错误] 当前运行无报错行。'
                : '没有匹配关键字的日志行。'}
          </span>
        ) : (
          visible.map((line) => (
            <span key={`${line.seq}-${line.text.slice(0, 16)}`} className={lineClass(line)}>
              {line.text}
            </span>
          ))
        )}
      </div>
    </div>
  );
});
