import { createElement, useCallback, useEffect, useState } from 'react';
import { describeApproval } from "./logic.js";
/**
 * 审批弹窗：批准 / 拒绝 / 本次会话允许，带倒计时。
 *
 * 用 createElement 而不是 JSX：Node 的类型剥离不支持 .tsx，
 * 这样组件本身能在 jsdom 里被真实挂载测试（而不是只做源码字符串断言）。
 *
 * 安全默认：倒计时归零即**拒绝**（onTimeout → rejected），不会因为没人点就默认放行。
 */
export function ApprovalDialog({ ticket, now = Date.now, onDecide, onTimeout, tickMs = 1000, }) {
    const [state, setState] = useState(() => describeApproval(ticket, now()));
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const decide = useCallback((decision) => {
        if (busy)
            return;
        setBusy(true);
        setError(null);
        void Promise.resolve(onDecide(decision))
            .catch((cause) => {
            setError(cause instanceof Error ? cause.message : '提交失败，请重试');
        })
            .finally(() => setBusy(false));
    }, [busy, onDecide]);
    useEffect(() => {
        const timer = setInterval(() => {
            const next = describeApproval(ticket, now());
            setState(next);
            if (next.expired) {
                clearInterval(timer);
                if (onTimeout)
                    onTimeout();
                else
                    decide('rejected');
            }
        }, tickMs);
        return () => clearInterval(timer);
    }, [decide, now, onTimeout, ticket, tickMs]);
    return createElement('div', { className: 'approval-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'approval-title' }, createElement('div', { className: 'approval-dialog__backdrop' }), createElement('section', {
        className: 'approval-dialog__panel',
        'data-ticket-id': ticket.id,
        'data-expired': String(state.expired),
    }, createElement('h2', { id: 'approval-title', className: 'approval-dialog__title' }, '需要人工确认'), createElement('p', { className: 'approval-dialog__reason' }, ticket.reason ?? '该操作被策略判定为需要审批'), createElement('dl', { className: 'approval-dialog__meta' }, createElement('dt', null, '操作'), createElement('dd', { className: 'approval-dialog__action' }, ticket.action), createElement('dt', null, '目标'), createElement('dd', { className: 'approval-dialog__target' }, createElement('code', null, ticket.target)), ticket.ruleId
        ? createElement('dt', null, '规则')
        : null, ticket.ruleId ? createElement('dd', { className: 'approval-dialog__rule' }, ticket.ruleId) : null, ticket.runId ? createElement('dt', null, 'Run') : null, ticket.runId ? createElement('dd', { className: 'approval-dialog__run' }, ticket.runId) : null), createElement('p', { className: 'approval-dialog__countdown', 'aria-live': 'polite' }, state.countdownLabel), error
        ? createElement('p', { className: 'approval-dialog__error', role: 'alert' }, error)
        : null, createElement('div', { className: 'approval-dialog__actions' }, createElement('button', { type: 'button', disabled: busy || !state.canDecide, onClick: () => decide('approved') }, '批准'), createElement('button', { type: 'button', disabled: busy || !state.pending, onClick: () => decide('rejected') }, '拒绝'), createElement('button', {
        type: 'button',
        className: 'approval-dialog__allow-session',
        disabled: busy || !state.canAllowSession,
        title: ticket.ruleId ? '本会话内同类操作不再询问' : '该操作没有可复用的规则',
        onClick: () => decide('session_allow'),
    }, '本次会话允许'))));
}
/** 轮询待批列表：`/api/policy/approvals?status=pending`。 */
export function usePendingApprovals(pollMs = 5000) {
    const [tickets, setTickets] = useState([]);
    const refresh = useCallback(async () => {
        try {
            const res = await fetch('/api/policy/approvals?status=pending');
            if (!res.ok)
                return;
            const data = (await res.json());
            setTickets(Array.isArray(data.items) ? data.items : []);
        }
        catch {
            // 网络失败保持上一批，避免弹窗闪烁
        }
    }, []);
    useEffect(() => {
        void refresh();
        const timer = setInterval(() => void refresh(), pollMs);
        return () => clearInterval(timer);
    }, [pollMs, refresh]);
    return { tickets, refresh };
}
//# sourceMappingURL=ApprovalDialog.js.map