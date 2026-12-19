import { createContext, useContext, useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { createSessionApiClient } from '../auth/session.ts';
import { createVisibilityPoller } from '../../lib/visibility-poll.ts';
import { formatPatrolDate, patrolPath, processingTime, type PatrolTask } from './patrol-api.ts';
import { patrolTaskStatusLabel } from './patrol-labels.ts';

export const PatrolIssueContext = createContext<ReadonlyMap<string, PatrolTask>>(new Map());

export function usePatrolIssueStatus(teamKeys: string) {
  const [status, setStatus] = useState<ReadonlyMap<string, PatrolTask>>(new Map());
  useEffect(() => {
    if (!teamKeys) { setStatus(new Map()); return; }
    const controller = new AbortController();
    const teams = teamKeys.split('\n');
    const refresh = async () => {
      const rows = await Promise.all(teams.map(async (team) =>
        createSessionApiClient(team, { onError: () => {}, retries: 0 })
          .get<{ items: PatrolTask[] }>(patrolPath(team) + '/status', { signal: controller.signal })
          .then(({ items }) => items).catch(() => []),
      ));
      if (!controller.signal.aborted) setStatus(new Map(rows.flat().map((task) => [task.issueId, task])));
    };
    const poller = createVisibilityPoller(refresh, { intervalMs: 8_000 });
    poller.start();
    return () => { poller.destroy(); controller.abort(); };
  }, [teamKeys]);
  return status;
}

export function PatrolIssueBadge({ issueId }: { issueId: string }) {
  const task = useContext(PatrolIssueContext).get(issueId);
  const tipId = useId();
  const [pos, setPos] = useState<{top?: number; bottom?: number; left: number} | null>(null);
  useEffect(() => {
    if (!pos) return;
    const hide = () => setPos(null);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => { window.removeEventListener('scroll', hide, true); window.removeEventListener('resize', hide); };
  }, [pos]);
  if (!task || !['working', 'reviewing', 'awaiting_review', 'rework', 'approved', 'blocked'].includes(task.phase)) return null;
  const name = patrolTaskStatusLabel(task);
  const details = [task.agentName && '智能体 ' + task.agentName, task.model && '模型 ' + task.model,
    task.effort && '推理档位 ' + task.effort, task.startedAt && '开始 ' + formatPatrolDate(task.startedAt), '返修 ' + task.repairs + ' 次',
    task.blocker?.reason, task.sessionId && '会话 ID ' + task.sessionId].filter(Boolean).join('\n');
  function show(el: HTMLElement) {
    const box = el.getBoundingClientRect();
    setPos({ left: Math.max(8, Math.min(box.left, window.innerWidth - 328)),
      ...(box.bottom + 220 <= window.innerHeight || box.top < window.innerHeight / 2
        ? { top: box.bottom + 6 } : { bottom: window.innerHeight - box.top + 6 }) });
  }
  return <span className="patrol-badge" data-active={Boolean(task.active)} data-phase={task.phase} data-blocked={task.phase === 'blocked'}
    tabIndex={0} aria-label={name + '，' + details.replaceAll('\n', '，')} aria-describedby={pos ? tipId : undefined}
    onMouseEnter={(e) => show(e.currentTarget)} onMouseLeave={() => setPos(null)}
    onFocus={(e) => show(e.currentTarget)} onBlur={() => setPos(null)} onKeyDown={(e) => { if (e.key === 'Escape') setPos(null); }}>
    <i aria-hidden="true" /><span className="patrol-badge__label">{name}</span>
    {pos && createPortal(<div className="patrol-tooltip" role="tooltip" id={tipId} style={pos}>
      <strong>{task.identifier} · {name}</strong>
      <dl>{Object.entries({ 智能体: task.agentName, 模型: task.model, 推理档位: task.effort,
        开始时间: task.startedAt && formatPatrolDate(task.startedAt),
        已用时间: task.active && processingTime(task.startedAt), 返修次数: task.repairs + ' 次',
        合并返修次数: task.mergeRepairAttempts ? task.mergeRepairAttempts + ' 次' : undefined, 阻塞原因: task.blocker?.reason })
        .filter(([, value]) => Boolean(value)).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        <div><dt>会话 ID</dt><dd><code>{task.sessionId || '暂无'}</code></dd></div>
      </dl></div>, document.body)}
  </span>;
}
