import { useEffect, useRef, useState } from 'react';
import type { AccountRelayEvent } from './model.ts';
import { extractRelayEvents, type RelayEventLogRow } from './relay-events.ts';
import { RelayTrajectory } from './RelayTrajectory.tsx';

export interface IssueRelayTrajectoryProps {
  issueId: string;
  /** 复用轮巡时间轴加载函数；`loadTimeline` 的身份可不稳定（内部用 ref 读取最新值）。 */
  loadTimeline?: (issueId: string) => Promise<RelayEventLogRow[]>;
  title?: string;
}

/**
 * 轮巡展开面板中的紧凑接力轨迹：展开时按需读取该事项时间轴，仅保留 `账号接力` 日志。
 * 没有接力事件时不渲染任何占位节点。
 */
export function IssueRelayTrajectory({
  issueId,
  loadTimeline,
  title = '账号接力轨迹',
}: IssueRelayTrajectoryProps): JSX.Element | null {
  const [events, setEvents] = useState<AccountRelayEvent[] | null>(null);
  const loaderRef = useRef(loadTimeline);
  loaderRef.current = loadTimeline;
  const hasLoader = Boolean(loadTimeline);

  useEffect(() => {
    setEvents(null);
    const loader = loaderRef.current;
    if (!loader) return;
    let active = true;
    void loader(issueId)
      .then((rows) => {
        if (active) setEvents(extractRelayEvents(rows ?? []));
      })
      .catch(() => {
        if (active) setEvents([]);
      });
    return () => {
      active = false;
    };
  }, [issueId, hasLoader]);

  if (!hasLoader || !events || events.length === 0) return null;
  return <RelayTrajectory events={events} compact title={title} />;
}
