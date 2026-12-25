/**
 * TAN-11267：Studio 临时截图资产（有会话归属、自动过期清理）。
 *
 * 存储布局：`<root>/<sha256(sessionId)>/<assetId>.png` + `<assetId>.json`。
 * 目录名只由哈希组成；读取时还会校验元数据里的 sessionId，因此跨会话拿到
 * assetId 也无法读取别人的截图。
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { appError } from '../../http/errors.ts';
import { readStudioPngSize, STUDIO_SCREENSHOT_MAX_BYTES } from './png.ts';

export const STUDIO_SCREENSHOT_CHANNELS = ['desktop-native', 'playwright-headless'] as const;
export type StudioScreenshotChannel = (typeof STUDIO_SCREENSHOT_CHANNELS)[number];

export const STUDIO_SCREENSHOT_DEFAULT_TTL_MS = 60 * 60_000;
export const STUDIO_SCREENSHOT_MIN_TTL_MS = 1_000;
export const STUDIO_SCREENSHOT_MAX_TTL_MS = 24 * 60 * 60_000;
export const STUDIO_SCREENSHOT_SWEEP_INTERVAL_MS = 60_000;

export const STUDIO_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ASSET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface StudioScreenshotAssetMeta {
  assetId: string;
  sessionId: string;
  channel: StudioScreenshotChannel;
  mimeType: 'image/png';
  width: number;
  height: number;
  byteLength: number;
  capturedAt: string;
  expiresAt: string;
  /** 读取该临时资产的服务端 URL（GET 返回 image/png）。 */
  url: string;
  /** 被截图页面/代理预览的原始 URL（如果有）。 */
  sourceUrl?: string;
  fullPage?: boolean;
  selector?: string;
  rect?: { x: number; y: number; width: number; height: number };
  viewport?: { width: number; height: number };
}

export interface StudioScreenshotSaveInput {
  sessionId: string;
  channel: StudioScreenshotChannel;
  png: Buffer;
  capturedAt?: string;
  sourceUrl?: string;
  fullPage?: boolean;
  selector?: string;
  rect?: { x: number; y: number; width: number; height: number };
  viewport?: { width: number; height: number };
  ttlMs?: number;
}

export interface StudioScreenshotAssetStoreOptions {
  ttlMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
}

export interface StudioScreenshotCleanupResult {
  scanned: number;
  removed: number;
}

export function studioScreenshotRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env['DAEX_STUDIO_SCREENSHOTS_DIR']?.trim() || join(homedir(), '.daex', 'studio', 'screenshots');
}

export function normalizeStudioSessionId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128 || !STUDIO_SESSION_ID_PATTERN.test(value)) {
    throw appError('VALIDATION_ERROR', 'Studio 会话 ID 只能是 1..128 位字母/数字/._:-');
  }
  return value;
}

export function studioScreenshotUrl(sessionId: string, assetId: string): string {
  return `/api/studio/sessions/${encodeURIComponent(sessionId)}/screenshots/${assetId}`;
}

function sessionDir(root: string, sessionId: string): string {
  return join(root, createHash('sha256').update(sessionId).digest('hex'));
}

function ttlFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['DAEX_STUDIO_SCREENSHOT_TTL_MS']?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < STUDIO_SCREENSHOT_MIN_TTL_MS || parsed > STUDIO_SCREENSHOT_MAX_TTL_MS) {
    return STUDIO_SCREENSHOT_DEFAULT_TTL_MS;
  }
  return Math.floor(parsed);
}

export function defaultStudioScreenshotTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  return ttlFromEnv(env);
}

export class StudioScreenshotAssetStore {
  readonly root: string;
  private readonly defaultTtlMs: number;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(root: string = studioScreenshotRoot(), options: StudioScreenshotAssetStoreOptions = {}) {
    this.root = resolve(root);
    const ttl = options.ttlMs ?? defaultStudioScreenshotTtlMs();
    this.defaultTtlMs = Number.isFinite(ttl) && ttl >= STUDIO_SCREENSHOT_MIN_TTL_MS && ttl <= STUDIO_SCREENSHOT_MAX_TTL_MS
      ? Math.floor(ttl)
      : STUDIO_SCREENSHOT_DEFAULT_TTL_MS;
    this.sweepIntervalMs = Math.max(200, Math.floor(options.sweepIntervalMs ?? STUDIO_SCREENSHOT_SWEEP_INTERVAL_MS));
    this.now = options.now ?? Date.now;
  }

  /** 启动后台清理；register 路由会在生产环境调用。也可由首次 save 惰性启动。 */
  startSweeper(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.cleanupExpired().catch(() => undefined);
    }, this.sweepIntervalMs);
    this.timer.unref?.();
    void this.cleanupExpired().catch(() => undefined);
  }

  stopSweeper(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private resolveTtl(ttlMs: number | undefined): number {
    if (ttlMs === undefined) return this.defaultTtlMs;
    if (
      !Number.isFinite(ttlMs) ||
      ttlMs < STUDIO_SCREENSHOT_MIN_TTL_MS ||
      ttlMs > STUDIO_SCREENSHOT_MAX_TTL_MS
    ) {
      throw appError('VALIDATION_ERROR', '截图资产有效期必须在 1 秒到 24 小时之间');
    }
    return Math.floor(ttlMs);
  }

  private async readMeta(path: string): Promise<StudioScreenshotAssetMeta | null> {
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<StudioScreenshotAssetMeta>;
      if (
        typeof parsed?.assetId !== 'string' ||
        typeof parsed.sessionId !== 'string' ||
        (parsed.channel !== 'desktop-native' && parsed.channel !== 'playwright-headless') ||
        parsed.mimeType !== 'image/png' ||
        !Number.isInteger(parsed.width) ||
        !Number.isInteger(parsed.height) ||
        typeof parsed.capturedAt !== 'string' ||
        typeof parsed.expiresAt !== 'string' ||
        !Number.isFinite(Date.parse(parsed.expiresAt))
      ) {
        return null;
      }
      return parsed as StudioScreenshotAssetMeta;
    } catch {
      return null;
    }
  }

  async save(input: StudioScreenshotSaveInput): Promise<StudioScreenshotAssetMeta> {
    const sessionId = normalizeStudioSessionId(input.sessionId);
    if (!STUDIO_SCREENSHOT_CHANNELS.includes(input.channel)) {
      throw appError('VALIDATION_ERROR', '未知的截图通道');
    }
    if (!Buffer.isBuffer(input.png) || input.png.length === 0) {
      throw appError('VALIDATION_ERROR', '截图 PNG 不能为空');
    }
    if (input.png.length > STUDIO_SCREENSHOT_MAX_BYTES) {
      throw appError('VALIDATION_ERROR', `截图 PNG 不能超过 ${Math.floor(STUDIO_SCREENSHOT_MAX_BYTES / 1024 / 1024)} MB`);
    }
    const { width, height } = readStudioPngSize(input.png);
    const ttlMs = this.resolveTtl(input.ttlMs);
    const now = this.now();
    let capturedAt: string;
    if (input.capturedAt !== undefined) {
      const parsed = Date.parse(input.capturedAt);
      if (!Number.isFinite(parsed)) throw appError('VALIDATION_ERROR', 'capturedAt 不是合法时间');
      capturedAt = new Date(parsed).toISOString();
    } else {
      capturedAt = new Date(now).toISOString();
    }
    const assetId = randomUUID();
    const meta: StudioScreenshotAssetMeta = {
      assetId,
      sessionId,
      channel: input.channel,
      mimeType: 'image/png',
      width,
      height,
      byteLength: input.png.length,
      capturedAt,
      expiresAt: new Date(now + ttlMs).toISOString(),
      url: studioScreenshotUrl(sessionId, assetId),
      ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
      ...(input.fullPage !== undefined ? { fullPage: input.fullPage } : {}),
      ...(input.selector ? { selector: input.selector } : {}),
      ...(input.rect ? { rect: input.rect } : {}),
      ...(input.viewport ? { viewport: input.viewport } : {}),
    };
    const dir = sessionDir(this.root, sessionId);
    const pngPath = join(dir, `${assetId}.png`);
    const metaPath = join(dir, `${assetId}.json`);
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(pngPath, input.png, { flag: 'wx' });
      await writeFile(metaPath, JSON.stringify(meta), { flag: 'wx', encoding: 'utf8' });
    } catch (error) {
      await unlink(pngPath).catch(() => undefined);
      await unlink(metaPath).catch(() => undefined);
      throw error;
    }
    this.startSweeper();
    return meta;
  }

  async lookup(
    sessionIdInput: unknown,
    assetIdInput: unknown,
    now = this.now(),
  ): Promise<{ file: string; meta: StudioScreenshotAssetMeta } | null> {
    let sessionId: string;
    try {
      sessionId = normalizeStudioSessionId(sessionIdInput);
    } catch {
      return null;
    }
    if (typeof assetIdInput !== 'string' || !ASSET_ID_PATTERN.test(assetIdInput)) return null;
    const assetId = assetIdInput;
    const dir = sessionDir(this.root, sessionId);
    const meta = await this.readMeta(join(dir, `${assetId}.json`));
    if (!meta || meta.assetId !== assetId || meta.sessionId !== sessionId) return null;
    if (Date.parse(meta.expiresAt) <= now) {
      await this.remove(sessionId, assetId);
      return null;
    }
    const file = join(dir, `${assetId}.png`);
    if (!existsSync(file)) return null;
    return { file, meta };
  }

  async list(sessionIdInput: unknown, now = this.now()): Promise<StudioScreenshotAssetMeta[]> {
    let sessionId: string;
    try {
      sessionId = normalizeStudioSessionId(sessionIdInput);
    } catch {
      return [];
    }
    const dir = sessionDir(this.root, sessionId);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return [];
    }
    const out: StudioScreenshotAssetMeta[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const assetId = entry.slice(0, -'.json'.length);
      if (!ASSET_ID_PATTERN.test(assetId)) continue;
      const meta = await this.readMeta(join(dir, entry));
      if (!meta || meta.sessionId !== sessionId || meta.assetId !== assetId) continue;
      if (Date.parse(meta.expiresAt) <= now) {
        await this.remove(sessionId, assetId);
        continue;
      }
      if (!existsSync(join(dir, `${assetId}.png`))) continue;
      out.push(meta);
    }
    return out.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  }

  async remove(sessionIdInput: unknown, assetIdInput: unknown): Promise<boolean> {
    let sessionId: string;
    try {
      sessionId = normalizeStudioSessionId(sessionIdInput);
    } catch {
      return false;
    }
    if (typeof assetIdInput !== 'string' || !ASSET_ID_PATTERN.test(assetIdInput)) return false;
    const dir = sessionDir(this.root, sessionId);
    const metaPath = join(dir, `${assetIdInput}.json`);
    const pngPath = join(dir, `${assetIdInput}.png`);
    let existed = false;
    try {
      await stat(metaPath);
      existed = true;
    } catch {
      // 元数据已不存在时仍尝试清理孤立 PNG。
    }
    await rm(metaPath, { force: true }).catch(() => undefined);
    try {
      await stat(pngPath);
      existed = true;
      await rm(pngPath, { force: true });
    } catch {
      // 文件不存在等无需处理。
    }
    return existed;
  }

  /**
   * 删除所有过期/损坏的临时截图。
   *
   * 注意：不删除会话目录本身——清理定时器可能与并发 save 交错，rmdir 恰好在
   * save 的 mkdir 与 writeFile 之间执行会让写入 ENOENT。空哈希目录体积极小，
   * 保留它们换取无锁并发安全。
   */
  async cleanupExpired(now = this.now()): Promise<StudioScreenshotCleanupResult> {
    let dirs: string[];
    try {
      dirs = await readdir(this.root);
    } catch {
      return { scanned: 0, removed: 0 };
    }
    let scanned = 0;
    let removed = 0;
    for (const entryName of dirs) {
      const dir = join(this.root, entryName);
      let info;
      try {
        info = await stat(dir);
      } catch {
        continue;
      }
      if (!info.isDirectory()) continue;
      let entries: string[];
      try {
        entries = await readdir(dir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.endsWith('.json')) continue;
        scanned += 1;
        const assetId = entry.slice(0, -'.json'.length);
        if (!ASSET_ID_PATTERN.test(assetId)) continue;
        const metaPath = join(dir, entry);
        const pngPath = join(dir, `${assetId}.png`);
        const meta = await this.readMeta(metaPath);
        let expired = !meta;
        if (meta) {
          const expires = Date.parse(meta.expiresAt);
          expired = !Number.isFinite(expires) || expires <= now;
        }
        if (!expired) continue;
        await rm(pngPath, { force: true }).catch(() => undefined);
        await rm(metaPath, { force: true }).catch(() => undefined);
        removed += 1;
      }
      // 清理没有元数据、且已超过默认 TTL 的孤立 PNG（例如保存中断/手动删除元数据）。
      for (const entry of entries) {
        if (!entry.endsWith('.png')) continue;
        const assetId = entry.slice(0, -'.png'.length);
        if (!ASSET_ID_PATTERN.test(assetId)) continue;
        if (entries.includes(`${assetId}.json`)) continue;
        const pngPath = join(dir, entry);
        try {
          const pngStat = await stat(pngPath);
          if (pngStat.mtimeMs + this.defaultTtlMs <= now) {
            await rm(pngPath, { force: true });
            removed += 1;
          }
        } catch {
          // 已被其他清理协程删除。
        }
      }
    }
    return { scanned, removed };
  }
}
