/** 确认单数据层（TAN-10027）：从 ChatDock 面板抽出的可测逻辑（无 JSX）。 */
import { createApiClient } from "../../lib/api.js";
export function createApprovalsSource(client = createApiClient()) {
    return {
        async list() {
            const body = await client.get('/api/mcp-policy/confirmations');
            return body.items ?? [];
        },
        async decide(id, decision) {
            await client.post(`/api/mcp-policy/confirmations/${encodeURIComponent(id)}/decision`, {
                decision,
                actor: 'user',
            });
        },
    };
}
/** 确认单 → ApprovalCard 需要的 assessment。 */
export function toAssessment(item) {
    return {
        tool: item.tool,
        risk: item.risk,
        reason: item.reason,
        needsConfirmation: true,
        needsSecondConfirm: item.needsSecondConfirm,
        affectedCount: item.affectedCount,
        diff: item.diff,
    };
}
//# sourceMappingURL=approvals-source.js.map