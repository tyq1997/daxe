/**
 * TAN-11196：高安全「一键回滚」二次确认弹窗（git revert 预览 + 工作区干净预检）。
 */

import { useEffect, useRef, useState } from 'react';
import { shortSha, type IssueDeliverySummary } from './types.ts';

export interface RollbackModalProps {
  open: boolean;
  delivery: IssueDeliverySummary;
  agentLabel?: string | null;
  busy?: boolean;
  error?: string | null;
  conflictWarning?: string | null;
  onCancel: () => void;
  onConfirm: (options: { returnToRework: boolean }) => Promise<void> | void;
}

export function RollbackModal({
  open,
  delivery,
  agentLabel,
  busy = false,
  error = null,
  conflictWarning = null,
  onCancel,
  onConfirm,
}: RollbackModalProps): JSX.Element | null {
  const [returnToRework, setReturnToRework] = useState(true);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    cancelBtnRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, busy, onCancel]);

  if (!open) return null;

  const isMerged = Boolean(delivery.merge.merged && delivery.merge.mergedSha);
  const targetSha = shortSha(delivery.merge.mergedSha ?? delivery.headSha);
  const revertPreview = isMerged
    ? `git revert --no-edit -m 1 ${targetSha}`
    : `git reset --hard ${shortSha(delivery.baseSha)} && git clean`;

  return (
    <div
      className="ir-modal-mask"
      role="presentation"
      data-testid="rollback-modal-backdrop"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        className="ir-modal-box"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rollback-modal-title"
        data-testid="rollback-modal"
        onClick={(event) => event.stopPropagation()}
      >
        <h3 id="rollback-modal-title" className="ir-modal-title-danger">
          {isMerged
            ? `确认一键回滚事项 ${delivery.identifier} 的合并提交？`
            : `确认重置事项 ${delivery.identifier} 的隔离工作树？`}
        </h3>

        <div className="ir-modal-preview">
          <div>
            回滚方式：<code className="mono">{revertPreview}</code>
            {isMerged ? '（保留提交历史，不强推覆写）' : '（仅重置隔离工作树，不影响主工作区）'}
          </div>
          <div>
            目标分支：<strong className="mono">{delivery.merge.targetBranch || 'dev'}</strong> · 涉及{' '}
            {delivery.files.total} 个文件（
            <span className="ir-diff-stat-add">+{delivery.files.additions}</span> /{' '}
            <span className="ir-diff-stat-del">-{delivery.files.deletions}</span>）
          </div>
          {conflictWarning ? (
            <div className="ir-preflight-danger" data-testid="rollback-preflight-warning">
              工作区预检异常：{conflictWarning}（建议先人工核对冲突后再安全 revert）
            </div>
          ) : (
            <div className="ir-preflight-ok" data-testid="rollback-preflight-ok">
              工作区预检：工作区干净 · 无合并冲突风险
            </div>
          )}
        </div>

        <label className="ir-check-inline">
          <input
            type="checkbox"
            checked={returnToRework}
            disabled={busy}
            data-testid="rollback-return-rework"
            onChange={(event) => setReturnToRework(event.target.checked)}
          />
          <span>
            回滚后将事项状态退回「待返修」并通知原执行智能体
            {agentLabel ? `（${agentLabel}）` : ''}
          </span>
        </label>

        {error && (
          <div className="ir-inline-thread__error" role="alert" data-testid="rollback-modal-error">
            {error}
          </div>
        )}

        <div className="ir-modal-actions">
          <button
            ref={cancelBtnRef}
            type="button"
            className="ir-btn"
            data-testid="rollback-cancel"
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="ir-btn ir-btn-danger"
            data-testid="rollback-confirm"
            disabled={busy}
            onClick={() => void onConfirm({ returnToRework })}
          >
            {busy ? '正在执行回滚…' : '确认执行回滚'}
          </button>
        </div>
      </div>
    </div>
  );
}
