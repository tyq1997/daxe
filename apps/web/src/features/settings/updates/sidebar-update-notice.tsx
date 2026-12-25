import { useEffect, useState } from 'react';

export interface DesktopUpdateProgress {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

export interface SourceUpdateMeta {
  branch: string;
  currentCommit: string;
  remoteCommit: string | null;
  behindCount: number;
  aheadCount: number;
  dirty: boolean;
  canApply: boolean;
  supervisorAvailable: boolean;
  startupAutoUpdateFailed: boolean;
  command: string;
  commits: string[];
}

export interface DesktopUpdateState {
  status: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'installing' | 'unsupported' | 'error';
  currentVersion: string;
  availableVersion: string | null;
  releaseNotes: string | null;
  feedUrl: string;
  incremental: boolean;
  progress: DesktopUpdateProgress | null;
  error: string | null;
  checkedAt: string | null;
  /** 仅本地源码开发模式（非 Electron）返回。 */
  sourceUpdate?: SourceUpdateMeta;
}

export interface DesktopUpdateBridge {
  getUpdateState?: () => Promise<DesktopUpdateState>;
  checkForUpdates?: () => Promise<DesktopUpdateState>;
  downloadUpdate?: () => Promise<DesktopUpdateState>;
  installUpdate?: () => Promise<void>;
  onUpdateStatus?: (listener: (state: DesktopUpdateState) => void) => () => void;
}

export interface SourceUpdateApiResponse {
  enabled: boolean;
  supervisorAvailable?: boolean;
  command?: string;
  supported?: boolean;
  status?: 'up-to-date' | 'available' | 'dirty' | 'diverged' | 'error' | 'skipped' | 'unsupported';
  reason?: string | null;
  error?: string | null;
  canApply?: boolean;
  currentVersion?: string;
  branch?: string;
  upstream?: string | null;
  currentCommit?: string;
  remoteCommit?: string | null;
  behindCount?: number;
  aheadCount?: number;
  dirty?: boolean;
  commits?: string[];
  startupAutoUpdateFailed?: boolean;
  checkedAt?: string;
}

export function desktopUpdateBridge(): DesktopUpdateBridge | undefined {
  return typeof window !== 'undefined'
    ? (window as unknown as { daexDesktop?: DesktopUpdateBridge }).daexDesktop
    : undefined;
}

function mapSourceResponseToState(payload: SourceUpdateApiResponse): DesktopUpdateState | null {
  if (!payload?.enabled) return null;
  const rawStatus = payload.status ?? 'up-to-date';
  const status: DesktopUpdateState['status'] =
    rawStatus === 'available'
      ? 'available'
      : rawStatus === 'up-to-date'
        ? 'not-available'
        : rawStatus === 'unsupported'
          ? 'unsupported'
          : 'error';
  return {
    status,
    currentVersion: payload.currentVersion || '0.0.0',
    availableVersion:
      rawStatus === 'available' && payload.remoteCommit ? payload.remoteCommit : null,
    releaseNotes: payload.commits?.length ? payload.commits.join('\n') : null,
    feedUrl: payload.upstream || (payload.branch ? `git:${payload.branch}` : 'git'),
    incremental: true,
    progress: null,
    error: payload.error ?? null,
    checkedAt: payload.checkedAt ?? null,
    sourceUpdate: {
      branch: payload.branch || '',
      currentCommit: payload.currentCommit || '',
      remoteCommit: payload.remoteCommit ?? null,
      behindCount: payload.behindCount ?? 0,
      aheadCount: payload.aheadCount ?? 0,
      dirty: Boolean(payload.dirty),
      canApply: Boolean(payload.canApply),
      supervisorAvailable: Boolean(payload.supervisorAvailable),
      startupAutoUpdateFailed: Boolean(payload.startupAutoUpdateFailed),
      command: payload.command || 'pnpm daxe:update',
      commits: Array.isArray(payload.commits) ? payload.commits : [],
    },
  };
}

export async function waitForServerHealthAndReload(
  fetchImpl: typeof fetch = fetch,
  onReload: () => void = () => window.location.reload(),
  timeoutMs = 120_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl('/health', { cache: 'no-store' });
      if (res.ok) {
        onReload();
        return true;
      }
    } catch {
      // 重建/重启期间服务暂时不可达，继续轮询
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return false;
}

export function createSourceUpdateBridge(fetchImpl: typeof fetch = fetch) {
  return {
    async getState(): Promise<DesktopUpdateState | null> {
      const res = await fetchImpl('/api/dev/source-update', { cache: 'no-store' });
      if (!res.ok) return null;
      const body = (await res.json()) as SourceUpdateApiResponse;
      return mapSourceResponseToState(body);
    },
    async check(): Promise<DesktopUpdateState | null> {
      const res = await fetchImpl('/api/dev/source-update/check', {
        method: 'POST',
        headers: { accept: 'application/json' },
      });
      if (!res.ok) {
        throw new Error('检查源码更新失败');
      }
      const body = (await res.json()) as SourceUpdateApiResponse;
      return mapSourceResponseToState(body);
    },
    async apply(): Promise<{ ok: boolean; message: string }> {
      const res = await fetchImpl('/api/dev/source-update/apply', {
        method: 'POST',
        headers: { accept: 'application/json' },
      });
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        error?: { message?: string };
      };
      if (!res.ok) {
        throw new Error(body.error?.message || '无法执行自动更新，请在终端运行 pnpm daxe:update');
      }
      return {
        ok: Boolean(body.ok),
        message: body.message || '正在更新并重启服务…',
      };
    },
  };
}

export function useDesktopUpdateState(desktop: DesktopUpdateBridge | undefined) {
  const [state, setState] = useState<DesktopUpdateState | null>(null);

  useEffect(() => {
    let active = true;
    if (desktop?.getUpdateState) {
      let receivedUpdate = false;
      const unsubscribe = desktop.onUpdateStatus?.((next) => {
        receivedUpdate = true;
        if (active) setState(next);
      });
      void desktop.getUpdateState().then((initial) => {
        if (active && !receivedUpdate) setState(initial);
      }).catch(() => {});
      return () => {
        active = false;
        unsubscribe?.();
      };
    }

    if (typeof fetch !== 'function') return;
    void createSourceUpdateBridge()
      .getState()
      .then((initial) => {
        if (active && initial) setState(initial);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [desktop]);
  return [state, setState] as const;
}

/** 侧栏更新提示挂在主壳上，独立成小模块，避免主入口静态带入完整更新设置页。 */
export function SidebarUpdateNotice(): JSX.Element | null {
  const [state] = useDesktopUpdateState(desktopUpdateBridge());
  if (!state) return null;
  if (state.sourceUpdate) {
    const src = state.sourceUpdate;
    if (src.behindCount <= 0 && !src.startupAutoUpdateFailed) return null;
    const label = src.startupAutoUpdateFailed && state.status === 'error'
      ? '自动更新未完成'
      : '发现新版本';
    return <a className="sidebar-update-notice" href="#/settings/updates">
      <span aria-hidden="true">↑</span>
      <strong>{label}</strong>
      {src.remoteCommit && <span className="sidebar-update-version">{src.remoteCommit}</span>}
    </a>;
  }
  if (!state.availableVersion) return null;
  const label = state.status === 'installing' ? '正在安装更新'
    : state.status === 'downloaded' ? '更新已下载'
    : state.status === 'downloading' ? '正在下载更新'
    : ['available', 'checking', 'error'].includes(state.status) ? '发现新版本' : null;
  if (!label) return null;
  return <a className="sidebar-update-notice" href="#/settings/updates">
    <span aria-hidden="true">↑</span>
    <strong>{label}</strong>
    <span className="sidebar-update-version">v{state.availableVersion}</span>
  </a>;
}
