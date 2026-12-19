/** Issue 详情面板（列表选中/深链 `?issue=` 打开后的右侧详情）。 */

import { PRIORITY_LABEL, STATE_LABEL, type IssueRow } from './types.ts';
import { DeliverySummaryBar, type IssueDeliverySummary, type ReviewTabKey } from './review/index.ts';

export interface IssueDetailPanelProps {
  issue: IssueRow | null;
  /** 深链目标不在当前行集合时的提示。 */
  notice?: string | null;
  labels?: Array<{ id: string; name: string; color: string }>;
  /** 可选交付摘要（R2）：展示变更文件数、测试与合并状态。 */
  delivery?: IssueDeliverySummary | null;
  /** 点击查看 Diff/测试/合并时跳转。 */
  onOpenReview?: (tab: ReviewTabKey) => void;
  /** 手动运行（M2-10）：点按后用当前 issue 启动一次 run。 */
  onRun?: () => void;
  /** 运行中（禁用按钮）。 */
  running?: boolean;
  onClose: () => void;
}

export function IssueDetailPanel({
  issue,
  notice = null,
  labels = [],
  delivery = null,
  onOpenReview,
  onRun,
  running = false,
  onClose,
}: IssueDetailPanelProps): JSX.Element | null {
  if (!issue && !notice) return null;
  return (
    <aside className="issue-detail" data-testid="issue-detail" aria-label="事项详情">
      <header className="issue-detail__head">
        <span className="issue-detail__id mono">{issue?.identifier ?? '—'}</span>
        {onRun && (
          <button
            type="button"
            className="btn btn-primary"
            data-testid="issue-detail-run"
            onClick={onRun}
            disabled={running}
          >
            {running ? '运行中…' : '运行'}
          </button>
        )}
        <button
          type="button"
          className="btn"
          data-testid="issue-detail-close"
          onClick={onClose}
          aria-label="关闭详情"
        >
          关闭
        </button>
      </header>
      {notice ? (
        <p className="issue-detail__notice" role="alert">
          {notice}
        </p>
      ) : (
        issue && (
          <>
            <h2 className="issue-detail__title">{issue.title}</h2>
            <dl className="issue-detail__meta">
              <div>
                <dt>状态</dt>
                <dd>{STATE_LABEL[issue.state]}</dd>
              </div>
              <div>
                <dt>优先级</dt>
                <dd>{PRIORITY_LABEL[issue.priority]}</dd>
              </div>
              <div>
                <dt>负责人</dt>
                <dd>{issue.assignee?.name ?? issue.assignee?.id ?? '未指派'}</dd>
              </div>
              <div>
                <dt>更新时间</dt>
                <dd className="mono">{issue.updatedAt.slice(0, 16).replace('T', ' ')}</dd>
              </div>
            </dl>
            {(issue.labelIds ?? []).length > 0 && (
              <ul className="issue-detail__labels">
                {(issue.labelIds ?? []).map((id) => {
                  const label = labels.find((item) => item.id === id);
                  return (
                    <li
                      key={id}
                      className="label-pill"
                      style={label ? { borderColor: label.color } : undefined}
                      title={label?.name ?? id}
                    >
                      <span
                        className="label-pill__dot"
                        style={{ background: label?.color ?? 'var(--muted)' }}
                        aria-hidden="true"
                      />
                      <span className="label-pill__name">{label?.name ?? id}</span>
                    </li>
                  );
                })}
              </ul>
            )}
            {delivery && (
              <DeliverySummaryBar
                delivery={delivery}
                onViewDiff={() => onOpenReview?.('diff')}
                onViewTests={() => onOpenReview?.('tests')}
                onViewMerges={() => onOpenReview?.('merges')}
              />
            )}
          </>
        )
      )}
    </aside>
  );
}
