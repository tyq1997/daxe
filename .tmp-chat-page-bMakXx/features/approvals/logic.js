/** 审批弹窗的纯计算逻辑（与 React 解耦，Node 下可直接测）。 */
/**
 * 计算弹窗状态。
 *
 * 安全语义：`expiresAt` 到了就是 expired——批准按钮禁用，后端也会把 pending 置 timeout。
 * 前端不做「宽限」，避免和后端判定不一致。
 */
export function describeApproval(ticket, nowMs = Date.now()) {
    const expiresAt = Date.parse(ticket.expiresAt);
    const remainingSeconds = Number.isFinite(expiresAt)
        ? Math.max(0, Math.ceil((expiresAt - nowMs) / 1000))
        : 0;
    const expired = remainingSeconds === 0;
    const pending = ticket.status === 'pending';
    const minutes = Math.floor(remainingSeconds / 60);
    const seconds = remainingSeconds % 60;
    const countdownLabel = expired
        ? '已超时（默认拒绝）'
        : `剩余 ${minutes}:${String(seconds).padStart(2, '0')}，超时默认拒绝`;
    return {
        remainingSeconds,
        expired,
        pending,
        canDecide: pending && !expired,
        canAllowSession: pending && !expired && Boolean(ticket.ruleId),
        countdownLabel,
    };
}
//# sourceMappingURL=logic.js.map