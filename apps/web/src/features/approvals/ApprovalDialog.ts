import { createElement, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactElement } from 'react';
import { createApiClient } from '../../lib/api.ts';
import { createVisibilityPoller } from '../../lib/visibility-poll.ts';
import { classifyWorkflowAccess, type WorkflowAccess } from '../../components/TeamAccessPrompt.tsx';
import { describeApproval } from './logic.ts';

/** 与后端 `/api/policy/approvals` 返回一致的审批单形状。 */
export interface ApprovalTicket {
  id: string;
  runId: string | null;
  action: string;
  target: string;
  ruleId: string | null;
  reason: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'timeout' | 'session_allow';
  expiresAt: string;
  createdAt: string;
}

export type ApprovalDecision = 'approved' | 'rejected' | 'session_allow';

export interface ApprovalDialogProps {
  ticket: ApprovalTicket;
  /** 剩余秒数每 1000ms 递减；到 0 视为超时拒绝。 */
  now?: () => number;
  onDecide: (decision: ApprovalDecision) => void | Promise<void>;
  /** 超时回调（默认走拒绝）。 */
  onTimeout?: () => void;
  onClose?: () => void;
  /** 测试注入：倒计时步长。 */
  tickMs?: number;
}

/**
 * 审批弹窗：批准 / 拒绝 / 本次会话允许，带倒计时。
 *
 * 用 createElement 而不是 JSX：Node 的类型剥离不支持 .tsx，
 * 这样组件本身能在 jsdom 里被真实挂载测试（而不是只做源码字符串断言）。
 *
 * 安全默认：倒计时归零即**拒绝**（onTimeout → rejected），不会因为没人点就默认放行。
 */
export function ApprovalDialog({
  ticket,
  now = Date.now,
  onDecide,
  onTimeout,
  onClose,
  tickMs = 1000,
}: ApprovalDialogProps): ReactElement {
  const [state, setState] = useState(() => describeApproval(ticket, now()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dialog = useRef<HTMLDialogElement>(null);
  const expired = useRef(false);
  const headingId = useId();

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (typeof node.showModal === 'function') node.showModal();
    else node.setAttribute('open', '');
    return () => { if (node.open && typeof node.close === 'function') node.close(); };
  }, []);

  const decide = useCallback(
    (decision: ApprovalDecision) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      void Promise.resolve(onDecide(decision))
        .catch((cause: unknown) => {
          setError(cause instanceof Error ? cause.message : '提交失败，请重试');
        })
        .finally(() => setBusy(false));
    },
    [busy, onDecide],
  );

  useEffect(() => {
    const timer = setInterval(() => {
      const next = describeApproval(ticket, now());
      setState(next);
      if (next.expired) {
        clearInterval(timer);
        if (expired.current) return;
        expired.current = true;
        if (onTimeout) onTimeout();
        else decide('rejected');
      }
    }, tickMs);
    return () => clearInterval(timer);
  }, [decide, now, onTimeout, ticket, tickMs]);

  return createElement(
    'dialog',
    { ref: dialog, className: 'approval-dialog', 'aria-labelledby': headingId,
      onCancel: (event: Event) => { event.preventDefault(); if (!busy) onClose?.(); } },
    createElement(
      'section',
      {
        className: 'approval-dialog__panel',
        'data-ticket-id': ticket.id,
        'data-expired': String(state.expired),
      },
      createElement('h2', { id: headingId, className: 'approval-dialog__title' }, '需要人工确认'),
      createElement(
        'p',
        { className: 'approval-dialog__reason' },
        ticket.reason ?? '该操作被策略判定为需要审批',
      ),
      createElement(
        'dl',
        { className: 'approval-dialog__meta' },
        createElement('dt', null, '操作'),
        createElement('dd', { className: 'approval-dialog__action' }, ticket.action),
        createElement('dt', null, '目标'),
        createElement('dd', { className: 'approval-dialog__target' }, createElement('code', null, ticket.target)),
        ticket.ruleId
          ? createElement('dt', null, '规则')
          : null,
        ticket.ruleId ? createElement('dd', { className: 'approval-dialog__rule' }, ticket.ruleId) : null,
        ticket.runId ? createElement('dt', null, 'Run') : null,
        ticket.runId ? createElement('dd', { className: 'approval-dialog__run' }, ticket.runId) : null,
      ),
      createElement(
        'p',
        { className: 'approval-dialog__countdown' },
        state.countdownLabel,
      ),
      error
        ? createElement('p', { className: 'approval-dialog__error', role: 'alert' }, error)
        : null,
      createElement(
        'div',
        { className: 'approval-dialog__actions' },
        onClose ? createElement('button', { type: 'button', autoFocus: true, disabled: busy, onClick: onClose }, '取消') : null,
        createElement(
          'button',
          { type: 'button', disabled: busy || !state.canDecide, onClick: () => decide('approved') },
          '批准',
        ),
        createElement(
          'button',
          { type: 'button', disabled: busy || !state.pending, onClick: () => decide('rejected') },
          '拒绝',
        ),
        createElement(
          'button',
          {
            type: 'button',
            className: 'approval-dialog__allow-session',
            disabled: busy || !state.canAllowSession,
            title: ticket.ruleId ? '本会话内同类操作不再询问' : '该操作没有可复用的规则',
            onClick: () => decide('session_allow'),
          },
          '本次会话允许',
        ),
      ),
    ),
  );
}

/** 轮询待批列表：`/api/policy/approvals?status=pending`。 */
export function usePendingApprovals(pollMs = 5000, enabled = true) {
  const api = useMemo(() => createApiClient({ onError: () => {} }), []);
  const [tickets, setTickets] = useState<ApprovalTicket[]>([]);
  const [error, setError] = useState('');
  const [requiredAccess, setRequiredAccess] = useState<WorkflowAccess | null>(null);
  const [loading, setLoading] = useState(enabled);
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const sequence = ++latest.current;
    try {
      const data = await api.get<{ items: ApprovalTicket[] }>('/api/policy/approvals', { query: { status: 'pending' } });
      if (sequence !== latest.current) return;
      setTickets(data.items);
      setError('');
      setRequiredAccess(null);
    } catch (cause) {
      if (sequence === latest.current) {
        const access = classifyWorkflowAccess(cause);
        setRequiredAccess(access);
        if (access) setTickets([]);
        setError(cause instanceof Error ? cause.message : '审批列表加载失败');
      }
    } finally {
      if (sequence === latest.current) setLoading(false);
    }
  }, [api, enabled]);

  useEffect(() => {
    if (!enabled || requiredAccess) return;
    const poller = createVisibilityPoller(refresh, { intervalMs: pollMs });
    poller.start();
    return () => { latest.current++; poller.destroy(); };
  }, [enabled, requiredAccess, pollMs, refresh]);

  return { tickets, refresh, error, requiredAccess, loading };
}
