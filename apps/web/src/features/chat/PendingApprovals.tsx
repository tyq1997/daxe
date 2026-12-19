/**
 * 待确认工具调用面板（TAN-9855 / TAN-10027）：
 * 挂在 ChatDock 顶部，轮询 `/api/mcp-policy/confirmations`，用 ApprovalCard 让用户
 * 批准/拒绝/本次会话允许；决策 POST 到 `/confirmations/:id/decision`。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { ApprovalCard, type ApprovalDecision } from './ApprovalCard.tsx';
import { useVisibilityInterval } from '../../lib/visibility-poll.ts';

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
  // TAN-11220：没有待审批项时退避到 10s，有待审批项或窗口重新聚焦时恢复 pollMs。
  const [idle, setIdle] = useState(false);

  const load = useCallback(async () => {
    try {
      const api = source ?? createApprovalsSource();
      const next = await api.list();
      setItems(next);
      setIdle(next.length === 0);
    } catch {
      // 轮询失败不打断对话
    }
  }, [source]);

  const poller = useVisibilityInterval(load, idle ? Math.max(pollMs, 10_000) : pollMs);

  useEffect(() => {
    const wake = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setIdle(false);
      poller.request();
    };
    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      window.removeEventListener('focus', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [poller]);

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
