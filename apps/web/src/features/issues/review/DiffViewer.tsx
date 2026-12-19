/**
 * TAN-11196：内置 Git Diff 对比与行级评论直发执行智能体组件。
 *
 * 同步设计为可被 TAN-11197（统一执行工作台右栏）直接复用：
 * 传入 files + diffText + comments + 回调即可独立工作，支持 compact 紧凑模式。
 */

import { Fragment, useEffect, useMemo, useState } from 'react';
import {
  LARGE_FILE_DIFF_LINE_THRESHOLD,
  buildHunkBlocks,
  buildSplitRows,
  canonicalDiffPath,
  extractDiffContext,
  parseGitDiff,
  type ParsedDiffFile,
  type ParsedDiffLine,
} from './diff-parser.ts';
import {
  formatReviewTime,
  parseDispatchSessionLink,
  type CodeReviewCommentRecord,
  type CreateCodeReviewCommentInput,
  type DiffFileStat,
  type DiffViewMode,
  type IssueDeliverySummary,
} from './types.ts';

export interface DiffViewerProps {
  issueId: string;
  files: DiffFileStat[];
  diffText: string;
  diffTruncated?: boolean;
  totalAdditions: number;
  totalDeletions: number;
  branchLabel?: string;
  comments?: CodeReviewCommentRecord[];
  resolvedCommentIds?: ReadonlySet<string>;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onLoadFileDiff?: (filePath: string) => Promise<string | null>;
  onSubmitComment?: (input: CreateCodeReviewCommentInput) => Promise<CodeReviewCommentRecord | void>;
  onToggleResolve?: (commentId: string) => void;
  defaultAgentLabel?: string | null;
  availableAgents?: Array<{ id: string; name: string }>;
  delivery?: IssueDeliverySummary | null;
  compact?: boolean;
  initialFile?: string | null;
}

interface ComposerTarget {
  filePath: string;
  lineNumber: number;
  side: 'new' | 'old';
}

function fileBaseName(path: string): string {
  const normalized = canonicalDiffPath(path);
  const idx = normalized.lastIndexOf('/');
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

function fileStatusTone(status: string): 'done' | 'active' | 'blocked' | 'merge' {
  if (status === 'A') return 'done';
  if (status === 'D') return 'blocked';
  if (status === 'R' || status === 'C') return 'merge';
  return 'active';
}

function commentStatusMeta(
  comment: CodeReviewCommentRecord,
  resolved: boolean,
): { tone: 'done' | 'active' | 'blocked' | 'merge' | 'wait'; label: string } {
  if (resolved) return { tone: 'done', label: '已解决' };
  if (comment.dispatchStatus === 'dispatched' || comment.dispatchStatus === 'queued') {
    return { tone: 'active', label: '已发回执行智能体 · 等待返修' };
  }
  if (comment.dispatchStatus === 'failed') {
    return { tone: 'blocked', label: '派发失败' };
  }
  return { tone: 'wait', label: '已保存批注' };
}

function InlineCommentCard({
  comment,
  resolved,
  agentId,
  onToggleResolve,
}: {
  comment: CodeReviewCommentRecord;
  resolved: boolean;
  agentId?: string | null;
  onToggleResolve?: (commentId: string) => void;
}): JSX.Element {
  const meta = commentStatusMeta(comment, resolved);
  const sessionLink = parseDispatchSessionLink(comment, agentId);
  const sideText = comment.side === 'old' ? '原版本' : '新代码';

  return (
    <div
      className={`ir-inline-thread ${resolved ? 'is-resolved' : ''}`}
      data-testid={`review-comment-${comment.id}`}
    >
      <div className="ir-inline-thread__head">
        <div className="ir-inline-thread__who">
          <strong>{comment.authorId}</strong>
          <span className="ir-subtle mono">
            {comment.filePath}:{comment.lineNumber} ({sideText})
          </span>
          <span className="ir-subtle">{formatReviewTime(comment.createdAt)}</span>
        </div>
        <div className="ir-inline-thread__badges">
          <span className="ir-pill" data-tone={meta.tone}>
            {meta.label}
          </span>
          {sessionLink && (
            <a
              className="ir-link-btn"
              href={sessionLink.href}
              data-testid={`review-comment-session-${comment.id}`}
            >
              {sessionLink.label}
            </a>
          )}
          {onToggleResolve && (
            <button
              type="button"
              className="ir-btn ir-btn-sm ir-btn-ghost"
              data-testid={`review-comment-resolve-${comment.id}`}
              onClick={() => onToggleResolve(comment.id)}
            >
              {resolved ? '重新打开' : '标记已解决'}
            </button>
          )}
        </div>
      </div>
      <div className="ir-inline-thread__body">{comment.body}</div>
      {comment.dispatchStatus === 'failed' && comment.dispatchReceipt && (
        <div className="ir-inline-thread__error" role="status">
          {comment.dispatchReceipt}
        </div>
      )}
    </div>
  );
}

function InlineCommentComposer({
  target,
  parsedFile,
  defaultAgentLabel,
  availableAgents,
  onCancel,
  onSubmit,
}: {
  target: ComposerTarget;
  parsedFile: ParsedDiffFile | undefined;
  defaultAgentLabel?: string | null;
  availableAgents: Array<{ id: string; name: string }>;
  onCancel: () => void;
  onSubmit: (body: string, dispatchToAgent: boolean) => Promise<void>;
}): JSX.Element {
  const [body, setBody] = useState('');
  const [selectedAgent, setSelectedAgent] = useState<string>(
    defaultAgentLabel || availableAgents[0]?.name || '',
  );
  const [submitting, setSubmitting] = useState<'note' | 'rework' | null>(null);
  const [error, setError] = useState('');

  const contextLines = useMemo(
    () => extractDiffContext(parsedFile, target.lineNumber, target.side, 3),
    [parsedFile, target.lineNumber, target.side],
  );

  const agentSuffix = selectedAgent || defaultAgentLabel;
  const sideLabel = target.side === 'old' ? '左侧原代码' : '右侧新代码';

  const submit = async (dispatchToAgent: boolean): Promise<void> => {
    const trimmed = body.trim();
    if (!trimmed) {
      setError('请输入修改意见或审查批注');
      return;
    }
    setError('');
    setSubmitting(dispatchToAgent ? 'rework' : 'note');
    try {
      await onSubmit(trimmed, dispatchToAgent);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '提交评论失败，请重试');
      setSubmitting(null);
    }
  };

  return (
    <div
      className="ir-inline-thread ir-inline-composer"
      data-testid="inline-comment-composer"
    >
      <div className="ir-inline-thread__head">
        <div className="ir-inline-thread__who">
          <strong>行级代码审查评论</strong>
          <span className="ir-tag mono" data-testid="inline-comment-anchor">
            {target.filePath} · L{target.lineNumber} ({sideLabel})
          </span>
        </div>
        <button
          type="button"
          className="ir-btn ir-btn-sm ir-btn-ghost"
          data-testid="inline-comment-cancel"
          disabled={submitting !== null}
          onClick={onCancel}
        >
          取消
        </button>
      </div>

      {contextLines.length > 0 && (
        <details className="ir-context-preview">
          <summary>预览携带上下文（前后 {contextLines.length} 行）</summary>
          <pre className="ir-context-code mono">
            {contextLines.map((line) => (
              <span
                key={`${target.side}-${line.number}`}
                className={line.highlight ? 'is-target' : ''}
              >
                {line.highlight ? '>' : ' '}
                {String(line.number).padStart(4, ' ')} | {line.text}
              </span>
            ))}
          </pre>
        </details>
      )}

      <textarea
        className="ir-textarea"
        rows={3}
        autoFocus
        aria-label="行级审查评论内容"
        data-testid="inline-comment-input"
        placeholder="请输入修改建议，将自动携带文件路径、行号与代码上下文…"
        value={body}
        disabled={submitting !== null}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            event.preventDefault();
            void submit(true);
          }
        }}
      />

      {error && (
        <div className="ir-inline-thread__error" role="alert" data-testid="inline-comment-error">
          {error}
        </div>
      )}

      <div className="ir-inline-composer__foot">
        {!defaultAgentLabel && availableAgents.length > 0 ? (
          <label className="ir-agent-select">
            <span>目标智能体</span>
            <select
              aria-label="选择目标智能体"
              value={selectedAgent}
              disabled={submitting !== null}
              onChange={(event) => setSelectedAgent(event.target.value)}
            >
              {availableAgents.map((agent) => (
                <option key={agent.id} value={agent.name}>
                  {agent.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <span className="ir-subtle">快捷键：Ctrl/Cmd + Enter 直接发送返修</span>
        )}
        <div className="ir-row">
          <button
            type="button"
            className="ir-btn ir-btn-sm"
            data-testid="inline-comment-save-note"
            disabled={submitting !== null}
            onClick={() => void submit(false)}
          >
            {submitting === 'note' ? '保存中…' : '仅保存批注'}
          </button>
          <button
            type="button"
            className="ir-btn ir-btn-sm ir-btn-blue"
            data-testid="inline-comment-send-rework"
            disabled={submitting !== null}
            onClick={() => void submit(true)}
          >
            {submitting === 'rework'
              ? '发送返修中…'
              : `发送并返修给执行智能体${agentSuffix ? ` (${agentSuffix})` : ''}`}
          </button>
        </div>
      </div>
    </div>
  );
}

export function DiffViewer({
  issueId,
  files,
  diffText,
  diffTruncated = false,
  totalAdditions,
  totalDeletions,
  branchLabel,
  comments = [],
  resolvedCommentIds = new Set(),
  loading = false,
  error = null,
  onRetry,
  onLoadFileDiff,
  onSubmitComment,
  onToggleResolve,
  defaultAgentLabel = null,
  availableAgents = [],
  delivery = null,
  compact = false,
  initialFile = null,
}: DiffViewerProps): JSX.Element {
  const [diffMode, setDiffMode] = useState<DiffViewMode>('unified');
  const [fileFilter, setFileFilter] = useState('');
  const [onlyUnresolved, setOnlyUnresolved] = useState(false);
  const [collapseAll, setCollapseAll] = useState(false);
  const [activeFilePath, setActiveFilePath] = useState<string>('');
  const [composer, setComposer] = useState<ComposerTarget | null>(null);
  const [expandedContextBlocks, setExpandedContextBlocks] = useState<Set<string>>(() => new Set());
  const [expandedLargeFiles, setExpandedLargeFiles] = useState<Set<string>>(() => new Set());
  const [perFileDiffs, setPerFileDiffs] = useState<Record<string, string>>({});
  const [loadingFile, setLoadingFile] = useState<string | null>(null);
  const [fileLoadError, setFileLoadError] = useState<string>('');

  const parsedMap = useMemo(() => {
    const map = new Map<string, ParsedDiffFile>();
    for (const file of parseGitDiff(diffText)) {
      map.set(canonicalDiffPath(file.path), file);
    }
    for (const [path, raw] of Object.entries(perFileDiffs)) {
      for (const file of parseGitDiff(raw)) {
        map.set(canonicalDiffPath(file.path || path), file);
      }
    }
    return map;
  }, [diffText, perFileDiffs]);

  // 切事项时重置局部展开/编辑状态
  useEffect(() => {
    setComposer(null);
    setExpandedContextBlocks(new Set());
    setExpandedLargeFiles(new Set());
    setPerFileDiffs({});
    setFileLoadError('');
    setActiveFilePath('');
  }, [issueId]);

  const unresolvedCount = useMemo(
    () => comments.filter((c) => !resolvedCommentIds.has(c.id)).length,
    [comments, resolvedCommentIds],
  );

  const unresolvedByFile = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of comments) {
      if (resolvedCommentIds.has(c.id)) continue;
      const key = canonicalDiffPath(c.filePath);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [comments, resolvedCommentIds]);

  const filteredFiles = useMemo(() => {
    const keyword = fileFilter.trim().toLowerCase();
    return files.filter((file) => {
      const key = canonicalDiffPath(file.path);
      if (keyword && !key.toLowerCase().includes(keyword)) return false;
      if (onlyUnresolved && (unresolvedByFile.get(key) ?? 0) === 0) return false;
      return true;
    });
  }, [files, fileFilter, onlyUnresolved, unresolvedByFile]);

  const selectedFile = useMemo(() => {
    if (filteredFiles.length === 0) return null;
    if (activeFilePath) {
      const matched = filteredFiles.find((f) => canonicalDiffPath(f.path) === canonicalDiffPath(activeFilePath));
      if (matched) return matched;
    }
    if (initialFile) {
      const initMatch = filteredFiles.find((f) => canonicalDiffPath(f.path) === canonicalDiffPath(initialFile));
      if (initMatch) return initMatch;
    }
    return filteredFiles[0] ?? null;
  }, [filteredFiles, activeFilePath, initialFile]);

  const activePath = selectedFile ? canonicalDiffPath(selectedFile.path) : '';
  const parsedFile = activePath ? parsedMap.get(activePath) : undefined;
  const activeComments = useMemo(() => {
    if (!activePath) return [];
    return comments.filter((c) => {
      if (canonicalDiffPath(c.filePath) !== activePath) return false;
      if (onlyUnresolved && resolvedCommentIds.has(c.id)) return false;
      return true;
    });
  }, [comments, activePath, onlyUnresolved, resolvedCommentIds]);

  const commentsAt = (lineNumber: number, side: 'new' | 'old'): CodeReviewCommentRecord[] =>
    activeComments.filter((c) => c.lineNumber === lineNumber && c.side === side);

  const openComposer = (filePath: string, lineNumber: number, side: 'new' | 'old'): void => {
    setComposer({ filePath, lineNumber, side });
  };

  const handleLoadSingleFile = async (path: string): Promise<void> => {
    if (!onLoadFileDiff) return;
    setLoadingFile(path);
    setFileLoadError('');
    try {
      const text = await onLoadFileDiff(path);
      if (text) {
        setPerFileDiffs((prev) => ({ ...prev, [canonicalDiffPath(path)]: text }));
      }
    } catch (cause) {
      setFileLoadError(cause instanceof Error ? cause.message : '加载单文件 Diff 失败');
    } finally {
      setLoadingFile(null);
    }
  };

  const handleSubmitInline = async (body: string, dispatchToAgent: boolean): Promise<void> => {
    if (!composer || !onSubmitComment) return;
    const context = extractDiffContext(parsedFile, composer.lineNumber, composer.side, 2);
    const codeContext = context.length > 0
      ? context.map((line) => line.text).join('\n')
      : undefined;
    await onSubmitComment({
      filePath: composer.filePath,
      lineNumber: composer.lineNumber,
      side: composer.side,
      body,
      dispatchToAgent,
      ...(codeContext ? { codeContext } : {}),
    });
    setComposer(null);
  };

  const renderLineExtras = (
    lineNumber: number | null,
    side: 'new' | 'old',
  ): JSX.Element | null => {
    if (!lineNumber || !selectedFile) return null;
    const lineComments = commentsAt(lineNumber, side);
    const isComposingHere =
      composer !== null &&
      canonicalDiffPath(composer.filePath) === activePath &&
      composer.lineNumber === lineNumber &&
      composer.side === side;

    if (lineComments.length === 0 && !isComposingHere) return null;

    const agentId = delivery?.merge.mergedBy ?? null;
    return (
      <>
        {lineComments.map((comment) => (
          <InlineCommentCard
            key={comment.id}
            comment={comment}
            resolved={resolvedCommentIds.has(comment.id)}
            agentId={agentId}
            onToggleResolve={onToggleResolve}
          />
        ))}
        {isComposingHere && (
          <InlineCommentComposer
            target={composer}
            parsedFile={parsedFile}
            defaultAgentLabel={defaultAgentLabel}
            availableAgents={availableAgents}
            onCancel={() => setComposer(null)}
            onSubmit={handleSubmitInline}
          />
        )}
      </>
    );
  };

  const renderUnifiedLines = (lines: readonly ParsedDiffLine[]): JSX.Element[] =>
    lines.map((line, index) => {
      const targetLine = line.kind === 'del' ? line.oldLine : (line.newLine ?? line.oldLine);
      const targetSide: 'new' | 'old' = line.kind === 'del' ? 'old' : 'new';
      const cls = line.kind === 'add' ? 'is-add' : line.kind === 'del' ? 'is-del' : '';
      const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
      return (
        <Fragment key={`${line.kind}-${line.oldLine ?? 'x'}-${line.newLine ?? 'y'}-${index}`}>
          <div className={`ir-diff-line ${cls}`}>
            <button
              type="button"
              className="ir-diff-gutter-btn"
              title="点击对该行评论并直发执行智能体"
              aria-label={`对第 ${targetLine ?? ''} 行添加评论`}
              data-testid={targetLine ? `diff-add-comment-${targetSide}-${targetLine}` : undefined}
              disabled={!targetLine || !onSubmitComment}
              onClick={() => targetLine && selectedFile && openComposer(selectedFile.path, targetLine, targetSide)}
            >
              +
            </button>
            <span className="ir-diff-ln">{line.oldLine ?? ''}</span>
            <span className="ir-diff-ln">{line.newLine ?? ''}</span>
            <span className="ir-diff-sign">{sign}</span>
            <span className="ir-diff-text">{line.text}</span>
          </div>
          {renderLineExtras(targetLine, targetSide)}
        </Fragment>
      );
    });

  const renderSplitLines = (lines: readonly ParsedDiffLine[]): JSX.Element => {
    const rows = buildSplitRows(lines);
    return (
      <div className="ir-diff-split" data-testid="diff-split-view">
        {rows.map((row, idx) => {
          const left = row.left;
          const right = row.right;
          const leftLine = left?.oldLine ?? null;
          const rightLine = right?.newLine ?? right?.oldLine ?? null;
          const leftCls = left?.kind === 'del' ? 'is-del' : left ? '' : 'is-empty';
          const rightCls = right?.kind === 'add' ? 'is-add' : right ? '' : 'is-empty';

          return (
            <Fragment key={`split-${idx}-${leftLine ?? 'n'}-${rightLine ?? 'n'}`}>
              <div className="ir-diff-split-row">
                <div className={`ir-diff-split-cell ${leftCls}`}>
                  {leftLine && onSubmitComment ? (
                    <button
                      type="button"
                      className="ir-diff-gutter-btn"
                      title="对原版本该行评论"
                      aria-label={`对原版本第 ${leftLine} 行添加评论`}
                      data-testid={`diff-split-add-old-${leftLine}`}
                      onClick={() => selectedFile && openComposer(selectedFile.path, leftLine, 'old')}
                    >
                      +
                    </button>
                  ) : (
                    <span className="ir-diff-gutter-spacer" />
                  )}
                  <span className="ir-diff-ln">{left?.oldLine ?? ''}</span>
                  <span className="ir-diff-sign">{left?.kind === 'del' ? '-' : left ? ' ' : ''}</span>
                  <span className="ir-diff-text">{left?.text ?? ''}</span>
                </div>
                <div className={`ir-diff-split-cell ${rightCls}`}>
                  {rightLine && onSubmitComment ? (
                    <button
                      type="button"
                      className="ir-diff-gutter-btn"
                      title="对新代码该行评论并直发智能体"
                      aria-label={`对新代码第 ${rightLine} 行添加评论`}
                      data-testid={`diff-split-add-new-${rightLine}`}
                      onClick={() => selectedFile && openComposer(selectedFile.path, rightLine, 'new')}
                    >
                      +
                    </button>
                  ) : (
                    <span className="ir-diff-gutter-spacer" />
                  )}
                  <span className="ir-diff-ln">{right?.newLine ?? ''}</span>
                  <span className="ir-diff-sign">{right?.kind === 'add' ? '+' : right ? ' ' : ''}</span>
                  <span className="ir-diff-text">{right?.text ?? ''}</span>
                </div>
              </div>
              {left?.kind === 'del' && renderLineExtras(leftLine, 'old')}
              {renderLineExtras(rightLine, 'new')}
            </Fragment>
          );
        })}
      </div>
    );
  };

  const renderDiffBody = (): JSX.Element => {
    if (loading) {
      return (
        <div className="ir-state-box" role="status" data-testid="diff-loading">
          <div className="ir-skeleton-line" />
          <div className="ir-skeleton-line is-mid" />
          <div className="ir-skeleton-line is-short" />
          <span className="ir-muted">正在加载 Git Diff…</span>
        </div>
      );
    }

    if (error) {
      return (
        <div className="ir-state-box is-error" role="alert" data-testid="diff-error">
          <div>{error}</div>
          {onRetry && (
            <button type="button" className="ir-btn ir-btn-sm" onClick={onRetry}>
              重试加载
            </button>
          )}
        </div>
      );
    }

    if (!selectedFile) {
      return (
        <div className="ir-state-box" data-testid="diff-empty">
          <span className="ir-muted">
            {files.length === 0 ? '暂无代码变更记录。' : '当前筛选条件下没有匹配的文件。'}
          </span>
        </div>
      );
    }

    if (selectedFile.binary) {
      return (
        <div className="ir-state-box">
          <span className="ir-muted">二进制文件（{selectedFile.path}），暂不支持文本行级 Diff 对比。</span>
        </div>
      );
    }

    if (!parsedFile || parsedFile.hunks.length === 0) {
      return (
        <div className="ir-state-box" data-testid="diff-file-missing">
          <div className="ir-muted">
            {diffTruncated
              ? '完整 Diff 因体积较大已截断，该文件片段尚未加载。'
              : '该文件仅包含模式/元信息变更或未返回文本 Hunk。'}
          </div>
          {onLoadFileDiff && (
            <button
              type="button"
              className="ir-btn ir-btn-sm"
              data-testid="diff-load-single-file"
              disabled={loadingFile === selectedFile.path}
              onClick={() => void handleLoadSingleFile(selectedFile.path)}
            >
              {loadingFile === selectedFile.path ? '加载中…' : '按需加载该文件完整 Diff'}
            </button>
          )}
          {fileLoadError && <div className="ir-inline-thread__error">{fileLoadError}</div>}
        </div>
      );
    }

    const isLarge = parsedFile.totalLines > LARGE_FILE_DIFF_LINE_THRESHOLD;
    const isLargeExpanded = expandedLargeFiles.has(activePath);
    if (collapseAll || (isLarge && !isLargeExpanded)) {
      return (
        <div className="ir-state-box" data-testid="diff-collapsed-notice">
          <div className="ir-muted">
            {collapseAll
              ? `已折叠文件 ${selectedFile.path} 的 Diff（共 ${parsedFile.totalLines} 行）。`
              : `该文件变更较大（共 ${parsedFile.totalLines} 行 Diff），为保持流畅已默认折叠。`}
          </div>
          <button
            type="button"
            className="ir-btn ir-btn-sm"
            data-testid="diff-expand-large-file"
            onClick={() => {
              if (collapseAll) setCollapseAll(false);
              setExpandedLargeFiles((prev) => new Set(prev).add(activePath));
            }}
          >
            展开完整文件 Diff
          </button>
        </div>
      );
    }

    return (
      <div className="ir-diff-code" data-testid="diff-code-container" data-mode={diffMode}>
        {parsedFile.hunks.map((hunk, hunkIdx) => {
          const blocks = buildHunkBlocks(hunkIdx, hunk.lines, true);
          return (
            <div key={`${activePath}-hunk-${hunkIdx}`}>
              <div className="ir-diff-line is-hunk">{hunk.header}</div>
              {blocks.map((block) => {
                if (block.kind === 'collapsed' && !expandedContextBlocks.has(block.id)) {
                  return (
                    <button
                      key={block.id}
                      type="button"
                      className="ir-diff-fold-btn"
                      data-testid={`diff-expand-context-${block.id}`}
                      onClick={() =>
                        setExpandedContextBlocks((prev) => new Set(prev).add(block.id))
                      }
                    >
                      ↕ 展开中间 {block.lines.length} 行未变更上下文
                    </button>
                  );
                }
                return diffMode === 'split'
                  ? <Fragment key={block.id}>{renderSplitLines(block.lines)}</Fragment>
                  : <Fragment key={block.id}>{renderUnifiedLines(block.lines)}</Fragment>;
              })}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div className={`ir-diff-viewer ${compact ? 'is-compact' : ''}`} data-testid="diff-viewer">
      {/* 顶部变更汇总栏 */}
      <div className="ir-diff-toolbar">
        <div className="ir-diff-toolbar__stats">
          <strong>{files.length} 个文件</strong>
          <span className="mono ir-diff-stat-add">+{totalAdditions}</span>
          <span className="mono ir-diff-stat-del">-{totalDeletions}</span>
          {branchLabel && <code className="ir-branch-pill mono">{branchLabel}</code>}
          {!compact && onSubmitComment && (
            <span className="ir-subtle">· 悬停或聚焦任意代码行点击 + 可发回智能体返修</span>
          )}
        </div>

        <div className="ir-diff-toolbar__controls">
          <input
            type="search"
            className="ir-input ir-input-sm"
            aria-label="过滤修改文件"
            data-testid="diff-file-filter"
            placeholder="过滤文件路径…"
            value={fileFilter}
            onChange={(event) => setFileFilter(event.target.value)}
          />
          <div className="ir-seg" role="group" aria-label="Diff 视图模式">
            <button
              type="button"
              className={diffMode === 'unified' ? 'is-active' : ''}
              data-testid="diff-mode-unified"
              aria-pressed={diffMode === 'unified'}
              onClick={() => setDiffMode('unified')}
            >
              Unified
            </button>
            <button
              type="button"
              className={diffMode === 'split' ? 'is-active' : ''}
              data-testid="diff-mode-split"
              aria-pressed={diffMode === 'split'}
              onClick={() => setDiffMode('split')}
            >
              Split
            </button>
          </div>
          <label className="ir-check-inline">
            <input
              type="checkbox"
              checked={onlyUnresolved}
              data-testid="diff-only-unresolved"
              onChange={(event) => setOnlyUnresolved(event.target.checked)}
            />
            <span>仅看未解决评论 ({unresolvedCount})</span>
          </label>
          <button
            type="button"
            className="ir-btn ir-btn-sm"
            data-testid="diff-toggle-collapse-all"
            onClick={() => setCollapseAll((prev) => !prev)}
          >
            {collapseAll ? '全部展开' : '全部折叠'}
          </button>
        </div>
      </div>

      {/* 双栏 Diff 工作区 */}
      <div className="ir-diff-layout">
        <aside className="ir-diff-files" aria-label="修改文件列表">
          <div className="ir-diff-files__title">修改文件（{filteredFiles.length}）</div>
          {filteredFiles.length === 0 ? (
            <div className="ir-subtle" style={{ padding: '8px 6px' }}>
              无匹配文件
            </div>
          ) : (
            <ul className="ir-diff-file-list">
              {filteredFiles.map((file) => {
                const key = canonicalDiffPath(file.path);
                const isSelected = key === activePath;
                const badgeCount = unresolvedByFile.get(key) ?? 0;
                return (
                  <li key={file.path}>
                    <button
                      type="button"
                      className={`ir-diff-file-btn ${isSelected ? 'is-active' : ''}`}
                      data-testid={`diff-file-item-${file.path}`}
                      title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                      onClick={() => {
                        setActiveFilePath(file.path);
                        setComposer(null);
                      }}
                    >
                      <span
                        className="ir-file-status"
                        data-tone={fileStatusTone(file.status)}
                      >
                        {file.status}
                      </span>
                      <span className="ir-diff-file-name">{fileBaseName(file.path)}</span>
                      {badgeCount > 0 && (
                        <span
                          className="ir-comment-badge"
                          data-testid={`diff-file-comment-badge-${file.path}`}
                          title={`${badgeCount} 条未解决评论`}
                        >
                          💬 {badgeCount}
                        </span>
                      )}
                      <span className="mono ir-diff-file-delta">
                        <span className="ir-diff-stat-add">+{file.additions}</span>
                        {file.deletions > 0 && (
                          <span className="ir-diff-stat-del"> -{file.deletions}</span>
                        )}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </aside>

        <section className="ir-diff-pane" aria-label="代码对比内容">
          {selectedFile && (
            <header className="ir-diff-pane__head">
              <div className="ir-diff-pane__path mono">
                {selectedFile.oldPath ? `${selectedFile.oldPath} → ${selectedFile.path}` : selectedFile.path}
              </div>
              <div className="ir-diff-pane__meta mono">
                <span className="ir-diff-stat-add">+{selectedFile.additions}</span>
                <span className="ir-diff-stat-del">-{selectedFile.deletions}</span>
                {diffTruncated && onLoadFileDiff && (
                  <button
                    type="button"
                    className="ir-btn ir-btn-sm"
                    disabled={loadingFile === selectedFile.path}
                    onClick={() => void handleLoadSingleFile(selectedFile.path)}
                  >
                    {loadingFile === selectedFile.path ? '加载中…' : '加载完整单文件'}
                  </button>
                )}
              </div>
            </header>
          )}
          {renderDiffBody()}
        </section>
      </div>
    </div>
  );
}
