import { useAgentRegistryRevision } from '../../hooks/use-agent-registry-revision.ts';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  avatarColor,
  initials,
  isAgentUnavailable,
  loadAgentsFromApi,
  statusLabel,
  type AgentOption,
  type AgentRuntimeStatus,
  type AssigneeValue,
  type PersonOption,
} from './assignee-model.ts';

export {
  avatarColor,
  initials,
  isAgentUnavailable,
  loadAgentsFromApi,
  statusLabel,
  type AgentOption,
  type AgentRuntimeStatus,
  type AssigneeValue,
  type PersonOption,
} from './assignee-model.ts';

export interface AssigneePickerProps {
  value?: AssigneeValue | null;
  onChange: (next: AssigneeValue | null) => void;
  /** 测试或宿主可注入加载器，默认使用智能体注册表与实时状态。 */
  agents?: AgentOption[];
  people?: PersonOption[];
  loadAgents?: () => Promise<AgentOption[]>;
  searchPlaceholder?: string;
  teamId?: string;
  compact?: boolean;
}

function matches(name: string, query: string): boolean {
  return name.toLowerCase().includes(query.trim().toLowerCase());
}

export function AssigneePicker({
  value = null,
  onChange,
  agents: injectedAgents,
  people = [],
  loadAgents,
  teamId,
  searchPlaceholder = '搜索成员或智能体',
  compact = false,
}: AssigneePickerProps): JSX.Element {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const showOptions = !compact || expanded;
  const changeAssignee = (next: AssigneeValue | null) => {
    if (compact) {
      setExpanded(false);
      setQuery('');
    }
    onChange(next);
  };
  const [loaded, setLoaded] = useState<AgentOption[] | null>(null);
  const [error, setError] = useState('');

  const registryRevision = useAgentRegistryRevision(!injectedAgents);
  const fetcher = useCallback(
    () => (loadAgents ? loadAgents() : loadAgentsFromApi(fetch, teamId)),
    [loadAgents, teamId],
  );

  useEffect(() => {
    if (injectedAgents) return;
    let cancelled = false;
    void fetcher()
      .then((items) => {
        if (!cancelled) { setLoaded(items); setError(''); }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : '加载智能体失败');
      });
    return () => {
      cancelled = true;
    };
  }, [fetcher, injectedAgents, registryRevision]);

  const agents = injectedAgents ?? loaded ?? [];
  const visiblePeople = useMemo(
    () => people.filter((person) => matches(person.name, query)),
    [people, query],
  );
  const visibleAgents = useMemo(
    () => agents.filter((agent) => (!teamId || !agent.teamId || agent.teamId === teamId || agent.teamIds?.includes(teamId)) && matches(agent.name, query)),
    [agents, query, teamId],
  );

  const selectedName = useMemo(() => {
    if (!value) return null;
    if (value.type === 'user')
      return people.find((person) => person.id === value.id)?.name ?? value.id;
    return agents.find((agent) => agent.id === value.id)?.name ?? value.id;
  }, [value, people, agents]);

  const option = (arg: {
    key: string;
    name: string;
    type: 'user' | 'agent';
    id: string;
    disabled?: boolean;
    status?: AgentRuntimeStatus;
    source?: 'team' | 'remote';
    avatarUrl?: string;
  }): JSX.Element => {
    const selected = value?.type === arg.type && value.id === arg.id;
    return (
      <li key={arg.key}>
        <button
          type="button"
          className={`assignee-option${selected ? ' is-selected' : ''}${arg.disabled ? ' is-disabled' : ''}`}
          data-testid={`assignee-option-${arg.id}`}
          data-type={arg.type}
          data-status={arg.status ?? undefined}
          disabled={arg.disabled === true}
          aria-disabled={arg.disabled === true}
          onClick={() => {
            if (arg.disabled) return;
            changeAssignee({ type: arg.type, id: arg.id });
          }}
        >
          <span
            className="assignee-avatar"
            style={{ background: avatarColor(arg.id) }}
            aria-hidden="true"
          >
            {initials(arg.name)}
          </span>
          <span className="assignee-name">{arg.name}</span>
          {arg.source === 'remote' && <span className="assignee-source">远程</span>}
          {arg.status && (
            <span className={`assignee-status is-${arg.status}`} data-status={arg.status}>
              <span className="assignee-status__dot" aria-hidden="true" />
              {statusLabel(arg.status)}
            </span>
          )}
          {arg.disabled && <span className="assignee-unavailable">不可选</span>}
        </button>
      </li>
    );
  };

  return (
    <div className="assignee-picker" data-testid="assignee-picker">
      {compact && (
        <div className="assignee-picker__summary">
          <span className="assignee-picker__selection">
            {value && selectedName && <span className="assignee-avatar" style={{ background: avatarColor(value.id) }} aria-hidden="true">{initials(selectedName)}</span>}
            <span>{selectedName ?? '未指派'}</span>
          </span>
          <button type="button" className="assignee-picker__toggle" aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起' : selectedName ? '更换' : '指派'}
          </button>
        </div>
      )}
      {showOptions && <>
      <input
        type="search"
        className="assignee-picker__search"
        placeholder={searchPlaceholder}
        aria-label={searchPlaceholder}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {selectedName && (
        <div className="assignee-picker__current">
          {!compact && <>当前：{selectedName}</>}
          <button type="button" className="assignee-picker__clear" onClick={() => changeAssignee(null)}>
            取消指派
          </button>
        </div>
      )}
      {error && (
        <p className="assignee-picker__error" role="alert">
          {error}
        </p>
      )}

      {visiblePeople.length > 0 && (
        <section className="assignee-group" aria-label="成员">
          <h4 className="assignee-group__title">成员</h4>
          <ul>
            {visiblePeople.map((person) =>
              option({ key: `user:${person.id}`, name: person.name, type: 'user', id: person.id }),
            )}
          </ul>
        </section>
      )}

      <section className="assignee-group" aria-label="智能体">
        <h4 className="assignee-group__title">智能体</h4>
        {visibleAgents.length === 0 ? (
          <p className="assignee-group__empty">没有匹配的智能体</p>
        ) : (
          <ul>
            {visibleAgents.map((agent) =>
              option({
                key: `agent:${agent.id}`,
                name: agent.name,
                type: 'agent',
                id: agent.id,
                disabled: isAgentUnavailable(agent),
                status: agent.status,
                source: agent.source ?? 'team',
              }),
            )}
          </ul>
        )}
      </section>
      </>}
    </div>
  );
}
