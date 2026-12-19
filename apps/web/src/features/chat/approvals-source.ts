/** 确认单数据层（TAN-10027）：从 ChatDock 面板抽出的可测逻辑（无 JSX）。 */
import { createApiClient, type ApiClient } from '../../lib/api.ts';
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

export function createApprovalsSource(client: ApiClient = createApiClient()): ApprovalsSource {
  return {
    async list() {
      const body = await client.get<{ items?: ConfirmationItem[] }>('/api/mcp-policy/confirmations');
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
export function toAssessment(item: ConfirmationItem): Assessment {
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