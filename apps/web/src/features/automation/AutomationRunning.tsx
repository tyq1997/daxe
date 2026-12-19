import { useEffect, useState } from 'react';
import { createSessionApiClient } from '../auth/session.ts';
import { patrolPath, processingTime, type PatrolTask } from './patrol-api.ts';

export function AutomationRunning({ teamId }: { teamId: string }) {
  const [tasks, setTasks] = useState<PatrolTask[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const api = createSessionApiClient(teamId, { onError: () => {} });
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const { items } = await api.get<{ items: PatrolTask[] }>(patrolPath(teamId) + '/status', { signal: controller.signal });
        if (!controller.signal.aborted) { setTasks(items.filter((task) => task.active)); setError(''); }
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '读取运行状态失败');
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 3500);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [teamId]);
  const groups = new Map<string, PatrolTask[]>();
  for (const task of tasks ?? []) {
    const key = task.agentId || task.agentName || '';
    const items = groups.get(key) ?? [];
    items.push(task); groups.set(key, items);
  }
  return <section className="auto-running">
    <header className="auto-running__head"><h2>正在执行</h2>
      {tasks && <span>{groups.size} 个智能体 · {new Set(tasks.map((task) => task.issueId)).size} 个事项</span>}</header>
    {error && <p role="alert" className="lw-error">{error}</p>}
    {!tasks && !error && <p role="status">正在读取运行状态…</p>}
    {tasks?.length === 0 && <p className="auto-running__empty">当前没有正在执行的事项</p>}
    {[...groups.entries()].map(([id, group]) => <section key={id} className="auto-running__agent lw-card">
      <header><i aria-hidden="true" /><h3>{group[0]?.agentName || '智能体'}</h3><span>{group.length} 项运行</span></header>
      {group.map((task) => <article key={task.runId || task.issueId}>
        <div className="auto-running__issue"><span>{task.projectName && task.projectName + ' · '}{task.identifier}</span>
          <a href={'#/issues?issue=' + encodeURIComponent(task.identifier)}>{task.title}</a>
          {task.sessionId && task.agentId ?
            <a className="auto-running__session" href={'#/chat?agent=' + encodeURIComponent(task.agentId) + '&session=' + encodeURIComponent(task.sessionId)}
              title={task.sessionId}>会话 · {task.sessionId.slice(0, 12)} ↗</a> : task.runId ?
            <a className="auto-running__session" href={'#/runs?run=' + encodeURIComponent(task.runId)}>查看任务运行记录 ↗</a> :
            <small>等待会话回执</small>}
        </div>
        <div className="auto-running__state"><b>{task.phase === 'reviewing' ? '评审中' : '处理中'}</b>
          <span>{[task.model, task.effort].filter(Boolean).join(' · ') || '模型待回报'}</span>
          <small>已用 {processingTime(task.startedAt)} · 返修 {task.repairs} 次</small></div>
      </article>)}
    </section>)}
  </section>;
}
