import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

/**
 * 桌面端增量更新（基于 electron-updater + NSIS blockmap 差量下载）。
 *
 * - 远端释放目录托管 latest.yml + daxe-<version>-x64-setup.exe + .blockmap；
 * - NsisUpdater 会自动拉取远端 .blockmap 对比本地安装块的哈希，仅通过 HTTP Range 下载差异块；
 * - 未打包开发态返回 unsupported 状态，不触发网络请求。
 */

export const DEFAULT_UPDATE_FEED_URL = 'https://www.daxe.online/releases/';
export const DEFAULT_UPDATER_CACHE_DIR_NAME = '@daexdesktop-updater';

export type BlockmapReconcileResult =
  | 'skipped'
  | 'missing'
  | 'valid'
  | 'pruned-no-installer'
  | 'pruned-corrupt'
  | 'pruned-size-mismatch';

export interface UpdaterLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug?(...args: unknown[]): void;
}

export type UpdateStatusKind =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'unsupported'
  | 'error';

export interface UpdateProgress {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

export interface DesktopUpdateState {
  status: UpdateStatusKind;
  currentVersion: string;
  availableVersion: string | null;
  releaseNotes: string | null;
  feedUrl: string;
  incremental: boolean;
  progress: UpdateProgress | null;
  error: string | null;
  checkedAt: string | null;
}

export interface AutoUpdaterLike {
  autoDownload: boolean;
  disableDifferentialDownload?: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade?: boolean;
  logger?: UpdaterLogger | null;
  setFeedURL(options: { provider: 'generic'; url: string }): void;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- electron-updater 各事件 payload 不同
  on(event: string, listener: (...args: any[]) => void): unknown;
}

export interface DesktopUpdaterOptions {
  currentVersion: string;
  isPackaged: boolean;
  feedUrl?: string;
  cacheDir?: string | null;
  updater?: AutoUpdaterLike;
  onStateChange?: (state: DesktopUpdateState) => void;
}

/** 解析 Windows 下 electron-updater 缓存目录（与 app-update.yml 的 updaterCacheDirName 对齐）。 */
export function resolveUpdaterCacheDir(options: {
  resourcesPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
} = {}): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;
  const env = options.env ?? process.env;
  const localAppData = env['LOCALAPPDATA']?.trim();
  if (!localAppData) return null;
  let dirName = DEFAULT_UPDATER_CACHE_DIR_NAME;
  if (options.resourcesPath) {
    try {
      const yml = readFileSync(join(options.resourcesPath, 'app-update.yml'), 'utf8');
      const match = /^updaterCacheDirName:\s*['"]?([^'"\r\n]+)['"]?\s*$/m.exec(yml);
      if (match?.[1]?.trim()) dirName = match[1].trim();
    } catch { /* 无 app-update.yml 时回退默认目录名 */ }
  }
  return join(localAppData, dirName);
}

/**
 * 下载前核对本地缓存的 current.blockmap 与 installer.exe 是否一致：
 * 手动运行安装包覆盖升级会刷新 installer.exe 但保留旧版本的 current.blockmap，
 * 若不清理，electron-updater 会按错位块映射拼装出坏包、SHA-512 校验失败后再回退全量下载。
 * 清理错位/损坏的 current.blockmap 后，electron-updater 会自动从官网拉取当前版本正确的 .blockmap 走真实增量下载。
 */
export function reconcileUpdaterBlockmapCache(cacheDir?: string | null): BlockmapReconcileResult {
  if (!cacheDir) return 'skipped';
  const blockmapPath = join(cacheDir, 'current.blockmap');
  if (!existsSync(blockmapPath)) return 'missing';

  const prune = () => {
    try { unlinkSync(blockmapPath); } catch { /* 清理失败不阻断更新 */ }
  };

  const installerPath = join(cacheDir, 'installer.exe');
  if (!existsSync(installerPath)) {
    prune();
    return 'pruned-no-installer';
  }

  let expectedSize: number;
  try {
    const parsed = JSON.parse(gunzipSync(readFileSync(blockmapPath)).toString('utf8')) as {
      files?: Array<{ offset?: unknown; sizes?: unknown; checksums?: unknown }>;
    };
    const file = Array.isArray(parsed?.files) ? parsed.files[0] : undefined;
    if (
      !file
      || typeof file.offset !== 'number'
      || !Number.isFinite(file.offset)
      || file.offset < 0
      || !Array.isArray(file.sizes)
      || !Array.isArray(file.checksums)
      || file.sizes.length === 0
      || file.sizes.length !== file.checksums.length
    ) {
      prune();
      return 'pruned-corrupt';
    }
    let dataBytes = 0;
    for (const size of file.sizes) {
      if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
        prune();
        return 'pruned-corrupt';
      }
      dataBytes += size;
    }
    expectedSize = file.offset + dataBytes;
  } catch {
    prune();
    return 'pruned-corrupt';
  }

  try {
    const installerSize = statSync(installerPath).size;
    if (installerSize !== expectedSize) {
      prune();
      return 'pruned-size-mismatch';
    }
  } catch {
    prune();
    return 'pruned-no-installer';
  }

  return 'valid';
}

function isDifferentialFallbackLog(args: unknown[]): boolean {
  return args.some((item) => /Cannot download differentially,\s*fallback to full download/i.test(String(item ?? '')));
}

/** 校验更新源 URL：仅允许 https，或本机回环 http（供本地验收测试）。 */
export function resolveUpdateFeedUrl(raw?: string): string {
  const candidate = (raw ?? '').trim() || DEFAULT_UPDATE_FEED_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('更新源地址无效');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('更新源仅支持 HTTPS 或本机回环 HTTP');
  }
  return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`;
}

function normalizeReleaseNotes(notes: unknown): string | null {
  if (typeof notes === 'string') return notes.trim() || null;
  if (Array.isArray(notes)) {
    const joined = notes
      .map((item) => (typeof item === 'object' && item && 'note' in item ? String((item as { note?: unknown }).note ?? '') : ''))
      .filter(Boolean)
      .join('\n\n');
    return joined.trim() || null;
  }
  return null;
}

function updateErrorMessage(error: unknown, downloading: boolean): string {
  const code = (error as { code?: string } | null)?.code ?? '';
  if (code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' || (error instanceof Error && /latest\.yml.*404/s.test(error.message))) {
    return '官网更新信息暂不可用。请稍后重试，或前往官网下载安装包。';
  }
  return downloading
    ? '更新下载失败。请检查网络后重试，或前往官网下载安装包。'
    : '暂时无法检查更新。请检查网络后重试。';
}

export class DesktopUpdater {
  private state: DesktopUpdateState;
  private readonly isPackaged: boolean;
  private readonly cacheDir: string | null;
  private readonly updater: AutoUpdaterLike | undefined;
  private readonly onStateChange?: (state: DesktopUpdateState) => void;
  private initialized = false;
  private expectedFullBytes: number | null = null;

  constructor(options: DesktopUpdaterOptions) {
    this.isPackaged = options.isPackaged;
    this.cacheDir = options.cacheDir ?? null;
    this.updater = options.updater;
    this.onStateChange = options.onStateChange;
    const feedUrl = resolveUpdateFeedUrl(options.feedUrl);
    this.state = {
      status: options.isPackaged ? 'idle' : 'unsupported',
      currentVersion: options.currentVersion,
      availableVersion: null,
      releaseNotes: null,
      feedUrl,
      incremental: true,
      progress: null,
      error: options.isPackaged ? null : '当前为本地开发预览模式；打包安装版支持从官网增量更新。',
      checkedAt: null,
    };
  }

  getState(): DesktopUpdateState {
    return {
      ...this.state,
      progress: this.state.progress ? { ...this.state.progress } : null,
    };
  }

  private setState(patch: Partial<DesktopUpdateState>): DesktopUpdateState {
    this.state = { ...this.state, ...patch };
    const snapshot = this.getState();
    this.onStateChange?.(snapshot);
    return snapshot;
  }

  private ensureInitialized(): AutoUpdaterLike {
    if (!this.isPackaged || !this.updater) {
      throw new Error('当前为开发预览模式，仅打包安装版支持自动增量更新');
    }
    if (this.initialized) return this.updater;

    const u = this.updater;
    u.autoDownload = false;
    u.disableDifferentialDownload = false;
    u.autoInstallOnAppQuit = true;
    const baseLogger = u.logger ?? console;
    u.logger = {
      info: (...args: unknown[]) => baseLogger.info(...args),
      warn: (...args: unknown[]) => {
        if (isDifferentialFallbackLog(args) && this.state.incremental) {
          this.setState({ incremental: false });
        }
        baseLogger.warn(...args);
      },
      error: (...args: unknown[]) => {
        if (isDifferentialFallbackLog(args) && this.state.incremental) {
          this.setState({ incremental: false });
        }
        baseLogger.error(...args);
      },
      ...(baseLogger.debug ? { debug: (...args: unknown[]) => baseLogger.debug?.(...args) } : {}),
    };
    u.setFeedURL({ provider: 'generic', url: this.state.feedUrl });

    u.on('checking-for-update', () => {
      this.setState({ status: 'checking', error: null, progress: null });
    });

    u.on('update-available', (info: { version?: string; releaseNotes?: unknown; files?: Array<{ size?: number }> } | undefined) => {
      const fullSize = Array.isArray(info?.files) && typeof info.files[0]?.size === 'number' && info.files[0].size > 0
        ? info.files[0].size
        : null;
      this.expectedFullBytes = fullSize;
      this.setState({
        status: 'available',
        availableVersion: info?.version ?? null,
        releaseNotes: normalizeReleaseNotes(info?.releaseNotes),
        incremental: true,
        error: null,
        progress: null,
        checkedAt: new Date().toISOString(),
      });
    });

    u.on('update-not-available', () => {
      this.expectedFullBytes = null;
      this.setState({
        status: 'not-available',
        availableVersion: null,
        releaseNotes: null,
        error: null,
        progress: null,
        checkedAt: new Date().toISOString(),
      });
    });

    u.on('download-progress', (info: { percent?: number; transferred?: number; total?: number; bytesPerSecond?: number } | undefined) => {
      const total = Number(info?.total ?? 0);
      const fellBackToFull = this.expectedFullBytes !== null
        && total > 0
        && total >= Math.floor(this.expectedFullBytes * 0.99);
      this.setState({
        status: 'downloading',
        incremental: fellBackToFull ? false : this.state.incremental,
        error: null,
        progress: {
          percent: Math.max(0, Math.min(100, Number(info?.percent ?? 0))),
          transferred: Number(info?.transferred ?? 0),
          total,
          bytesPerSecond: Number(info?.bytesPerSecond ?? 0),
        },
      });
    });

    u.on('update-downloaded', (info: { version?: string; releaseNotes?: unknown } | undefined) => {
      this.setState({
        status: 'downloaded',
        availableVersion: info?.version ?? this.state.availableVersion,
        releaseNotes: normalizeReleaseNotes(info?.releaseNotes) ?? this.state.releaseNotes,
        error: null,
        progress: this.state.progress ? { ...this.state.progress, percent: 100 } : null,
      });
    });

    u.on('error', (err: unknown) => {
      console.warn('Desktop update failed', err);
      this.setState({
        status: 'error',
        error: updateErrorMessage(err, this.state.status === 'downloading'),
        checkedAt: new Date().toISOString(),
      });
    });

    this.initialized = true;
    return u;
  }

  async checkForUpdates(): Promise<DesktopUpdateState> {
    if (!this.isPackaged || ['checking', 'downloading', 'downloaded'].includes(this.state.status)) return this.getState();
    const u = this.ensureInitialized();
    try {
      this.setState({ status: 'checking', error: null });
      await u.checkForUpdates();
    } catch (err) {
      if (this.state.status !== 'error') {
        this.setState({
          status: 'error',
          error: updateErrorMessage(err, false),
          checkedAt: new Date().toISOString(),
        });
      }
    }
    return this.getState();
  }

  async downloadUpdate(): Promise<DesktopUpdateState> {
    if (!this.isPackaged || this.state.status !== 'available') return this.getState();
    const u = this.ensureInitialized();
    const reconciled = reconcileUpdaterBlockmapCache(this.cacheDir);
    if (reconciled.startsWith('pruned-')) {
      console.info(`[updater] 已清理失配的本地块映射（${reconciled}），将从更新源拉取匹配版本的 blockmap 执行增量更新`);
    }
    try {
      this.setState({
        status: 'downloading',
        incremental: true,
        error: null,
        progress: this.state.progress ?? { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
      });
      await u.downloadUpdate();
    } catch (err) {
      if (this.getState().status !== 'error') {
        this.setState({
          status: 'error',
          error: updateErrorMessage(err, true),
        });
      }
    }
    return this.getState();
  }

  /**
   * 下载完成后安装并重启。
   *
   * 走静默安装（isSilent=true）而不是弹出安装向导：
   * 1) 自动更新时用户已经在应用里确认过，再走一遍向导没有必要；
   * 2) 向导里有「本地记忆」等自定义页，更新场景下无人值守，弹窗会卡住更新，
   *    之前就出现过装到一半、安装目录缺文件（resources/web、Uninstall daxe.exe）的情况。
   * isForceRunAfter=true 保证装完自动拉起新版本，用户不用再手动启动。
   */
  installUpdate(): void {
    if (!this.isPackaged || this.state.status !== 'downloaded' || !this.updater) {
      throw new Error('尚未下载完成新版本安装包');
    }
    this.setState({ status: 'installing' });
    this.updater.quitAndInstall(true, true);
  }
}
