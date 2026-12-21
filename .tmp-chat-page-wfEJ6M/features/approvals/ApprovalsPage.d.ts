import { type ReactElement } from 'react';
import { type ApprovalDecision, type ApprovalTicket } from './ApprovalDialog.ts';
export interface ApprovalsPageProps {
    /** 测试注入。 */
    tickets?: ApprovalTicket[];
    onDecided?: (ticket: ApprovalTicket, decision: ApprovalDecision) => void;
}
/** 审批页：拉 pending 审批单，逐张弹窗，批准/拒绝/本次会话允许。 */
export declare function ApprovalsPage({ tickets: injected, onDecided }?: ApprovalsPageProps): ReactElement;
