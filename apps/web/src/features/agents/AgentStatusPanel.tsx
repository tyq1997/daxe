import { useAgentStatus, type AgentStatus } from '../../hooks/use-agent-status.ts';

const LABEL: Record<AgentStatus, string> = {
  offline: '离线',
  idle: '空闲',
  working: '工作中',
  error: '错误',
  paused: '已暂停',
};

const DOT: Record<AgentStatus, string> = {
  offline: '#8b8b93',
  idle: '#3fb950',
  working: '#2f81f7',
  error: '#f85149',
  paused: '#d29922',
};

/** 侧栏智能体状态：每 agent 徽标 + 统一 counts，数据来自 useAgentStatus（HTTP+SSE）。 */
export function AgentStatusPanel(): JSX.Element {
  const { items, counts, error } = useAgentStatus();
  return (
    <section className="agent-status-panel" data-testid="agent-status-panel" aria-label="智能体状态">
      <div className="agent-status-counts" data-testid="agent-status-counts">
        {(['working', 'idle', 'offline', 'error', 'paused'] as AgentStatus[]).map((status) => (
          <span key={status} data-count={status} title={LABEL[status]} style={{ marginRight: 8 }}>
            {LABEL[status]} {counts[status]}
          </span>
        ))}
      </div>
      <div className="agent-status-badges">
        {items.map((item) => (
          <span
            key={item.agentId}
            data-testid="agent-status-badge"
            data-agent-id={item.agentId}
            data-status={item.status}
            title={`${item.name}：${LABEL[item.status]}`}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, marginRight: 8 }}
          >
            <span
              aria-hidden="true"
              style={{ width: 6, height: 6, borderRadius: 999, background: DOT[item.status], display: 'inline-block' }}
            />
            {item.name}
          </span>
        ))}
      </div>
      {error ? <span className="agent-status-error">{error}</span> : null}
    </section>
  );
}
