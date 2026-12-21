import { createElement, useCallback, useState } from 'react';
import { ApprovalDialog, usePendingApprovals, } from "./ApprovalDialog.js";
/** 提交决策：优先走 run 维度接口（同时驱动 run 状态），退回策略单接口。 */
async function submitDecision(ticket, decision) {
    const headers = { 'content-type': 'application/json' };
    if (ticket.runId) {
        const res = await fetch(`/api/runs/${encodeURIComponent(ticket.runId)}/approval`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ decision, approvalId: ticket.id }),
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`提交审批失败（HTTP ${res.status}）${text ? `：${text.slice(0, 120)}` : ''}`);
        }
        return;
    }
    const res = await fetch(`/api/policy/approvals/${encodeURIComponent(ticket.id)}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision }),
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`提交审批失败（HTTP ${res.status}）${text ? `：${text.slice(0, 120)}` : ''}`);
    }
}
/** 审批页：拉 pending 审批单，逐张弹窗，批准/拒绝/本次会话允许。 */
export function ApprovalsPage({ tickets: injected, onDecided } = {}) {
    const { tickets: polled, refresh } = usePendingApprovals();
    const tickets = injected ?? polled;
    const [dismissed, setDismissed] = useState([]);
    const handle = useCallback(async (ticket, decision) => {
        await submitDecision(ticket, decision);
        setDismissed((current) => [...current, ticket.id]);
        onDecided?.(ticket, decision);
        await refresh();
    }, [onDecided, refresh]);
    const visible = tickets.filter((ticket) => !dismissed.includes(ticket.id));
    if (visible.length === 0) {
        return createElement('section', { className: 'approvals-page', 'data-empty': 'true' }, createElement('h1', { className: 'approvals-page__title' }, '审批'), createElement('p', { className: 'approvals-page__empty' }, '当前没有待审批的操作。'));
    }
    return createElement('section', { className: 'approvals-page' }, createElement('h1', { className: 'approvals-page__title' }, `审批（${visible.length}）`), ...visible.map((ticket) => createElement(ApprovalDialog, {
        key: ticket.id,
        ticket,
        onDecide: (decision) => handle(ticket, decision),
        onTimeout: () => void handle(ticket, 'rejected'),
    })));
}
//# sourceMappingURL=ApprovalsPage.js.map