/** 确认单数据层（TAN-10027）：从 ChatDock 面板抽出的可测逻辑（无 JSX）。 */
import { type ApiClient } from '../../lib/api.ts';
import type { Assessment, ApprovalDecision } from './ApprovalCard.tsx';
export interface ConfirmationItem {
    id: string;
    tool: string;
    risk: Assessment['risk'];
    reason: string;
    affectedCount: number;
    diff: Assessment['diff'];
    needsSecondConfirm: boolean;
    sessionId?: string;
    runId?: string | null;
}
export interface ApprovalsSource {
    list(): Promise<ConfirmationItem[]>;
    decide(id: string, decision: ApprovalDecision): Promise<void>;
}
export declare function createApprovalsSource(client?: ApiClient): ApprovalsSource;
/** 确认单 → ApprovalCard 需要的 assessment。 */
export declare function toAssessment(item: ConfirmationItem): Assessment;
