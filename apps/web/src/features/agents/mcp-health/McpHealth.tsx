import { useId, useState } from 'react';
import {
  MCP_EVIDENCE_LABELS,
  MCP_EVIDENCE_STATE_LABELS,
  MCP_STATE_LABELS,
  formatMcpAbsolute,
  mcpToolCountLabel,
  type McpAgentView,
  type McpEvidenceStatus,
} from './logic.ts';

const paths = {
  check: 'M5 12l4 4L19 6',
  failed: 'M12 6v6m0 4v1',
  wait: 'M12 7v5l3 2 M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
  refresh: 'M20 5v6h-6M4 19v-6h6M5 9a8 8 0 0 1 15 1M19 15A8 8 0 0 1 4 14',
  next: 'M9 5l7 7-7 7',
  find: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 6 6',
  screen: 'M3 4h18v13H3zM9 21h6m-3 0v-4',
  link: 'M9 15l6-6m-5-1 2-2a4.24 4.24 0 0 1 6 6l-2 2M14 16l-2 2a4.24 4.24 0 1 1-6-6l2-2',
  more: 'M5 12h14',
  clock: 'M12 8v5l3 2 M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
};

export function Glyph({ name, size = 16 }: { name: keyof typeof paths; size?: number }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}

const STATUS_ICON: Record<McpEvidenceStatus, keyof typeof paths> = {
  pass: 'check',
  fail: 'failed',
  unknown: 'more',
  busy: 'refresh',
};

const RECOVERY_LABELS: Record<NonNullable<McpAgentView['recovery']>['status'], string> = {
  idle: '待机',
  repairing: '自动修复中',
  awaiting_evidence: '等待新证据',
  recovered: '已恢复',
  blocked: '已阻塞',
};

export const McpBadge = ({ agent, busy = false }: { agent: McpAgentView; busy?: boolean }): JSX.Element => (
  <span className={'mh-badge ' + (busy ? 'repairing' : agent.health)} data-mcp-state={agent.health}>
    <i aria-hidden="true" />
    {busy ? '检查中' : MCP_STATE_LABELS[agent.health]}
  </span>
);

/** 卡片摘要：状态文字 + 可见工具数 + 最近检查时间；远程补回报来源与时间。 */
export function McpCardSummary({
  agent,
  checking = false,
}: {
  agent: McpAgentView;
  checking?: boolean;
}): JSX.Element {
  const source = agent.evidenceSource === 'client_report';
  return (
    <div
      className="mh mcp-card-summary"
      data-testid="mcp-card-summary"
      data-mcp-health={agent.health}
      data-mcp-source={agent.evidenceSource}
    >
      <McpBadge agent={agent} busy={checking} />
      <span className="mcp-card-tools" title={agent.tools === null ? '没有客户端工具证据' : undefined}>
        {agent.evidenceSource === 'tool_call' ? '已验证工具调用' : mcpToolCountLabel(agent.tools)}
      </span>
      <span className="mcp-card-checked" title={agent.checkedAt ? `最近检查：${agent.checkedAt}` : undefined}>
        检查 {agent.checked}
      </span>
      {source && (
        <span className="mcp-card-source" title={`证据时间：${agent.evidenceAtLabel}`}>
          {agent.evidenceChannel === 'remote' ? '远程回报' : '客户端回报'} · {agent.evidenceAtLabel}
        </span>
      )}
      {!source && (agent.health !== 'ready' || agent.evidenceSource === 'tool_call') && <span className="mcp-card-source">来源 {agent.evidenceSourceLabel}</span>}
    </div>
  );
}

function ReasonText({ reason }: { reason: string }): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const long = reason.length > 140;
  if (!long) return <p>{reason}</p>;
  return (
    <>
      <p>{reason.slice(0, 140)}…</p>
      {expanded ? (
        <p className="mh-long-reason">{reason}</p>
      ) : (
        <button
          type="button"
          className="mh-link-btn"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          展开完整原因
        </button>
      )}
    </>
  );
}

export interface McpGuidance {
  title: string;
  items: string[];
  href?: string;
  hrefLabel?: string;
}

export interface McpConnectionDetailProps {
  agent: McpAgentView;
  checking?: boolean;
  actionBusy?: boolean;
  notice?: string;
  guidance?: McpGuidance | null;
  onCheck: (id: string) => void;
  onAction: (agent: McpAgentView) => void;
  onDismissGuidance?: () => void;
}

/**
 * 连接详情中的 MCP 区块。直接对应 docs/design/mcp-health/McpHealth.tsx 的
 * 详情结构：状态说明、四层证据、诊断折叠和下一步；不包含演示数据/定时器。
 */
export function McpConnectionDetail({
  agent,
  checking = false,
  actionBusy = false,
  notice = '',
  guidance = null,
  onCheck,
  onAction,
  onDismissGuidance,
}: McpConnectionDetailProps): JSX.Element {
  const titleId = useId();
  const busy = checking || actionBusy;
  const online =
    agent.online === null ? '在线状态未知' : agent.online ? '在线' : '离线';
  const evidenceNote = agent.evidenceAt
    ? `${agent.evidenceSourceLabel}${agent.evidenceChannel === 'remote' ? ' · 远程设备通道' : ''} · ${agent.evidenceAtLabel}`
    : '尚无证据时间';
  return (
    <section
      className="mh mh-embedded"
      aria-label="MCP 连接健康详情"
      aria-labelledby={titleId}
      aria-busy={busy}
      data-testid="mcp-connection-detail"
      data-mcp-health={agent.health}
    >
      <div className="mh-info">
        <header className="mh-info-head">
          <div>
            <small>MCP 连接健康</small>
            <h2 id={titleId} title={agent.name}>
              {agent.name}
            </h2>
          </div>
          <McpBadge agent={agent} busy={checking} />
        </header>

        <div className="mh-meta">
          <span title={agent.device}>
            <Glyph name="screen" size={14} />
            {agent.device} · {online}
          </span>
          <span>
            <Glyph name="link" size={14} />
            Daxe Memory · {agent.memory}
          </span>
          <span className="mh-meta-source">
            <Glyph name="clock" size={14} />
            {evidenceNote}
          </span>
        </div>

        <section role="status" className={'mh-note ' + agent.health} data-testid="mcp-summary">
          <strong>{agent.summary}</strong>
          <ReasonText key={agent.id} reason={agent.reason} />
          <p className="mh-next-step">{agent.nextStep}</p>
          {agent.action && (
            <button
              className="mh-btn"
              type="button"
              data-testid="mcp-action"
              data-action={agent.action.kind}
              disabled={busy}
              aria-busy={actionBusy}
              onClick={() => onAction(agent)}
            >
              {agent.action.label}
              <Glyph name="next" size={14} />
            </button>
          )}
          {agent.recovery && agent.recovery.status !== 'idle' && (
            <p className="mh-recovery" data-testid="mcp-recovery">
              恢复 {RECOVERY_LABELS[agent.recovery.status]} · 第 {agent.recovery.attempts}/
              {agent.recovery.maxAttempts} 次
              {agent.recovery.nextRetryAt ? ` · 下次 ${formatMcpAbsolute(agent.recovery.nextRetryAt)}` : ''}
            </p>
          )}
        </section>

        {guidance && (
          <section className="mh-guidance" aria-live="polite" data-testid="mcp-guidance">
            <h3>{guidance.title}</h3>
            <ul>
              {guidance.items.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
            <div className="mh-guidance-actions">
              {guidance.href && <a href={guidance.href}>{guidance.hrefLabel ?? '打开设置'}</a>}
              {onDismissGuidance && (
                <button type="button" className="mh-btn" onClick={onDismissGuidance}>
                  知道了
                </button>
              )}
            </div>
          </section>
        )}

        {notice && (
          <p className="mh-notice" role="status">
            {notice}
          </p>
        )}

        <div className="mh-line">
          <h3>四层证据</h3>
          <small title={agent.checkedAt ?? undefined}>
            上次检查 · {agent.checked}
            {agent.checkedAt ? `（${formatMcpAbsolute(agent.checkedAt)}）` : ''}
          </small>
        </div>
        <ol className="mh-evidence" data-testid="mcp-evidence">
          {agent.evidence.map((evidence, index) => (
            <li key={MCP_EVIDENCE_LABELS[index]}>
              <span className={'mh-mark ' + evidence.status} aria-hidden="true">
                <Glyph name={STATUS_ICON[evidence.status]} size={14} />
              </span>
              <div>
                <strong>{MCP_EVIDENCE_LABELS[index]}</strong>
                <p>{evidence.note}</p>
              </div>
              <small className={evidence.status}>
                {MCP_EVIDENCE_STATE_LABELS[evidence.status]}
              </small>
            </li>
          ))}
        </ol>

        <details className="mh-diagnostic">
          <summary>查看诊断信息</summary>
          <p className="mh-diagnostic-text">{agent.diagnostic}</p>
        </details>

        <button
          className="mh-btn mh-recheck"
          type="button"
          data-testid="mcp-recheck"
          aria-busy={checking}
          disabled={busy}
          onClick={() => onCheck(agent.id)}
        >
          <Glyph name="refresh" size={14} />
          {busy ? '处理中，请稍候' : '重新检查'}
        </button>
      </div>
    </section>
  );
}
