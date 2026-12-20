import { useMemo, useState } from 'react';
import { useVisibilityInterval } from '../../lib/visibility-poll.ts';
import {
  eventResultLabel,
  formatEventDateTime,
  formatEventTime,
  formatRemaining,
  planModeLabel,
  remainingMs,
  type AccountRelayEvent,
} from './model.ts';
import { relayEventSentence, sortRelayEvents } from './relay-events.ts';

export interface RelayTrajectoryProps {
  events: readonly AccountRelayEvent[];
  /** 紧凑模式：用于事项执行记录 / 轮巡展开面板。 */
  compact?: boolean;
  title?: string;
  /** 测试可注入固定时间；不传时每秒按页面可见性刷新倒计时。 */
  now?: number;
}

/**
 * 账号接力轨迹（TAN-11217）。
 * - 存在接力事件时才渲染；
 * - 全部候选耗尽时显示「预计最早恢复时间」倒计时（页面隐藏时暂停刷新）。
 */
export function RelayTrajectory({
  events,
  compact = false,
  title = '账号接力轨迹',
  now: fixedNow,
}: RelayTrajectoryProps): JSX.Element | null {
  const [tick, setTick] = useState(() => fixedNow ?? Date.now());
  useVisibilityInterval(() => setTick(Date.now()), fixedNow === undefined ? 1_000 : null);
  const now = fixedNow ?? tick;
  const sorted = useMemo(() => sortRelayEvents(events), [events]);

  if (sorted.length === 0) return null;

  return (
    <section
      className={`relay-trajectory${compact ? ' is-compact' : ''}`}
      data-testid="relay-trajectory"
      aria-label={title}
    >
      <h4>{title}</h4>
      <ol>
        {sorted.map((event) => {
          const exhausted = event.result === 'exhausted';
          const remaining = remainingMs(event.earliestResetAt, now);
          return (
            <li key={event.id} data-result={event.result} data-testid="relay-trajectory-item">
              <time dateTime={event.at} title={formatEventDateTime(event.at)}>
                {formatEventTime(event.at)}
              </time>
              {' · '}
              <span className="relay-trajectory__text">{relayEventSentence(event)}</span>
              <span className="relay-trajectory__tags">
                <span className="relay-trajectory__tag" data-kind="fault">
                  {event.faultCode}
                </span>
                <span className="relay-trajectory__tag" data-kind="mode">
                  {planModeLabel(event.mode)}
                </span>
                <span className="relay-trajectory__tag" data-kind="result" data-result={event.result}>
                  {eventResultLabel(event.result)}
                </span>
              </span>
              {exhausted && event.earliestResetAt && (
                <span className="relay-trajectory__reset" data-testid="relay-earliest-reset">
                  预计最早恢复时间：
                  {formatEventDateTime(event.earliestResetAt)}
                  {remaining === null
                    ? ''
                    : remaining <= 0
                      ? '（已到恢复时间）'
                      : `（剩余 ${formatRemaining(remaining)}）`}
                </span>
              )}
              {exhausted && !event.earliestResetAt && (
                <span className="relay-trajectory__reset is-manual" data-testid="relay-manual-required">
                  全部候选已熔断，需人工解除
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
