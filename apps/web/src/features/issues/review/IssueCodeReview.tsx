/**
 * TAN-11196：事项详情代码审查主容器（集成代码变更 Diff、测试报告、合并时间轴与一键回滚弹窗）。
 */

import { DiffViewer } from './DiffViewer.tsx';
import { MergeRollbackTab } from './MergeRollbackTab.tsx';
import { TestReportTab } from './TestReportTab.tsx';
import {
  shortSha,
  type CodeReviewCommentRecord,
  type CreateCodeReviewCommentInput,
  type IssueDeliverySummary,
  type IssueDiffResponse,
  type ReviewTabKey,
  type RollbackRecord,
  type TestFailure,
} from './types.ts';

export interface IssueCodeReviewProps {
  issueId: string;
  activeTab: Exclude<ReviewTabKey, 'overview'>;
  delivery: IssueDeliverySummary | null;
  deliveryLoading: boolean;
  deliveryError: string | null;
  diffData: IssueDiffResponse | null;
  diffLoading: boolean;
  diffError: string | null;
  comments: CodeReviewCommentRecord[];
  resolvedCommentIds: ReadonlySet<string>;
  rollbackHistory: RollbackRecord[];
  defaultAgentLabel?: string | null;
  availableAgents?: Array<{ id: string; name: string }>;
  onSwitchTab: (tab: Exclude<ReviewTabKey, 'overview'>) => void;
  onRetryDelivery: () => void;
  onRetryDiff: () => void;
  onLoadFileDiff: (filePath: string) => Promise<string | null>;
  onSubmitComment: (input: CreateCodeReviewCommentInput) => Promise<CodeReviewCommentRecord | void>;
  onToggleResolve: (commentId: string) => void;
  onFixTestFailure?: (failure: TestFailure) => Promise<{ ok: boolean; label: string; href?: string }>;
  onOpenRollbackModal: () => void;
}

export function IssueCodeReview({
  issueId,
  activeTab,
  delivery,
  deliveryLoading,
  deliveryError,
  diffData,
  diffLoading,
  diffError,
  comments,
  resolvedCommentIds,
  rollbackHistory,
  defaultAgentLabel = null,
  availableAgents = [],
  onSwitchTab,
  onRetryDelivery,
  onRetryDiff,
  onLoadFileDiff,
  onSubmitComment,
  onToggleResolve,
  onFixTestFailure,
  onOpenRollbackModal,
}: IssueCodeReviewProps): JSX.Element {
  if (deliveryLoading && !delivery) {
    return (
      <div className="ir-card ir-state-box" role="status" data-testid="review-loading">
        <div className="ir-skeleton-line" />
        <div className="ir-skeleton-line is-mid" />
        <div className="ir-skeleton-line is-short" />
        <span className="ir-muted">正在加载代码交付与审查信息…</span>
      </div>
    );
  }

  if (deliveryError && !delivery) {
    return (
      <div className="ir-card ir-state-box is-error" role="alert" data-testid="review-error">
        <div>加载代码交付记录失败</div>
        <details className="ir-error-details">
          <summary>展开技术细节</summary>
          <pre className="mono">{deliveryError}</pre>
        </details>
        <button type="button" className="ir-btn ir-btn-sm" onClick={onRetryDelivery}>
          重试加载
        </button>
      </div>
    );
  }

  if (!delivery) {
    return (
      <div className="ir-card ir-state-box" data-testid="review-empty">
        <div className="ir-muted">当前事项还没有可追溯的代码交付记录。</div>
        <div className="ir-subtle">
          将事项指派给智能体运行或进入自动轮巡交付后，可在此直接对比 Git Diff、行级评论直发返修、查看测试报告与安全回滚。
        </div>
        <button
          type="button"
          className="ir-btn ir-btn-sm"
          onClick={onRetryDelivery}
        >
          刷新检查交付记录
        </button>
      </div>
    );
  }

  const branchLabel = [
    delivery.branch ?? (delivery.source === 'patrol' ? 'patrol' : 'run'),
    '→',
    delivery.merge.targetBranch || 'dev',
    `(${shortSha(delivery.merge.mergedSha ?? delivery.headSha)})`,
  ].join(' ');

  return (
    <section className="ir-card" data-testid="issue-code-review">
      {activeTab === 'diff' && (
        <DiffViewer
          issueId={issueId}
          files={delivery.files.items}
          diffText={diffData?.diff ?? ''}
          diffTruncated={diffData?.truncated ?? false}
          totalAdditions={delivery.files.additions}
          totalDeletions={delivery.files.deletions}
          branchLabel={branchLabel}
          comments={comments}
          resolvedCommentIds={resolvedCommentIds}
          loading={diffLoading && !diffData}
          error={diffError}
          onRetry={onRetryDiff}
          onLoadFileDiff={onLoadFileDiff}
          onSubmitComment={onSubmitComment}
          onToggleResolve={onToggleResolve}
          defaultAgentLabel={defaultAgentLabel}
          availableAgents={availableAgents}
          delivery={delivery}
        />
      )}

      {activeTab === 'tests' && (
        <div className="ir-card-pad">
          <TestReportTab
            report={delivery.testReport}
            source={delivery.source}
            onFixFailure={onFixTestFailure}
          />
        </div>
      )}

      {activeTab === 'merges' && (
        <div className="ir-card-pad">
          <MergeRollbackTab
            delivery={delivery}
            rollbackHistory={rollbackHistory}
            onViewDiff={() => onSwitchTab('diff')}
            onOpenRollback={onOpenRollbackModal}
          />
        </div>
      )}
    </section>
  );
}
