import type { AgentStatusItem } from '../../hooks/use-agent-status.ts';
import {
  AgentHealthMatrix,
  type AgentHealthDimensionData,
} from './AgentHealthMatrix.tsx';
import {
  AUTO_PROCESS_MODE_LABEL as MODE_LABEL,
  HEALTH_LABEL,
  STATUS_COLOR,
  STATUS_LABEL,
  computeRunStats,
  formatDuration,
  formatHeartbeat,
  type LiveStatus,
  type RunLike,
} from './logic.ts';
import type { AgentRecord } from './types.ts';
import { formatModelLabel } from './model-display.ts';

/** 状态灯 + 文案（卡片/抽屉共用）。 */
export function StatusBadge({ status, localCli }: { status: LiveStatus; localCli?: boolean }): JSX.Element {
  return (
    <span className="agent-status-badge" data-testid="status-badge" data-status={status}>
      <span
        aria-hidden="true"
        className="agent-status-dot"
        style={{
          width: 8,
          height: 8,
          borderRadius: 999,
          background: STATUS_COLOR[status],
          display: 'inline-block',
          marginRight: 6,
        }}
      />
      {status === 'idle' && localCli ? '本机可用' : STATUS_LABEL[status]}
    </span>
  );
}

/** 卡片上的状态摘要：状态灯、并发占用、队列、当前 issue、心跳。 */
export function AgentStatusSummary({
  agent,
  status,
  now = Date.now(),
}: {
  agent: AgentRecord;
  status: AgentStatusItem | undefined;
  now?: number;
}): JSX.Element {
  if (!status) return <p className="muted">实时状态待确认</p>;
  return (
    <div className="agent-status-summary" data-testid="agent-status-summary">
      <StatusBadge status={status.status} localCli={status.localCliAvailable} />
      {status.activeRuns > 0 && <span className="agent-concurrency" data-testid="agent-concurrency">
        {agent.maxConcurrentRuns == null ? `运行中 ${status.activeRuns}` : `${status.activeRuns}/${agent.maxConcurrentRuns}`}
      </span>}
      <span className="agent-queue" data-testid="agent-queue">
        队列 {status?.queuedRuns ?? 0}
      </span>
      {status.localCliAvailable === undefined &&
        <span className="agent-heartbeat" data-testid="agent-heartbeat">
          心跳 {formatHeartbeat(status.lastHeartbeatAt ?? agent.lastHeartbeatAt, now)}
        </span>}
      <span className="agent-auto-mode" data-testid="agent-auto-mode">
        自动领取 {MODE_LABEL[agent.autoProcessMode] ?? '关闭'}
      </span>
      {status?.currentIssueId && (
        <span className="agent-issue" data-testid="agent-current-issue">
          {status.currentIssueIdentifier ?? status.currentIssueId}
          {typeof status.progress === 'number' ? ` · ${Math.round(status.progress * 100)}%` : ''}
        </span>
      )}
      {status?.status === 'error' && status.lastError && (
        <span className="agent-error" role="alert" data-testid="agent-last-error">
          {status.lastError}
        </span>
      )}
      {status.healthMatrix && <AgentHealthMatrix variant="compact" matrix={status.healthMatrix} offline={status.status === 'offline' && Boolean(agent.deviceId || agent.scope === 'remote')} />}
    </div>
  );
}

/** 详情抽屉：健康度、最近运行统计、启停、紧急停止、日志入口。 */
export function AgentDetail({
  agent,
  status,
  runs,
  healthBusy = false,
  onRecheckHealth,
  onFixHealthDimension,
  onClose,
  onToggleEnabled,
  onStop,
  onOpenLogs,
}: {
  agent: AgentRecord;
  status: AgentStatusItem | undefined;
  runs: RunLike[];
  healthBusy?: boolean;
  onRecheckHealth?: () => void;
  onFixHealthDimension?: (dim: AgentHealthDimensionData) => void;
  onClose(): void;
  onToggleEnabled(enabled: boolean): void;
  onStop(): void;
  onOpenLogs(runId: string): void;
}): JSX.Element {
  const stats = computeRunStats(runs);
  return (
    <aside className="agent-detail" data-testid="agent-detail" style={{ width: 420 }}>
      <header className="agent-detail-head">
        <h2>{agent.name}</h2>
        <button type="button" aria-label="关闭详情" onClick={onClose}>
          ×
        </button>
      </header>

      <dl className="agent-detail-meta">
        <dt>实时状态</dt>
        <dd>
          {status ? <StatusBadge status={status.status} localCli={status.localCliAvailable} /> : '待确认'}
        </dd>
        <dt>健康度</dt>
        <dd data-testid="agent-health">{HEALTH_LABEL[agent.health]}{agent.healthDetail ? `（${agent.healthDetail}）` : ''}</dd>
        <dt>适配器 / 命令</dt>
        <dd>
          {agent.adapterType} · <code>{agent.command ?? '—'}</code>
        </dd>
        <dt>默认模型</dt>
        <dd>{agent.modelRef ? formatModelLabel(agent.modelRef, undefined, true) : '（跟随 provider 设置）'}</dd>
        <dt>自动处理模式</dt>
        <dd data-testid="agent-auto-mode">
          {MODE_LABEL[agent.autoProcessMode]}
          {agent.autoProcessMode === 'labeled' && agent.autoProcessLabels.length > 0
            ? `（标签：${agent.autoProcessLabels.join(', ')}）`
            : ''}
        </dd>
        <dt>并发 / 队列</dt>
        <dd>
          {status?.activeRuns ?? 0}{agent.maxConcurrentRuns == null ? '' : `/${agent.maxConcurrentRuns}`} · 队列 {status?.queuedRuns ?? 0}
        </dd>
        <dt>最近心跳</dt>
        <dd>{formatHeartbeat(status?.lastHeartbeatAt ?? agent.lastHeartbeatAt)}</dd>
      </dl>

      {status?.healthMatrix && (
        <AgentHealthMatrix
          variant="full"
          matrix={status.healthMatrix}
          busy={healthBusy}
          onRecheck={onRecheckHealth}
          onFix={onFixHealthDimension}
        />
      )}

      <section className="agent-run-stats" data-testid="agent-run-stats">
        <h3>最近运行</h3>
        <p>
          共 {stats.total} 次 · 成功率 {stats.successRate}% · 平均耗时 {formatDuration(stats.avgDurationMs)}
        </p>
        <ul>
          {runs.slice(0, 5).map((run) => (
            <li key={run.id}>
              <span className="mono">{run.id.slice(0, 8)}</span> {run.status}
              <button type="button" onClick={() => onOpenLogs(run.id)} aria-label={`查看 ${run.id} 日志`}>
                日志
              </button>
            </li>
          ))}
          {runs.length === 0 && <li className="muted">还没有运行记录。</li>}
        </ul>
      </section>

      <footer className="agent-detail-actions">
        <button type="button" onClick={() => onToggleEnabled(!agent.enabled)}>
          {agent.enabled ? '停用' : '启用'}
        </button>
        <button type="button" className="danger" data-testid="agent-emergency-stop" onClick={onStop}>
          紧急停止
        </button>
      </footer>
    </aside>
  );
}

