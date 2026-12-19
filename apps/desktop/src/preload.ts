/**
 * Preload：页面脚本执行前注入桌面会话（baseUrl/token），并只暴露白名单 API。
 * 渲染进程拿不到 Node/Electron 全量能力（contextIsolation + sandbox）。
 */

import { contextBridge, ipcRenderer } from 'electron';
import { applyDesktopSession, type DesktopSession } from './session.ts';
import type { LocalMemoryInstallState } from './local-honcho.ts';
import type { DesktopUpdateState } from './updater.ts';
import {
  WINDOW_ACTIVITY_CHANNEL,
  type WindowActivityPayload,
  type WindowActivityState,
} from './window-activity.ts';

const session = ipcRenderer.sendSync('daex:session-sync') as DesktopSession;
// web 的 api client 默认读 localStorage['daex.token']；同源托管后 baseUrl 也可用。
try {
  applyDesktopSession(localStorage, session);
} catch {
  // 存储被禁用时仍可通过 window.daexDesktop.getSession() 读取。
}
// preload 首次执行时文档可能还是 about:blank，导航后 origin 变化会看不到上面写的值；
// DOMContentLoaded 时按真实页面 origin 再写一次（懒加载/路由切换也覆盖）。
try {
  window.addEventListener('DOMContentLoaded', () => {
    try {
      applyDesktopSession(localStorage, session);
    } catch {
      /* 忽略 */
    }
  });
} catch {
  /* 非浏览器环境 */
}

const api = {
  /** 内置 server 的 baseUrl 与本次启动 token。 */
  getSession: (): Promise<DesktopSession> => ipcRenderer.invoke('daex:session'),
  /** 跨随机端口持久化用户登录态（OS 安全存储加密保存）。 */
  saveAuthTokens: (accessToken: string, refreshToken: string): Promise<void> =>
    ipcRenderer.invoke('daex:auth-tokens-save', accessToken, refreshToken),
  clearAuthTokens: (): Promise<void> => ipcRenderer.invoke('daex:auth-tokens-clear'),
  /** 云端 JWT 只留在主进程安全存储；渲染进程只能看状态。 */
  getCloudSessionStatus: (): Promise<{ active: boolean; expiresAt: string | null }> =>
    ipcRenderer.invoke('daex:cloud-session-status'),
  /** 仅允许 http/https 外链，主进程再校验一次。 */
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke('daex:open-external', url),
  /** 通过 Electron 主进程原生剪贴板写入文本，避免 HTTP 页面 clipboard API 受限。 */
  copyText: (text: string): Promise<boolean> => ipcRenderer.invoke('daex:clipboard-write', text),
  appInfo: (): Promise<{ version: string; platform: string; secureStorageAvailable: boolean }> =>
    ipcRenderer.invoke('daex:app-info'),
  /** MCP 凭据由主进程通过 OS 安全存储加密保存，不写入 localStorage。 */
  getMcpCredential: (connectionId: string): Promise<string | null> =>
    ipcRenderer.invoke('daex:mcp-credential-get', connectionId),
  saveMcpCredential: (connectionId: string, token: string): Promise<void> =>
    ipcRenderer.invoke('daex:mcp-credential-save', connectionId, token),
  deleteMcpCredential: (connectionId: string): Promise<void> =>
    ipcRenderer.invoke('daex:mcp-credential-delete', connectionId),
  /** 系统文件夹选择；取消返回 null（浏览器模式无此 API）。 */
  chooseDirectory: (current?: string): Promise<string | null> => ipcRenderer.invoke('daex:choose-directory', current),
  /** 新建工作文件夹；取消返回 null。 */
  createDirectory: (current?: string): Promise<string | null> => ipcRenderer.invoke('daex:create-directory', current),
  /** 桌面增量更新状态与控制。 */
  getUpdateState: (): Promise<DesktopUpdateState> => ipcRenderer.invoke('daex:update-state'),
  checkForUpdates: (): Promise<DesktopUpdateState> => ipcRenderer.invoke('daex:update-check'),
  downloadUpdate: (): Promise<DesktopUpdateState> => ipcRenderer.invoke('daex:update-download'),
  installUpdate: (): Promise<void> => ipcRenderer.invoke('daex:update-install'),
  onUpdateStatus: (listener: (state: DesktopUpdateState) => void): (() => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: DesktopUpdateState) => listener(state);
    ipcRenderer.on('daex:update-status', wrapped);
    return () => ipcRenderer.removeListener('daex:update-status', wrapped);
  },
  /** 本机记忆（Honcho）后台安装状态与断点续传控制。 */
  getLocalMemoryState: (): Promise<LocalMemoryInstallState> => ipcRenderer.invoke('daex:local-memory-state'),
  retryLocalMemoryInstall: (): Promise<LocalMemoryInstallState> => ipcRenderer.invoke('daex:local-memory-retry'),
  restartAppForMemory: (): Promise<void> => ipcRenderer.invoke('daex:local-memory-restart'),
  /** TAN-11226：仅当用户在记忆引擎设置里显式选择本机 Honcho 时才启动 WSL。 */
  enableLocalHoncho: (): Promise<LocalMemoryInstallState> => ipcRenderer.invoke('daex:local-honcho-enable'),
  disableLocalHoncho: (): Promise<LocalMemoryInstallState> => ipcRenderer.invoke('daex:local-honcho-disable'),
  /** 迁移完成后可选地执行 `wsl --shutdown`，释放旧 Honcho 的 Vmmem 内存。 */
  shutdownWslMemory: (): Promise<{ ok: boolean; message: string }> =>
    ipcRenderer.invoke('daex:local-honcho-shutdown-wsl'),
  onLocalMemoryStatus: (listener: (state: LocalMemoryInstallState) => void): (() => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: LocalMemoryInstallState) => listener(state);
    ipcRenderer.on('daex:local-memory-status', wrapped);
    return () => ipcRenderer.removeListener('daex:local-memory-status', wrapped);
  },
  /**
   * 主窗口隐藏/最小化到托盘 → `background`，重新 show/restore → `active`。
   * 页面可据此暂停非必要轮询/动画，并在恢复时立即刷新（Chromium 自身也会按可见性节流）。
   */
  onWindowActivity: (listener: (state: WindowActivityState) => void): (() => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: WindowActivityPayload) => {
      listener(payload?.state === 'background' ? 'background' : 'active');
    };
    ipcRenderer.on(WINDOW_ACTIVITY_CHANNEL, wrapped);
    return () => ipcRenderer.removeListener(WINDOW_ACTIVITY_CHANNEL, wrapped);
  },
};

contextBridge.exposeInMainWorld('daexDesktop', api);
contextBridge.exposeInMainWorld('__daexDesktop', { ...session });

export type DaexDesktopApi = typeof api;
