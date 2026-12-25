/**
 * 全平台账号 Profile 登录态与订阅额度探测（Codex / Claude / Antigravity / Gemini / WorkBuddy / Trae）。
 *
 * 安全原则：
 * - 只读解析本机隔离目录内的 OAuth 凭据文件，绝不修改、绝不落库、绝不回传给前端；
 * - 仅返回脱敏后的登录态、订阅档位（planType）及 5 小时/周/模型窗口剩余百分比与重置时间；
 * - 内置 60 秒内存缓存，防止频繁轮询触发上游限流。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveBinPath } from '@daex/adapters';
import type { AccountProfileView } from './account-relay.ts';
import { getActiveAntigravityEmail, readAntigravityVaultMeta } from './antigravity-vault.ts';
import { resolveProfileDirectory } from './profile-directory.ts';

import type { SecretVault } from '../secrets/vault.ts';

// Older account drawers saved subscriptions as provider=api_key. Their owning
// agent identifies the platform, while billingType still selects the credential.
export function profilePlatform(provider: string, adapterType?: string | null): string {
  const platform = (provider === 'api_key' ? adapterType || provider : provider).toLowerCase();
  return platform === 'anti-gravity' ? 'antigravity' : platform === 'claude-code' ? 'claude' : platform;
}

export function profileKey(vault: (() => SecretVault) | undefined, id: string): string | undefined {
  try {
    const store = vault?.();
    const key = store?.list('account-profile').find((entry) => entry.label === id);
    return key && store?.resolve(key.id).trim() || undefined;
  } catch { return undefined; }
}

const execFileAsync = promisify(execFile);

export interface ProfileQuotaWindow {
  label: string;
  usedPercent: number;
  remainingPercent: number;
  windowSeconds: number;
  resetAfterSeconds: number | null;
  resetAt: string | null;
}

export interface ProfileUsageSnapshot {
  loggedIn: boolean;
  planType?: string | null;
  accountEmail?: string | null;
  /** Antigravity 保险库模式：当前 Profile 是否已保存凭据快照。 */
  vaultSaved?: boolean;
  /** Antigravity 保险库模式：当前 Profile 是否为本机正在激活的账号。 */
  activeInSystem?: boolean;
  primary?: ProfileQuotaWindow | null;
  secondary?: ProfileQuotaWindow | null;
  checkedAt: string;
  note?: string | null;
  error?: string | null;
}

interface RawWhamWindow {
  used_percent?: number;
  limit_window_seconds?: number;
  reset_after_seconds?: number;
  reset_at?: number;
}

interface RawWhamResponse {
  plan_type?: string;
  rate_limit?: {
    primary_window?: RawWhamWindow | null;
    secondary_window?: RawWhamWindow | null;
  } | null;
}

interface RawClaudeWindow {
  utilization?: number;
  resets_at?: string | null;
}

interface RawClaudeUsageResponse {
  five_hour?: RawClaudeWindow | null;
  seven_day?: RawClaudeWindow | null;
  seven_day_opus?: RawClaudeWindow | null;
}

interface RawGoogleQuotaBucket {
  modelId?: string;
  remainingFraction?: number;
  resetTime?: string;
}

const ERROR_COOLDOWN_MS = 60_000;
const USAGE_CACHE_FILE = '.usage-cache.json';
type DiskCacheRecord = { key: string; snapshot: ProfileUsageSnapshot; cachedAt: number; stale?: boolean };
type UsageEntry = {
  key: string;
  profilesRoot: string;
  cachedAt: number;
  stale?: boolean;
  snapshot?: ProfileUsageSnapshot;
  pending?: Promise<ProfileUsageSnapshot>;
};
const usageCache = new Map<string, UsageEntry>();
const loadedCacheRoots = new Set<string>();

function loadDiskCache(profilesRoot: string): void {
  if (!profilesRoot || loadedCacheRoots.has(profilesRoot)) return;
  loadedCacheRoots.add(profilesRoot);
  const filePath = join(profilesRoot, USAGE_CACHE_FILE);
  if (!existsSync(filePath)) return;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, DiskCacheRecord>;
    if (!raw || typeof raw !== 'object') return;
    for (const [profileId, record] of Object.entries(raw)) {
      if (!record || typeof record !== 'object' || !record.snapshot || typeof record.key !== 'string') continue;
      if (!usageCache.has(profileId)) {
        usageCache.set(profileId, {
          key: record.key,
          profilesRoot,
          cachedAt: typeof record.cachedAt === 'number' ? record.cachedAt : 0,
          ...(record.stale ? { stale: true } : {}),
          snapshot: record.snapshot,
        });
      }
    }
  } catch {
    // ignore corrupt disk cache
  }
}

function saveDiskCache(profilesRoot: string): void {
  if (!profilesRoot) return;
  try {
    mkdirSync(profilesRoot, { recursive: true });
    const payload: Record<string, DiskCacheRecord> = {};
    for (const [profileId, entry] of usageCache.entries()) {
      if (entry.profilesRoot !== profilesRoot || !entry.snapshot) continue;
      payload[profileId] = {
        key: entry.key,
        snapshot: entry.snapshot,
        cachedAt: entry.cachedAt,
        ...(entry.stale ? { stale: true } : {}),
      };
    }
    const target = join(profilesRoot, USAGE_CACHE_FILE);
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmp, target);
  } catch {
    // 持久化缓存失败不影响主流程
  }
}

export function clearProfileUsageCache(profileId?: string, profilesRoot?: string): void {
  const roots = new Set<string>();
  if (profilesRoot) roots.add(profilesRoot);
  if (profileId) {
    const existing = usageCache.get(profileId);
    if (existing?.profilesRoot) roots.add(existing.profilesRoot);
    usageCache.delete(profileId);
  } else {
    for (const entry of usageCache.values()) {
      if (entry.profilesRoot) roots.add(entry.profilesRoot);
    }
    usageCache.clear();
  }
  for (const root of roots) saveDiskCache(root);
}

/** 标记指定账号的缓存已过期：不立刻发起上游请求，保留旧值直到下次主动读取或刷新时更新。 */
export function markProfileUsageStale(profileId: string, profilesRoot?: string): void {
  const entry = usageCache.get(profileId);
  if (!entry) return;
  if (profilesRoot && entry.profilesRoot !== profilesRoot) return;
  entry.stale = true;
  saveDiskCache(entry.profilesRoot);
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function parseWhamWindow(raw: RawWhamWindow | null | undefined, fallbackLabel: string): ProfileQuotaWindow | null {
  if (!raw || typeof raw.used_percent !== 'number' || !Number.isFinite(raw.used_percent)) return null;
  const usedPercent = clampPercent(raw.used_percent);
  const remainingPercent = clampPercent(100 - usedPercent);
  const windowSeconds = typeof raw.limit_window_seconds === 'number' && raw.limit_window_seconds > 0
    ? Math.round(raw.limit_window_seconds)
    : 0;
  const label = windowSeconds > 0 && windowSeconds <= 21_600
    ? `${Math.round(windowSeconds / 3600)}小时额度`
    : windowSeconds >= 500_000
      ? '周额度'
      : fallbackLabel;
  const resetAfterSeconds = typeof raw.reset_after_seconds === 'number' && Number.isFinite(raw.reset_after_seconds)
    ? Math.max(0, Math.round(raw.reset_after_seconds))
    : null;
  const resetAt = typeof raw.reset_at === 'number' && Number.isFinite(raw.reset_at) && raw.reset_at > 0
    ? new Date(raw.reset_at * 1000).toISOString()
    : resetAfterSeconds !== null
      ? new Date(Date.now() + resetAfterSeconds * 1000).toISOString()
      : null;
  return { label, usedPercent, remainingPercent, windowSeconds, resetAfterSeconds, resetAt };
}

function parseClaudeWindow(
  raw: RawClaudeWindow | null | undefined,
  label: string,
  windowSeconds: number,
): ProfileQuotaWindow | null {
  if (!raw || typeof raw.utilization !== 'number' || !Number.isFinite(raw.utilization)) return null;
  // Anthropic utilization 可能是 0..100 或 0..1
  const normalized = raw.utilization > 1 ? raw.utilization : raw.utilization * 100;
  const usedPercent = clampPercent(normalized);
  const remainingPercent = clampPercent(100 - usedPercent);
  const resetAt = typeof raw.resets_at === 'string' && raw.resets_at.trim() ? raw.resets_at.trim() : null;
  const resetAfterSeconds = resetAt && Number.isFinite(Date.parse(resetAt))
    ? Math.max(0, Math.round((Date.parse(resetAt) - Date.now()) / 1000))
    : null;
  return { label, usedPercent, remainingPercent, windowSeconds, resetAfterSeconds, resetAt };
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function decodeJwtPayload(token: string | null | undefined): Record<string, unknown> | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readCodexAuth(dir: string): { accessToken: string | null; accountId: string | null; accountEmail: string | null; hasAnyCred: boolean } {
  const raw = readJsonSafe(join(dir, 'auth.json'));
  if (!raw) return { accessToken: null, accountId: null, accountEmail: null, hasAnyCred: false };
  const tokens = raw['tokens'] && typeof raw['tokens'] === 'object' ? (raw['tokens'] as Record<string, unknown>) : null;
  const accessToken = String(tokens?.['access_token'] ?? raw['access_token'] ?? '').trim() || null;
  const accountId = String(tokens?.['account_id'] ?? raw['account_id'] ?? '').trim() || null;
  const idPayload = decodeJwtPayload(String(tokens?.['id_token'] ?? raw['id_token'] ?? '').trim() || null);
  const accountEmail = String(idPayload?.['email'] ?? raw['email'] ?? '').trim() || null;
  const hasApiKey = Boolean(typeof raw['OPENAI_API_KEY'] === 'string' && raw['OPENAI_API_KEY'].trim());
  return { accessToken, accountId, accountEmail, hasAnyCred: Boolean(accessToken || hasApiKey) };
}

function readClaudeAuth(dir: string): { accessToken: string | null; planType: string | null; accountEmail: string | null; hasAnyCred: boolean } {
  for (const name of ['.credentials.json', 'credentials.json', 'auth.json']) {
    const raw = readJsonSafe(join(dir, name));
    if (!raw) continue;
    const oauth = raw['claudeAiOauth'] && typeof raw['claudeAiOauth'] === 'object'
      ? (raw['claudeAiOauth'] as Record<string, unknown>)
      : raw;
    const accessToken = String(oauth['accessToken'] ?? oauth['access_token'] ?? '').trim() || null;
    const planType = String(oauth['subscriptionType'] ?? oauth['rateLimitTier'] ?? '').trim() || null;
    const accountObj = raw['oauthAccount'] && typeof raw['oauthAccount'] === 'object'
      ? (raw['oauthAccount'] as Record<string, unknown>)
      : null;
    const accountEmail = String(
      accountObj?.['emailAddress'] ?? oauth['email'] ?? raw['email'] ?? '',
    ).trim() || null;
    if (accessToken) return { accessToken, planType, accountEmail, hasAnyCred: true };
  }
  return { accessToken: null, planType: null, accountEmail: null, hasAnyCred: false };
}

// A cached quota snapshot must never keep a deleted local login alive.
export function hasProfileLogin(dir: string, platform: string): boolean {
  if (platform === 'codex') return readCodexAuth(dir).hasAnyCred;
  if (platform === 'claude') return readClaudeAuth(dir).hasAnyCred;
  return platform === 'antigravity' && Boolean(readAntigravityVaultMeta(dir));
}

function readGoogleOAuth(dir: string): { accessToken: string | null; hasAnyCred: boolean } {
  const candidates = [
    join(dir, '.gemini', 'antigravity-cli', 'oauth_creds.json'),
    join(dir, '.gemini', 'oauth_creds.json'),
    join(dir, 'oauth_creds.json'),
    join(dir, 'auth.json'),
  ];
  for (const file of candidates) {
    const raw = readJsonSafe(file);
    if (!raw) continue;
    const tokens = raw['tokens'] && typeof raw['tokens'] === 'object' ? (raw['tokens'] as Record<string, unknown>) : raw;
    const accessToken = String(tokens['access_token'] ?? tokens['accessToken'] ?? '').trim() || null;
    if (accessToken) return { accessToken, hasAnyCred: true };
    if (Object.keys(raw).length > 0) return { accessToken: null, hasAnyCred: true };
  }
  return { accessToken: null, hasAnyCred: false };
}

async function probeGoogleQuota(accessToken: string, checkedAt: string): Promise<ProfileUsageSnapshot> {
  try {
    const res = await fetch('https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: '{}',
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) {
      return {
        loggedIn: res.status !== 401,
        checkedAt,
        ...(res.status === 401 ? { error: '登录凭据已过期，请重新网页登录' } : { note: '已登录（额度暂不可用）' }),
      };
    }
    const body = (await res.json()) as { buckets?: RawGoogleQuotaBucket[] };
    const buckets = Array.isArray(body.buckets)
      ? body.buckets.filter((b) => typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction))
      : [];
    if (!buckets.length) {
      return { loggedIn: true, checkedAt, note: '已登录（当前无额度窗口限制）' };
    }
    // 选取剩余比例最低的主力模型桶作为主进度条，其余平均或最高作为辅助参考
    const sorted = [...buckets].sort((a, b) => (a.remainingFraction ?? 1) - (b.remainingFraction ?? 1));
    const lowest = sorted[0]!;
    const lowestRem = clampPercent((lowest.remainingFraction ?? 1) * 100);
    const lowestReset = lowest.resetTime && Number.isFinite(Date.parse(lowest.resetTime)) ? lowest.resetTime : null;
    const primary: ProfileQuotaWindow = {
      label: lowest.modelId ? `额度 (${lowest.modelId.replace(/^models\//, '')})` : '当前窗口额度',
      usedPercent: clampPercent(100 - lowestRem),
      remainingPercent: lowestRem,
      windowSeconds: 18_000,
      resetAfterSeconds: lowestReset ? Math.max(0, Math.round((Date.parse(lowestReset) - Date.now()) / 1000)) : null,
      resetAt: lowestReset,
    };
    const other = sorted.length > 1 ? sorted[sorted.length - 1] : null;
    let secondary: ProfileQuotaWindow | null = null;
    if (other && other !== lowest) {
      const rem = clampPercent((other.remainingFraction ?? 1) * 100);
      const reset = other.resetTime && Number.isFinite(Date.parse(other.resetTime)) ? other.resetTime : null;
      secondary = {
        label: other.modelId ? `额度 (${other.modelId.replace(/^models\//, '')})` : '其余模型额度',
        usedPercent: clampPercent(100 - rem),
        remainingPercent: rem,
        windowSeconds: 86_400,
        resetAfterSeconds: reset ? Math.max(0, Math.round((Date.parse(reset) - Date.now()) / 1000)) : null,
        resetAt: reset,
      };
    }
    return { loggedIn: true, primary, secondary, checkedAt };
  } catch {
    return { loggedIn: true, checkedAt, note: '已登录（额度查询超时）' };
  }
}

interface AgyUsageJson {
  command?: {
    data?: {
      groups?: Array<{
        name?: string;
        buckets?: Array<{
          id?: string;
          name?: string;
          window?: string;
          remaining_fraction?: number;
          reset_time?: string;
        }>;
      }>;
    };
  };
}

async function probeAntigravityCliUsage(resolvedDir: string, checkedAt: string, login?: string | null): Promise<ProfileUsageSnapshot | null> {
  const vaultMeta = readAntigravityVaultMeta(resolvedDir);
  const activeEmail = login === undefined ? await getActiveAntigravityEmail() : login;

  if (!vaultMeta) {
    return {
      loggedIn: false,
      vaultSaved: false,
      activeInSystem: false,
      checkedAt,
      note: activeEmail
        ? `当前本机已登录 ${activeEmail}，可点「保存当前登录」或「打开网页登录」存入此账号`
        : '未登录（请点击「打开网页登录」）',
    };
  }

  const isActive = Boolean(activeEmail && vaultMeta.email.toLowerCase() === activeEmail.toLowerCase());
  if (!isActive) {
    return {
      loggedIn: true,
      vaultSaved: true,
      activeInSystem: false,
      planType: 'Google AI Pro',
      accountEmail: vaultMeta.email,
      checkedAt,
      note: '已存入保险库（非当前激活账号，点「切换为此账号」激活并查看实时额度）',
    };
  }

  const bin = resolveBinPath('agy', process.env);
  const nowMs = Date.parse(checkedAt) || Date.now();
  try {
    const usageRes = await execFileAsync(bin, ['--no-server', 'usage', '--json'], {
      timeout: 15_000,
      windowsHide: true,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(usageRes.stdout) as AgyUsageJson;
    const groups = parsed.command?.data?.groups ?? [];
    let primary: ProfileQuotaWindow | undefined;
    let secondary: ProfileQuotaWindow | undefined;
    const extraNotes: string[] = [];

    const toWindow = (
      label: string,
      fraction: number | undefined,
      resetTime: string | undefined,
      windowSeconds: number,
    ): ProfileQuotaWindow | undefined => {
      if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return undefined;
      const remainingPercent = Math.max(0, Math.min(100, Math.round(fraction * 100)));
      const resetMs = resetTime ? Date.parse(resetTime) : NaN;
      return {
        label,
        usedPercent: 100 - remainingPercent,
        remainingPercent,
        windowSeconds,
        resetAt: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
        resetAfterSeconds: Number.isFinite(resetMs) ? Math.max(0, Math.round((resetMs - nowMs) / 1000)) : null,
      };
    };

    for (const group of groups) {
      const gName = (group.name ?? '').toLowerCase();
      const buckets = group.buckets ?? [];
      const b5h = buckets.find((b) => b.window === '5h' || /five hour/i.test(b.name ?? ''));
      const bWk = buckets.find((b) => b.window === 'weekly' || /weekly/i.test(b.name ?? ''));
      if (gName.includes('gemini') || (!primary && !secondary)) {
        if (!primary) primary = toWindow('5小时额度 (Gemini)', b5h?.remaining_fraction, b5h?.reset_time, 18_000);
        if (!secondary) secondary = toWindow('周额度 (Gemini)', bWk?.remaining_fraction, bWk?.reset_time, 604_800);
      } else {
        const p5 = typeof b5h?.remaining_fraction === 'number' ? `${Math.round(b5h.remaining_fraction * 100)}%` : null;
        const pw = typeof bWk?.remaining_fraction === 'number' ? `${Math.round(bWk.remaining_fraction * 100)}%` : null;
        if (p5 || pw) {
          extraNotes.push(
            `${group.name}: ${[p5 ? `5h 剩余 ${p5}` : '', pw ? `周 剩余 ${pw}` : ''].filter(Boolean).join(' · ')}`,
          );
        }
      }
    }
    if (primary || secondary) {
      const hasClaudeGroup = groups.some((g) => /claude|gpt/i.test(g.name ?? ''));
      return {
        loggedIn: true,
        vaultSaved: true,
        activeInSystem: true,
        planType: hasClaudeGroup ? 'Google AI Pro' : 'Antigravity',
        accountEmail: vaultMeta.email,
        primary,
        secondary,
        ...(extraNotes.length ? { note: extraNotes.join(' | ') } : {}),
        checkedAt,
      };
    }
  } catch {
    // Fall through to active logged-in status without quota bars
  }

  return {
    loggedIn: true,
    vaultSaved: true,
    activeInSystem: true,
    planType: 'Google AI Pro',
    accountEmail: vaultMeta.email,
    checkedAt,
    note: '当前已激活',
  };
}

export async function probeProfileUsage(
  profilesRoot: string,
  profile: Pick<AccountProfileView, 'id' | 'provider' | 'billingType' | 'profileDir'>,
  adapterType?: string | null,
  options: { forceRefresh?: boolean; activeEmail?: string | null } = {},
): Promise<ProfileUsageSnapshot> {
  loadDiskCache(profilesRoot);
  const platform = profilePlatform(profile.provider, adapterType);
  const login = options.activeEmail;
  const key = JSON.stringify([profilesRoot, profile.profileDir, profile.billingType, platform,
    login === undefined ? 'auto' : login?.toLowerCase()]);
  const cached = usageCache.get(profile.id);
  const now = Date.now();
  if (cached?.key === key) {
    if (cached.pending) return cached.pending;
    if (!options.forceRefresh && cached.snapshot && !cached.stale) {
      // 缓存优先策略：平时始终复用上次成功的额度缓存，避免空闲时频繁请求上游接口。
      if (cached.snapshot.loggedIn && !cached.snapshot.error) {
        return cached.snapshot;
      }
      // 上次查询出错：冷却 60 秒后再允许重试。
      if (cached.snapshot.error && cached.cachedAt + ERROR_COOLDOWN_MS > now) {
        return cached.snapshot;
      }
      // 上次未登录：仅做零开销的本地凭据文件存在性检查；仍无凭据则直接返回缓存。
      if (!cached.snapshot.loggedIn && profile.billingType !== 'api_key') {
        try {
          const dir = resolveProfileDirectory(profilesRoot, profile.profileDir);
          if (!hasProfileLogin(dir, platform)) return cached.snapshot;
        } catch {
          return cached.snapshot;
        }
      }
    }
  }
  // Share probes across panes, the dashboard and sends. Invalidation detaches
  // the old entry, so a late response cannot populate a replacement profile.
  const entry: UsageEntry = { key, profilesRoot, cachedAt: 0 };
  usageCache.set(profile.id, entry);
  entry.pending = readProfileUsage(profilesRoot, profile, platform, login);
  try {
    const snapshot = await entry.pending;
    // 若探测期间已被外部 clear/replace，避免旧结果覆盖新状态。
    if (usageCache.get(profile.id) === entry) {
      entry.snapshot = snapshot;
      entry.cachedAt = Date.now();
      delete entry.stale;
      saveDiskCache(profilesRoot);
    }
    return snapshot;
  } catch (err) {
    // 若有旧的已登录快照且这次只是瞬时异常，则回退保留上次快照。
    if (cached?.key === key && cached.snapshot?.loggedIn && usageCache.get(profile.id) === entry) {
      entry.snapshot = cached.snapshot;
      entry.cachedAt = cached.cachedAt;
      saveDiskCache(profilesRoot);
      return cached.snapshot;
    }
    throw err;
  } finally {
    delete entry.pending;
  }
}

async function readProfileUsage(
  profilesRoot: string,
  profile: Pick<AccountProfileView, 'id' | 'provider' | 'billingType' | 'profileDir'>,
  platform: string,
  activeEmail?: string | null,
): Promise<ProfileUsageSnapshot> {
  const nowMs = Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  if (profile.billingType === 'api_key') {
    const snapshot: ProfileUsageSnapshot = { loggedIn: true, checkedAt, note: 'API Key 按量计费' };
    return snapshot;
  }

  let resolvedDir: string;
  try {
    resolvedDir = resolveProfileDirectory(profilesRoot, profile.profileDir);
  } catch {
    return { loggedIn: false, checkedAt };
  }

  // 1. Codex (ChatGPT WHAM 5h + 7d usage API)
  if (platform === 'codex') {
    const { accessToken, accountId, accountEmail, hasAnyCred } = readCodexAuth(resolvedDir);
    if (!hasAnyCred) {
      const snapshot: ProfileUsageSnapshot = { loggedIn: false, checkedAt };
      return snapshot;
    }
    if (!accessToken) {
      const snapshot: ProfileUsageSnapshot = { loggedIn: true, accountEmail, checkedAt };
      return snapshot;
    }
    try {
      const res = await fetch('https://chatgpt.com/backend-api/wham/usage', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': 'codex-cli',
          Accept: 'application/json',
          ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}),
        },
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) {
        const snapshot: ProfileUsageSnapshot = {
          loggedIn: res.status !== 401,
          accountEmail,
          checkedAt,
          error: res.status === 401 ? '登录凭据已过期，请重新网页登录' : `额度接口返回 HTTP ${res.status}`,
        };
        return snapshot;
      }
      const body = (await res.json()) as RawWhamResponse;
      const snapshot: ProfileUsageSnapshot = {
        loggedIn: true,
        planType: typeof body.plan_type === 'string' ? body.plan_type : null,
        accountEmail,
        primary: parseWhamWindow(body.rate_limit?.primary_window, '5小时额度'),
        secondary: parseWhamWindow(body.rate_limit?.secondary_window, '周额度'),
        checkedAt,
      };
      return snapshot;
    } catch {
      const snapshot: ProfileUsageSnapshot = {
        loggedIn: true,
        accountEmail,
        checkedAt,
        error: '额度查询超时，稍后自动重试',
      };
      return snapshot;
    }
  }

  // 2. Claude Code (Anthropic OAuth 5h + 7d usage API)
  if (platform === 'claude' || platform === 'claude-code') {
    const { accessToken, planType, accountEmail, hasAnyCred } = readClaudeAuth(resolvedDir);
    if (!hasAnyCred) {
      const snapshot: ProfileUsageSnapshot = { loggedIn: false, checkedAt };
      return snapshot;
    }
    if (!accessToken) {
      const snapshot: ProfileUsageSnapshot = { loggedIn: true, planType, accountEmail, checkedAt };
      return snapshot;
    }
    try {
      const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) {
        const snapshot: ProfileUsageSnapshot = {
          loggedIn: res.status !== 401,
          planType,
          accountEmail,
          checkedAt,
          ...(res.status === 401 ? { error: '登录凭据已过期，请重新网页登录' } : { note: `已登录（HTTP ${res.status}）` }),
        };
        return snapshot;
      }
      const body = (await res.json()) as RawClaudeUsageResponse;
      const snapshot: ProfileUsageSnapshot = {
        loggedIn: true,
        planType,
        accountEmail,
        primary: parseClaudeWindow(body.five_hour, '5小时额度', 18_000),
        secondary: parseClaudeWindow(body.seven_day ?? body.seven_day_opus, '周额度', 604_800),
        checkedAt,
      };
      return snapshot;
    } catch {
      const snapshot: ProfileUsageSnapshot = { loggedIn: true, planType, accountEmail, checkedAt, error: '额度查询超时' };
      return snapshot;
    }
  }

  // 3. Antigravity & Gemini CLI (agy usage / Google Cloud Code Assist quota API)
  if (platform === 'antigravity' || platform === 'anti-gravity' || platform === 'gemini') {
    if (platform === 'antigravity' || platform === 'anti-gravity') {
      const cliSnapshot = await probeAntigravityCliUsage(resolvedDir, checkedAt, activeEmail);
      if (cliSnapshot) {
        return cliSnapshot;
      }
    }
    const { accessToken, hasAnyCred } = readGoogleOAuth(resolvedDir);
    if (!hasAnyCred) {
      const snapshot: ProfileUsageSnapshot = { loggedIn: false, checkedAt };
      return snapshot;
    }
    const snapshot = accessToken
      ? await probeGoogleQuota(accessToken, checkedAt)
      : { loggedIn: true, checkedAt, note: '已登录' };
    return snapshot;
  }

  // 4. WorkBuddy / Trae / DSH / 其他订阅平台：检查本地凭据文件
  const loggedIn =
    existsSync(join(resolvedDir, 'auth.json')) ||
    existsSync(join(resolvedDir, 'credentials.json')) ||
    existsSync(join(resolvedDir, '.credentials.json')) ||
    existsSync(join(resolvedDir, 'config.json'));
  const snapshot: ProfileUsageSnapshot = {
    loggedIn,
    checkedAt,
    ...(loggedIn ? { note: '已登录（平台未开放实时额度接口）' } : {}),
  };
  return snapshot;
}
