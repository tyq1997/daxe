import { useEffect, useState } from 'react';

export interface DesktopUpdateProgress {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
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
}

export interface DesktopUpdateBridge {
  getUpdateState?: () => Promise<DesktopUpdateState>;
  checkForUpdates?: () => Promise<DesktopUpdateState>;
  downloadUpdate?: () => Promise<DesktopUpdateState>;
  installUpdate?: () => Promise<void>;
  onUpdateStatus?: (listener: (state: DesktopUpdateState) => void) => () => void;
}

export function desktopUpdateBridge(): DesktopUpdateBridge | undefined {
  return typeof window !== 'undefined'
    ? (window as unknown as { daexDesktop?: DesktopUpdateBridge }).daexDesktop
    : undefined;
}

export function useDesktopUpdateState(desktop: DesktopUpdateBridge | undefined) {
  const [state, setState] = useState<DesktopUpdateState | null>(null);

  useEffect(() => {
    if (!desktop?.getUpdateState) return;
    let active = true;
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
  }, [desktop]);
  return [state, setState] as const;
}

/** 侧栏更新提示挂在主壳上，独立成小模块，避免主入口静态带入完整更新设置页。 */
export function SidebarUpdateNotice(): JSX.Element | null {
  const [state] = useDesktopUpdateState(desktopUpdateBridge());
  if (!state?.availableVersion) return null;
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
