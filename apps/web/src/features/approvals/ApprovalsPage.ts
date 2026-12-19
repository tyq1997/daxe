import { createElement, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { createApiClient } from '../../lib/api.ts';
import { WorkflowSymbol } from '../../components/icons/WorkflowSymbol.ts';
import { TeamAccessPrompt, type TeamAccessPromptProps } from '../../components/TeamAccessPrompt.tsx';
import { money, type BudgetApprovalView, type Currency } from '../settings/usage/api.ts';
import {
  ApprovalDialog,
  usePendingApprovals,
  type ApprovalDecision,
  type ApprovalTicket,
} from './ApprovalDialog.ts';

export interface ApprovalsPageProps {
  teams?: TeamAccessPromptProps['teams'];
  onCreateTeam?: () => void;
  /** 测试注入。 */
  tickets?: ApprovalTicket[];
  budgetApprovals?: BudgetApprovalView[];
  onDecided?: (ticket: ApprovalTicket, decision: ApprovalDecision) => void;
  onBudgetDecided?: (approval: BudgetApprovalView, decision: 'approved' | 'rejected') => void;
}

export function ApprovalsPage({
  tickets: injected,
  budgetApprovals: injectedBudgets,
  onDecided,
  onBudgetDecided,
  teams = [],
  onCreateTeam,
}: ApprovalsPageProps): ReactElement {
  const api = useMemo(() => createApiClient({ onError: () => {} }), []);
  const { tickets: polled, refresh, error, requiredAccess, loading } = usePendingApprovals(5000, injected === undefined);
  const [polledBudgets, setPolledBudgets] = useState<BudgetApprovalView[]>([]);
  const [handled, setHandled] = useState<string[]>([]);
  const [handledBudgets, setHandledBudgets] = useState<string[]>([]);
  const [busyBudgetId, setBusyBudgetId] = useState<string | null>(null);
  const [selection, setSelection] = useState<string | null | undefined>(undefined);
  const [notice, setNotice] = useState('');
  const visible = (injected ?? polled).filter((ticket) => !handled.includes(ticket.id));
  const visibleBudgets = (injectedBudgets ?? polledBudgets).filter((item) => !handledBudgets.includes(item.id));
  const selected = selection === undefined ? visible[0] : visible.find((ticket) => ticket.id === selection);
  const openers = useRef(new Map<string, HTMLButtonElement>());
  const heading = useRef<HTMLHeadingElement>(null);

  const loadBudgetApprovals = useCallback(async () => {
    if (injectedBudgets !== undefined || injected !== undefined) return;
    try {
      const res = await api.get<{ items: BudgetApprovalView[] }>('/api/approvals/budget?status=pending');
      setPolledBudgets(res.items ?? []);
    } catch {
      // 忽略无权限或尚未开启团队时的预算审批拉取失败，保持原有审批列表可用
    }
  }, [api, injected, injectedBudgets]);

  useEffect(() => {
    void loadBudgetApprovals();
  }, [loadBudgetApprovals]);

  const close = (id: string) => {
    setSelection(null);
    requestAnimationFrame(() => (openers.current.get(id) ?? heading.current)?.focus());
  };
  const handle = async (ticket: ApprovalTicket, decision: ApprovalDecision) => {
    if (ticket.runId) {
      await api.post('/api/runs/' + encodeURIComponent(ticket.runId) + '/approval', { decision, approvalId: ticket.id });
    } else {
      await api.post('/api/policy/approvals/' + encodeURIComponent(ticket.id) + '/decision', { decision });
    }
    setHandled((ids) => [...ids, ticket.id]);
    close(ticket.id);
    setNotice(decision === 'rejected' ? '已拒绝操作' : decision === 'session_allow' ? '本次会话已允许同类操作' : '已批准操作');
    onDecided?.(ticket, decision);
    await refresh();
  };

  const handleBudgetDecision = async (item: BudgetApprovalView, decision: 'approved' | 'rejected') => {
    setBusyBudgetId(item.id);
    try {
      await api.post('/api/approvals/budget/' + encodeURIComponent(item.id) + '/decision', {
        decision,
        ...(decision === 'approved'
          ? {
              additionalLimitMicroUsd: Math.max(item.requestedExtraMicroUsd || 0, 5_000_000),
              releaseReason: '审批中心批准追加额度并恢复派单',
            }
          : { releaseReason: '审批中心驳回额度追加' }),
      });
      setHandledBudgets((ids) => [...ids, item.id]);
      setNotice(decision === 'approved' ? '预算追加已批准，拦截已解除并恢复派单' : '已驳回预算追加申请，保持硬拦截状态');
      onBudgetDecided?.(item, decision);
      await loadBudgetApprovals();
    } finally {
      setBusyBudgetId(null);
    }
  };

  const timeout = useCallback(() => {
    setSelection(null);
    setNotice('审批已超时，正在刷新状态。');
    void refresh();
  }, [refresh]);

  const totalPending = visible.length + visibleBudgets.length;

  return createElement('section', { className: 'approvals-page workflow-page', 'data-empty': String(!totalPending && !error && !loading) },
    createElement('header', { className: 'workflow-heading' }, createElement('div', null,
      createElement(WorkflowSymbol, { name: 'approval' }),
      createElement('h1', { ref: heading, tabIndex: -1 }, totalPending ? '审批（' + totalPending + '）' : '审批'))),
    notice && createElement('p', { className: 'workflow-notice', role: 'status' }, notice),
    requiredAccess && createElement(TeamAccessPrompt, { access: requiredAccess, feature: '审批', teams, onCreateTeam }),
    error && !requiredAccess && createElement('p', { className: 'workflow-error', role: 'alert' }, error, ' ',
      createElement('button', { type: 'button', onClick: () => void refresh() }, '重新加载')),
    loading && createElement('p', { role: 'status' }, '正在读取待审批操作…'),
    !loading && !error && !totalPending && createElement('div', { className: 'workflow-empty' },
      createElement(WorkflowSymbol, { name: 'approval' }), createElement('h2', null, '当前没有待审批的操作。')),
    !!visibleBudgets.length && createElement('section', { className: 'approvals-budget-section', 'aria-label': '预算超限审批' },
      createElement('h2', { style: { fontSize: '14px', margin: '0 0 8px' } }, '预算超限解锁审批'),
      createElement('ul', { className: 'workflow-list' }, ...visibleBudgets.map((item) => {
        const currency: Currency = item.budget?.currency ?? 'CNY';
        const limit = item.budget?.limitMicroUsd ?? item.requestedLimitMicroUsd;
        return createElement('li', { key: item.id, 'data-budget-approval-id': item.id },
          createElement('div', null,
            createElement('strong', null, `${item.scope} · ${item.scopeId}（100% 硬拦截）`),
            createElement('p', null,
              `已用 ${money(item.spentMicroUsd, currency)} / 上限 ${money(limit, currency)}${item.reason ? ` · ${item.reason}` : ''}`)),
          createElement('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
            createElement('a', { href: '#/settings/usage', className: 'usage-btn usage-btn--sm' }, '查看看板'),
            createElement('button', {
              type: 'button',
              disabled: busyBudgetId === item.id,
              onClick: () => void handleBudgetDecision(item, 'rejected'),
            }, '驳回'),
            createElement('button', {
              type: 'button',
              className: 'usage-btn usage-btn--sm usage-btn--success',
              disabled: busyBudgetId === item.id,
              onClick: () => void handleBudgetDecision(item, 'approved'),
            }, '批准追加额度并恢复派单')));
      }))),
    !!visible.length && createElement('ul', { className: 'workflow-list' }, ...visible.map((ticket) =>
      createElement('li', { key: ticket.id }, createElement('div', null,
        createElement('strong', null, ticket.action), createElement('p', null, ticket.target)),
        createElement('button', { type: 'button', onClick: () => setSelection(ticket.id),
          ref: (node: HTMLButtonElement | null): void => { if (node) openers.current.set(ticket.id, node); else openers.current.delete(ticket.id); },
        }, '查看操作')))),
    selected && createElement(ApprovalDialog, { key: selected.id, ticket: selected, onTimeout: timeout,
      onClose: () => close(selected.id), onDecide: (decision: ApprovalDecision) => handle(selected, decision) }),
  );
}
