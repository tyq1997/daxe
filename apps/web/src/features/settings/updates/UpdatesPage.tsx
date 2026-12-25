import { useState } from 'react';
import {
  createSourceUpdateBridge,
  desktopUpdateBridge,
  useDesktopUpdateState,
  waitForServerHealthAndReload,
  type DesktopUpdateBridge,
  type DesktopUpdateState,
} from './sidebar-update-notice.tsx';

export type {
  DesktopUpdateBridge,
  DesktopUpdateProgress,
  DesktopUpdateState,
} from './sidebar-update-notice.tsx';
export { SidebarUpdateNotice } from './sidebar-update-notice.tsx';

type BadgeTone = 'wait' | 'active' | 'done' | 'blocked';

const STATUS_HINT: Record<DesktopUpdateState['status'], string> = {
  idle: '尚未检查更新。点击「检查更新」获取最新版本。',
  checking: '正在连接更新源校验最新版本…',
  available: '发现可用更新，下载完成后即可安装。',
  'not-available': '当前版本已是最新，无需下载。',
  downloading: '正在下载更新包，请保持网络连接。',
  downloaded: '安装包已就绪，点击后将关闭应用并自动完成升级。',
  installing: '正在安装并重启 Daxe…',
  unsupported: '请在 Daxe 桌面端检查更新。',
  error: '更新失败，请重试或前往官网下载完整安装包。',
};

/** 设计稿 01-updates-and-smart-issues.md §1.2：徽章颜色与文案严格对应状态。 */
const STATUS_BADGE: Record<DesktopUpdateState['status'], { text: string; tone: BadgeTone }> = {
  idle: { text: '未检查', tone: 'wait' },
  checking: { text: '正在检查更新…', tone: 'active' },
  available: { text: '发现新版本', tone: 'active' },
  'not-available': { text: '已是最新版本', tone: 'wait' },
  downloading: { text: '正在下载更新…', tone: 'active' },
  downloaded: { text: '已就绪 · 待安装', tone: 'done' },
  installing: { text: '正在安装并重启…', tone: 'active' },
  unsupported: { text: '开发预览模式', tone: 'wait' },
  error: { text: '更新异常', tone: 'blocked' },
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function withVersionPrefix(version: string): string {
  return version.trim().startsWith('v') ? version.trim() : `v${version.trim()}`;
}

function formatCheckedAt(value: string | null | undefined): string {
  if (!value) return '尚未检查';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (part: number): string => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function releaseNotesSummary(notes: string | null): string {
  if (!notes) return '';
  const firstLine = notes.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
  return firstLine.length > 160 ? `${firstLine.slice(0, 157)}…` : firstLine;
}

export function UpdatesPage({ bridge, sourceFetch }: { bridge?: DesktopUpdateBridge; sourceFetch?: typeof fetch }): JSX.Element {
  const desktop = bridge ?? desktopUpdateBridge();
  const supported = Boolean(desktop?.getUpdateState && desktop?.checkForUpdates);
  const [state, setState] = useDesktopUpdateState(desktop);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastAction, setLastAction] = useState<'check' | 'download' | 'install' | null>(null);
  const [sourceRestarting, setSourceRestarting] = useState(false);

  const source = !supported ? state?.sourceUpdate : undefined;

  const runSourceCheck = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const next = await createSourceUpdateBridge(sourceFetch).check();
      if (next) setState(next);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '检查源码更新失败');
    } finally {
      setBusy(false);
    }
  };

  const runSourceApply = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await createSourceUpdateBridge(sourceFetch).apply();
      setSourceRestarting(true);
      void waitForServerHealthAndReload(sourceFetch);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '自动更新失败，请运行 pnpm daxe:update');
      setBusy(false);
    }
  };

  const runAction = async (
    kind: 'check' | 'download' | 'install',
    fn: (() => Promise<unknown>) | undefined,
  ): Promise<void> => {
    if (!fn || busy) return;
    setBusy(true);
    setActionError(null);
    setLastAction(kind);
    try {
      const next = await fn();
      if (next && typeof next === 'object' && 'status' in next) {
        setState(next as DesktopUpdateState);
      }
    } catch {
      setActionError(
        kind === 'download'
          ? '更新包下载失败，请检查网络后重试，或前往官网重新下载完整安装包。'
          : '更新操作未完成，请重试或前往官网下载完整安装包。',
      );
    } finally {
      setBusy(false);
    }
  };

  const status = state?.status ?? 'idle';
  const progress = state?.progress;
  const errorText = (status === 'error' ? state?.error : null) || actionError;
  const installable = status === 'downloaded' || status === 'installing';
  const showSummary = installable || status === 'available' || status === 'downloading';
  const badge = status === 'available' && state?.availableVersion
    ? { text: `发现新版本 ${withVersionPrefix(state.availableVersion)}`, tone: 'active' as BadgeTone }
    : STATUS_BADGE[status];
  const availableVersion = state?.availableVersion ? withVersionPrefix(state.availableVersion) : '';
  const progressPercent = progress && progress.total > 0 && Number.isFinite(progress.percent)
    ? Math.max(0, Math.min(100, progress.percent))
    : null;
  const downloadLabel = progressPercent !== null
    ? `下载中 ${Math.round(progressPercent)}%…`
    : '下载中…';
  const packageKind = state?.incremental === false ? '完整包' : '增量包';
  const summaryNotes = releaseNotesSummary(state?.releaseNotes ?? null);

  // §1.2 状态矩阵：三个主操作的唯一可见性来源。
  const errorRetryDownload = status === 'error' && lastAction === 'download' && Boolean(desktop?.downloadUpdate);
  const showRetryDownload = errorRetryDownload;
  const showCheck = (status === 'idle' || status === 'not-available' || status === 'error' || status === 'unsupported')
    && !showRetryDownload;
  const showChecking = status === 'checking';
  const showDownload = status === 'available' || status === 'downloading';
  const showInstall = installable;
  const showRestartingModal = status === 'installing' || (busy && lastAction === 'install') || sourceRestarting;

  if (source && state) {
    const srcBadge = source.behindCount > 0 && source.canApply
      ? { text: `发现新提交（落后 ${source.behindCount} 个）`, tone: 'active' as BadgeTone }
      : source.startupAutoUpdateFailed && status === 'error'
        ? { text: '启动自动更新未完成', tone: 'blocked' as BadgeTone }
        : source.behindCount === 0
          ? { text: '已是最新源码', tone: 'done' as BadgeTone }
          : { text: '需手动处理', tone: 'blocked' as BadgeTone };
    return (
      <section className="settings-page updates-page" data-testid="updates-page">
        <h1>应用更新（源码模式）</h1>
        <p className="updates-page__lead">
          启动 <code>pnpm dev</code> 时会自动检查更新；若启动更新失败或跳过，可在此一键更新并重启，或在终端执行 <code>{source.command}</code>。
        </p>

        <div className="updates-card" data-testid="source-update-card">
          <div className="updates-card__rows">
            <div className="updates-row">
              <strong>
                当前版本：<span className="updates-row__value">{withVersionPrefix(state.currentVersion)} ({source.currentCommit || '—'})</span>
              </strong>
              <span className="updates-badge" data-tone={srcBadge.tone} data-testid="update-status-badge">
                {srcBadge.text}
              </span>
            </div>
            <div className="updates-row">
              <span className="updates-row__label">跟踪分支</span>
              <span className="updates-row__value" data-testid="source-update-branch">
                {source.branch || '—'}{state.feedUrl && state.feedUrl !== 'git' ? ` → ${state.feedUrl}` : ''}
              </span>
            </div>
            <div className="updates-row">
              <span className="updates-row__label">上次检查</span>
              <span className="updates-row__value" data-testid="update-checked-at">
                {formatCheckedAt(state.checkedAt)}
              </span>
            </div>
          </div>

          {source.commits.length > 0 && (
            <div className="updates-summary" data-testid="source-update-commits">
              <div className="updates-summary__title">
                远端新提交（{source.currentCommit} → {source.remoteCommit ?? 'latest'}）
              </div>
              <ul style={{ margin: '6px 0 0', paddingLeft: '18px', fontSize: '12.5px' }}>
                {source.commits.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          )}

          {(state.error || actionError) && (
            <p className="updates-error" role="alert" data-testid="update-error">
              {source.startupAutoUpdateFailed && state.error ? `启动自动更新跳过：${state.error}` : (actionError || state.error)}
            </p>
          )}

          <div className="updates-divider" />

          <div className="updates-actions">
            {source.canApply && source.supervisorAvailable && (
              <button
                type="button"
                className="lw-primary"
                disabled={busy}
                data-testid="source-update-apply-btn"
                onClick={() => void runSourceApply()}
              >
                {busy ? '正在准备更新…' : '立即更新并重启'}
              </button>
            )}
            <button
              type="button"
              className={source.canApply && source.supervisorAvailable ? 'lw-secondary updates-text-btn' : 'lw-primary'}
              disabled={busy}
              data-testid="source-update-check-btn"
              onClick={() => void runSourceCheck()}
            >
              {busy ? '检查中…' : '检查更新'}
            </button>
            <a className="updates-back" href="#/settings/providers">返回设置</a>
          </div>

          <span className="updates-hint" data-testid="update-status-label">
            {source.canApply && !source.supervisorAvailable
              ? `当前进程未由 pnpm dev 守护启动，请在终端执行：${source.command}`
              : `命令行兜底：${source.command}（仅快进更新，不会覆盖本地未提交改动）`}
          </span>
        </div>

        {showRestartingModal && (
          <div
            className="updates-restarting-backdrop"
            role="dialog"
            aria-modal="true"
            aria-labelledby="updates-restarting-title"
            data-testid="update-restarting-modal"
          >
            <div className="updates-restarting-modal">
              <span className="updates-restarting-spinner" aria-hidden="true" />
              <h2 id="updates-restarting-title">正在更新源码并重启 Daxe…</h2>
              <p>正在执行 git pull --ff-only、按需同步依赖并重建，就绪后页面会自动刷新。</p>
            </div>
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="settings-page updates-page" data-testid="updates-page">
      <h1>应用更新</h1>
      <p className="updates-page__lead">优先下载变更的数据，无法增量更新时会下载完整安装包。</p>

      <div className="updates-card">
        <div className="updates-card__rows">
          <div className="updates-row">
            <strong>
              当前版本：<span className="updates-row__value">{state?.currentVersion ? withVersionPrefix(state.currentVersion) : '—'}</span>
            </strong>
            <span
              className="updates-badge"
              data-tone={badge.tone}
              data-testid="update-status-badge"
            >
              {badge.text}
            </span>
          </div>
          <div className="updates-row">
            <span className="updates-row__label">更新源</span>
            <span className="updates-row__value updates-row__value--url" data-testid="update-feed-url">
              {state?.feedUrl || '—'}
            </span>
          </div>
          <div className="updates-row">
            <span className="updates-row__label">上次检查</span>
            <span className="updates-row__value" data-testid="update-checked-at">
              {formatCheckedAt(state?.checkedAt)}
            </span>
          </div>
        </div>

        {showSummary && (
          <div className="updates-summary" data-testid="update-summary">
            <div className="updates-summary__title">
              {installable
                ? `新版本 ${availableVersion || '未知版本'} 已下载完成`
                : <>发现新版本：<span data-testid="update-available-version">{availableVersion || '未知版本'}</span></>}
            </div>
            {!installable && (
              <div className="updates-summary__meta">
                {packageKind}
                {progress && progress.total > 0 ? ` · 约 ${formatBytes(progress.total)}` : ''}
                {summaryNotes ? ` · ${summaryNotes}` : ''}
              </div>
            )}
            {status === 'downloaded' && (
              <div className="updates-summary__hint">安装包已就绪，点击后将关闭应用并自动完成升级。</div>
            )}
            {status === 'installing' && (
              <div className="updates-summary__hint">正在安装并重启 Daxe，请勿关闭应用。</div>
            )}
            {status === 'downloading' && (
              <div className="updates-progress" data-testid="update-progress">
                <progress
                  aria-label="下载进度"
                  max={100}
                  value={progressPercent !== null ? progressPercent : undefined}
                />
                <span className="updates-progress__meta">
                  {progressPercent !== null && progress
                    ? `${progressPercent.toFixed(1)}% · ${formatBytes(progress.transferred)} / ${formatBytes(progress.total)}`
                      + (progress.bytesPerSecond > 0 ? ` · ${formatBytes(progress.bytesPerSecond)}/s` : '')
                    : '正在准备下载…'}
                </span>
              </div>
            )}
          </div>
        )}

        {errorText && (
          <p className="updates-error" role="alert" data-testid="update-error">{errorText}</p>
        )}

        <div className="updates-divider" />

        <div className="updates-actions">
          {showChecking && (
            <button type="button" className="lw-primary" disabled data-testid="update-check-btn">
              检查中…
            </button>
          )}
          {showCheck && (
            <button
              type="button"
              className="lw-primary"
              disabled={!supported || busy}
              data-testid="update-check-btn"
              onClick={() => void runAction('check', desktop?.checkForUpdates)}
            >
              {status === 'error' ? '重新检查' : '检查更新'}
            </button>
          )}
          {showRetryDownload && (
            <button
              type="button"
              className="lw-primary"
              disabled={busy}
              data-testid="update-retry-download-btn"
              onClick={() => void runAction('download', desktop?.downloadUpdate)}
            >
              重试下载
            </button>
          )}
          {showDownload && (
            <button
              type="button"
              className="lw-primary"
              disabled={status !== 'available' || !desktop?.downloadUpdate || busy}
              data-testid="update-download-btn"
              onClick={() => void runAction('download', desktop?.downloadUpdate)}
            >
              {status === 'downloading' ? downloadLabel : '下载更新'}
            </button>
          )}
          {showInstall && (
            <button
              type="button"
              className="lw-primary updates-install"
              disabled={status !== 'downloaded' || !desktop?.installUpdate || busy}
              data-testid="update-install-btn"
              onClick={() => void runAction('install', desktop?.installUpdate)}
            >
              {status === 'installing' ? '正在安装并重启…' : '安装并重启'}
            </button>
          )}
          {status === 'available' && (
            <button
              type="button"
              className="lw-secondary updates-text-btn"
              disabled={!desktop?.checkForUpdates || busy}
              data-testid="update-recheck-btn"
              onClick={() => void runAction('check', desktop?.checkForUpdates)}
            >
              重新检查
            </button>
          )}
          <a className="updates-back" href="#/settings/providers">返回设置</a>
        </div>

        <span className="updates-hint" data-testid="update-status-label">
          {supported ? (errorText ? STATUS_HINT.error : STATUS_HINT[status]) : STATUS_HINT.unsupported}
        </span>
      </div>

      {showRestartingModal && (
        <div
          className="updates-restarting-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="updates-restarting-title"
          data-testid="update-restarting-modal"
        >
          <div className="updates-restarting-modal">
            <span className="updates-restarting-spinner" aria-hidden="true" />
            <h2 id="updates-restarting-title">
              正在安装更新{availableVersion ? ` ${availableVersion}` : ''}并重启 Daxe…
            </h2>
            <p>
              窗口关闭后安装包会在后台静默更新并在 10～25 秒内自动重新打开，请耐心等待，无需手动重启或重复启动。
            </p>
          </div>
        </div>
      )}
    </section>
  );
}
