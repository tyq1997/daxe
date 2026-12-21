import { type ReactElement } from 'react';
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
export declare function ApprovalDialog({ ticket, now, onDecide, onTimeout, tickMs, }: ApprovalDialogProps): ReactElement;
/** 轮询待批列表：`/api/policy/approvals?status=pending`。 */
export declare function usePendingApprovals(pollMs?: number): {
    tickets: ApprovalTicket[];
    refresh: () => Promise<void>;
};
