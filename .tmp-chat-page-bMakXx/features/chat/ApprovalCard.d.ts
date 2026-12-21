/**
 * 确认卡片（M3-4）：展示工具风险、字段 diff、影响条数，提供 批准 / 拒绝 / 本次会话允许。
 *
 * 纯展示组件：确认单数据来自 `POST /api/mcp-policy/evaluate` 返回的 assessment + 服务端确认单；
 * 决策通过 props.onDecide 交给调用方（通常调 `/confirmations/:id/decision`）。
 */
export type ToolRisk = 'read' | 'write' | 'danger';
/** 与 server 的 `modules/mcp-policy/risk.ts#Assessment` 结构一致（web 不跨包引用 server src）。 */
export interface Assessment {
    tool: string;
    risk: ToolRisk;
    reason: string;
    needsConfirmation: boolean;
    needsSecondConfirm: boolean;
    affectedCount: number;
    diff: Array<{
        field: string;
        value: string;
    }>;
}
export type ApprovalDecision = 'approved' | 'rejected' | 'session_allow';
export interface ApprovalCardProps {
    /** 确认单 id（决策时回传）。 */
    confirmationId: string;
    /** 风险评估（tool/risk/reason/affectedCount/diff/needsSecondConfirm）。 */
    assessment: Assessment;
    /** 二次确认（批量/危险工具）是否已勾选。 */
    secondConfirmChecked?: boolean;
    /** 已决策后禁用按钮并显示结果。 */
    decided?: ApprovalDecision | 'expired' | null;
    /** 决策中的 loading 态。 */
    busy?: boolean;
    onDecide: (decision: ApprovalDecision) => void;
}
/** 二次确认提示文案：批量 >10 或危险工具。 */
export declare function secondConfirmLabel(assessment: Assessment): string | null;
export declare function ApprovalCard({ confirmationId, assessment, secondConfirmChecked, decided, busy, onDecide, }: ApprovalCardProps): JSX.Element;
