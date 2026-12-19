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
  diff: Array<{ field: string; value: string }>;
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

const RISK_LABEL: Record<ToolRisk, string> = {
  read: '只读',
  write: '写入',
  danger: '危险',
};

/** 二次确认提示文案：批量 >10 或危险工具。 */
export function secondConfirmLabel(assessment: Assessment): string | null {
  if (!assessment.needsSecondConfirm) return null;
  if (assessment.affectedCount > 10) {
    return `本次会影响 ${assessment.affectedCount} 条，超过 10 条，需要二次确认`;
  }
  return '该工具属于危险操作，需要二次确认';
}

export function ApprovalCard({
  confirmationId,
  assessment,
  secondConfirmChecked = false,
  decided = null,
  busy = false,
  onDecide,
}: ApprovalCardProps): JSX.Element {
  const disabled = busy || decided !== null;
  const second = secondConfirmLabel(assessment);
  const decidedText =
    decided === 'approved'
      ? '已批准'
      : decided === 'rejected'
        ? '已拒绝（未写入）'
        : decided === 'session_allow'
          ? '本次会话已允许'
          : decided === 'expired'
            ? '已超时，自动拒绝'
            : null;
  const needsSecond = second !== null && !secondConfirmChecked;

  return (
    <section
      className={`approval-card is-${assessment.risk}${decided ? ' is-decided' : ''}`}
      data-tool={assessment.tool}
      data-confirmation-id={confirmationId}
      aria-label={`确认工具调用 ${assessment.tool}`}
    >
      <header className="approval-card__head">
        <span className={`approval-card__risk is-${assessment.risk}`} data-risk={assessment.risk}>
          {RISK_LABEL[assessment.risk]}
        </span>
        <code className="approval-card__tool mono">{assessment.tool}</code>
        <span className="approval-card__count">影响 {assessment.affectedCount} 条</span>
      </header>

      <p className="approval-card__reason">{assessment.reason}</p>

      {assessment.diff.length > 0 && (
        <ul className="approval-card__diff" data-testid="approval-diff">
          {assessment.diff.map((item) => (
            <li key={item.field}>
              <span className="approval-card__field">{item.field}</span>
              <span className="approval-card__value">{item.value}</span>
            </li>
          ))}
        </ul>
      )}

      {second && (
        <p className="approval-card__second" role="alert">
          {second}
        </p>
      )}

      {decidedText ? (
        <p className="approval-card__decided" data-testid="approval-decided">
          {decidedText}
        </p>
      ) : (
        <div className="approval-card__actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={disabled || needsSecond}
            onClick={() => onDecide('approved')}
          >
            批准
          </button>
          <button
            type="button"
            className="btn"
            disabled={disabled}
            onClick={() => onDecide('rejected')}
          >
            拒绝
          </button>
          <button
            type="button"
            className="btn"
            disabled={disabled || needsSecond}
            onClick={() => onDecide('session_allow')}
          >
            本次会话允许
          </button>
        </div>
      )}
    </section>
  );
}
