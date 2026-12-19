import {
  useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type PointerEvent,
} from 'react';
import { useAgentRegistryRevision } from '../../hooks/use-agent-registry-revision.ts';
import { createSessionApiClient } from '../auth/session.ts';
import { isAgentUnavailable, loadIssueAgents, statusLabel, type AgentOption } from '../issues/assignee-model.ts';
import { createIssueApi, type IssueRecord } from '../issues/issues-api.ts';
import { STATE_LABEL } from '../issues/types.ts';
import { resolveAssignmentCommand } from './assignment-command.ts';

type Assignment = { agent: AgentOption; issues: IssueRecord[] };
type ChatLine = { prompt?: string; answer: string; failures?: string[] };
type Point = { x: number; y: number };
type SelectionBox = { left: number; top: number; width: number; height: number };
const pageSize = 80;
const dragType = 'application/x-daxe-assignment';

function selectionBox(from: Point, to: Point): SelectionBox {
  return {
    left: Math.min(from.x, to.x), top: Math.min(from.y, to.y),
    width: Math.abs(from.x - to.x), height: Math.abs(from.y - to.y),
  };
}

export function AssignmentPanel({ teamId }: { teamId: string }) {
  const client = useMemo(() => createSessionApiClient(teamId, { onError: () => {} }), [teamId]);
  const issueApi = useMemo(() => createIssueApi({ client }), [client]);
  const [issues, setIssues] = useState<IssueRecord[]>([]);
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState('');
  const registryRevision = useAgentRegistryRevision();
  const [revision, setRevision] = useState(0);
  const [filter, setFilter] = useState('');
  const [limit, setLimit] = useState(pageSize);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [boxMode, setBoxMode] = useState(false);
  const [box, setBox] = useState<SelectionBox>();
  const boxAnchor = useRef<Point>();
  const draggedIds = useRef<string[]>([]);
  const [hoverAgent, setHoverAgent] = useState('');
  const [prompt, setPrompt] = useState('');
  const [chat, setChat] = useState<ChatLine[]>([]);
  const [plan, setPlan] = useState<Assignment>();
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const chatLog = useRef<HTMLDivElement>(null);
  const review = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setPending(true);
    setError('');
    void Promise.all([
      issueApi.listAll({ teamId, signal: controller.signal }),
      loadIssueAgents(client, controller.signal, teamId),
    ]).then(([rows, nextAgents]) => {
      if (controller.signal.aborted) return;
      const available = rows.filter((issue) => issue.state !== 'done' && issue.state !== 'canceled');
      const ids = new Set(available.map(({ id }) => id));
      setIssues(available);
      setAgents(nextAgents);
      setPlan((current) => current && nextAgents.some((agent) => agent.id === current.agent.id && !isAgentUnavailable(agent)) ? current : undefined);
      setSelected((current) => new Set([...current].filter((id) => ids.has(id))));
    }).catch((cause) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法加载事项和智能体');
    }).finally(() => { if (!controller.signal.aborted) setPending(false); });
    return () => controller.abort();
  }, [client, issueApi, registryRevision, revision, teamId]);

  useEffect(() => {
    const log = chatLog.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [chat]);

  useEffect(() => {
    review.current?.scrollIntoView({ block: 'nearest' });
  }, [plan]);

  const query = filter.trim().toLocaleLowerCase();
  const filtered = issues.filter((issue) => `${issue.identifier} ${issue.title}`.toLocaleLowerCase().includes(query));
  const visible = filtered.slice(0, limit);
  const allVisible = visible.length > 0 && visible.every(({ id }) => selected.has(id));
  const interactionDisabled = pending || saving || Boolean(error);
  const agentNames = new Map(agents.map(({ id, name }) => [id, name]));
  const agentName = agents.find((agent) => !isAgentUnavailable(agent))?.name;

  const updateSelection = (ids: readonly string[], checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const startBox = (event: PointerEvent<HTMLDivElement>) => {
    if (!boxMode || interactionDisabled || event.button !== 0 ||
        (event.target instanceof Element && event.target.closest('input,button,a'))) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    boxAnchor.current = { x: event.clientX, y: event.clientY };
  };
  const moveBox = (event: PointerEvent<HTMLDivElement>) => {
    if (boxAnchor.current) {
      setBox(selectionBox(boxAnchor.current, { x: event.clientX, y: event.clientY }));
    }
  };
  const clearBox = () => {
    boxAnchor.current = undefined;
    setBox(undefined);
  };
  const finishBox = (event: PointerEvent<HTMLDivElement>) => {
    const anchor = boxAnchor.current;
    if (!anchor) return;
    clearBox();
    const rect = selectionBox(anchor, { x: event.clientX, y: event.clientY });
    if (rect.width < 4 && rect.height < 4) return;
    const area = event.currentTarget.getBoundingClientRect();
    const left = Math.max(rect.left, area.left);
    const right = Math.min(rect.left + rect.width, area.right);
    const top = Math.max(rect.top, area.top);
    const bottom = Math.min(rect.top + rect.height, area.bottom);
    const ids = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-issue-id]')]
      .filter((row) => {
        const bounds = row.getBoundingClientRect();
        return bounds.top < bottom && bounds.bottom > top && bounds.left < right && bounds.right > left;
      })
      .map((row) => row.dataset.issueId!);
    updateSelection(ids, true);
    setBoxMode(false);
  };

  const stage = (agent: AgentOption, ids: readonly string[], instruction?: string) => {
    const batch = issues.filter(({ id }) => ids.includes(id));
    if (interactionDisabled) return;
    if (!batch.length || isAgentUnavailable(agent)) {
      setChat((lines) => [...lines, {
        ...(instruction ? { prompt: instruction } : {}),
        answer: batch.length ? `${agent.name} 当前不可指派。` : '请先勾选或框选至少一个事项。',
      }]);
      setPlan(undefined);
      return;
    }
    if (instruction) {
      setChat((lines) => [...lines, { prompt: instruction, answer: '指派清单已生成，请核对后确认。' }]);
    }
    setPlan({ agent, issues: batch });
  };

  const send = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const instruction = prompt.trim();
    if (!instruction || interactionDisabled) return;
    const resolved = resolveAssignmentCommand(instruction, issues, agents, selected);
    setPrompt('');
    if (resolved.error) {
      setPlan(undefined);
      setChat((lines) => [...lines, { prompt: instruction, answer: resolved.error }]);
    } else if (resolved.agent && resolved.ids) {
      stage(resolved.agent, resolved.ids, instruction);
    }
  };

  const confirm = async () => {
    if (!plan || interactionDisabled || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    const { agent, issues: batch } = plan;
    const updated = new Map<string, IssueRecord>();
    const failures: string[] = [];
    for (let start = 0; start < batch.length; start += 6) {
      const results = await Promise.allSettled(batch.slice(start, start + 6).map(async (issue) =>
        issue.assigneeType === 'agent' && issue.assigneeId === agent.id ? issue
          : issueApi.setProperties(issue.id, issue.version, { assigneeType: 'agent', assigneeId: agent.id }),
      ));
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') updated.set(result.value.id, result.value);
        else failures.push(`${batch[start + index]!.identifier} · ${result.reason instanceof Error ? result.reason.message : '指派失败'}`);
      });
    }
    setIssues((rows) => rows.map((row) => updated.get(row.id) ?? row));
    updateSelection([...updated.keys()], false);
    const failedIds = batch.filter(({ id }) => !updated.has(id)).map(({ id }) => id);
    if (failedIds.length) updateSelection(failedIds, true);
    setChat((lines) => [...lines, {
      answer: `${agent.name} · 指派完成 ${updated.size}/${batch.length} 项${failures.length ? '。未成功的事项已保留选中。' : '。'}`,
      ...(failures.length ? { failures } : {}),
    }]);
    setPlan(undefined);
    setSaving(false);
    inFlight.current = false;
    if (failures.length) setRevision((value) => value + 1);
  };

  const startDrag = (event: DragEvent, id: string) => {
    if (interactionDisabled || boxMode) { event.preventDefault(); return; }
    draggedIds.current = selected.has(id) ? [...selected] : [id];
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(dragType, 'issues');
  };
  const endDrag = () => { draggedIds.current = []; setHoverAgent(''); };
  const overwriteCount = plan?.issues.filter((issue) =>
    issue.assigneeId && (issue.assigneeType !== 'agent' || issue.assigneeId !== plan.agent.id)).length ?? 0;

  return <section className="assignment" aria-label="任务指派">
    <div className="assignment__grid">
      <section className="lw-card assignment__pane" aria-labelledby="assignment-issues-title">
        <header className="assignment__heading">
          <h2 id="assignment-issues-title">事项 <span>{issues.length}</span></h2>
          <button type="button" className="lw-secondary" disabled={pending || saving}
            onClick={() => setRevision((value) => value + 1)}>刷新</button>
        </header>
        <div className="assignment__filter">
          <input type="search" aria-label="搜索可指派事项" placeholder="按编号或标题搜索"
            value={filter} maxLength={200} onChange={(event) => { setFilter(event.target.value); setLimit(pageSize); }} />
          <button type="button" className="lw-secondary" aria-pressed={boxMode}
            disabled={interactionDisabled || visible.length === 0}
            onClick={() => { clearBox(); setBoxMode(!boxMode); }}>{boxMode ? '退出框选' : '框选'}</button>
        </div>
        <div className="assignment__selection">
          <label><input type="checkbox" checked={allVisible} disabled={interactionDisabled || visible.length === 0}
            onChange={(event) => updateSelection(visible.map(({ id }) => id), event.target.checked)} />选中当前列表</label>
          {selected.size > 0 && <button type="button" className="lw-secondary" disabled={saving}
            onClick={() => setSelected(new Set())}>清除 {selected.size} 项选择</button>}
        </div>
        {boxMode && <p className="assignment__hint">在事项区域按住鼠标拖出选框。</p>}
        {pending && <p className="assignment__hint" role="status">正在读取事项与智能体…</p>}
        {error && <p className="lw-error" role="alert">{error}</p>}
        <div className="assignment__issues" data-box-mode={boxMode} onPointerDown={startBox}
          onPointerMove={moveBox} onPointerUp={finishBox} onPointerCancel={clearBox} onLostPointerCapture={clearBox}>
          {!pending && !error && visible.length === 0 && <p className="assignment__hint">
            {query ? '没有匹配的事项。' : '当前团队没有可指派的事项。'}
          </p>}
          <ul>
            {visible.map((issue) => <li key={issue.id} data-issue-id={issue.id} data-selected={selected.has(issue.id)}>
              <input type="checkbox" aria-label={`选择 ${issue.identifier}`} checked={selected.has(issue.id)}
                disabled={interactionDisabled} onChange={(event) => updateSelection([issue.id], event.target.checked)} />
              <div className="assignment__issue-copy">
                <div className="assignment__issue-meta">
                  <span>{issue.identifier}</span>
                  <span>{STATE_LABEL[issue.state] ?? issue.state}</span>
                  {issue.assigneeType === 'agent' && issue.assigneeId && agentNames.get(issue.assigneeId) &&
                    <span>{agentNames.get(issue.assigneeId)}</span>}
                </div>
                <strong title={issue.title}>{issue.title}</strong>
              </div>
              <span className="assignment__grip" draggable={!interactionDisabled && !boxMode} aria-hidden="true"
                title="拖到目标智能体" onDragStart={(event) => startDrag(event, issue.id)} onDragEnd={endDrag}>⠿</span>
            </li>)}
          </ul>
          {visible.length < filtered.length && <button type="button" className="lw-secondary assignment__more"
            onClick={() => setLimit((value) => value + pageSize)}>显示更多事项</button>}
          {box && <div className="assignment__box" aria-hidden="true" style={box} />}
        </div>
      </section>
      <section className="lw-card assignment__pane" aria-labelledby="assignment-agents-title">
        <header className="assignment__heading"><h2 id="assignment-agents-title">智能体 <span>{agents.length}</span></h2></header>
        <p className="assignment__hint">拖入单个事项或已选事项，也可以点选目标智能体。</p>
        <ul className="assignment__agents">
          {agents.map((agent) => {
            const disabled = interactionDisabled || isAgentUnavailable(agent);
            return <li key={agent.id} data-drop-active={hoverAgent === agent.id}
              onDragOver={(event) => {
                if (disabled || !draggedIds.current.length || !event.dataTransfer.types.includes(dragType)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                setHoverAgent(agent.id);
              }}
              onDragLeave={(event) => {
                if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setHoverAgent('');
              }}
              onDrop={(event) => {
                if (disabled || !draggedIds.current.length || !event.dataTransfer.types.includes(dragType)) return;
                event.preventDefault();
                stage(agent, draggedIds.current);
                endDrag();
              }}>
              <div className="assignment__agent-copy"><strong>{agent.name}</strong>
                <span><i data-status={agent.enabled ? agent.status : 'paused'} />
                  {agent.enabled ? statusLabel(agent.status) : '已禁用'}
                  {agent.enabled && agent.status === 'offline' && agent.acceptsOfflineAssignment && ' · 上线后可领取'}</span></div>
              <button type="button" className="lw-secondary" disabled={disabled || !selected.size}
                aria-label={`指派所选事项给 ${agent.name}`}
                onClick={() => stage(agent, [...selected])}>指派所选</button>
            </li>;
          })}
        </ul>
        {!pending && !error && !agents.length && <p className="assignment__hint">这个团队还没有智能体。</p>}
      </section>
    </div>
    <section className="lw-card assignment__pane assignment__chat" aria-labelledby="assignment-chat-title">
      <header className="assignment__heading"><h2 id="assignment-chat-title">对话指派</h2></header>
      {chat.length > 0 && <div className="assignment__log" role="log" ref={chatLog}>
        {chat.map((line, index) => <div key={index}>
          {line.prompt && <p className="assignment__prompt">{line.prompt}</p>}
          <p>{line.answer}</p>
          {line.failures && <ul>{line.failures.map((failure) => <li key={failure}>{failure}</li>)}</ul>}
        </div>)}
      </div>}
      {plan && <div className="assignment__review" role="region" aria-label="确认任务指派" ref={review}>
        <strong>将 {plan.issues.length} 个事项指派给 {plan.agent.name}</strong>
        <p>{plan.issues.map(({ identifier }) => identifier).join('、')}</p>
        {overwriteCount > 0 && <p>其中 {overwriteCount} 项已有负责人，确认后将改派。</p>}
        <div><button type="button" className="lw-secondary" disabled={saving} onClick={() => setPlan(undefined)}>取消</button>
          <button type="button" className="lw-primary" disabled={interactionDisabled}
            onClick={() => void confirm()}>{saving ? '正在指派…' : '确认指派'}</button></div>
      </div>}
      <form className="assignment__form" onSubmit={send}>
        <input aria-label="任务指派消息" placeholder={agentName ? `把选中的事项交给 ${agentName}` : '输入任务指派要求'}
          value={prompt} maxLength={2000} onChange={(event) => setPrompt(event.target.value)} />
        <button type="submit" className="lw-primary" disabled={interactionDisabled || !prompt.trim()}>发送</button>
      </form>
    </section>
  </section>;
}
