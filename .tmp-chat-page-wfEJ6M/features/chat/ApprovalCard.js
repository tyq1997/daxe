import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
const RISK_LABEL = {
    read: '只读',
    write: '写入',
    danger: '危险',
};
/** 二次确认提示文案：批量 >10 或危险工具。 */
export function secondConfirmLabel(assessment) {
    if (!assessment.needsSecondConfirm)
        return null;
    if (assessment.affectedCount > 10) {
        return `本次会影响 ${assessment.affectedCount} 条，超过 10 条，需要二次确认`;
    }
    return '该工具属于危险操作，需要二次确认';
}
export function ApprovalCard({ confirmationId, assessment, secondConfirmChecked = false, decided = null, busy = false, onDecide, }) {
    const disabled = busy || decided !== null;
    const second = secondConfirmLabel(assessment);
    const decidedText = decided === 'approved'
        ? '已批准'
        : decided === 'rejected'
            ? '已拒绝（未写入）'
            : decided === 'session_allow'
                ? '本次会话已允许'
                : decided === 'expired'
                    ? '已超时，自动拒绝'
                    : null;
    const needsSecond = second !== null && !secondConfirmChecked;
    return (_jsxs("section", { className: `approval-card is-${assessment.risk}${decided ? ' is-decided' : ''}`, "data-tool": assessment.tool, "data-confirmation-id": confirmationId, "aria-label": `确认工具调用 ${assessment.tool}`, children: [_jsxs("header", { className: "approval-card__head", children: [_jsx("span", { className: `approval-card__risk is-${assessment.risk}`, "data-risk": assessment.risk, children: RISK_LABEL[assessment.risk] }), _jsx("code", { className: "approval-card__tool mono", children: assessment.tool }), _jsxs("span", { className: "approval-card__count", children: ["\u5F71\u54CD ", assessment.affectedCount, " \u6761"] })] }), _jsx("p", { className: "approval-card__reason", children: assessment.reason }), assessment.diff.length > 0 && (_jsx("ul", { className: "approval-card__diff", "data-testid": "approval-diff", children: assessment.diff.map((item) => (_jsxs("li", { children: [_jsx("span", { className: "approval-card__field", children: item.field }), _jsx("span", { className: "approval-card__value", children: item.value })] }, item.field))) })), second && (_jsx("p", { className: "approval-card__second", role: "alert", children: second })), decidedText ? (_jsx("p", { className: "approval-card__decided", "data-testid": "approval-decided", children: decidedText })) : (_jsxs("div", { className: "approval-card__actions", children: [_jsx("button", { type: "button", className: "btn btn-primary", disabled: disabled || needsSecond, onClick: () => onDecide('approved'), children: "\u6279\u51C6" }), _jsx("button", { type: "button", className: "btn", disabled: disabled, onClick: () => onDecide('rejected'), children: "\u62D2\u7EDD" }), _jsx("button", { type: "button", className: "btn", disabled: disabled || needsSecond, onClick: () => onDecide('session_allow'), children: "\u672C\u6B21\u4F1A\u8BDD\u5141\u8BB8" })] }))] }));
}
//# sourceMappingURL=ApprovalCard.js.map