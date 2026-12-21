/**
 * 待确认工具调用面板（TAN-9855 / TAN-10027）：
 * 挂在 ChatDock 顶部，轮询 `/api/mcp-policy/confirmations`，用 ApprovalCard 让用户
 * 批准/拒绝/本次会话允许；决策 POST 到 `/confirmations/:id/decision`。
 */
import { type ReactElement } from 'react';
export { createApprovalsSource, toAssessment } from './approvals-source.ts';
export type { ApprovalsSource, ConfirmationItem } from './approvals-source.ts';
import { type ApprovalsSource } from './approvals-source.ts';
export declare function PendingApprovals({ source, pollMs, }: {
    source?: ApprovalsSource;
    pollMs?: number;
}): ReactElement | null;
