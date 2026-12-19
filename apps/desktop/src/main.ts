/**
 * Electron 主进程：内置 server → 加载 web → 托盘/单实例/深链/窗口状态。
 *
 * server 逻辑在 `server-process.ts`，窗口状态与深链是纯函数模块，便于 node:test 覆盖。
 */

import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  screen,
  safeStorage,
  session,
  shell,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
} from 'electron';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceDatabase } from './workspace-data.js';
import { waitForInstallation } from './installation.ts';
import {
  buildHashUrl,
  deepLinkToForward,
  findDeepLinkArg,
  parseDeepLink,
  PROTOCOL,
} from './deeplink.ts';
import { createTray, type TrayHandle } from './tray.ts';
import { attachWindowActivity, WINDOW_ACTIVITY_CHANNEL } from './window-activity.ts';
import {
  defaultServerEntry,
  ServerPreflightError,
  startServer,
  type RunningServer,
} from './server-process.ts';
import {
  DOWNLOAD_PAGE_URL,
  nextStartupFailureState,
  parseStartupFailureState,
  startupDialogPlan,
  type StartupAction,
  type StartupFailureState,
} from './server-startup-diagnostics.ts';
import { DesktopCredentialStore } from './credential-store.ts';
import { DesktopAuthSessionStore } from './auth-session-store.ts';
import { DesktopDeviceCredentialStore } from './device-credentials.ts';
import {
  localHonchoEnvironment,
  repairLocalHonchoInBackground,
  shouldAutoStartLocalHoncho,
  shutdownWslMemory,
  type LocalMemoryInstallState,
} from './local-honcho.ts';
import { prepareManagedCodexMcp } from './managed-codex-mcp.ts';
import { DesktopUpdater, resolveUpdaterCacheDir, type AutoUpdaterLike } from './updater.ts';
import {
  parseWindowState,
  restoreWindowState,
  serializeWindowState,
  type WindowState,
} from './window-state.ts';

const isDev = !app.isPackaged;
const isTestMode = process.env['DAEX_TEST_MODE'] === '1';
if (isTestMode) {
  app.setPath('userData', join(app.getPath('appData'), '@daex', 'desktop-test'));
}
const here = dirname(fileURLToPath(import.meta.url));
const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
const iconPath = join(app.isPackaged ? process.resourcesPath : join(here, '../build'), iconFile);

let mainWindow: BrowserWindow | null = null;
let splashWindow: BrowserWindow | null = null;
let splashPercent = 0;
let splashTrickle: ReturnType<typeof setInterval> | null = null;
let server: RunningServer | null = null;
let tray: TrayHandle | null = null;
let quitting = false;
let pendingDeepLink: string | null = findDeepLinkArg(process.argv);
let workspaceLoaded = false;

function userDataPath(...parts: string[]): string {
  const dir = join(app.getPath('userData'), ...parts);
  mkdirSync(dirname(dir), { recursive: true });
  return dir;
}

function logDesktop(message: string): void {
  try {
    appendFileSync(userDataPath('logs', 'desktop.log'), new Date().toISOString() + ' ' + message + '\n', 'utf8');
  } catch { /* Recovery remains available if logging fails. */ }
}

function startupFailurePath(): string {
  return userDataPath('logs', 'startup-failures.json');
}

function readStartupFailure(): StartupFailureState | null {
  try {
    return parseStartupFailureState(readFileSync(startupFailurePath(), 'utf8'));
  } catch {
    return null;
  }
}

function writeStartupFailure(state: StartupFailureState): void {
  try {
    writeFileSync(startupFailurePath(), JSON.stringify(state), 'utf8');
  } catch {
    // 纯诊断信息，写不进去也不能影响错误展示。
  }
}

function clearStartupFailures(): void {
  try {
    unlinkSync(startupFailurePath());
  } catch {
    // 没有历史失败文件时无需处理。
  }
}

function persistentAuthSecret(): string {
  const fromEnv = process.env['DAEX_AUTH_SECRET']?.trim();
  if (fromEnv && Buffer.byteLength(fromEnv, 'utf8') >= 32) return fromEnv;
  const secretPath = userDataPath('auth-secret.txt');
  try {
    if (existsSync(secretPath)) {
      const saved = readFileSync(secretPath, 'utf8').trim();
      if (Buffer.byteLength(saved, 'utf8') >= 32) return saved;
    }
  } catch {
    // 读取失败时重新生成
  }
  const generated = randomBytes(32).toString('hex');
  try {
    writeFileSync(secretPath, generated, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // 写入失败时仍返回本次会话密钥
  }
  return generated;
}

/** web 构建目录：让内置 server 托管，页面与 /api 同源。 */
function webDistDir(): string {
  const resources = (process as unknown as { resourcesPath?: string }).resourcesPath ?? '';
  const candidates = [join(resources, 'web'), join(here, '../../web/dist'), join(here, '../web')];
  return (
    candidates.find((candidate) => existsSync(join(candidate, 'index.html'))) ?? candidates[0]!
  );
}

/**
 * 选择内置 server 的 Node 运行程序。
 *
 * 有些 Windows 环境里，当应用本身不在系统盘（例如从 D: 运行）时，
 * Electron 的 node 模式 / electron-builder 下载的 node-runtime 无法打开
 * 含非 ASCII 字符的 SQLite 数据文件（userData 在中文用户名下）。
 * 此时自动改用系统盘上的 Node；应用在系统盘时保持原有行为。
 */
function resolveServerNodePath(): string | undefined {
  const override = process.env['DAEX_DESKTOP_NODE_PATH']?.trim();
  if (override) {
    if (!isAbsolute(override) || !existsSync(override)) {
      throw new Error('DAEX_DESKTOP_NODE_PATH 指向的运行程序不存在，请检查配置。');
    }
    return override;
  }
  if (process.platform === 'win32') {
    const systemDrive = (process.env['SystemDrive'] ?? 'C:').toUpperCase();
    const onSystemDrive = process.execPath.toUpperCase().startsWith(systemDrive);
    if (!onSystemDrive) {
      const candidates = [
        join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'nodejs', 'node.exe'),
        join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
      ];
      const systemNode = candidates.find((candidate) => existsSync(candidate));
      if (systemNode) return systemNode;
    }
  }
  const resources = (process as unknown as { resourcesPath?: string }).resourcesPath ?? '';
  const bundled = join(resources, 'node-runtime', 'node.exe');
  return existsSync(bundled) ? bundled : undefined;
}

function windowStatePath(): string {
  return userDataPath('window-state.json');
}

function readWindowState(): WindowState {
  try {
    return parseWindowState(readFileSync(windowStatePath(), 'utf8'));
  } catch {
    return parseWindowState(null);
  }
}

function saveWindowState(): void {
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  const bounds = window.getNormalBounds();
  const state: WindowState = { bounds, maximized: window.isMaximized() };
  try {
    writeFileSync(
      windowStatePath(),
      serializeWindowState(restoreWindowState(state, screen.getAllDisplays())),
      'utf8',
    );
  } catch {
    // 磁盘不可写不应影响退出
  }
}

function buildSplashHtml(version: string): string {
  const safeVersion = version.replace(/[<>&"']/g, '');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0;font-family:"Microsoft YaHei UI","Segoe UI",system-ui,sans-serif;user-select:none}
html,body{width:100%;height:100%;background:#ffffff;color:#111827;overflow:hidden}
.card{width:100%;height:100%;padding:24px 26px;display:flex;flex-direction:column;justify-content:space-between;border:1px solid #e5e7eb;border-radius:12px}
.head{display:flex;align-items:center;justify-content:space-between}
.brand{display:flex;align-items:center;gap:10px}
.logo{width:34px;height:34px;border-radius:9px;background:#111827;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:18px;letter-spacing:-0.5px}
.title{font-size:17px;font-weight:700;line-height:1.2}
.sub{font-size:12px;color:#6b7280;margin-top:2px}
.ver{font-size:11px;color:#6b7280;background:#f3f4f6;padding:3px 8px;border-radius:999px}
.status-row{display:flex;align-items:center;justify-content:space-between;font-size:13px;color:#374151;margin-bottom:8px}
.pct{font-variant-numeric:tabular-nums;font-weight:600;color:#111827}
.track{width:100%;height:7px;background:#e5e7eb;border-radius:999px;overflow:hidden}
.bar{height:100%;width:12%;background:linear-gradient(90deg,#111827,#374151);border-radius:999px;transition:width 240ms ease}
</style></head><body><div class="card">
<div class="head"><div class="brand"><div class="logo">D</div><div><div class="title">Daxe${isTestMode ? '（测试版）' : ''}</div><div class="sub">多智能体协同工作台</div></div></div><div class="ver">v${safeVersion}</div></div>
<div><div class="status-row"><span id="msg">正在初始化工作环境…</span><span id="pct" class="pct">12%</span></div><div class="track"><div id="bar" class="bar"></div></div></div>
</div><script>
window.__setProgress=function(p,m){
  var bar=document.getElementById('bar');var pct=document.getElementById('pct');var msg=document.getElementById('msg');
  if(bar)bar.style.width=p+'%';if(pct)pct.textContent=p+'%';if(msg&&m)msg.textContent=m;
};
</script></body></html>`;
}

function openSplashWindow(): void {
  if (splashWindow && !splashWindow.isDestroyed()) return;
  splashPercent = 12;
  splashWindow = new BrowserWindow({
    width: 390,
    height: 176,
    title: isTestMode ? 'Daxe（测试版）正在启动…' : 'Daxe 正在启动…',
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    center: true,
    show: true,
    alwaysOnTop: true,
    backgroundColor: '#ffffff',
    ...(existsSync(iconPath) ? { icon: iconPath } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const html = buildSplashHtml(app.getVersion());
  void splashWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  splashWindow.on('closed', () => {
    splashWindow = null;
    if (splashTrickle) {
      clearInterval(splashTrickle);
      splashTrickle = null;
    }
  });
}

function updateSplash(percent: number, message?: string): void {
  const next = Math.max(splashPercent, Math.min(100, Math.round(percent)));
  splashPercent = next;
  if (!splashWindow || splashWindow.isDestroyed()) return;
  const payload = message !== undefined ? JSON.stringify(message) : 'undefined';
  void splashWindow.webContents.executeJavaScript(`window.__setProgress && window.__setProgress(${next}, ${payload})`).catch(() => {});
}

function startSplashTrickle(maxPercent: number): void {
  if (splashTrickle) clearInterval(splashTrickle);
  splashTrickle = setInterval(() => {
    if (!splashWindow || splashWindow.isDestroyed() || splashPercent >= maxPercent) {
      if (splashTrickle) {
        clearInterval(splashTrickle);
        splashTrickle = null;
      }
      return;
    }
    updateSplash(splashPercent + 2);
  }, 350);
  splashTrickle.unref();
}

function closeSplashWindow(): void {
  if (splashTrickle) {
    clearInterval(splashTrickle);
    splashTrickle = null;
  }
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.destroy();
  }
  splashWindow = null;
}

function showWindow(): void {
  if (mainWindow && mainWindow.isDestroyed()) {
    mainWindow = null;
  }
  if (!mainWindow) {
    if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.show();
      splashWindow.focus();
      return;
    }
    void createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  if (process.platform === 'win32') {
    mainWindow.setAlwaysOnTop(true);
    mainWindow.moveTop();
    mainWindow.focus();
    mainWindow.setAlwaysOnTop(false);
  } else {
    mainWindow.focus();
  }
}

function handleDeepLink(link: string): void {
  const route = parseDeepLink(link);
  if (!route.hash) return;
  if (!workspaceLoaded || !mainWindow) {
    pendingDeepLink = link;
    return;
  }
  showWindow();
  const url = new URL(mainWindow.webContents.getURL());
  url.hash = route.hash;
  void mainWindow.loadURL(url.toString());
}

async function createWindow(): Promise<BrowserWindow> {
  if (mainWindow) return mainWindow;
  const saved = restoreWindowState(readWindowState(), screen.getAllDisplays());
  mainWindow = new BrowserWindow({
    ...saved.bounds,
    minWidth: 960,
    minHeight: 640,
    show: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f1115' : '#f7f8fa',
    title: isTestMode ? 'daxe · 多智能体协同工作台（测试版）' : 'daxe',
    icon: iconPath,
    webPreferences: {
      // 渲染进程只能通过 preload 暴露的白名单 API 访问主进程。
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(here, 'preload.cjs'),
      // TAN-11230：托盘隐藏/最小化后由 Chromium 自动节流渲染进程的定时器、动画与 rAF，
      // 重新 show/restore 时自动恢复前台调度；内置 server 与轮巡在独立子进程，不受影响。
      backgroundThrottling: true,
    },
  });
  observeWorkspaceRenderer(mainWindow);
  const createdWindow = mainWindow;
  const detachWindowActivity = attachWindowActivity({
    bind: ({ onHide, onShow }) => {
      createdWindow.on('hide', onHide);
      createdWindow.on('minimize', onHide);
      createdWindow.on('show', onShow);
      createdWindow.on('restore', onShow);
      return () => {
        createdWindow.removeListener('hide', onHide);
        createdWindow.removeListener('minimize', onHide);
        createdWindow.removeListener('show', onShow);
        createdWindow.removeListener('restore', onShow);
      };
    },
    isAlive: () => !createdWindow.isDestroyed() && !createdWindow.webContents.isDestroyed(),
    send: (payload) => createdWindow.webContents.send(WINDOW_ACTIVITY_CHANNEL, payload),
  });
  if (saved.maximized) mainWindow.maximize();
  if (existsSync(iconPath)) mainWindow.setIcon(nativeImage.createFromPath(iconPath));

  if (isTestMode) {
    mainWindow.on('page-title-updated', (event) => {
      event.preventDefault();
      mainWindow?.setTitle('daxe · 多智能体协同工作台（测试版）');
    });
    mainWindow.webContents.on('did-finish-load', () => {
      void mainWindow?.webContents.executeJavaScript(`
        (() => {
          if (document.getElementById('daex-test-badge')) return;
          const b = document.createElement('span');
          b.id = 'daex-test-badge';
          b.textContent = '测试版';
          b.style.cssText = 'position:fixed;bottom:10px;right:12px;z-index:9999;padding:2px 8px;border-radius:999px;background:#e5484d;color:#fff;font-size:11px;font-weight:700;letter-spacing:.5px;pointer-events:none;box-shadow:0 2px 6px rgba(0,0,0,.2);';
          document.body.appendChild(b);
        })();
      `).catch(() => {});
    });
  }

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('close', (event) => {
    // 关闭窗口 = 收进托盘；只有明确退出（托盘菜单/系统注销）才真的关。
    if (!quitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
  mainWindow.on('resize', () => saveWindowState());
  mainWindow.on('move', () => saveWindowState());
  mainWindow.once('closed', () => {
    detachWindowActivity();
    if (mainWindow?.isDestroyed()) {
      mainWindow = null;
      workspaceLoaded = false;
    }
  });

  // 外部链接用系统浏览器，不在应用内开新窗口。
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });

  if (!server) {
    const splash = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
      <title>daxe</title><style>
      html{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;
      font:14px system-ui,sans-serif;background:#f7f8fa;color:#202124}
      main{text-align:center}strong{font-size:24px}p{opacity:.7}
      @media(prefers-color-scheme:dark){body{background:#0f1115;color:#edf0f5}}
      </style><main role="status"><strong>daxe</strong><p>正在启动工作台…</p></main></html>`;
    await mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(splash));
  } else {
    await loadWorkspace(mainWindow, server.baseUrl);
  }
  return mainWindow;
}

function observeWorkspaceRenderer(window: BrowserWindow): void {
  let lastAutomaticRecovery = 0;
  let recovering = false;
  let lastWorkspaceHash = '';
  const rememberLocation = (_event: unknown, url: string) => {
    if (server && url.startsWith(server.baseUrl + '/')) lastWorkspaceHash = new URL(url).hash;
  };
  window.webContents.on('did-navigate', rememberLocation);
  window.webContents.on('did-navigate-in-page', (event, url, isMainFrame) => {
    if (isMainFrame) rememberLocation(event, url);
  });
  window.on('unresponsive', () => logDesktop('workspace renderer unresponsive'));
  window.on('responsive', () => logDesktop('workspace renderer responsive again'));
  window.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    logDesktop('workspace renderer exited: reason=' + reason + ' exitCode=' + exitCode);
    if (quitting || window.isDestroyed() || !server || recovering) return;
    recovering = true;
    workspaceLoaded = false;
    const recover = async () => {
      const recentRecovery = Date.now() - lastAutomaticRecovery < 60_000;
      if (!recentRecovery) {
        lastAutomaticRecovery = Date.now();
        try {
          await loadWorkspace(window, server!.baseUrl, lastWorkspaceHash);
          return;
        } catch { logDesktop('workspace renderer reload failed'); }
      }
      if (quitting || window.isDestroyed() || !server) return;
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning', title: 'Daxe 窗口已中断', message: 'Daxe 工作台需要重新加载。',
        detail: '可返回原来的页面并检查上一轮会话。退出原因已记录在桌面日志。',
        buttons: ['重新加载', '关闭提示'], defaultId: 0, cancelId: 1,
      });
      if (response === 0 && !quitting && !window.isDestroyed() && server) {
        await loadWorkspace(window, server.baseUrl, lastWorkspaceHash);
      }
    };
    void recover().catch(() => logDesktop('workspace renderer recovery failed')).finally(() => { recovering = false; });
  });
}

async function loadWorkspace(window: BrowserWindow, base: string, hash = ''): Promise<void> {
  // Web 和 API 由内置服务同源托管。
  await window.loadURL(hash ? buildHashUrl(hash, base) : base);
  workspaceLoaded = true;
  if (!window.isVisible()) showWindow();
  if (pendingDeepLink) {
    handleDeepLink(pendingDeepLink);
    pendingDeepLink = null;
  }
}

async function start(): Promise<void> {
  if (app.isPackaged && process.platform === 'win32') {
    await waitForInstallation(dirname(process.execPath), () => {
      logDesktop('waiting for installer to finish copying resources');
      updateSplash(12, '正在安装 Daxe 组件，完成后将自动启动…');
    });
    if (quitting) return;
  }
  const dbPath = await workspaceDatabase({
    userData: app.getPath('userData'),
    useProfileDirectory: !app.isPackaged || isTestMode || process.argv.some(
      (arg) => arg === '--user-data-dir' || arg.startsWith('--user-data-dir='),
    ),
    chooseWorkspace: async () => {
      const options: OpenDialogOptions = {
        title: '选择 Daxe 工作目录',
        buttonLabel: '使用此工作目录',
        defaultPath: app.getPath('documents'),
        properties: ['openDirectory', 'createDirectory'],
      };
      const parent = splashWindow;
      const result = await (parent && !parent.isDestroyed()
        ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options));
      return result.canceled ? undefined : result.filePaths[0];
    },
  });
  if (!dbPath) {
    app.quit();
    return;
  }
  const nodePath = resolveServerNodePath();
  const logPath = userDataPath('logs', 'server.log');
  // TAN-11226：默认不启动/安装 WSL2 Honcho；只有用户在设置页显式启用本地 Honcho
  // （留下 opt-in 标记）后才在启动时拉起，旧版自动升级门槛与常驻 Vmmem 彻底移除。
  const localHonchoPreference = join(app.getPath('userData'), 'local-honcho-enabled');
  const localMemoryDisabledFlag = join(dirname(process.execPath), 'daxe-local-memory.disabled');
  const useLocalMemory = shouldAutoStartLocalHoncho({
    platform: process.platform,
    testMode: isTestMode,
    ...(process.env['DAEX_HONCHO_BASE_URL'] ? { envBaseUrl: process.env['DAEX_HONCHO_BASE_URL'] } : {}),
    optedIn: existsSync(localHonchoPreference),
    disabled: existsSync(localMemoryDisabledFlag),
  });
  let localMemoryState: LocalMemoryInstallState = {
    status: useLocalMemory ? 'installing' : 'disabled',
    percent: useLocalMemory ? 5 : 0,
    message: useLocalMemory ? '正在启动本机记忆…' : '未启用本机 Honcho（默认使用内置 SQLite 记忆引擎）',
    error: null,
  };
  let codexMcp: Awaited<ReturnType<typeof prepareManagedCodexMcp>>;
  const scriptsDir = app.isPackaged ? join(process.resourcesPath, 'honcho-local') : join(here, '../build/honcho-local');
  const logMemory = (message: string) => {
    try { appendFileSync(logPath, `[memory] ${message}\n`, 'utf8'); } catch { /* logging is optional */ }
  };
  // Let the workspace start while WSL warms up. Credentials travel through the
  // private process channel once Honcho is ready.
  const honchoReady = useLocalMemory ? localHonchoEnvironment({
    packaged: app.isPackaged, installedAt: dirname(process.execPath), scriptsDir,
    distroOverride: process.env.DAEX_HONCHO_WSL_DISTRO, log: logMemory,
    onStop: (stop) => app.once('before-quit', stop),
  }).catch((error: unknown) => {
    logMemory(error instanceof Error ? error.message : String(error));
    return null;
  }) : null;
  // TAN-11176：云端 JWT 与本机会话分区存放；云端令牌只经进程通道交给内置 server。
  const credentialStore = new DesktopCredentialStore(userDataPath('secure-credentials.json'), {
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    encryptString: (value) => safeStorage.encryptString(value).toString('base64'),
    decryptString: (value) => safeStorage.decryptString(Buffer.from(value, 'base64')),
  });
  const authSessionStore = new DesktopAuthSessionStore(credentialStore);
  const deviceCredentialStore = new DesktopDeviceCredentialStore(credentialStore);
  try {
    if (existsSync(logPath) && statSync(logPath).size > 2 * 1024 * 1024) {
      renameSync(logPath, `${logPath}.previous`);
    }
    updateSplash(24, '正在准备本地配置与 MCP 通道…');
    codexMcp = await prepareManagedCodexMcp(app.getPath('userData'), process.execPath, join(here, 'codex-mcp-stdio.js'))
      .catch(() => { console.warn('本机 Codex MCP 配置暂时无法保存'); return undefined; });
    updateSplash(38, '正在启动 Daxe 内置服务…');
    startSplashTrickle(78);
    const preferredPort = Number(process.env['DAEX_PORT']) || (isTestMode ? undefined : 5181);
    server = await startServer({
      entry: defaultServerEntry(),
      ...(nodePath ? { execPath: nodePath } : {}),
      ...(preferredPort ? { preferredPort } : {}),
      dbPath,
      logPath,
      // TAN-11191：生产启动强制校验 server 入口与全部运行时依赖，残缺更新包不再拉起子进程。
      preflight: 'strict',
      cloudSession: {
        load: async () => authSessionStore.loadCloud(),
        save: async (tokens) => authSessionStore.saveCloud(tokens),
        clear: async () => authSessionStore.clearCloud(),
      },
      deviceCredentials: {
        load: async () => deviceCredentialStore.load(),
        save: async (credential) => deviceCredentialStore.save(credential),
        clear: async () => deviceCredentialStore.clear(),
      },
      extraEnv: {
        DAEX_WEB_DIST: webDistDir(), DAEX_ENABLE_LOCAL_MCP: '1',
        DAEX_AUTH_SECRET: persistentAuthSecret(),
        DAEX_APP_VERSION: app.getVersion(),
        ...codexMcp?.env,
      },
    });
    clearStartupFailures();
    updateSplash(84, '内置服务已就绪，正在初始化工作台…');
    void codexMcp?.publish(server.baseUrl).catch(() => {
      console.warn('本机 Codex MCP 接入地址暂时无法保存');
    });
  } catch (error) {
    closeSplashWindow();
    const preflightError = error instanceof ServerPreflightError ? error : null;
    const failure = {
      code: preflightError?.code ?? null,
      message: error instanceof Error ? error.message : String(error),
      ...(preflightError
        ? {
            missingDependencies: preflightError.missingDependencies,
            serverRoot: preflightError.serverRoot,
            entry: preflightError.entry,
          }
        : {}),
    };
    const failureState = nextStartupFailureState(readStartupFailure(), failure);
    writeStartupFailure(failureState);
    logDesktop(`startup failed (${failureState.count}x) code=${failure.code ?? 'UNKNOWN'}: ${failure.message}`);
    const plan = startupDialogPlan({ ...failure, logPath, consecutiveFailures: failureState.count });
    let action: StartupAction = 'quit';
    for (;;) {
      const result = await dialog.showMessageBox({
        type: 'error',
        title: plan.title,
        message: plan.message,
        detail: plan.detail,
        buttons: plan.buttons,
        defaultId: plan.defaultId,
        cancelId: plan.cancelId,
      });
      action = plan.actions[result.response] ?? 'quit';
      if (action !== 'open-logs') break;
      try {
        if (existsSync(logPath)) shell.showItemInFolder(logPath);
        else await shell.openPath(dirname(logPath));
      } catch {
        // 打开目录失败时继续展示弹窗，用户仍可选择重新下载或重试。
      }
    }
    if (action === 'retry') {
      app.relaunch();
      app.quit();
      return;
    }
    if (action === 'download') {
      try {
        await shell.openExternal(DOWNLOAD_PAGE_URL);
      } catch {
        // 浏览器无法打开时仍退出，用户可手动访问官网下载页。
      }
    }
    app.quit();
    return;
  }

  const trustedSender = (event: IpcMainInvokeEvent): boolean =>
    Boolean(mainWindow && event.sender === mainWindow.webContents);
  const connectionId = (value: unknown): string => {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
      throw new Error('无效的 MCP 连接 ID');
    }
    return value;
  };
  ipcMain.handle('daex:mcp-credential-get', (event, id: unknown) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    return credentialStore.get(connectionId(id));
  });
  ipcMain.handle('daex:mcp-credential-save', (event, id: unknown, token: unknown) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    if (typeof token !== 'string' || !token.trim()) throw new Error('凭据不能为空');
    credentialStore.set(connectionId(id), token);
  });
  ipcMain.handle('daex:mcp-credential-delete', (event, id: unknown) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    credentialStore.delete(connectionId(id));
  });

  // token 交给渲染进程：preload 通过 sendSync 拿同一份会话并写入页面 localStorage。
  const currentAuthTokens = () => {
    try {
      const local = authSessionStore.loadLocal();
      const accessToken = local?.accessToken;
      const refreshToken = local?.refreshToken;
      return { accessToken, refreshToken };
    } catch {
      return {};
    }
  };
  ipcMain.on('daex:session-sync', (event) => {
    event.returnValue = {
      baseUrl: server?.baseUrl ?? '',
      token: server?.token ?? '',
      ...currentAuthTokens(),
    };
  });
  ipcMain.handle('daex:session', () => ({
    baseUrl: server?.baseUrl ?? '',
    token: server?.token ?? '',
    ...currentAuthTokens(),
  }));
  ipcMain.handle('daex:auth-tokens-save', (event, accessToken: unknown, refreshToken: unknown) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    if (typeof accessToken !== 'string' || !accessToken.trim() || typeof refreshToken !== 'string' || !refreshToken.trim()) {
      throw new Error('无效登录凭据');
    }
    authSessionStore.saveLocal({ accessToken, refreshToken });
  });
  ipcMain.handle('daex:auth-tokens-clear', (event) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    authSessionStore.clearLocal();
  });
  // 只暴露云端会话状态（是否有效/到期时间），绝不把云端 JWT 交给渲染进程。
  ipcMain.handle('daex:cloud-session-status', (event) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    return authSessionStore.cloudStatus();
  });
  ipcMain.handle('daex:open-external', (_event: IpcMainInvokeEvent, url: string) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    void shell.openExternal(url);
    return true;
  });
  ipcMain.handle('daex:clipboard-write', (event: IpcMainInvokeEvent, text: unknown) => {
    if (!trustedSender(event)) return false;
    if (typeof text !== 'string') return false;
    clipboard.writeText(text);
    return true;
  });
  function initialDirectory(value: unknown): string | undefined {
    if (typeof value !== 'string' || !isAbsolute(value)) return undefined;
    return [value, dirname(value)].find(path => statSync(path, { throwIfNoEntry: false })?.isDirectory());
  }
  ipcMain.handle('daex:choose-directory', async (event: IpcMainInvokeEvent, current?: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      title: '选择 Daxe 工作目录',
      defaultPath: initialDirectory(current),
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle('daex:create-directory', async (event: IpcMainInvokeEvent, current?: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return null;
    const target = await dialog.showSaveDialog(win, {
      title: '新建工作文件夹',
      buttonLabel: '创建文件夹',
      defaultPath: join(initialDirectory(current) ?? app.getPath('documents'), '新文件夹'),
      properties: ['createDirectory'],
    });
    if (target.canceled || !target.filePath) return null;
    const existing = statSync(target.filePath, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) throw new Error('此处已有同名文件，请换一个文件夹名称');
    mkdirSync(target.filePath, { recursive: true });
    return target.filePath;
  });

  ipcMain.handle('daex:app-info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    secureStorageAvailable: safeStorage.isEncryptionAvailable(),
  }));

  const electronUpdater = app.isPackaged
    ? ((await import('electron-updater')) as unknown as {
        default?: { autoUpdater: AutoUpdaterLike };
        autoUpdater?: AutoUpdaterLike;
      })
    : null;
  const rawAutoUpdater = electronUpdater?.autoUpdater ?? electronUpdater?.default?.autoUpdater;
  const desktopUpdater = new DesktopUpdater({
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    feedUrl: process.env['DAEX_UPDATE_URL'],
    cacheDir: app.isPackaged ? resolveUpdaterCacheDir({ resourcesPath: process.resourcesPath }) : null,
    updater: rawAutoUpdater,
    onStateChange: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('daex:update-status', state);
      }
    },
  });
  ipcMain.handle('daex:update-state', () => desktopUpdater.getState());
  ipcMain.handle('daex:update-check', (event) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    return desktopUpdater.checkForUpdates();
  });
  ipcMain.handle('daex:update-download', (event) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    return desktopUpdater.downloadUpdate();
  });
  ipcMain.handle('daex:update-install', (event) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    if (process.platform === 'win32' && app.isPackaged) {
      launchWindowsRestartOverlay(process.pid);
    }
    desktopUpdater.installUpdate();
  });

  let repairRunning: Promise<LocalMemoryInstallState> | null = null;
  const runMemoryRepair = (allowElevation: boolean): Promise<LocalMemoryInstallState> => {
    if (repairRunning) return repairRunning;
    const scriptsDir = app.isPackaged ? join(process.resourcesPath, 'honcho-local') : join(here, '../build/honcho-local');
    const disabledFlag = join(dirname(process.execPath), 'daxe-local-memory.disabled');
    if (allowElevation) {
      try { if (existsSync(disabledFlag)) unlinkSync(disabledFlag); } catch { /* ignore */ }
    }
    repairRunning = repairLocalHonchoInBackground({
      installedAt: dirname(process.execPath),
      scriptsDir,
      distroOverride: process.env['DAEX_HONCHO_WSL_DISTRO'],
      allowElevation,
      log: (message) => {
        try { appendFileSync(logPath, `${message}\n`, 'utf8'); } catch { /* ignore */ }
      },
      onProgress: (next) => {
        localMemoryState = next;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('daex:local-memory-status', next);
        }
      },
    }).finally(() => { repairRunning = null; });
    return repairRunning;
  };

  ipcMain.handle('daex:local-memory-state', () => localMemoryState);
  ipcMain.handle('daex:local-memory-retry', (event) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    return runMemoryRepair(true);
  });
  ipcMain.handle('daex:local-memory-restart', (event) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    app.relaunch();
    app.exit(0);
  });

  // TAN-11226：旧本机 Honcho 仅在用户于「记忆引擎配置」中显式启用时才启动（WSL2 不随默认启动）。
  const localHonchoStops: Array<() => void> = [];
  let localHonchoStarting: Promise<LocalMemoryInstallState> | null = null;
  const publishLocalMemoryState = (next: LocalMemoryInstallState) => {
    localMemoryState = next;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('daex:local-memory-status', next);
    }
  };
  const enableLocalHoncho = (): Promise<LocalMemoryInstallState> => {
    if (localHonchoStarting) return localHonchoStarting;
    localHonchoStarting = (async () => {
      try {
        if (process.platform !== 'win32' || isTestMode) {
          throw new Error('仅 Windows 桌面端支持本机 Honcho（WSL）');
        }
        publishLocalMemoryState({
          status: 'installing', percent: 5,
          message: '正在按需启动本机 Honcho（WSL）…', error: null,
        });
        const env = await localHonchoEnvironment({
          packaged: app.isPackaged, installedAt: dirname(process.execPath), scriptsDir,
          distroOverride: process.env.DAEX_HONCHO_WSL_DISTRO, log: logMemory,
          onStop: (stop) => {
            localHonchoStops.push(stop);
            app.once('before-quit', stop);
          },
        });
        if (!env['DAEX_HONCHO_API_KEY']) throw new Error('本机 Honcho 未返回连接凭据');
        if (!server) throw new Error('Daxe 内置服务尚未就绪');
        await new Promise<void>((resolve, reject) => {
          server!.child.send({ type: 'local-honcho-ready', env }, (error) => {
            if (error) reject(new Error('无法将本机记忆连接传给内置服务'));
            else resolve();
          });
        });
        mkdirSync(dirname(localHonchoPreference), { recursive: true });
        writeFileSync(localHonchoPreference, new Date().toISOString(), 'utf8');
        const ready: LocalMemoryInstallState = {
          status: 'ready', percent: 100, message: '本机共享记忆（Honcho / WSL）已就绪', error: null,
        };
        publishLocalMemoryState(ready);
        return ready;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        logMemory(`本机 Honcho 显式启用失败：${detail}`);
        const failed: LocalMemoryInstallState = {
          status: 'failed', percent: 0, message: '本机 Honcho 启动失败', error: detail,
        };
        publishLocalMemoryState(failed);
        return failed;
      } finally {
        localHonchoStarting = null;
      }
    })();
    return localHonchoStarting;
  };
  const stopLocalHonchoKeepers = () => {
    for (const stop of localHonchoStops.splice(0)) {
      try { stop(); } catch { /* ignore */ }
    }
  };
  ipcMain.handle('daex:local-honcho-enable', (event) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    return enableLocalHoncho();
  });
  ipcMain.handle('daex:local-honcho-disable', (event) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    try { if (existsSync(localHonchoPreference)) unlinkSync(localHonchoPreference); } catch { /* ignore */ }
    stopLocalHonchoKeepers();
    publishLocalMemoryState({
      status: 'disabled', percent: 0,
      message: '已停用本机 Honcho（使用内置 SQLite 记忆引擎）', error: null,
    });
    return localMemoryState;
  });
  ipcMain.handle('daex:local-honcho-shutdown-wsl', async (event) => {
    if (!trustedSender(event)) throw new Error('不受信任的调用来源');
    try { if (existsSync(localHonchoPreference)) unlinkSync(localHonchoPreference); } catch { /* ignore */ }
    stopLocalHonchoKeepers();
    return shutdownWslMemory();
  });

  if (honchoReady) void honchoReady.then((env) => {
    if (!server || quitting) return;
    if (!env?.['DAEX_HONCHO_API_KEY']) {
      void runMemoryRepair(false);
      return;
    }
    server.child.send({ type: 'local-honcho-ready', env }, (error) => {
      if (error) {
        logMemory('无法将本机记忆连接传给内置服务');
        void runMemoryRepair(false);
        return;
      }
      localMemoryState = { status: 'ready', percent: 100, message: '本机共享记忆已就绪', error: null };
      mainWindow?.webContents.send('daex:local-memory-status', localMemoryState);
    });
  });
  updateSplash(94, '正在打开工作台界面…');
  await createWindow();
  updateSplash(100, '启动完成');
  closeSplashWindow();
  showWindow();
  if (app.isPackaged) {
    setTimeout(() => {
      void desktopUpdater.checkForUpdates();
    }, 15_000).unref();
    setInterval(() => {
      void desktopUpdater.checkForUpdates();
    }, 30 * 60_000).unref();
  }
  tray = createTray({
    app,
    getWindow: () => mainWindow,
    showWindow,
    hideWindow: () => mainWindow?.hide(),
    onCopyMcpAddress: () => {
      if (server) clipboard.writeText(`${server.baseUrl}/api/mcp`);
    },
    onNavigate: (hash: string) => {
      if (!mainWindow) return;
      showWindow();
      void mainWindow.loadURL(
        buildHashUrl(
          hash,
          mainWindow.webContents.getURL() || server?.baseUrl || 'http://127.0.0.1:5181',
        ),
      );
    },
    onQuit: () => {
      quitting = true;
      app.quit();
    },
    iconPath,
    isDev,
  });

  // 深链：macOS 通过 open-url 事件，Windows/Linux 通过 second-instance argv。
  app.on('open-url', (event, url) => {
    event.preventDefault();
    handleDeepLink(url);
  });
}

/** 单实例：第二个实例把深链转发给第一个实例后立即退出。 */
if (!app.requestSingleInstanceLock()) {
  const forwarded = deepLinkToForward(false, process.argv);
  if (!forwarded) app.quit();
  else app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const link = deepLinkToForward(true, argv);
    showWindow();
    if (link) handleDeepLink(link);
  });

  app.whenReady().then(async () => {
    if (process.platform === 'win32') app.setAppUserModelId(isTestMode ? 'com.daex.desktop.test' : 'com.daex.desktop');
    Menu.setApplicationMenu(null);
    openSplashWindow();
    if (!isTestMode) app.setAsDefaultProtocolClient(PROTOCOL);
    // 收紧权限：默认拒绝所有敏感权限请求（摄像头/麦克风等），需要时再白名单。
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) =>
      callback(false),
    );
    await start();
  }).catch((error: unknown) => {
    closeSplashWindow();
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    try { appendFileSync(userDataPath('logs', 'desktop.log'), `${new Date().toISOString()} ${message}\n`, 'utf8'); }
    catch { /* 数据目录不可写时仍显示错误。 */ }
    dialog.showErrorBox('daxe 启动失败', message);
    app.quit();
  });

  app.on('window-all-closed', () => {
    // 托盘常驻：不在这里退出（除非用户明确退出）。
    if (process.platform !== 'darwin' && quitting) app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    else showWindow();
  });

  // 退出清理：先停 tray，再优雅关闭 server 子进程，最后保存窗口状态。
  app.on('before-quit', () => {
    quitting = true;
    saveWindowState();
  });
  app.on('will-quit', (event) => {
    if (!server) return;
    event.preventDefault();
    const running = server;
    server = null;
    void running.stop().finally(() => {
      tray?.destroy();
      tray = null;
      app.quit();
    });
  });
}

/**
 * Windows 静默更新（NSIS isSilent=true）期间 Electron 主窗口会先退出，
 * 新版本启动前有 10~25 秒空白期。起一个无黑框的原生置顶进度提示框，
 * 一旦检测到新 daxe 窗口出现（或超过 90 秒兜底）自动关闭。
 */
function launchWindowsRestartOverlay(oldPid: number): void {
  try {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
      '$f = New-Object System.Windows.Forms.Form',
      '$f.Text = "Daxe 正在更新"',
      '$f.Size = New-Object System.Drawing.Size(360,126)',
      '$f.StartPosition = "CenterScreen"',
      '$f.FormBorderStyle = "FixedDialog"',
      '$f.ControlBox = $false',
      '$f.TopMost = $true',
      '$f.BackColor = [System.Drawing.Color]::White',
      '$t = New-Object System.Windows.Forms.Label',
      '$t.Text = "正在安装更新并重启 Daxe，请稍候…"',
      '$t.Font = New-Object System.Drawing.Font("Microsoft YaHei UI",10,[System.Drawing.FontStyle]::Bold)',
      '$t.AutoSize = $false; $t.TextAlign = "MiddleCenter"',
      '$t.SetBounds(16,18,324,26)',
      '$s = New-Object System.Windows.Forms.Label',
      '$s.Text = "更新完成后将自动重新打开窗口，无需手动启动"',
      '$s.Font = New-Object System.Drawing.Font("Microsoft YaHei UI",8.5)',
      '$s.ForeColor = [System.Drawing.Color]::FromArgb(100,116,139)',
      '$s.AutoSize = $false; $s.TextAlign = "MiddleCenter"',
      '$s.SetBounds(16,46,324,22)',
      '$p = New-Object System.Windows.Forms.ProgressBar',
      '$p.Style = "Marquee"; $p.MarqueeAnimationSpeed = 28',
      '$p.SetBounds(28,78,300,14)',
      '$f.Controls.AddRange(@($t,$s,$p))',
      `$started = [DateTime]::UtcNow; $oldPid = ${Math.floor(oldPid)}`,
      '$timer = New-Object System.Windows.Forms.Timer; $timer.Interval = 500',
      '$timer.Add_Tick({',
      '  if (([DateTime]::UtcNow - $started).TotalSeconds -gt 90) { $timer.Stop(); $f.Close(); return }',
      '  $newWin = Get-Process -Name daxe -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $oldPid -and $_.MainWindowHandle -ne 0 }',
      '  if ($newWin) { $timer.Stop(); $f.Close() }',
      '})',
      '$timer.Start()',
      '[void]$f.ShowDialog()',
    ].join('; ');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.unref();
  } catch { /* 提示框为纯体验增强，失败不得阻断正常更新重启 */ }
}
