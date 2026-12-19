import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { createApiClient } from '../../lib/api.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';

export interface IdleWorktreeItem {
  path: string;
  branch: string;
  dirty: number;
  chatManaged: boolean;
}

export interface WorktreeInspection {
  path: string;
  exists: boolean;
  isGitRepo: boolean;
  isWorktree: boolean;
  repoName: string;
  repoRoot: string | null;
  branch: string;
  dirtyCount: number;
  modified: number;
  added: number;
  deleted: number;
  idleWorktrees: IdleWorktreeItem[];
}

export interface WorktreeDiffResult {
  path: string;
  branch: string;
  isGitRepo: boolean;
  files: Array<{ path: string; status: 'M' | 'A' | 'D' | 'R' | '?' }>;
  diff: string;
  truncated: boolean;
}

function copyText(text: string): void {
  const fallback = () => {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    } catch {
      // 剪贴板不可用时静默忽略
    }
  };
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(fallback);
  } else {
    fallback();
  }
}

function baseNameOf(dirPath: string): string {
  const clean = dirPath.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts.at(-1) || dirPath || '工作目录';
}

function queryParams(sessionId: string | null, cwd: string | null | undefined): string {
  const query = new URLSearchParams();
  if (sessionId) query.set('sessionId', sessionId);
  if (cwd) query.set('cwd', cwd);
  return query.size ? `?${query.toString()}` : '';
}

function isValidInspection(value: unknown): value is WorktreeInspection {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as WorktreeInspection).path === 'string' &&
      typeof (value as WorktreeInspection).isGitRepo === 'boolean',
  );
}

export interface WorktreeControlsProps {
  agentId: string;
  sessionId: string | null;
  cwd?: string | null;
  canCreateSession: boolean;
  open: boolean;
  refreshKey?: number;
  onToggle: () => void;
  onClose: () => void;
  onCreatedIsolatedWorktree: (created: { path: string; branch: string }) => void;
}

export function WorktreeControls({
  agentId,
  sessionId,
  cwd,
  canCreateSession,
  open,
  refreshKey = 0,
  onToggle,
  onClose,
  onCreatedIsolatedWorktree,
}: WorktreeControlsProps): ReactElement | null {
  const api = useMemo(() => createApiClient({ onError: () => {} }), []);
  const base = `/api/chat/native/${encodeURIComponent(agentId)}/worktree`;
  const [info, setInfo] = useState<WorktreeInspection | null>(null);
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [confirmCleanup, setConfirmCleanup] = useState(false);
  const [branchInput, setBranchInput] = useState('');
  const [diffModal, setDiffModal] = useState<{ open: boolean; loading: boolean; error: string; data: WorktreeDiffResult | null }>({
    open: false,
    loading: false,
    error: '',
    data: null,
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const loadInfo = useCallback(
    async (signal?: AbortSignal) => {
      if (!agentId) return;
      setLoading(true);
      try {
        const res = await api.get<unknown>(`${base}${queryParams(sessionId, cwd)}`, {
          signal,
          headers: agentTeamHeaders(),
          retries: 0,
        });
        if (!signal?.aborted && isValidInspection(res)) {
          setInfo(res);
          setError('');
        }
      } catch (cause) {
        if (!signal?.aborted) {
          setError(cause instanceof Error ? cause.message : '读取目录状态失败');
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [agentId, api, base, cwd, sessionId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadInfo(controller.signal);
    return () => controller.abort();
  }, [loadInfo, refreshKey]);

  useEffect(() => {
    if (open) {
      setNotice('');
      setError('');
      setConfirmCleanup(false);
      void loadInfo();
    }
  }, [open, loadInfo]);

  useEffect(() => {
    if (!open && !diffModal.open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!open || diffModal.open) return;
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (diffModal.open) {
        setDiffModal((prev) => ({ ...prev, open: false }));
        return;
      }
      if (open) {
        onClose();
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, diffModal.open, onClose]);

  const displayPath = info?.path || cwd || '';
  const displayRepo = info?.repoName || (displayPath ? baseNameOf(displayPath) : '工作目录');
  const displayBranch = info?.isGitRepo ? info.branch || 'HEAD' : '';
  const dirtyCount = info?.dirtyCount ?? 0;
  const idleWorktrees = info?.idleWorktrees ?? [];

  if (!displayPath && !info && !cwd) {
    return null;
  }

  const handleOpenExplorer = async () => {
    setActionBusy(true);
    setError('');
    setNotice('');
    try {
      await api.post(
        `${base}/open`,
        { ...(sessionId ? { sessionId } : {}), ...(displayPath ? { cwd: displayPath } : {}) },
        { headers: agentTeamHeaders(), retries: 0 },
      );
      setNotice('已在系统文件管理器中打开目录');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '打开目录失败');
    } finally {
      setActionBusy(false);
    }
  };

  const handleLoadDiff = async () => {
    setDiffModal({ open: true, loading: true, error: '', data: null });
    try {
      const data = await api.get<WorktreeDiffResult>(`${base}/diff${queryParams(sessionId, displayPath)}`, {
        headers: agentTeamHeaders(),
        retries: 0,
      });
      setDiffModal({ open: true, loading: false, error: '', data });
    } catch (cause) {
      setDiffModal({
        open: true,
        loading: false,
        error: cause instanceof Error ? cause.message : '读取 Diff 失败',
        data: null,
      });
    }
  };

  const handleCreateWorktree = async () => {
    setActionBusy(true);
    setError('');
    setNotice('');
    try {
      const created = await api.post<{ path: string; branch: string; repoName: string; repoRoot: string }>(
        base,
        {
          ...(sessionId ? { sessionId } : {}),
          ...(displayPath ? { cwd: displayPath } : {}),
          ...(branchInput.trim() ? { branch: branchInput.trim() } : {}),
        },
        { headers: agentTeamHeaders(), retries: 0 },
      );
      setBranchInput('');
      setNotice(`已创建隔离 Worktree：${created.branch}`);
      onClose();
      onCreatedIsolatedWorktree({ path: created.path, branch: created.branch });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建隔离 Worktree 失败');
    } finally {
      setActionBusy(false);
    }
  };

  const handleCleanupIdle = async () => {
    if (!idleWorktrees.length) return;
    setActionBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await api.post<{ removed: string[]; skipped: Array<{ path: string; reason: string }> }>(
        `${base}/cleanup`,
        {
          paths: idleWorktrees.map((item) => item.path),
          ...(sessionId ? { sessionId } : {}),
          ...(displayPath ? { cwd: displayPath } : {}),
        },
        { headers: agentTeamHeaders(), retries: 0 },
      );
      setConfirmCleanup(false);
      const summary = [`已安全清理 ${res.removed.length} 个空闲 Worktree`];
      if (res.skipped.length) summary.push(`跳过 ${res.skipped.length} 个`);
      setNotice(summary.join('，'));
      await loadInfo();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '清理空闲 Worktree 失败');
    } finally {
      setActionBusy(false);
    }
  };

  return (
    <div className="wt-anchor" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="wt-pill"
        aria-expanded={open}
        aria-haspopup="dialog"
        title={displayPath ? `工作目录：${displayPath}` : '查看工作目录与 Git Worktree'}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
      >
        <span className="mono wt-pill__name">
          ⎇ {displayRepo}
          {displayBranch ? ` / ${displayBranch}` : ''}
        </span>
        {info?.isGitRepo &&
          (dirtyCount > 0 ? (
            <span className="wt-dirty" title={`未提交变更 ${dirtyCount} 项`}>
              ● {dirtyCount}
            </span>
          ) : (
            <span className="wt-clean" title="工作区干净">
              ✓ 干净
            </span>
          ))}
        <span aria-hidden="true">▾</span>
      </button>

      {open && (
        <div
          className="wt-popover"
          role="dialog"
          aria-label="Git Worktree 目录管理"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="wt-popover__head">
            <strong>{info?.isWorktree ? 'Git Worktree 隔离目录' : '工作目录与 Worktree'}</strong>
            <button type="button" className="wt-popover__close" aria-label="关闭目录浮层" onClick={onClose}>
              ×
            </button>
          </div>

          <div className="wt-popover__path mono" title={displayPath}>
            {displayPath || '未配置本地工作目录'}
          </div>

          <div className="wt-popover__actions">
            <button
              type="button"
              className="wt-btn"
              disabled={!displayPath}
              onClick={() => {
                if (!displayPath) return;
                copyText(displayPath);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? '已复制路径' : '复制路径'}
            </button>
            <button
              type="button"
              className="wt-btn"
              disabled={!displayPath || actionBusy}
              onClick={() => void handleOpenExplorer()}
            >
              打开目录
            </button>
            <button
              type="button"
              className="wt-btn"
              disabled={!info?.isGitRepo || actionBusy}
              onClick={() => void handleLoadDiff()}
            >
              查看当前目录 Diff
            </button>
          </div>

          {info?.isGitRepo && (
            <div className="wt-popover__stats mono">
              <span>变更速览：M {info.modified} · A {info.added} · D {info.deleted}</span>
              {loading && <span>刷新中…</span>}
            </div>
          )}

          {info?.isGitRepo && canCreateSession && (
            <div className="wt-popover__section">
              <div className="wt-popover__label">为新会话创建独立 Worktree</div>
              <div className="wt-popover__create">
                <input
                  type="text"
                  className="wt-input mono"
                  placeholder="可选分支名（留空自动生成）"
                  value={branchInput}
                  maxLength={80}
                  disabled={actionBusy}
                  onChange={(event) => setBranchInput(event.target.value)}
                />
                <button
                  type="button"
                  className="wt-btn wt-btn--primary"
                  disabled={actionBusy}
                  onClick={() => void handleCreateWorktree()}
                >
                  新建隔离目录
                </button>
              </div>
            </div>
          )}

          {info?.isGitRepo && (
            <div className="wt-popover__section">
              <div className="wt-popover__cleanup-row">
                <span className="wt-popover__label">
                  空闲隔离目录：{idleWorktrees.length} 个可安全清理
                </span>
                {idleWorktrees.length > 0 && !confirmCleanup && (
                  <button
                    type="button"
                    className="wt-btn wt-btn--danger"
                    disabled={actionBusy}
                    onClick={() => setConfirmCleanup(true)}
                  >
                    清理空闲 Worktree
                  </button>
                )}
              </div>
              {idleWorktrees.length > 0 && (
                <ul className="wt-popover__idle-list">
                  {idleWorktrees.slice(0, 4).map((item) => (
                    <li key={item.path} title={item.path}>
                      <span className="mono">{item.branch}</span>
                      <span className="wt-popover__idle-path mono">{baseNameOf(item.path)}</span>
                    </li>
                  ))}
                  {idleWorktrees.length > 4 && (
                    <li className="wt-popover__more">另有 {idleWorktrees.length - 4} 个空闲目录…</li>
                  )}
                </ul>
              )}
              {confirmCleanup && (
                <div className="wt-popover__confirm" role="alert">
                  <span>确认安全移除 {idleWorktrees.length} 个 0 变更且无运行中任务的 Worktree？</span>
                  <div className="wt-popover__confirm-actions">
                    <button
                      type="button"
                      className="wt-btn wt-btn--danger"
                      disabled={actionBusy}
                      onClick={() => void handleCleanupIdle()}
                    >
                      确认清理
                    </button>
                    <button
                      type="button"
                      className="wt-btn"
                      disabled={actionBusy}
                      onClick={() => setConfirmCleanup(false)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {notice && <p className="wt-popover__notice" role="status">{notice}</p>}
          {error && <p className="wt-popover__error" role="alert">{error}</p>}
        </div>
      )}

      {diffModal.open && (
        <div
          className="wt-diff-backdrop"
          role="presentation"
          onClick={() => setDiffModal((prev) => ({ ...prev, open: false }))}
        >
          <div
            className="wt-diff-modal"
            role="dialog"
            aria-modal="true"
            aria-label="当前工作目录 Git Diff"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="wt-diff-modal__head">
              <div>
                <strong>当前目录 Diff</strong>
                <span className="mono wt-diff-modal__meta">
                  {displayRepo}
                  {displayBranch ? ` / ${displayBranch}` : ''} · {displayPath}
                </span>
              </div>
              <button
                type="button"
                className="wt-btn"
                onClick={() => setDiffModal((prev) => ({ ...prev, open: false }))}
              >
                关闭
              </button>
            </div>
            <div className="wt-diff-modal__body">
              {diffModal.loading && <p className="wt-diff-modal__status" role="status">正在读取目录变更…</p>}
              {diffModal.error && (
                <div className="wt-diff-modal__error" role="alert">
                  <p>{diffModal.error}</p>
                  <button type="button" className="wt-btn" onClick={() => void handleLoadDiff()}>
                    重试
                  </button>
                </div>
              )}
              {!diffModal.loading && !diffModal.error && diffModal.data && (
                <>
                  {diffModal.data.files.length === 0 ? (
                    <p className="wt-diff-modal__status">当前工作目录干净，暂无未提交改动。</p>
                  ) : (
                    <>
                      <ul className="wt-diff-files">
                        {diffModal.data.files.map((file) => (
                          <li key={`${file.status}:${file.path}`} className="mono">
                            <span className={`wt-diff-badge is-${file.status === '?' ? 'A' : file.status}`}>
                              {file.status}
                            </span>
                            <span>{file.path}</span>
                          </li>
                        ))}
                      </ul>
                      {diffModal.data.diff ? (
                        <pre className="wt-diff-code mono">
                          {diffModal.data.diff.split('\n').map((line, index) => {
                            const cls = line.startsWith('+') && !line.startsWith('+++')
                              ? 'is-add'
                              : line.startsWith('-') && !line.startsWith('---')
                                ? 'is-del'
                                : line.startsWith('@@')
                                  ? 'is-hunk'
                                  : '';
                            return (
                              <span key={index} className={`wt-diff-line ${cls}`}>
                                {line}
                              </span>
                            );
                          })}
                        </pre>
                      ) : (
                        <p className="wt-diff-modal__status">仅存在未跟踪文件，无已跟踪文件内容变更。</p>
                      )}
                      {diffModal.data.truncated && (
                        <p className="wt-diff-modal__status">Diff 内容过大，已截断至前 512 KB。</p>
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
