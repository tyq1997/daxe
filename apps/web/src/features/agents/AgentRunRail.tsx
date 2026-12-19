/**
 * TAN-11069 (D02)：智能体管理页右侧「运行概览」栏。
 *
 * 数据全部来自现有接口：
 * - 工作中 / 异常：/api/agents/status（useAgentStatus，登录态轮询、未登录 SSE）；
 * - 待审批：/api/policy/approvals?status=pending（usePendingApprovals）。
 *
 * 点击条目进入对应的智能体、运行控制台或审批页。
 */
import type { ReactElement } from 'react';
import { useAgentStatus, type AgentStatusItem } from '../../hooks/use-agent-status.ts';
import { usePendingApprovals, type ApprovalTicket } from '../approvals/ApprovalDialog.ts';

export interface AgentRunRailProps {
  /** 窄屏浮层点击条目后由调用方收起。 */
  onNavigate?: () => void;
  needsTeam?: boolean;
}

function agentHref(agentId: string): string {
  return `#/agents?agent=${encodeURIComponent(agentId)}`;
}

function runHref(runId: string): string {
  return `#/runs/${encodeURIComponent(runId)}`;
}

function WorkingItem({ item, onNavigate }: { item: AgentStatusItem; onNavigate?: () => void }): ReactElement {
  const detail = item.currentIssueIdentifier || item.message || (item.activeRuns > 1 ? `进行中 ${item.activeRuns} 项` : '运行中');
  const href = item.currentRunId ? runHref(item.currentRunId) : agentHref(item.agentId);
  return (
    <li className="run-rail__item is-working">
      <a href={href} onClick={onNavigate}>
        <span className="run-rail__dot" aria-hidden="true" />
        <span className="run-rail__body">
          <strong title={item.name}>{item.name}</strong>
          <small title={detail}>{detail}</small>
          {item.progress !== null && (
            <span className="run-rail__progress" aria-label={`进度 ${Math.round(item.progress * 100)}%`}>
              <span style={{ width: `${Math.max(0, Math.min(100, item.progress * 100))}%` }} />
            </span>
          )}
        </span>
      </a>
    </li>
  );
}

function ApprovalItem({ ticket, onNavigate }: { ticket: ApprovalTicket; onNavigate?: () => void }): ReactElement {
  const href = ticket.runId ? runHref(ticket.runId) : '#/approvals';
  const detail = ticket.reason || ticket.target || ticket.action;
  return (
    <li className="run-rail__item is-approval">
      <a href={href} onClick={onNavigate}>
        <span className="run-rail__dot" aria-hidden="true" />
        <span className="run-rail__body">
          <strong title={ticket.action}>{ticket.action}</strong>
          <small title={detail}>{detail}</small>
        </span>
      </a>
    </li>
  );
}

function ErrorItem({ item, onNavigate }: { item: AgentStatusItem; onNavigate?: () => void }): ReactElement {
  const detail = item.lastError || item.message || '运行异常，点击查看 Agent';
  return (
    <li className="run-rail__item is-error">
      <a href={agentHref(item.agentId)} onClick={onNavigate}>
        <span className="run-rail__dot" aria-hidden="true" />
        <span className="run-rail__body">
          <strong title={item.name}>{item.name}</strong>
          <small title={detail}>{detail}</small>
        </span>
      </a>
    </li>
  );
}

export function AgentRunRail({ onNavigate, needsTeam = false }: AgentRunRailProps): ReactElement {
  const { items, loading: statusLoading, error: statusError } = useAgentStatus({ enabled: !needsTeam });
  const { tickets, loading: approvalsLoading, error: approvalsError } = usePendingApprovals(5000, !needsTeam);
  const working = items.filter((item) => item.status === 'working');
  const errors = items.filter((item) => item.status === 'error');
  const approvals = tickets.filter((ticket) => ticket.status === 'pending');
  const isEmpty = working.length === 0 && errors.length === 0 && approvals.length === 0;
  const loading = statusLoading || approvalsLoading;
  const ready = !needsTeam && !loading && !statusError && !approvalsError;

  return (
    <aside className="run-rail" data-testid="run-rail" aria-labelledby="run-rail-title">
      <header className="run-rail__head">
        <div>
          <h2 id="run-rail-title">运行概览</h2>
          {ready && (
            <p>工作中 {working.length} · 待审批 {approvals.length} · 异常 {errors.length}</p>
          )}
        </div>
        <button
          type="button"
          className="run-rail__close"
          data-run-rail-close
          aria-label="收起运行概览"
          title="收起"
        >
          ✕
        </button>
      </header>

      <div className="run-rail__body">
        {statusError && <p className="run-rail__error" role="status">状态查询失败：{statusError}</p>}
        {approvalsError && <p className="run-rail__error" role="status">待审批查询失败：{approvalsError}</p>}
        {!needsTeam && loading && <p className="run-rail__empty" role="status">正在读取运行概览…</p>}
        {needsTeam && <p className="run-rail__empty">选择团队后可查看该团队的运行和待审批事项。</p>}
        {ready && isEmpty && (
          <p className="run-rail__empty" data-testid="run-rail-empty">
            当前没有工作中、待审批或异常的运行。
          </p>
        )}
        {working.length > 0 && (
          <section className="run-rail__group" aria-labelledby="run-rail-working">
            <h3 id="run-rail-working">工作中</h3>
            <ul>
              {working.map((item) => (
                <WorkingItem key={item.agentId} item={item} onNavigate={onNavigate} />
              ))}
            </ul>
          </section>
        )}
        {approvals.length > 0 && (
          <section className="run-rail__group" aria-labelledby="run-rail-approval">
            <h3 id="run-rail-approval">待审批</h3>
            <ul>
              {approvals.map((ticket) => (
                <ApprovalItem key={ticket.id} ticket={ticket} onNavigate={onNavigate} />
              ))}
            </ul>
          </section>
        )}
        {errors.length > 0 && (
          <section className="run-rail__group" aria-labelledby="run-rail-error">
            <h3 id="run-rail-error">异常</h3>
            <ul>
              {errors.map((item) => (
                <ErrorItem key={item.agentId} item={item} onNavigate={onNavigate} />
              ))}
            </ul>
          </section>
        )}
      </div>

      <footer className="run-rail__foot">
        <a href="#/approvals" onClick={onNavigate}>查看审批</a>
      </footer>
    </aside>
  );
}
