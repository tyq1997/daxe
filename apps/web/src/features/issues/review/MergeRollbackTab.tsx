/**
 * TAN-11196：Tab 3 · 合并记录时间轴与一键回滚入口。
 */

import { useState } from 'react';
import {
  formatReviewTime,
  shortSha,
  type IssueDeliverySummary,
  type RollbackRecord,
} from './types.ts';

export interface MergeRollbackTabProps {
  delivery: IssueDeliverySummary | null;
  rollbackHistory?: RollbackRecord[];
  loading?: boolean;
  onViewDiff: () => void;
  onOpenRollback: () => void;
}

export function MergeRollbackTab({
  delivery,
  rollbackHistory = [],
  loading = false,
  onViewDiff,
  onOpenRollback,
}: MergeRollbackTabProps): JSX.Element {
  const [copiedSha, setCopiedSha] = useState<string | null>(null);

  if (loading) {
    return (
      <div className="ir-state-box" role="status" data-testid="merge-tab-loading">
        <div className="ir-skeleton-line" />
        <div className="ir-skeleton-line is-mid" />
        <span className="ir-muted">正在加载合并与回滚记录…</span>
      </div>
    );
  }

  if (!delivery) {
    return (
      <div className="ir-state-box" data-testid="merge-tab-empty">
        <span className="ir-muted">暂无合并或回滚交付记录。</span>
      </div>
    );
  }

  const combinedRollbacks: RollbackRecord[] = [...rollbackHistory];
  if (delivery.lastRollback && !combinedRollbacks.some((r) => r.id === delivery.lastRollback?.id)) {
    combinedRollbacks.unshift(delivery.lastRollback);
  }

  const hasCompletedRollback = combinedRollbacks.some(
    (r) => r.status === 'completed' && (!delivery.merge.mergedSha || r.mergedSha === delivery.merge.mergedSha),
  );

  const copySha = async (sha: string): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(sha);
      setCopiedSha(sha);
      setTimeout(() => setCopiedSha((prev) => (prev === sha ? null : prev)), 1500);
    } catch {
      // 无剪贴板权限时忽略
    }
  };

  const merged = delivery.merge.merged;
  const primarySha = delivery.merge.mergedSha ?? delivery.headSha;
  const testSummary = delivery.testReport
    ? delivery.testReport.status === 'passed'
      ? `测试门禁 ${delivery.testReport.passed ?? 0}/${delivery.testReport.total ?? 0} 通过`
      : delivery.testReport.status === 'failed'
        ? '存在测试失败'
        : '测试待确认'
    : '暂无测试门禁记录';

  return (
    <div className="ir-panel-stack" data-testid="merge-rollback-tab">
      <ul className="ir-timeline">
        {combinedRollbacks.map((record) => {
          const ok = record.status === 'completed';
          return (
            <li
              key={record.id}
              className={`ir-timeline-card ${ok ? 'is-rollback' : 'is-failed'}`}
              data-testid={`rollback-record-${record.id}`}
            >
              <div className="ir-timeline-card__main">
                <div className="ir-row">
                  <span className="ir-pill" data-tone={ok ? 'warn' : 'blocked'}>
                    {ok ? '已安全回滚' : '回滚失败'}
                  </span>
                  {record.rollbackSha && (
                    <button
                      type="button"
                      className="ir-sha-btn mono"
                      title={`复制完整 SHA: ${record.rollbackSha}`}
                      onClick={() => void copySha(record.rollbackSha!)}
                    >
                      {record.mode === 'merged-revert' ? 'revert ' : 'reset '}
                      {shortSha(record.rollbackSha)}
                      {copiedSha === record.rollbackSha ? ' · 已复制' : ''}
                    </button>
                  )}
                  {record.mergedSha && (
                    <span className="ir-muted mono">← 撤销 {shortSha(record.mergedSha)}</span>
                  )}
                </div>
                <div className="ir-subtle">
                  由 {record.actorId} 触发（
                  {record.mode === 'merged-revert' ? 'git revert -m 1' : '隔离工作树重置'}）·{' '}
                  {record.detail}
                </div>
              </div>
              <div className="ir-row">
                <span className="ir-subtle mono">{formatReviewTime(record.createdAt)}</span>
              </div>
            </li>
          );
        })}

        {/* 当前交付/合并记录 */}
        <li className="ir-timeline-card" data-testid="merge-record-primary">
          <div className="ir-timeline-card__main">
            <div className="ir-row">
              <span className="ir-pill" data-tone={merged ? 'done' : 'merge'}>
                {merged ? '已合并' : '待合并交付'}
              </span>
              <button
                type="button"
                className="ir-sha-btn mono"
                data-testid="copy-merge-sha"
                title={`点击复制完整 SHA: ${primarySha}`}
                onClick={() => void copySha(primarySha)}
              >
                {shortSha(primarySha)}
                {copiedSha === primarySha ? ' · 已复制' : ''}
              </button>
              <strong className="ir-timeline-card__title">{delivery.title}</strong>
            </div>
            <div className="ir-subtle">
              目标分支 <span className="mono">{delivery.merge.targetBranch || 'dev'}</span> ·{' '}
              {merged ? 'merge commit' : '隔离交付提交'} · 操作者{' '}
              {delivery.merge.mergedBy ?? (delivery.source === 'patrol' ? '自动轮巡合并' : '智能体交付')} ·{' '}
              {delivery.files.total} 文件（+{delivery.files.additions} / -{delivery.files.deletions}）·{' '}
              {testSummary}
            </div>
          </div>

          <div className="ir-row">
            <span className="ir-subtle mono">
              {formatReviewTime(delivery.merge.mergedAt)}
            </span>
            <button
              type="button"
              className="ir-btn ir-btn-sm"
              data-testid="merge-view-diff"
              onClick={onViewDiff}
            >
              查看本次合并 Diff
            </button>
            <button
              type="button"
              className="ir-btn ir-btn-sm ir-btn-danger-outline"
              data-testid="merge-open-rollback"
              disabled={hasCompletedRollback}
              onClick={onOpenRollback}
            >
              {hasCompletedRollback ? '已执行回滚' : '一键回滚'}
            </button>
          </div>
        </li>
      </ul>
    </div>
  );
}
