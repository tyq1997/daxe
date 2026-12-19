import { Fragment, memo, useMemo, useState, type ReactElement } from 'react';
import {
  parseUnifiedDiff,
  type CodeReviewComment,
  type IssueDeliveryResponse,
  type ParsedDiffFile,
} from './workbench-model.ts';

export interface DiffInspectorProps {
  issueId: string;
  identifier: string;
  delivery: IssueDeliveryResponse | null;
  rawDiff: string;
  truncated?: boolean;
  comments: readonly CodeReviewComment[];
  loading: boolean;
  error: string;
  onRetry: () => void;
  onSubmitComment: (input: {
    filePath: string;
    lineNumber: number;
    side: 'new' | 'old';
    body: string;
    dispatchToAgent: boolean;
  }) => Promise<void>;
  onOpenFullReview?: () => void;
}

export const DiffInspector = memo(function DiffInspector({
  identifier,
  delivery,
  rawDiff,
  truncated = false,
  comments,
  loading,
  error,
  onRetry,
  onSubmitComment,
  onOpenFullReview,
}: DiffInspectorProps): ReactElement {
  const parsedFiles = useMemo(() => parseUnifiedDiff(rawDiff), [rawDiff]);
  const fileStats = delivery?.files.items ?? [];
  const fileNames = useMemo(() => {
    const names = new Set<string>();
    for (const f of fileStats) names.add(f.path);
    for (const p of parsedFiles) names.add(p.path);
    return [...names];
  }, [fileStats, parsedFiles]);

  const [selectedFile, setSelectedFile] = useState<string>('');
  const [diffMode, setDiffMode] = useState<'unified' | 'split'>('unified');
  const [composer, setComposer] = useState<{ filePath: string; lineNumber: number; side: 'new' | 'old' } | null>(null);
  const [commentText, setCommentText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  const activeFilePath = useMemo(() => {
    if (selectedFile && fileNames.includes(selectedFile)) return selectedFile;
    return fileNames[0] ?? '';
  }, [selectedFile, fileNames]);

  const activeParsed: ParsedDiffFile | undefined = parsedFiles.find((f) => f.path === activeFilePath);
  const activeStat = fileStats.find((f) => f.path === activeFilePath);

  const fileComments = useMemo(
    () => comments.filter((c) => c.filePath === activeFilePath),
    [comments, activeFilePath],
  );

  const submit = async (dispatchToAgent: boolean) => {
    if (!composer || !commentText.trim() || submitting) return;
    setSubmitting(true);
    setSubmitError('');
    try {
      await onSubmitComment({
        filePath: composer.filePath,
        lineNumber: composer.lineNumber,
        side: composer.side,
        body: commentText.trim(),
        dispatchToAgent,
      });
      setCommentText('');
      setComposer(null);
    } catch (cause) {
      setSubmitError(cause instanceof Error ? cause.message : '提交评论失败');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading && !delivery && !rawDiff) {
    return (
      <div className="wb-empty" role="status" data-testid="wb-diff-loading">
        <div className="lw-skeleton w80" style={{ width: '80%' }} />
        <div className="lw-skeleton w60" style={{ width: '60%' }} />
        <span>正在加载 {identifier} 代码变更…</span>
      </div>
    );
  }

  if (error && !delivery && !rawDiff) {
    return (
      <div className="wb-error-box" role="alert" data-testid="wb-diff-error">
        <strong>无法读取代码 Diff</strong>
        <span>{error}</span>
        <div>
          <button type="button" className="wb-btn wb-btn-sm" onClick={onRetry}>
            重试
          </button>
        </div>
      </div>
    );
  }

  if (fileNames.length === 0) {
    return (
      <div className="wb-empty" data-testid="wb-diff-empty">
        <strong>暂无代码变更</strong>
        <span style={{ fontSize: 12 }}>当前事项尚未产生可追溯的 Git 提交或补丁。</span>
        {onOpenFullReview && (
          <button type="button" className="wb-btn wb-btn-sm" onClick={onOpenFullReview}>
            前往事项详情
          </button>
        )}
      </div>
    );
  }

  const totalFiles = delivery?.files.total ?? fileNames.length;
  const totalAdd = delivery?.files.additions ?? parsedFiles.reduce((s, f) => s + f.additions, 0);
  const totalDel = delivery?.files.deletions ?? parsedFiles.reduce((s, f) => s + f.deletions, 0);

  return (
    <div style={{ display: 'grid', gap: 10 }} data-testid="wb-diff-inspector">
      <div className="wb-row" style={{ justifyContent: 'space-between' }}>
        <div className="wb-row" style={{ gap: 6 }}>
          <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
            {totalFiles} 个文件
          </span>
          <span className="mono" style={{ fontSize: 12, color: 'var(--diff-add-text)', fontWeight: 700 }}>
            +{totalAdd}
          </span>
          <span className="mono" style={{ fontSize: 12, color: 'var(--diff-del-text)', fontWeight: 700 }}>
            -{totalDel}
          </span>
          {delivery?.branch && (
            <span className="mono" style={{ fontSize: 11, color: 'var(--subtle)' }}>
              {delivery.branch}
            </span>
          )}
        </div>
        <div className="wb-row" style={{ gap: 6 }}>
          <div className="wb-seg" role="group" aria-label="Diff 视图模式">
            <button
              type="button"
              className={diffMode === 'unified' ? 'is-active' : ''}
              onClick={() => setDiffMode('unified')}
            >
              Unified
            </button>
            <button
              type="button"
              className={diffMode === 'split' ? 'is-active' : ''}
              onClick={() => setDiffMode('split')}
            >
              Split
            </button>
          </div>
          {onOpenFullReview && (
            <button type="button" className="wb-btn wb-btn-sm" onClick={onOpenFullReview}>
              全屏审查 ↗
            </button>
          )}
        </div>
      </div>

      <div className="wb-row" style={{ justifyContent: 'space-between' }}>
        <select
          className="wb-select"
          aria-label="选择变更文件"
          style={{ flex: 1, minWidth: 180 }}
          value={activeFilePath}
          onChange={(event) => {
            setSelectedFile(event.target.value);
            setComposer(null);
          }}
        >
          {fileNames.map((name) => {
            const stat = fileStats.find((s) => s.path === name);
            const count = comments.filter((c) => c.filePath === name).length;
            const suffix = stat ? ` (+${stat.additions} -${stat.deletions})` : '';
            const cSuffix = count ? ` · ${count} 条评论` : '';
            return (
              <option key={name} value={name}>
                {name}
                {suffix}
                {cSuffix}
              </option>
            );
          })}
        </select>
        {activeStat && (
          <span className="mono" style={{ fontSize: 11.5 }}>
            <span style={{ color: 'var(--diff-add-text)' }}>+{activeStat.additions}</span>{' '}
            <span style={{ color: 'var(--diff-del-text)' }}>-{activeStat.deletions}</span>
          </span>
        )}
      </div>

      {truncated && (
        <div style={{ fontSize: 11.5, color: 'var(--warning)' }}>
          Diff 内容较大，已按安全上限截断展示。
        </div>
      )}

      {!activeParsed || activeParsed.binary ? (
        <div className="wb-empty" style={{ padding: '18px 12px' }}>
          <span>{activeParsed?.binary ? '二进制文件不支持文本 Diff 预览' : '该文件暂无可显示的文本差异'}</span>
        </div>
      ) : diffMode === 'split' ? (
        <div className="wb-diff-code wb-diff-split">
          {(() => {
            const leftRows = activeParsed.lines.filter((l) => l.type !== 'add');
            const rightRows = activeParsed.lines.filter((l) => l.type !== 'del');
            const maxLen = Math.max(leftRows.length, rightRows.length);
            return (
              <>
                <div className="wb-diff-split-col">
                  {Array.from({ length: maxLen }).map((_, i) => {
                    const row = leftRows[i];
                    if (!row) {
                      return (
                        <div key={`l-${i}`} className="wb-diff-split-line">
                          <span />
                          <span className="wb-diff-ln" />
                          <span />
                        </div>
                      );
                    }
                    if (row.type === 'hunk') {
                      return (
                        <div key={`l-${i}`} className="wb-diff-line is-hunk">
                          {row.text}
                        </div>
                      );
                    }
                    return (
                      <div key={`l-${i}`} className={`wb-diff-split-line ${row.type === 'del' ? 'is-del' : ''}`}>
                        <span />
                        <span className="wb-diff-ln">{row.oldLine ?? ''}</span>
                        <span>{row.text}</span>
                      </div>
                    );
                  })}
                </div>
                <div className="wb-diff-split-col">
                  {Array.from({ length: maxLen }).map((_, i) => {
                    const row = rightRows[i];
                    if (!row) {
                      return (
                        <div key={`r-${i}`} className="wb-diff-split-line">
                          <span />
                          <span className="wb-diff-ln" />
                          <span />
                        </div>
                      );
                    }
                    if (row.type === 'hunk') {
                      return (
                        <div key={`r-${i}`} className="wb-diff-line is-hunk">
                          {row.text}
                        </div>
                      );
                    }
                    const ln = row.newLine ?? 1;
                    return (
                      <div key={`r-${i}`} className={`wb-diff-split-line ${row.type === 'add' ? 'is-add' : ''}`}>
                        <button
                          type="button"
                          className="wb-diff-gutter-btn"
                          title="对该行发起评论并直发智能体"
                          onClick={() => setComposer({ filePath: activeFilePath, lineNumber: ln, side: 'new' })}
                        >
                          +
                        </button>
                        <span className="wb-diff-ln">{row.newLine ?? ''}</span>
                        <span>{row.text}</span>
                      </div>
                    );
                  })}
                </div>
              </>
            );
          })()}
        </div>
      ) : (
        <div className="wb-diff-code">
          {activeParsed.lines.map((line, index) => {
            if (line.type === 'hunk') {
              return (
                <div key={`h-${index}`} className="wb-diff-line is-hunk">
                  {line.text}
                </div>
              );
            }
            const side: 'new' | 'old' = line.type === 'del' ? 'old' : 'new';
            const lineNumber = side === 'old' ? (line.oldLine ?? 1) : (line.newLine ?? 1);
            const cls = line.type === 'add' ? 'is-add' : line.type === 'del' ? 'is-del' : '';
            const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
            const commentsHere = fileComments.filter((c) => c.lineNumber === lineNumber && c.side === side);
            const showComposer =
              composer?.filePath === activeFilePath && composer.lineNumber === lineNumber && composer.side === side;

            return (
              <Fragment key={`u-${index}`}>
                <div className={`wb-diff-line ${cls}`}>
                  <button
                    type="button"
                    className="wb-diff-gutter-btn"
                    title="点击对该行评论并直发执行智能体"
                    aria-label={`在 ${activeFilePath}:${lineNumber} 添加评论`}
                    onClick={() => {
                      setComposer({ filePath: activeFilePath, lineNumber, side });
                      setSubmitError('');
                    }}
                  >
                    +
                  </button>
                  <span className="wb-diff-ln">{line.oldLine ?? ''}</span>
                  <span className="wb-diff-ln">{line.newLine ?? ''}</span>
                  <span className="wb-diff-sign">{sign}</span>
                  <span>{line.text}</span>
                </div>
                {commentsHere.map((c) => (
                  <div key={c.id} className="wb-inline-thread">
                    <div className="wb-row" style={{ justifyContent: 'space-between' }}>
                      <div>
                        <strong>{c.authorId}</strong>{' '}
                        <span style={{ fontSize: 11, color: 'var(--subtle)' }}>
                          · {c.filePath}:{c.lineNumber}
                        </span>
                      </div>
                      <span
                        className="wb-pill"
                        data-tone={c.dispatchStatus === 'failed' ? 'blocked' : c.dispatchStatus === 'dispatched' ? 'active' : 'wait'}
                      >
                        {c.dispatchStatus === 'dispatched'
                          ? '已发回智能体'
                          : c.dispatchStatus === 'queued'
                            ? '已排队返修'
                            : c.dispatchStatus === 'failed'
                              ? '未派发'
                              : '批注'}
                      </span>
                    </div>
                    <div style={{ fontSize: 12.5 }}>{c.body}</div>
                  </div>
                ))}
                {showComposer && (
                  <div className="wb-inline-thread">
                    <div className="wb-row" style={{ justifyContent: 'space-between' }}>
                      <strong>
                        行级评论 · <span className="mono">{activeFilePath}:{lineNumber}</span>
                      </strong>
                      <button
                        type="button"
                        className="wb-btn wb-btn-sm wb-btn-ghost"
                        onClick={() => setComposer(null)}
                      >
                        取消
                      </button>
                    </div>
                    <textarea
                      className="wb-textarea"
                      rows={2}
                      placeholder="输入修改意见（可选择仅保存批注，或直接携带代码上下文发回执行智能体）…"
                      value={commentText}
                      onChange={(event) => setCommentText(event.target.value)}
                    />
                    {submitError && (
                      <div style={{ fontSize: 11.5, color: 'var(--danger)' }} role="alert">
                        {submitError}
                      </div>
                    )}
                    <div className="wb-row" style={{ justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="wb-btn wb-btn-sm"
                        disabled={submitting || !commentText.trim()}
                        onClick={() => void submit(false)}
                      >
                        仅保存批注
                      </button>
                      <button
                        type="button"
                        className="wb-btn wb-btn-sm wb-btn-primary"
                        disabled={submitting || !commentText.trim()}
                        onClick={() => void submit(true)}
                      >
                        {submitting ? '发送中…' : '发送并返修给执行智能体'}
                      </button>
                    </div>
                  </div>
                )}
              </Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
});
