import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { filterLines, type LogLevel, type LogLine, type ToolCallCard } from './runsModel.ts';

export interface LogStreamProps {
  lines: readonly LogLine[];
  tools?: readonly ToolCallCard[];
  autoScroll?: boolean;
}

const LEVELS = { all: '全部', info: '信息', warn: '警告', error: '错误' } as const;
const TOOL_STATES = { running: '运行中', ok: '完成', error: '失败' } as const;

/** 日志流：级别过滤、自动跟随、复制/下载、工具卡片折叠。 */
export function LogStream({ lines, tools = [], autoScroll = true }: LogStreamProps): ReactElement {
  const [level, setLevel] = useState<LogLevel | 'all'>('all');
  const [follow, setFollow] = useState(autoScroll);
  const [copied, setCopied] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const visible = useMemo(() => filterLines(lines, level), [lines, level]);

  useEffect(() => {
    if (!follow) return;
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [visible, follow]);

  const text = (): string => visible.map((line) => `[${line.level}] ${line.text}`).join('\n');

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(text());
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* 剪贴板不可用时忽略 */
    }
  };

  const download = (): void => {
    const blob = new Blob([text()], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'run.log';
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="log-stream" aria-label="运行日志">
      <header className="log-stream__bar">
        <h2>运行日志</h2>
        <div className="log-stream__controls">
          <label>
            级别
            <select value={level} onChange={(event) => setLevel(event.target.value as LogLevel | 'all')}>
              {Object.entries(LEVELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <button className="runs-btn" type="button" onClick={() => setFollow((current) => !current)}>
            {follow ? '停止跟随' : '跟随最新'}
          </button>
          <button className="runs-btn" type="button" onClick={() => void copy()}>
            {copied ? '已复制' : '复制'}
          </button>
          <button className="runs-btn" type="button" onClick={download}>下载</button>
        </div>
      </header>

      <div
        className="log-stream__scroll"
        ref={scrollRef}
        onScroll={() => {
          const element = scrollRef.current;
          if (!element) return;
          setFollow(element.scrollHeight - element.scrollTop - element.clientHeight < 24);
        }}
        role="log"
        aria-live="polite"
      >
        {visible.length === 0 && <p className="log-stream__empty">{lines.length ? '没有符合该级别的日志' : '暂无日志'}</p>}
        {visible.map((line) => (
          <div key={`${line.seq}-${line.text.slice(0, 12)}`} className={`log-line log-line--${line.level}`} data-level={line.level}>
            <span className="log-line__seq">{line.seq}</span>
            <span className="log-line__text">{line.text}</span>
          </div>
        ))}
      </div>

      {tools.length > 0 && (
        <div className="tool-cards">
          {tools.map((tool) => (
            <details key={tool.callId} className={`tool-card tool-card--${tool.status}`} data-call-id={tool.callId}>
              <summary>
                <span className="tool-card__name">{tool.name}</span>
                <span className="tool-card__status">{TOOL_STATES[tool.status]}</span>
                {tool.durationMs !== null && <span className="tool-card__duration">{tool.durationMs}ms</span>}
              </summary>
              <div className="tool-card__body">
                <p className="tool-card__label">入参</p>
                <pre>{stringify(tool.input)}</pre>
                <p className="tool-card__label">结果</p>
                <pre>{stringify(tool.output)}</pre>
              </div>
            </details>
          ))}
        </div>
      )}
    </section>
  );
}

function stringify(value: unknown): string {
  if (value === undefined) return '—';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
