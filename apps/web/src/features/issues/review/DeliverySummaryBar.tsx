/**
 * TAN-11196：概览页「紧凑交付摘要条」。
 * 位于需求描述下方，让用户不切 Tab 也能一眼感知文件改动、测试与合并状态，并一键查看 Diff。
 */

import { shortSha, type IssueDeliverySummary } from './types.ts';

export interface DeliverySummaryBarProps {
  delivery: IssueDeliverySummary | null;
  loading?: boolean;
  onViewDiff: () => void;
  onViewTests?: () => void;
  onViewMerges?: () => void;
}

export function DeliverySummaryBar({
  delivery,
  loading = false,
  onViewDiff,
  onViewTests,
  onViewMerges,
}: DeliverySummaryBarProps): JSX.Element | null {
  if (loading) {
    return (
      <div className="ir-summary-bar is-loading" role="status" data-testid="delivery-summary-loading">
        <span className="ir-muted">正在读取代码交付摘要…</span>
      </div>
    );
  }

  if (!delivery) return null;

  const rolledBack = delivery.lastRollback?.status === 'completed';
  const mergeTone = rolledBack ? 'warn' : delivery.merge.merged ? 'done' : 'merge';
  const mergeLabel = rolledBack
    ? '已回滚 · 待返修'
    : delivery.merge.merged
      ? `已合并至 ${delivery.merge.targetBranch || 'dev'}`
      : '待合并交付';

  const testReport = delivery.testReport;
  const testTone = !testReport
    ? 'wait'
    : testReport.status === 'passed'
      ? 'done'
      : testReport.status === 'failed'
        ? 'blocked'
        : 'wait';
  const testLabel = !testReport
    ? '暂无测试报告'
    : testReport.status === 'passed'
      ? `测试通过 ${testReport.passed ?? 0}/${testReport.total ?? 0}`
      : testReport.status === 'failed'
        ? `测试失败 (${testReport.failed ?? testReport.failures.length})`
        : '测试待确认';

  return (
    <section
      className="ir-summary-bar"
      aria-label="代码交付摘要"
      data-testid="delivery-summary-bar"
    >
      <div className="ir-summary-bar__facts">
        <span className="ir-summary-bar__label">交付摘要</span>
        <strong className="mono">{delivery.files.total} 个文件</strong>
        <span className="mono ir-diff-stat-add">+{delivery.files.additions}</span>
        <span className="mono ir-diff-stat-del">-{delivery.files.deletions}</span>
        <code className="ir-branch-pill mono">
          {delivery.branch ? `${delivery.branch} · ` : ''}
          {shortSha(delivery.headSha)}
        </code>
        <button
          type="button"
          className="ir-pill ir-pill-btn"
          data-tone={testTone}
          onClick={onViewTests ?? onViewDiff}
        >
          {testLabel}
        </button>
        <button
          type="button"
          className="ir-pill ir-pill-btn"
          data-tone={mergeTone}
          onClick={onViewMerges ?? onViewDiff}
        >
          {mergeLabel}
        </button>
      </div>
      <button
        type="button"
        className="ir-btn ir-btn-sm ir-btn-primary"
        data-testid="delivery-summary-view-diff"
        onClick={onViewDiff}
      >
        查看 Diff
      </button>
    </section>
  );
}
