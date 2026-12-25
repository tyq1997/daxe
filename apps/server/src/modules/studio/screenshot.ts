/**
 * TAN-11267：Studio 预览截图引擎。
 *
 * 两条通道：
 * - 桌面壳原生：经渲染进程 `window.daexDesktop.studioCaptureRect(rect)`，或由
 *   内置 server 经 child_process IPC 请求主进程截当前 mainWindow 视口；
 * - 无头降级：Playwright 启动独立的临时 userDataDir + headless context 加载
 *   代理预览 URL，单次任务结束即关闭并回收浏览器与临时目录。
 */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import { readStudioPngSize, STUDIO_SCREENSHOT_MAX_BYTES } from './png.ts';
import {
  normalizeStudioSessionId,
  STUDIO_SCREENSHOT_MAX_TTL_MS,
  STUDIO_SCREENSHOT_MIN_TTL_MS,
  type StudioScreenshotAssetMeta,
  type StudioScreenshotAssetStore,
} from './screenshot-assets.ts';

export const DEFAULT_STUDIO_VIEWPORT = { width: 1280, height: 720 } as const;
export const DEFAULT_STUDIO_CAPTURE_TIMEOUT_MS = 15_000;
export const DEFAULT_STUDIO_NATIVE_TIMEOUT_MS = 2_500;

const STUDIO_VIEWPORT_MAX_DIMENSION = 8_192;
const STUDIO_VIEWPORT_MAX_PIXELS = 16_777_216;

export const StudioViewportSchema = z
  .object({
    width: z.number().int().min(1).max(STUDIO_VIEWPORT_MAX_DIMENSION),
    height: z.number().int().min(1).max(STUDIO_VIEWPORT_MAX_DIMENSION),
  })
  .strict()
  .refine((value) => value.width * value.height <= STUDIO_VIEWPORT_MAX_PIXELS, '视口像素总量过大');
export type StudioViewport = z.infer<typeof StudioViewportSchema>;

/** 与 desktop 端 StudioCaptureRect/StudioScreenshotRectSchema 对齐的入参形状。 */
export const StudioCaptureRectSchema = z
  .object({
    x: z.number().finite().min(0).max(16_384),
    y: z.number().finite().min(0).max(16_384),
    width: z.number().finite().positive().max(16_384),
    height: z.number().finite().positive().max(16_384),
  })
  .strict();
export type StudioCaptureRect = z.infer<typeof StudioCaptureRectSchema>;

export const STUDIO_CAPTURE_CHANNELS = ['auto', 'desktop-native', 'playwright-headless'] as const;
export type StudioCaptureChannelPreference = (typeof STUDIO_CAPTURE_CHANNELS)[number];

export const StudioPreviewCaptureBodySchema = z
  .object({
    url: z.string().trim().min(1).max(4096),
    viewport: StudioViewportSchema.optional(),
    fullPage: z.boolean().optional(),
    selector: z.string().trim().min(1).max(2000).optional(),
    rect: StudioCaptureRectSchema.optional(),
    timeoutMs: z.number().int().min(500).max(60_000).optional(),
    channel: z.enum(STUDIO_CAPTURE_CHANNELS).optional(),
    ttlMs: z.number().int().min(STUDIO_SCREENSHOT_MIN_TTL_MS).max(STUDIO_SCREENSHOT_MAX_TTL_MS).optional(),
  })
  .strict();
export type StudioPreviewCaptureBody = z.infer<typeof StudioPreviewCaptureBodySchema>;

export const StudioNativeUploadBodySchema = z
  .object({
    pngBase64: z
      .string()
      .min(12)
      .max(Math.ceil(STUDIO_SCREENSHOT_MAX_BYTES / 3) * 4 + 32),
    capturedAt: z.string().trim().min(1).max(64).optional(),
    sourceUrl: z.string().trim().min(1).max(4096).optional(),
    rect: StudioCaptureRectSchema.optional(),
    viewport: StudioViewportSchema.optional(),
    fullPage: z.boolean().optional(),
    selector: z.string().trim().min(1).max(2000).optional(),
    ttlMs: z.number().int().min(STUDIO_SCREENSHOT_MIN_TTL_MS).max(STUDIO_SCREENSHOT_MAX_TTL_MS).optional(),
  })
  .strict();
export type StudioNativeUploadBody = z.infer<typeof StudioNativeUploadBodySchema>;

/** 只允许 http(s) 预览 URL，拒绝 file:/javascript:/data: 与带凭据的 URL。 */
export function normalizeStudioPreviewUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) {
    throw appError('VALIDATION_ERROR', '预览 URL 无效');
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw appError('VALIDATION_ERROR', '预览 URL 无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw appError('VALIDATION_ERROR', '预览 URL 仅支持 http/https');
  }
  if (parsed.username || parsed.password) {
    throw appError('VALIDATION_ERROR', '预览 URL 不能携带用户名/密码');
  }
  return parsed.toString();
}

export type PlaywrightBrowserChannel = 'bundled' | 'chrome' | 'msedge';

export interface PlaywrightCaptureOptions {
  url: string;
  viewport?: StudioViewport;
  fullPage?: boolean;
  selector?: string;
  timeoutMs?: number;
  /** 测试注入：隔离 userDataDir 的父目录（默认 os.tmpdir()/daex-studio-playwright）。 */
  userDataRoot?: string;
  /** 测试/诊断用；默认 bundled → chrome → msedge。 */
  channels?: PlaywrightBrowserChannel[];
  /** 测试可采集浏览器进程号以验证无残留。 */
  collectDiagnostics?: boolean;
}

export interface PlaywrightCaptureDiagnostics {
  browserChannel: PlaywrightBrowserChannel;
  browserPid?: number;
  processIds: number[];
  profileDirs: string[];
  profilesRemoved: boolean;
  browserClosed: boolean;
  forcedKill: boolean;
  durationMs: number;
}

export interface PlaywrightCaptureResult {
  png: Buffer;
  width: number;
  height: number;
  url: string;
  title: string;
  viewport: StudioViewport;
  fullPage: boolean;
  selector?: string;
  diagnostics?: PlaywrightCaptureDiagnostics;
}

function timeoutFrom(value: number | undefined): number {
  if (value === undefined) return DEFAULT_STUDIO_CAPTURE_TIMEOUT_MS;
  if (!Number.isFinite(value) || value < 500 || value > 60_000) {
    throw appError('VALIDATION_ERROR', 'timeoutMs 必须在 500..60000 之间');
  }
  return Math.floor(value);
}

function parseWith<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    throw appError('VALIDATION_ERROR', `${path}${issue?.message ?? '输入无效'}`);
  }
  return parsed.data;
}

function browserChannelsFrom(options: PlaywrightCaptureOptions): PlaywrightBrowserChannel[] {
  if (options.channels?.length) return options.channels;
  const configured = process.env['DAEX_STUDIO_PLAYWRIGHT_CHANNEL']?.trim().toLowerCase();
  if (configured === 'bundled' || configured === 'chromium') return ['bundled'];
  if (configured === 'chrome' || configured === 'msedge') return [configured];
  return ['bundled', 'chrome', 'msedge'];
}

function isMissingBrowserError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Executable doesn't exist|Chromium distribution .* is not found|Failed to launch because of missing executable|Looks like Playwright/i.test(message);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms);
    timer.unref?.();
  });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function terminateProcessTree(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // 进程已不存在。
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // 没有独立进程组。
  }
}

async function removeProfileDirs(dirs: readonly string[]): Promise<boolean> {
  let allRemoved = true;
  for (const dir of dirs) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // 下面复查并返回是否真的清掉了。
    }
    if (existsSync(dir)) allRemoved = false;
  }
  return allRemoved;
}

/**
 * 使用 Playwright 在隔离的持久化上下文（独立临时 userDataDir、headless）截图。
 * 每个临时目录、浏览器实例在单次调用结束前都会关闭/删除。
 */
export async function captureWithPlaywright(options: PlaywrightCaptureOptions): Promise<PlaywrightCaptureResult> {
  const startedAt = Date.now();
  const url = normalizeStudioPreviewUrl(options.url);
  let viewport: StudioViewport = DEFAULT_STUDIO_VIEWPORT;
  if (options.viewport !== undefined) {
    const parsed = StudioViewportSchema.safeParse(options.viewport);
    if (!parsed.success) throw appError('VALIDATION_ERROR', 'viewport 必须为正整数尺寸，且不能过大');
    viewport = parsed.data;
  }
  const timeoutMs = timeoutFrom(options.timeoutMs);
  const selector = options.selector?.trim();
  if (options.selector !== undefined && (!selector || selector.length > 2000)) {
    throw appError('VALIDATION_ERROR', 'selector 必须为 1..2000 字符');
  }
  const fullPage = options.fullPage === true;
  const channels = browserChannelsFrom(options);
  const root = resolve(options.userDataRoot ?? join(tmpdir(), 'daex-studio-playwright'));
  await mkdir(root, { recursive: true });

  const profileDirs: string[] = [];
  let context: BrowserContext | null = null;
  let browserChannel: PlaywrightBrowserChannel = channels[0]!;
  let page: Page | null = null;
  let browserPid: number | undefined;
  let processIds: number[] = [];
  let primaryError: unknown;
  let shot: { png: Buffer; url: string; title: string } | null = null;
  let browserClosed = false;
  let forcedKill = false;
  let profilesRemoved = false;

  try {
    for (let index = 0; index < channels.length; index += 1) {
      const channel = channels[index]!;
      const profileDir = await mkdtemp(join(root, 'profile-'));
      profileDirs.push(profileDir);
      try {
        context = await chromium.launchPersistentContext(profileDir, {
          headless: true,
          timeout: timeoutMs,
          viewport,
          ...(channel === 'bundled' ? {} : { channel }),
          acceptDownloads: false,
        });
        browserChannel = channel;
        break;
      } catch (error) {
        const canFallback = index < channels.length - 1 && isMissingBrowserError(error);
        if (!canFallback) break;
        // 该浏览器发行版不存在；清掉这个空目录后用下一个候选重试。
        await rm(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
      }
    }
    if (!context) {
      throw appError(
        'SERVICE_UNAVAILABLE',
        '没有可用的 Chromium/Chrome/Edge 供 Playwright 使用；请运行 `pnpm exec playwright install chromium` 或设置 DAEX_STUDIO_PLAYWRIGHT_CHANNEL',
      );
    }
    context.setDefaultTimeout(timeoutMs);
    context.setDefaultNavigationTimeout(timeoutMs);
    const browser = context.browser();
    if (browser) {
      try {
        const cdp = await browser.newBrowserCDPSession();
        const info = (await cdp.send('SystemInfo.getProcessInfo')) as {
          processInfo?: Array<{ id?: unknown; type?: unknown }>;
        };
        const ids = Array.isArray(info.processInfo)
          ? info.processInfo.map((item) => item.id).filter((id): id is number => typeof id === 'number')
          : [];
        processIds = ids;
        browserPid = Array.isArray(info.processInfo)
          ? info.processInfo.find((item) => item.type === 'browser')?.id as number | undefined
          : undefined;
        await cdp.detach().catch(() => undefined);
      } catch {
        // 拿不到进程号不影响截图；正常 close 仍会回收浏览器。
      }
    }
    page = context.pages()[0] ?? await context.newPage();
    page.setDefaultTimeout(timeoutMs);
    try {
      await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
      // 等两帧让首屏 painting 完成，避免截到空白/半渲染画面。
      await page
        .evaluate(() => new Promise<void>((done) => {
          const raf = (globalThis as unknown as { requestAnimationFrame?: (callback: () => void) => number })
            .requestAnimationFrame;
          if (typeof raf === 'function') raf(() => raf(() => done()));
          else setTimeout(done, 32);
        }))
        .catch(() => undefined);
      let png: Buffer;
      if (selector) {
        const target = page.locator(selector).first();
        await target.waitFor({ state: 'visible', timeout: timeoutMs });
        png = await target.screenshot({ type: 'png', timeout: timeoutMs });
      } else {
        png = await page.screenshot({ type: 'png', fullPage, timeout: timeoutMs });
      }
      readStudioPngSize(png);
      shot = { png, url: page.url(), title: await page.title().catch(() => '') };
    } catch (error) {
      if (error instanceof Error && 'statusCode' in error) throw error;
      const message = (error instanceof Error ? error.message : String(error)).split('\n')[0]?.slice(0, 400) ?? '未知错误';
      throw appError('INTERNAL', `Playwright 截图失败：${message}`);
    }
  } catch (error) {
    primaryError = error;
  } finally {
    if (context) {
      const closing = context.close().then(
        () => true,
        () => false,
      );
      let closed = await Promise.race([closing, delay(10_000).then(() => false)]);
      if (!closed) {
        forcedKill = true;
        if (browserPid) terminateProcessTree(browserPid);
        closed = await Promise.race([closing, delay(3_000).then(() => false)]);
      }
      browserClosed = closed;
      try {
        const browser = context.browser();
        if (browser?.isConnected()) await browser.close().catch(() => undefined);
      } catch {
        // 上下文已关闭。
      }
    }
    const tracked = processIds.length ? processIds : browserPid !== undefined ? [browserPid] : [];
    if (tracked.length) {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && tracked.some(pidAlive)) await delay(100);
      const alive = tracked.filter(pidAlive);
      if (alive.length) {
        forcedKill = true;
        for (const pid of alive) terminateProcessTree(pid);
        await delay(300);
      }
      if (browserPid !== undefined && !pidAlive(browserPid)) browserClosed = true;
    }
    profilesRemoved = await removeProfileDirs(profileDirs);
  }

  if (primaryError) throw primaryError;
  if (!shot) throw appError('INTERNAL', 'Playwright 未返回截图');
  if (!profilesRemoved) throw appError('INTERNAL', 'Playwright 临时 userDataDir 清理失败');
  if (trackedPidsAlive(browserPid, processIds)) throw appError('INTERNAL', 'Playwright 浏览器进程未完全退出');
  const size = readStudioPngSize(shot.png);
  return {
    png: shot.png,
    width: size.width,
    height: size.height,
    url: shot.url,
    title: shot.title,
    viewport,
    fullPage: selector ? false : fullPage,
    ...(selector ? { selector } : {}),
    ...(options.collectDiagnostics
      ? {
          diagnostics: {
            browserChannel,
            ...(browserPid !== undefined ? { browserPid } : {}),
            processIds,
            profileDirs,
            profilesRemoved,
            browserClosed,
            forcedKill,
            durationMs: Date.now() - startedAt,
          },
        }
      : {}),
  };
}

function trackedPidsAlive(browserPid: number | undefined, processIds: readonly number[]): boolean {
  if (browserPid !== undefined && pidAlive(browserPid)) return true;
  return processIds.some(pidAlive);
}

// ---------------------------------------------------------------------------
// 内置 server ↔ Electron 主进程的原生截图通道（child_process IPC）
// ---------------------------------------------------------------------------

const DESKTOP_CAPTURE_REQUEST = 'daex:studio-native-capture';
const DESKTOP_CAPTURE_RESULT = 'daex:studio-native-capture-result';

export interface NativeStudioCaptureFrame {
  png: Buffer;
  width: number;
  height: number;
}

export type NativeStudioCaptureFn = (rect: StudioCaptureRect) => Promise<NativeStudioCaptureFrame | null>;

interface PendingNativeCapture {
  resolve: (frame: NativeStudioCaptureFrame | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingNativeCaptures = new Map<string, PendingNativeCapture>();
let nativeCaptureListenerInstalled = false;

function installNativeCaptureListener(): void {
  if (nativeCaptureListenerInstalled) return;
  nativeCaptureListenerInstalled = true;
  process.on('message', (message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const reply = message as { type?: unknown; id?: unknown; ok?: unknown; pngBase64?: unknown };
    if (reply.type !== DESKTOP_CAPTURE_RESULT || typeof reply.id !== 'string') return;
    const pending = pendingNativeCaptures.get(reply.id);
    if (!pending) return;
    pendingNativeCaptures.delete(reply.id);
    clearTimeout(pending.timer);
    if (reply.ok !== true || typeof reply.pngBase64 !== 'string') {
      pending.resolve(null);
      return;
    }
    try {
      const png = Buffer.from(reply.pngBase64, 'base64');
      if (!png.length || png.length > STUDIO_SCREENSHOT_MAX_BYTES || png.toString('base64') !== reply.pngBase64) {
        pending.resolve(null);
        return;
      }
      const size = readStudioPngSize(png);
      pending.resolve({ png, ...size });
    } catch {
      pending.resolve(null);
    }
  });
}

export function desktopNativeCaptureAvailable(): boolean {
  return (
    process.env['DAEX_DESKTOP'] === '1' &&
    typeof process.send === 'function' &&
    process.connected !== false
  );
}

/**
 * 内置 server 请求 Electron 主进程截取当前主窗口视口内的 rect。
 * 不可用/超时/窗口隐藏/失败时返回 null，由调用方自动降级 Playwright。
 */
export async function requestDesktopNativeCapture(
  rect: StudioCaptureRect,
  timeoutMs = DEFAULT_STUDIO_NATIVE_TIMEOUT_MS,
): Promise<NativeStudioCaptureFrame | null> {
  if (!desktopNativeCaptureAvailable() || typeof process.send !== 'function') return null;
  installNativeCaptureListener();
  const id = randomUUID();
  return new Promise<NativeStudioCaptureFrame | null>((resolveCapture) => {
    const timer = setTimeout(() => {
      pendingNativeCaptures.delete(id);
      resolveCapture(null);
    }, timeoutMs);
    timer.unref?.();
    pendingNativeCaptures.set(id, { resolve: resolveCapture, timer });
    try {
      process.send!(
        { type: DESKTOP_CAPTURE_REQUEST, id, rect },
        (error: Error | null) => {
          if (!error) return;
          if (!pendingNativeCaptures.delete(id)) return;
          clearTimeout(timer);
          resolveCapture(null);
        },
      );
    } catch {
      pendingNativeCaptures.delete(id);
      clearTimeout(timer);
      resolveCapture(null);
    }
  });
}

// ---------------------------------------------------------------------------
// 自动通道选择 + 临时资产落盘
// ---------------------------------------------------------------------------

export interface StudioScreenshotServiceOptions {
  nativeCapture?: NativeStudioCaptureFn;
  headlessCapture?: (options: PlaywrightCaptureOptions) => Promise<PlaywrightCaptureResult>;
  now?: () => number;
}

export interface StudioPreviewCaptureRequest extends StudioPreviewCaptureBody {
  sessionId: string;
}

/**
 * Studio 截图的统一服务入口（后续 MCP studio_capture_preview / 路由 / UI 复用）：
 * 1. 自动模式且提供 rect 时优先请求桌面原生；失败/窗口不可见/纯 Web 自动降级；
 * 2. 只有无头通道时强制 Playwright（后台轮巡、纯 Web）。
 */
export class StudioScreenshotService {
  readonly assets: StudioScreenshotAssetStore;
  private readonly nativeCapture: NativeStudioCaptureFn;
  private readonly headlessCapture: (options: PlaywrightCaptureOptions) => Promise<PlaywrightCaptureResult>;
  private readonly now: () => number;

  constructor(
    assets: StudioScreenshotAssetStore,
    options: StudioScreenshotServiceOptions = {},
  ) {
    this.assets = assets;
    this.nativeCapture = options.nativeCapture ?? requestDesktopNativeCapture;
    this.headlessCapture = options.headlessCapture ?? captureWithPlaywright;
    this.now = options.now ?? Date.now;
  }

  async capturePreview(input: StudioPreviewCaptureRequest): Promise<StudioScreenshotAssetMeta> {
    const sessionId = normalizeStudioSessionId(input.sessionId);
    const bodyInput: Record<string, unknown> = { ...input };
    delete bodyInput['sessionId'];
    const body = parseWith(StudioPreviewCaptureBodySchema, bodyInput);
    const url = normalizeStudioPreviewUrl(body.url);
    const channel = body.channel ?? 'auto';
    if (channel === 'desktop-native' && !body.rect) {
      throw appError('VALIDATION_ERROR', 'desktop-native 通道必须提供 rect（主窗口视口内）');
    }
    if (channel !== 'playwright-headless' && body.rect) {
      try {
        const frame = await this.nativeCapture(body.rect);
        if (frame?.png?.length) {
          // 主进程已保证画面来自当前视口；这里再校验 PNG 尺寸，防止 IPC 数据损坏。
          readStudioPngSize(frame.png);
          return await this.assets.save({
            sessionId,
            channel: 'desktop-native',
            png: frame.png,
            capturedAt: new Date(this.now()).toISOString(),
            sourceUrl: url,
            rect: body.rect,
            ...(body.viewport ? { viewport: body.viewport } : {}),
            ...(body.fullPage !== undefined ? { fullPage: body.fullPage } : {}),
            ...(body.selector ? { selector: body.selector } : {}),
            ...(body.ttlMs !== undefined ? { ttlMs: body.ttlMs } : {}),
          });
        }
      } catch (error) {
        if (channel === 'desktop-native') {
          throw appError('SERVICE_UNAVAILABLE', `桌面原生截图不可用：${(error as Error).message}`);
        }
        // auto：主进程不可用/窗口隐藏/矩形被拒，继续走 Playwright。
      }
      if (channel === 'desktop-native') {
        throw appError('SERVICE_UNAVAILABLE', '桌面原生截图不可用（窗口未打开、不可见或不在桌面壳内）');
      }
    }
    const result = await this.headlessCapture({
      url,
      ...(body.viewport ? { viewport: body.viewport } : {}),
      ...(body.fullPage !== undefined ? { fullPage: body.fullPage } : {}),
      ...(body.selector ? { selector: body.selector } : {}),
      ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
    });
    readStudioPngSize(result.png);
    return this.assets.save({
      sessionId,
      channel: 'playwright-headless',
      png: result.png,
      capturedAt: new Date(this.now()).toISOString(),
      sourceUrl: result.url || url,
      viewport: result.viewport,
      fullPage: result.fullPage,
      ...(result.selector ? { selector: result.selector } : {}),
      ...(body.ttlMs !== undefined ? { ttlMs: body.ttlMs } : {}),
    });
  }

  async uploadNative(input: StudioNativeUploadBody & { sessionId: string }): Promise<StudioScreenshotAssetMeta> {
    const sessionId = normalizeStudioSessionId(input.sessionId);
    const bodyInput: Record<string, unknown> = { ...input };
    delete bodyInput['sessionId'];
    const body = parseWith(StudioNativeUploadBodySchema, bodyInput);
    const raw = body.pngBase64.replace(/^data:image\/png;base64,/i, '');
    const png = Buffer.from(raw, 'base64');
    if (!png.length || png.length > STUDIO_SCREENSHOT_MAX_BYTES || png.toString('base64') !== raw) {
      throw appError('VALIDATION_ERROR', 'pngBase64 不是有效的 PNG Base64');
    }
    readStudioPngSize(png);
    const sourceUrl = body.sourceUrl ? normalizeStudioPreviewUrl(body.sourceUrl) : undefined;
    return this.assets.save({
      sessionId,
      channel: 'desktop-native',
      png,
      ...(body.capturedAt ? { capturedAt: body.capturedAt } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(body.rect ? { rect: body.rect } : {}),
      ...(body.viewport ? { viewport: body.viewport } : {}),
      ...(body.fullPage !== undefined ? { fullPage: body.fullPage } : {}),
      ...(body.selector ? { selector: body.selector } : {}),
      ...(body.ttlMs !== undefined ? { ttlMs: body.ttlMs } : {}),
    });
  }
}
