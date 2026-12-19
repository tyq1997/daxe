import { memo, useEffect, useState, type ReactElement } from 'react';

export type LiveElapsedFormatter = (elapsedMs: number) => string;

export interface LiveElapsedProps {
  /** 开始时间：epoch 毫秒或可解析的时间字符串。 */
  startedAt?: number | string | null;
  /** 将已流逝毫秒格式化为展示文本；默认与工作台耗时一致（MM:SS，满 1 小时为 HH:MM:SS）。 */
  format?: LiveElapsedFormatter;
  /** 刷新周期（毫秒），默认 1000ms。 */
  intervalMs?: number;
  className?: string;
  title?: string;
  role?: string;
  'data-testid'?: string;
}

export function formatLiveElapsed(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function parseStartedAt(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function LiveElapsedImpl({
  startedAt,
  format = formatLiveElapsed,
  intervalMs = 1000,
  className,
  title,
  role,
  'data-testid': testId,
}: LiveElapsedProps): ReactElement {
  const [now, setNow] = useState(() => Date.now());
  const startMs = parseStartedAt(startedAt);
  const period = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 1000;

  useEffect(() => {
    setNow(Date.now());
    if (typeof document === 'undefined') return;

    let timer: ReturnType<typeof setInterval> | null = null;
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const start = () => {
      if (timer !== null || document.hidden) return;
      timer = setInterval(() => {
        if (!document.hidden) setNow(Date.now());
      }, period);
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
        return;
      }
      setNow(Date.now());
      start();
    };

    start();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [period, startMs]);

  const elapsedMs = startMs === null ? null : Math.max(0, now - startMs);
  return (
    <span className={className} title={title} role={role} data-testid={testId}>
      {elapsedMs === null ? '' : format(elapsedMs)}
    </span>
  );
}

LiveElapsedImpl.displayName = 'LiveElapsed';

/**
 * 轻量实时耗时文本：计时状态封闭在组件内部，定期刷新时只有自身 <span> 重渲染。
 * 页面处于后台（document.hidden）时停止定时器，回到前台后立即校准并恢复。
 */
export const LiveElapsed = memo(LiveElapsedImpl);
LiveElapsed.displayName = 'LiveElapsed';
