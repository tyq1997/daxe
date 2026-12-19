import { createHash, randomUUID } from 'node:crypto';
import { appendFile, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * TAN-11165：合并验证缓存。
 *
 * 设计边界：
 * - 只缓存“完整验证通过”的事实，失败、超时、取消一律不写入，绝不把失败当成功复用。
 * - 键 = 仓库身份 + 基线 + 交付提交 + 合并树内容 + 锁文件 + 工具链 + 平台/架构 + 验证命令。
 *   任一维度变化都会得到新键；缓存条目还会在读取时逐项核对，避免键碰撞或旧版本误用。
 * - 缓存目录只保存验证结果和编译产物快照，不保存工作树、凭据、环境变量明文。
 * - 同一进程内相同请求合并为一次执行；跨进程用锁目录串行，拿不到锁则等待既有结果，
 *   超时后按“无缓存”执行（回退），不会因为缓存并发写而让合并验证失败。
 * - 缓存损坏、过期、写入失败都只是回退为冷启动，不影响验证结论。
 */

export const verificationCacheVersion = 1;
const defaultTtlMs = 14 * 24 * 60 * 60_000;
const defaultLockWaitMs = 120_000;
const defaultLockStaleMs = 75 * 60_000;
const maxArtifactFiles = 20_000;
const maxArtifactBytes = 1024 * 1024 * 1024;
const maxSingleArtifactBytes = 128 * 1024 * 1024;

export type VerificationFingerprint = Record<string, string>;
export type VerificationCacheMode = 'cold' | 'warm' | 'bypass' | 'disabled';

export interface VerificationCacheTiming {
  suiteHits?: string;
  reusedInstall?: boolean;
  installMs: number;
  verifyMs: number;
}

export interface VerificationCacheReport extends VerificationCacheTiming {
  key: string;
  mode: VerificationCacheMode;
  /** 本次请求实际耗时（命中时通常只有读取/恢复缓存的时间）。 */
  durationMs: number;
  /** 命中时记录最初那次完整验证的耗时，用于冷/热对比。 */
  coldDurationMs?: number;
  artifacts: { files: number; bytes: number } | null;
  cacheDir: string;
  hitRate: number;
  reason?: string;
}

export interface VerificationCacheEvent {
  at: string;
  key: string;
  event: 'cold' | 'warm' | 'bypass' | 'disabled' | 'invalidated' | 'error' | 'write-failed';
  repository: string;
  base: string;
  delivery: string;
  tree: string;
  durationMs: number;
  coldDurationMs?: number;
  installMs?: number;
  verifyMs?: number;
  artifacts?: { files: number; bytes: number };
  reason?: string;
}

export interface VerificationCacheStats {
  cacheDir: string;
  runs: number;
  hits: number;
  misses: number;
  errors: number;
  hitRate: number;
  cold: { samples: number; totalMs: number; averageMs: number; minMs: number | null; maxMs: number | null };
  warm: { samples: number; totalMs: number; averageMs: number; minMs: number | null; maxMs: number | null };
  artifacts: { files: number; bytes: number };
  repositories: Record<string, { runs: number; hits: number; misses: number; hitRate: number; lastAt: string | null }>;
  last: VerificationCacheEvent | null;
}

interface ArtifactFile {
  path: string;
  size: number;
  sha256: string;
}

interface ArtifactManifest {
  version: number;
  files: ArtifactFile[];
}

interface StoredRecord {
  version: number;
  key: string;
  fingerprintHash: string;
  status: 'passed';
  createdAt: string;
  expiresAt: number;
  durationMs: number;
  installMs: number;
  verifyMs: number;
  repository: string;
  base: string;
  delivery: string;
  merged: string;
  tree: string;
  command: string;
  toolchain: string;
  artifacts: { files: number; bytes: number } | null;
}

interface CacheEntry {
  record: StoredRecord;
  manifest: ArtifactManifest | null;
}

const inflight = new Map<string, Promise<VerificationCacheReport>>();

function errorCode(error: unknown) {
  return (error as { code?: unknown } | null)?.code;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function isStoredRecord(value: unknown): value is StoredRecord {
  const record = asRecord(value);
  if (!record) return false;
  return record['version'] === verificationCacheVersion &&
    record['status'] === 'passed' && typeof record['key'] === 'string' &&
    typeof record['fingerprintHash'] === 'string' && typeof record['expiresAt'] === 'number' &&
    typeof record['repository'] === 'string' && typeof record['base'] === 'string' &&
    typeof record['delivery'] === 'string' && typeof record['tree'] === 'string' &&
    typeof record['durationMs'] === 'number' && typeof record['installMs'] === 'number' &&
    typeof record['verifyMs'] === 'number' && typeof record['command'] === 'string' &&
    typeof record['toolchain'] === 'string';
}

function isArtifactManifest(value: unknown): value is ArtifactManifest {
  const manifest = asRecord(value);
  if (!manifest || manifest['version'] !== 1 || !Array.isArray(manifest['files'])) return false;
  return manifest['files'].every((file) => {
    const item = asRecord(file);
    if (!item) return false;
    return typeof item['path'] === 'string' && typeof item['size'] === 'number' &&
      typeof item['sha256'] === 'string';
  });
}

export function fingerprintHash(fingerprint: VerificationFingerprint) {
  const normalized = Object.keys(fingerprint).sort()
    .map((key) => [key, String(fingerprint[key] ?? '')]);
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/** 由稳定指纹生成缓存键；调用方只能传可公开、不含凭据的字段。 */
export function verificationCacheKey(fingerprint: VerificationFingerprint) {
  return fingerprintHash(fingerprint);
}

export function defaultVerificationCacheDir() {
  return process.env['DAEX_VERIFY_CACHE_DIR']?.trim() || join(process.env['TEMP'] || process.env['TMP'] || '.', 'daxe-verification-cache');
}

export function verificationCacheDisabled() {
  return /^(?:0|off|false|no)$/i.test(process.env['DAEX_VERIFY_CACHE']?.trim() ?? '');
}

function entryDir(cacheDir: string, key: string) {
  return join(cacheDir, 'entries', key.slice(0, 2), key);
}

function lockDir(cacheDir: string, key: string) {
  return join(cacheDir, 'locks', key + '.lock');
}

function normalizeRelative(value: string) {
  const normalized = value.replaceAll('\\', '/').replace(/^\.\/+/, '');
  if (!normalized || isAbsolute(normalized) || normalized.split('/').some((part) => part === '..' || part === '')) {
    return undefined;
  }
  return normalized;
}

async function hashFile(path: string) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

async function invalidateEntry(cacheDir: string, key: string) {
  await rm(entryDir(cacheDir, key), { recursive: true, force: true }).catch(() => undefined);
}

async function readEntry(cacheDir: string, key: string, fingerprint: VerificationFingerprint,
  now: number): Promise<CacheEntry | { invalid: string } | null> {
  const file = join(entryDir(cacheDir, key), 'record.json');
  let raw: string;
  try { raw = await readFile(file, 'utf8'); }
  catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    return { invalid: '读取缓存记录失败' };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { return { invalid: '缓存记录不是有效 JSON' }; }
  if (!isStoredRecord(parsed)) return { invalid: '缓存记录结构不匹配' };
  const record = parsed;
  const expected = fingerprintHash(fingerprint);
  if (record.key !== key || record.fingerprintHash !== expected) return { invalid: '缓存键或指纹不匹配' };
  if (record.repository !== fingerprint['repository'] || record.base !== fingerprint['base'] ||
      record.delivery !== fingerprint['delivery'] || record.tree !== fingerprint['tree'] ||
      record.command !== fingerprint['command'] || record.toolchain !== fingerprint['toolchain']) {
    return { invalid: '缓存身份字段与本次请求不一致' };
  }
  if (record.expiresAt <= now) return { invalid: '缓存已过期' };
  let manifest: ArtifactManifest | null = null;
  if (record.artifacts) {
    let manifestRaw: string;
    try { manifestRaw = await readFile(join(entryDir(cacheDir, key), 'artifacts.json'), 'utf8'); }
    catch { return { invalid: '缓存产物清单缺失' }; }
    let parsedManifest: unknown;
    try { parsedManifest = JSON.parse(manifestRaw); }
    catch { return { invalid: '缓存产物清单不是有效 JSON' }; }
    if (!isArtifactManifest(parsedManifest)) return { invalid: '缓存产物清单结构不匹配' };
    if (parsedManifest.files.length !== record.artifacts.files) return { invalid: '缓存产物数量不匹配' };
    manifest = parsedManifest;
  }
  return { record, manifest };
}

async function collectFiles(root: string, path: string, files: string[], seen: Set<string>) {
  const absolute = resolve(root, path);
  const info = await stat(absolute).catch(() => undefined);
  if (!info) return;
  if (info.isFile()) {
    const normalized = normalizeRelative(relative(root, absolute));
    if (normalized && !seen.has(normalized)) { seen.add(normalized); files.push(normalized); }
    return;
  }
  if (!info.isDirectory()) return;
  const children = await readdir(absolute, { withFileTypes: true }).catch(() => []);
  for (const child of children) {
    if (child.isSymbolicLink()) continue;
    await collectFiles(root, join(path, child.name), files, seen);
  }
}

async function snapshotArtifacts(root: string, paths: string[], entry: string) {
  if (!paths.length) return { artifacts: null, manifest: null };
  const destination = join(entry, 'artifacts');
  const files: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) await collectFiles(root, path, files, seen);
  if (!files.length) return { artifacts: null, manifest: null };
  files.sort();
  if (files.length > maxArtifactFiles) return { artifacts: null, manifest: null };
  const manifest: ArtifactManifest = { version: 1, files: [] };
  let bytes = 0;
  for (const file of files) {
    const source = resolve(root, file);
    const info = await stat(source).catch(() => undefined);
    if (!info?.isFile() || info.size > maxSingleArtifactBytes) continue;
    if (bytes + info.size > maxArtifactBytes) return { artifacts: null, manifest: null };
    const target = join(destination, file);
    await mkdir(resolve(target, '..'), { recursive: true });
    await copyFile(source, target);
    manifest.files.push({ path: file, size: info.size, sha256: await hashFile(target) });
    bytes += info.size;
  }
  if (!manifest.files.length) return { artifacts: null, manifest: null };
  await writeFile(join(entry, 'artifacts.json'), JSON.stringify(manifest), 'utf8');
  return { artifacts: { files: manifest.files.length, bytes }, manifest };
}

async function restoreArtifacts(root: string, cacheDir: string, key: string, manifest: ArtifactManifest) {
  const sourceRoot = join(entryDir(cacheDir, key), 'artifacts');
  for (const file of manifest.files) {
    const relativePath = normalizeRelative(file.path);
    if (!relativePath) return false;
    const source = resolve(sourceRoot, relativePath);
    const target = resolve(root, relativePath);
    if (!target.startsWith(resolve(root) + sep)) return false;
    const info = await stat(source).catch(() => undefined);
    if (!info?.isFile() || info.size !== file.size) return false;
    if (await hashFile(source) !== file.sha256) return false;
    const existing = await stat(target).catch(() => undefined);
    if (existing?.isFile() && existing.size === file.size && await hashFile(target) === file.sha256) continue;
    await mkdir(resolve(target, '..'), { recursive: true });
    await copyFile(source, target);
  }
  return true;
}

async function publishEntry(cacheDir: string, key: string, record: StoredRecord, root: string, paths: string[]) {
  const temporary = join(cacheDir, 'entries', key.slice(0, 2), key + '.tmp-' + process.pid + '-' + randomUUID().slice(0, 8));
  await mkdir(temporary, { recursive: true });
  try {
    const snapshot = await snapshotArtifacts(root, paths, temporary);
    record.artifacts = snapshot.artifacts;
    await writeFile(join(temporary, 'record.json'), JSON.stringify(record), 'utf8');
    const destination = entryDir(cacheDir, key);
    await rm(destination, { recursive: true, force: true }).catch(() => undefined);
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function recordEvent(cacheDir: string, event: VerificationCacheEvent) {
  try {
    await mkdir(cacheDir, { recursive: true });
    await appendFile(join(cacheDir, 'metrics.jsonl'), JSON.stringify(event) + '\n', 'utf8');
  } catch { /* 观测写失败不能影响验证结论。 */ }
}

async function acquireLock(cacheDir: string, key: string, now: number, staleMs: number): Promise<(() => Promise<void>) | null> {
  const path = lockDir(cacheDir, key);
  await mkdir(resolve(path, '..'), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(path);
      await writeFile(join(path, 'owner.json'),
        JSON.stringify({ pid: process.pid, key, at: new Date(now).toISOString() }), 'utf8');
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        await rm(path, { recursive: true, force: true }).catch(() => undefined);
      };
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') return null;
      const info = await stat(path).catch(() => undefined);
      if (info && now - info.mtimeMs <= staleMs) return null;
      // 进程崩溃留下的锁：只有超过硬超时（完整 verify + 安装）才允许回收。
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return null;
}

function report(cacheDir: string, key: string, mode: VerificationCacheMode, timing: VerificationCacheTiming,
  started: number, now: number, extra: { coldDurationMs?: number; artifacts?: { files: number; bytes: number } | null;
    reason?: string } = {}): VerificationCacheReport {
  return {
    key, mode, durationMs: Math.max(0, now - started),
    coldDurationMs: extra.coldDurationMs, ...timing,
    artifacts: extra.artifacts ?? null, cacheDir, hitRate: 0, reason: extra.reason,
  };
}

/**
 * 执行一次带缓存的验证。
 * run 只在真正需要验证时调用；成功返回安装/验证耗时，抛错表示验证失败（不会写缓存）。
 */
export async function runCachedVerification(input: {
  cacheDir: string;
  enabled?: boolean;
  key: string;
  fingerprint: VerificationFingerprint;
  repository: string;
  base: string;
  delivery: string;
  merged: string;
  tree: string;
  command: string;
  toolchain: string;
  /** 验证工作树根目录；产物快照只记录它下面的相对路径。 */
  root: string;
  run: () => Promise<VerificationCacheTiming>;
  artifactPaths?: string[];
  ttlMs?: number;
  lockWaitMs?: number;
  lockStaleMs?: number;
  now?: () => number;
}): Promise<VerificationCacheReport> {
  const now = input.now ?? Date.now;
  const started = now();
  const cacheDir = resolve(input.cacheDir);
  const ttlMs = input.ttlMs ?? defaultTtlMs;
  if (input.enabled === false || verificationCacheDisabled()) {
    const timing = await input.run();
    const result = report(cacheDir, input.key, 'disabled', timing, started, now());
    await recordEvent(cacheDir, event(input, 'disabled', result, now()));
    return result;
  }

  const inflightKey = cacheDir + '|' + input.key;
  const pending = inflight.get(inflightKey);
  if (pending) {
    const shared = await pending;
    const result: VerificationCacheReport = {
      ...shared, mode: 'warm', reason: 'coalesced',
      durationMs: Math.max(0, now() - started),
      coldDurationMs: shared.coldDurationMs ?? shared.durationMs,
    };
    await recordEvent(cacheDir, event(input, 'warm', result, now()));
    return result;
  }
  const execution = execute(input, cacheDir, ttlMs, started, now).then(async (result) => {
    try { result.hitRate = (await readVerificationCacheStats(cacheDir)).hitRate; } catch { /* 命中率只用于观测。 */ }
    return result;
  });
  inflight.set(inflightKey, execution);
  try { return await execution; }
  finally { if (inflight.get(inflightKey) === execution) inflight.delete(inflightKey); }
}

function event(input: Parameters<typeof runCachedVerification>[0], kind: VerificationCacheEvent['event'],
  result: VerificationCacheReport, at: number): VerificationCacheEvent {
  return {
    at: new Date(at).toISOString(), key: input.key, event: kind, repository: input.repository,
    base: input.base, delivery: input.delivery, tree: input.tree, durationMs: result.durationMs,
    coldDurationMs: result.coldDurationMs, installMs: result.installMs, verifyMs: result.verifyMs,
    artifacts: result.artifacts ?? undefined, reason: result.reason,
  };
}

async function execute(input: Parameters<typeof runCachedVerification>[0], cacheDir: string, ttlMs: number,
  started: number, now: () => number): Promise<VerificationCacheReport> {
  const cached = await readEntry(cacheDir, input.key, input.fingerprint, now());
  if (cached && !('invalid' in cached)) {
    if (!cached.manifest || await restoreArtifacts(input.root, cacheDir,
      input.key, cached.manifest).catch(() => false)) {
      const result = report(cacheDir, input.key, 'warm', { installMs: 0, verifyMs: 0 }, started, now(),
        { coldDurationMs: cached.record.durationMs, artifacts: cached.record.artifacts, reason: 'hit' });
      await recordEvent(cacheDir, event(input, 'warm', result, now()));
      return result;
    }
    // 产物损坏：删掉整个条目，按冷启动重跑，绝不把损坏缓存当成命中。
    await invalidateEntry(cacheDir, input.key);
    await recordEvent(cacheDir, event(input, 'invalidated', report(cacheDir, input.key, 'cold', { installMs: 0, verifyMs: 0 },
      started, now(), { reason: '产物校验失败' }), now()));
  } else if (cached && 'invalid' in cached) {
    await invalidateEntry(cacheDir, input.key);
    await recordEvent(cacheDir, event(input, 'invalidated', report(cacheDir, input.key, 'cold', { installMs: 0, verifyMs: 0 },
      started, now(), { reason: cached.invalid }), now()));
  }

  let release = await acquireLock(cacheDir, input.key, now(), input.lockStaleMs ?? defaultLockStaleMs);
  if (!release) {
    // 另一个进程正在写同一个键：先等它的结果，拿不到锁再按无缓存执行（并发写回退）。
    const deadline = now() + (input.lockWaitMs ?? defaultLockWaitMs);
    while (!release && now() < deadline) {
      await delay(250);
      const shared = await readEntry(cacheDir, input.key, input.fingerprint, now());
      if (shared && !('invalid' in shared)) {
        const result = report(cacheDir, input.key, 'warm', { installMs: 0, verifyMs: 0 }, started, now(),
          { coldDurationMs: shared.record.durationMs, artifacts: shared.record.artifacts, reason: 'concurrent' });
        await recordEvent(cacheDir, event(input, 'warm', result, now()));
        return result;
      }
      release = await acquireLock(cacheDir, input.key, now(), input.lockStaleMs ?? defaultLockStaleMs);
    }
  }
  if (!release) {
    const timing = await input.run();
    const result = report(cacheDir, input.key, 'bypass', timing, started, now(), { reason: '并发写锁被占用' });
    await recordEvent(cacheDir, event(input, 'bypass', result, now()));
    return result;
  }

  try {
    // 拿到锁后再看一眼：可能上一个进程刚好写完。
    const shared = await readEntry(cacheDir, input.key, input.fingerprint, now());
    if (shared && !('invalid' in shared)) {
      const result = report(cacheDir, input.key, 'warm', { installMs: 0, verifyMs: 0 }, started, now(),
        { coldDurationMs: shared.record.durationMs, artifacts: shared.record.artifacts, reason: 'waited' });
      await recordEvent(cacheDir, event(input, 'warm', result, now()));
      return result;
    }
    let timing: VerificationCacheTiming;
    try {
      timing = await input.run();
    } catch (error) {
      await invalidateEntry(cacheDir, input.key);
      await recordEvent(cacheDir, event(input, 'error', report(cacheDir, input.key, 'cold',
        { installMs: 0, verifyMs: 0 }, started, now(), { reason: '验证失败，不写入缓存' }), now()));
      throw error;
    }
    const record: StoredRecord = {
      version: verificationCacheVersion, key: input.key, fingerprintHash: fingerprintHash(input.fingerprint),
      status: 'passed', createdAt: new Date(now()).toISOString(), expiresAt: now() + ttlMs,
      durationMs: Math.max(0, now() - started), installMs: timing.installMs, verifyMs: timing.verifyMs,
      repository: input.repository, base: input.base, delivery: input.delivery, merged: input.merged,
      tree: input.tree, command: input.command, toolchain: input.toolchain, artifacts: null,
    };
    try { await publishEntry(cacheDir, input.key, record, input.root, input.artifactPaths ?? []); }
    catch {
      // 产物快照失败不改变验证结论；至少把结果写进去，下次仍可跳过完整验证。
      record.artifacts = null;
      try {
        await mkdir(entryDir(cacheDir, input.key), { recursive: true });
        await writeFile(join(entryDir(cacheDir, input.key), 'record.json'), JSON.stringify(record), 'utf8');
      } catch {
        await recordEvent(cacheDir, event(input, 'write-failed', report(cacheDir, input.key, 'cold', timing, started, now()),
          now()));
      }
    }
    const result = report(cacheDir, input.key, 'cold', timing, started, now(), { artifacts: record.artifacts });
    await recordEvent(cacheDir, event(input, 'cold', result, now()));
    return result;
  } finally {
    await release();
  }
}

/** 从 metrics.jsonl 汇总命中率与冷/热耗时；被截断的行直接忽略。 */
export async function readVerificationCacheStats(cacheDir: string): Promise<VerificationCacheStats> {
  const path = join(resolve(cacheDir), 'metrics.jsonl');
  let text = '';
  try {
    const info = await stat(path);
    const start = Math.max(0, info.size - 4 * 1024 * 1024);
    const handle = await readFile(path);
    text = handle.subarray(start).toString('utf8');
  } catch { /* 没有指标文件时返回空统计。 */ }
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (lines.length && !lines[0]!.startsWith('{')) lines.shift();
  const events: VerificationCacheEvent[] = [];
  for (const line of lines) {
    try {
      const value = JSON.parse(line) as VerificationCacheEvent;
      if (value && typeof value.event === 'string' && typeof value.key === 'string') events.push(value);
    } catch { /* 忽略截断或损坏的指标行。 */ }
  }
  const coldEvents = events.filter((item) => item.event === 'cold');
  const warmEvents = events.filter((item) => item.event === 'warm');
  const missEvents = events.filter((item) => item.event === 'cold' || item.event === 'bypass');
  const errors = events.filter((item) => item.event === 'error').length;
  const summarize = (items: VerificationCacheEvent[]) => {
    const values = items.map((item) => item.durationMs).filter((value) => Number.isFinite(value) && value >= 0);
    const totalMs = values.reduce((sum, value) => sum + value, 0);
    return {
      samples: values.length, totalMs, averageMs: values.length ? Math.round(totalMs / values.length) : 0,
      minMs: values.length ? Math.min(...values) : null, maxMs: values.length ? Math.max(...values) : null,
    };
  };
  const repositories: VerificationCacheStats['repositories'] = {};
  for (const item of events) {
    if (!item.repository) continue;
    const row = repositories[item.repository] ??= { runs: 0, hits: 0, misses: 0, hitRate: 0, lastAt: null };
    if (item.event === 'warm') row.hits++;
    if (item.event === 'cold' || item.event === 'bypass') row.misses++;
    row.runs = row.hits + row.misses;
    row.hitRate = row.runs ? row.hits / row.runs : 0;
    row.lastAt = item.at;
  }
  const runs = missEvents.length;
  return {
    cacheDir: resolve(cacheDir), runs, hits: warmEvents.length, misses: runs, errors,
    hitRate: runs + warmEvents.length ? warmEvents.length / (runs + warmEvents.length) : 0,
    cold: summarize(coldEvents), warm: summarize(warmEvents),
    artifacts: events.reduce((sum, item) => {
      if (!item.artifacts) return sum;
      sum.files += item.artifacts.files;
      sum.bytes += item.artifacts.bytes;
      return sum;
    }, { files: 0, bytes: 0 }),
    repositories,
    last: events.at(-1) ?? null,
  };
}
