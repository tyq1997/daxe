/**
 * Preload：页面脚本执行前注入桌面会话（baseUrl/token），并只暴露白名单 API。
 * 渲染进程拿不到 Node/Electron 全量能力（contextIsolation + sandbox）。
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { applyDesktopSession, type DesktopSession } from './session.ts';
import type { DesktopUpdateState } from './updater.ts';
import {
  WINDOW_ACTIVITY_CHANNEL,
  type WindowActivityPayload,
  type WindowActivityState,
} from './window-activity.ts';
import {
  STUDIO_CAPTURE_CHANNEL,
  type StudioCaptureRectInput,
  type StudioCaptureRectResult,
} from './studio-capture.ts';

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
  /** 同步写入系统剪贴板：保留渲染进程用户点击手势，失败时仍可无损回退。 */
  copyTextSync: (text: string): boolean => Boolean(ipcRenderer.sendSync('daex:clipboard-write-sync', text)),
  /** 从用户选择的真实 File 对象解析本机路径。 */
  localFilePath: (file: File): string => webUtils.getPathForFile(file),
  copyImage: (bytes: Uint8Array): Promise<boolean> => ipcRenderer.invoke('daex:clipboard-write-image', bytes),
  /**
   * TAN-11267：截取当前主窗口视口内的预览区或元素 boundingBox（PNG Base64）。
   * 纯浏览器模式不存在此 API；越界/负数/超大矩形会被主进程拒绝。
   */
  studioCaptureRect: (rect: StudioCaptureRectInput): Promise<StudioCaptureRectResult> =>
    ipcRenderer.invoke(STUDIO_CAPTURE_CHANNEL, rect),
  appInfo: (): Promise<{ version: string; platform: string; secureStorageAvailable: boolean }> =>
    ipcRenderer.invoke('daex:app-info'),
  /** 同步应用深浅色主题到主进程（nativeTheme.themeSource + 窗口背景色），让系统标题栏随主题切换。 */
  setTheme: (theme: 'light' | 'dark'): Promise<void> =>
    ipcRenderer.invoke('daex:theme-set', theme),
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
