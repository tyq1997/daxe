import { useEffect, useId, useState, type KeyboardEvent, type ReactElement } from 'react';
import { useAgentStatus, type AgentStatus } from '../../hooks/use-agent-status.ts';
import type { AgentRecord } from '../agents/types.ts';

const statusLabels: Record<AgentStatus | 'unknown', string> = {
  idle: '空闲',
  offline: '离线',
  working: '工作中',
  paused: '已暂停',
  error: '异常',
  unknown: '状态待确认',
};

export function ChatAgentPicker({ agents, current, onChange }: {
  agents: AgentRecord[];
  current: AgentRecord;
  onChange: (id: string) => void;
}): ReactElement {
  const fieldId = useId();
  const listId = `${fieldId}-options`;
  const labelId = `${fieldId}-label`;
  const { items, error } = useAgentStatus();
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(0);
  const selected = agents.findIndex((agent) => agent.id === current.id);
  const statuses = new Map(items.map(({ agentId, status }) => [agentId, status]));

  useEffect(() => {
    if (open) document.getElementById(`${listId}-${highlighted}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, listId, highlighted]);

  const select = (id: string) => {
    setOpen(false);
    if (id !== current.id) onChange(id);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    switch (event.key) {
      case 'Escape':
        if (!open) return;
        event.stopPropagation();
        setOpen(false);
        break;
      case 'ArrowDown':
      case 'ArrowUp': {
        const offset = event.key === 'ArrowDown' ? 1 : -1;
        setHighlighted(open ? Math.max(0, Math.min(highlighted + offset, agents.length - 1)) : selected);
        setOpen(true);
        break;
      }
      case 'Home':
      case 'End':
        setHighlighted(event.key === 'Home' ? 0 : agents.length - 1);
        setOpen(true);
        break;
      case 'Enter':
      case ' ':
        if (!open) return;
        if (agents[highlighted]) select(agents[highlighted].id);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  const agentLabel = (agent: AgentRecord) => {
    const status = (!error && statuses.get(agent.id)) || (agent.enabled ? 'unknown' : 'paused');
    return <>
      <span className="chat-page__agent-status-dot" data-status={status} aria-hidden="true" />
      <span className="chat-page__agent-name" title={agent.name}>{agent.name}</span>
      <span className="chat-page__agent-status">{statusLabels[status]}</span>
    </>;
  };

  return <div className="chat-page__agent-picker">
    <span id={labelId}>对话对象</span>
    <button type="button" className="chat-page__agent-trigger" role="combobox" aria-labelledby={labelId}
      aria-controls={listId} aria-expanded={open} aria-haspopup="listbox"
      aria-activedescendant={open ? `${listId}-${highlighted}` : undefined}
      onClick={() => { if (!open) setHighlighted(selected); setOpen(!open); }}
      onBlur={() => setOpen(false)} onKeyDown={onKeyDown}>
      {agentLabel(current)}
      <span className="chat-page__agent-chevron" aria-hidden="true" />
    </button>
    <ul id={listId} className="chat-page__agent-options" role="listbox" aria-labelledby={labelId} hidden={!open}>
      {agents.map((agent, index) => <li key={agent.id} id={`${listId}-${index}`} role="option"
        aria-selected={agent.id === current.id} className={index === highlighted ? 'is-highlighted' : undefined}
        onMouseDown={(event) => event.preventDefault()} onClick={() => select(agent.id)}>
        {agentLabel(agent)}
      </li>)}
    </ul>
  </div>;
}
