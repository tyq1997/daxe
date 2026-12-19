/**
 * 待确认工具调用面板（TAN-9855 / TAN-10027）：
 * 挂在 ChatDock 顶部，轮询 `/api/mcp-policy/confirmations`，用 ApprovalCard 让用户
 * 批准/拒绝/本次会话允许；决策 POST 到 `/confirmations/:id/decision`。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { ApprovalCard, type ApprovalDecision } from './ApprovalCard.tsx';

export { createApprovalsSource, toAssessment } from './approvals-source.ts';
export type { ApprovalsSource, ConfirmationItem } from './approvals-source.ts';
import { createApprovalsSource, toAssessment, type ApprovalsSource, type ConfirmationItem } from './approvals-source.ts';

export function PendingApprovals({
  source,
  pollMs = 3000,
}: {
  source?: ApprovalsSource;
  pollMs?: number;
}): ReactElement | null {
  const [items, setItems] = useState<ConfirmationItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [decided, setDecided] = useState<Record<string, ApprovalDecision>>({});

  const load = useCallback(async () => {
    try {
      const api = source ?? createApprovalsSource();
      setItems(await api.list());
    } catch {
      // 轮询失败不打断对话
    }
  }, [source]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), pollMs);
    return () => clearInterval(timer);
  }, [load, pollMs]);

  if (items.length === 0) return null;
  const item = items[0]!;

  const decide = async (decision: ApprovalDecision): Promise<void> => {
    setBusy(true);
    try {
      await (source ?? createApprovalsSource()).decide(item.id, decision);
      setDecided((current) => ({ ...current, [item.id]: decision }));
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="chat-dock__approvals" data-testid="pending-approvals">
      <ApprovalCard
        confirmationId={item.id}
        assessment={toAssessment(item)}
        decided={decided[item.id] ?? null}
        busy={busy}
        onDecide={(decision) => void decide(decision)}
      />
    </div>
  );
}