import type { FailureCode, RecoveryMode } from './contracts.ts';
import { classifyFailure } from './recovery.ts';
import { redactSecrets } from '../secrets/crypto.ts';

/**
 * TAN-11166 线路健康。
 *
 * 一条“线路”由智能体、供应商、账号和模型共同确定。健康状态只来自真实回执：
 * 失败按原因码进入短期冷却，成功立即解除冷却；冷却结束后的第一次真实调用就是
 * 有限恢复探测，探测次数耗尽则转人工。这里不访问数据库、不调用智能体，便于用
 * 虚拟时钟回归限流、额度、凭据与同账号多会话。
 */

export const LINE_FAULT_CODES = [
  'rate-limited',
  'quota-exhausted',
  'credentials-missing',
  'network-transient',
] as const;
export type LineFault = (typeof LINE_FAULT_CODES)[number];

export function isLineFault(code: FailureCode): code is LineFault {
  return (LINE_FAULT_CODES as readonly string[]).includes(code);
}

export type LineKey = {
  teamId: string;
  agentId: string;
  provider: string;
  account: string;
  model: string;
};

export type LineAvailability = {
  available: boolean;
  state: 'healthy' | 'cooling' | 'unavailable';
  fault?: LineFault;
  code?: FailureCode;
  mode?: RecoveryMode;
  reason?: string;
  until?: string;
  retryAfterMs?: number;
  /** 本次可用调用是否属于冷却结束后的恢复探测。 */
  probe?: boolean;
  manual?: boolean;
};

export type LineHealth = {
  key: LineKey;
  state: 'cooling' | 'unavailable';
  fault: LineFault;
  code: FailureCode;
  mode: RecoveryMode;
  summary: string;
  suggestion: string;
  since: string;
  updatedAt: string;
  until?: string;
  resetAt?: string;
  retryAfterMs?: number;
  failures: number;
  probes: number;
  maxProbes: number;
};

export type PatrolQuotaSwitch = {
  line: string;
  reason: string;
  at: string;
};

export type PatrolQuotaStatus = {
  allAccountsExhausted: boolean;
  resetAt?: string;
  settingsHref: string;
  switched?: PatrolQuotaSwitch;
};

type RegistryOptions = {
  now?: () => Date;
  /** 没有新回执时保留健康记录的时间；过期后重新允许真实探测。 */
  retentionMs?: number;
  cooldowns?: Partial<Record<LineFault, number>>;
  maxProbes?: Partial<Record<LineFault, number>>;
  /** 额度耗尽且上游没给重置时间时，多久后允许一次新的真实探测（默认 24 小时）。 */
  quotaRetryMs?: number;
};

const DEFAULT_COOLDOWNS: Record<LineFault, number> = {
  'rate-limited': 60_000,
  'quota-exhausted': 10 * 60_000,
  'credentials-missing': 0,
  'network-transient': 15_000,
};
const DEFAULT_MAX_PROBES: Record<LineFault, number> = {
  'rate-limited': 3,
  'quota-exhausted': 1,
  'credentials-missing': 0,
  'network-transient': 3,
};
/** 连续失败时冷却最多翻倍到这里，避免永久封禁；仍由探测上限转人工。 */
const MAX_COOLDOWNS: Record<LineFault, number> = {
  'rate-limited': 15 * 60_000,
  'quota-exhausted': 2 * 60 * 60_000,
  'credentials-missing': 0,
  'network-transient': 2 * 60_000,
};
const FAULT_LABEL: Record<LineFault, string> = {
  'rate-limited': '限流',
  'quota-exhausted': '额度不足',
  'credentials-missing': '凭据缺失',
  'network-transient': '网络瞬断',
};

export function lineId(key: LineKey): string {
  return JSON.stringify([key.teamId, key.agentId, key.provider, key.account, key.model]);
}

/** DSH 等线路的模型 ID 是 [provider, model] 元组；普通模型 ID 视为无供应商前缀。 */
export function parseModelRoute(model: string): { provider: string; model: string } {
  try {
    const parsed = JSON.parse(model) as unknown;
    if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[0] === 'string' &&
        typeof parsed[1] === 'string' && parsed[0].trim() && parsed[1].trim()) {
      return { provider: parsed[0].trim(), model: parsed[1].trim() };
    }
  } catch { /* 普通模型 ID 不是 JSON，按自身作为线路模型。 */ }
  return { provider: '', model };
}

export function lineLabel(key: LineKey): string {
  return `${key.agentId} · ${key.provider || '默认供应商'} · ${key.account || '默认账号'} · ${key.model}`;
}

/** 面向界面的账号标识脱敏，避免泄露邮箱、令牌或完整账号 ID。 */
export function maskAccountRef(account: string): string {
  const safe = redactSecrets(account.trim());
  if (!safe || safe === 'default' || safe === '默认账号') return '默认账号';
  if (/\[已脱敏\]|\*{3,}/.test(safe)) return safe;
  const at = safe.indexOf('@');
  if (at > 0) {
    const local = safe.slice(0, at);
    const domain = safe.slice(at + 1);
    const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
    return `${prefix}***@${domain}`;
  }
  if (safe.length <= 4) return safe.slice(0, 1) + '***';
  if (safe.length <= 8) return safe.slice(0, 2) + '***' + safe.slice(-1);
  return safe.slice(0, 3) + '***' + safe.slice(-3);
}

export function maskedLineLabel(key: LineKey, agentName?: string): string {
  const safeAgent = redactSecrets(agentName || key.agentId);
  const safeProvider = redactSecrets(key.provider || '默认供应商');
  const safeAccount = maskAccountRef(key.account || 'default');
  const safeModel = redactSecrets(key.model);
  return `${safeAgent} · ${safeProvider} · ${safeAccount} · ${safeModel}`;
}

/** 仅在错误对象或文案明确给出重置时间或等待时长时提取，不猜测未知重置时间。 */
export function extractQuotaResetAt(error: unknown, now: Date, retryAfterMs?: number): string | undefined {
  if (error && typeof error === 'object') {
    const raw = (error as { resetAt?: unknown }).resetAt;
    if (typeof raw === 'string' && Number.isFinite(Date.parse(raw))) return new Date(Date.parse(raw)).toISOString();
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return new Date(raw).toISOString();
  }
  const text = textOf(error);
  const match = /(?:reset(?:s)?(?:\s+at)?|重置时间|恢复时间|额度重置)[：:\s=]*(\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?)/i.exec(text);
  if (match) {
    const parsed = Date.parse(match[1]!.replace(' ', 'T'));
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return new Date(now.getTime() + Math.round(retryAfterMs)).toISOString();
  }
  // 上游常写“额度将在 3 小时后重置”而不是绝对时间；只在文案明确给出时长时换算。
  const relative = /(?:额度|配额|quota).{0,24}?(?:重置|恢复|reset).{0,12}?(?:在|after|in)?\s*(\d+(?:\.\d+)?)\s*(分钟|分|小时|时|天|minutes?|mins?|hours?|hrs?|days?)/i.exec(text)
    ?? /(\d+(?:\.\d+)?)\s*(分钟|分|小时|时|天|minutes?|mins?|hours?|hrs?|days?)\s*(?:后|之后|内)?\s*(?:额度|配额|quota)?\s*(?:重置|恢复|reset)/i.exec(text);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2]!.toLowerCase();
    const ms = unit.startsWith('天') || unit.startsWith('day') ? 24 * 60 * 60_000
      : unit.startsWith('小时') || unit.startsWith('时') || unit.startsWith('hour') || unit.startsWith('hr') ? 60 * 60_000
        : 60_000;
    if (Number.isFinite(amount) && amount > 0) return new Date(now.getTime() + Math.round(amount * ms)).toISOString();
  }
  return undefined;
}

/**
 * 汇总全账号额度耗尽状态（R10 -> R12）。
 * 只有当候选授权线路全部明确为 quota-exhausted 时才返回 allAccountsExhausted=true；
 * 仅部分账号用尽、余额未知、限流、网络、凭据错误或 DSH 初始化超时一律为 false。
 */
export function summarizeQuotaStatus(input: {
  candidateLines: LineKey[];
  health: LineHealth[];
  blockedCodes: Array<FailureCode | undefined>;
  switched?: PatrolQuotaSwitch;
  settingsHref?: string;
}): PatrolQuotaStatus {
  const settingsHref = input.settingsHref ?? '#/settings/providers';
  const quotaEntries = input.health.filter((entry) => entry.fault === 'quota-exhausted');
  const quotaIds = new Set(quotaEntries.map((entry) => lineId(entry.key)));
  const uniqueCandidates = [...new Map(input.candidateLines.map((key) => [lineId(key), key])).values()];
  const hasQuotaBlockedTask = input.blockedCodes.some((code) => code === 'quota-exhausted');

  let allAccountsExhausted = false;
  if (uniqueCandidates.length > 0) {
    allAccountsExhausted = quotaEntries.length > 0 && uniqueCandidates.every((key) => quotaIds.has(lineId(key)));
  } else if (quotaEntries.length > 0 && hasQuotaBlockedTask && !input.switched) {
    const nonQuotaFault = input.health.some((entry) => entry.fault !== 'quota-exhausted');
    allAccountsExhausted = !nonQuotaFault;
  }

  const resetTimes = quotaEntries
    .map((entry) => entry.resetAt)
    .filter((value): value is string => Boolean(value && Number.isFinite(Date.parse(value))))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const resetAt = allAccountsExhausted ? resetTimes[0] : undefined;

  return {
    allAccountsExhausted,
    ...(resetAt ? { resetAt } : {}),
    settingsHref,
    ...(!allAccountsExhausted && input.switched ? { switched: input.switched } : {}),
  };
}

/**
 * WorkBuddy 免费额度不足时是否允许付费重试。
 * 只有“确实是免费额度故障”且“轮巡设置已授权付费”时才转付费；其他情况保留原错误。
 */
export function decideWorkBuddyQuotaFallback(input: {
  authorized: boolean;
  freeQuotaExhausted: boolean;
  alreadyPaid?: boolean;
}): 'paid' | 'block' {
  if (!input.freeQuotaExhausted || input.alreadyPaid) return 'block';
  return input.authorized ? 'paid' : 'block';
}

/**
 * 新会话首次派单应走免费版、付费版还是阻塞。
 * 免费线路冷却时，只有已授权付费才改走付费；未授权则阻塞，不产生付费探测。
 */
export function decideWorkBuddyRoute(input: {
  newSession: boolean;
  paidRequested: boolean;
  freeRequested?: boolean;
  freeCatalog: boolean;
  freeAvailable: boolean;
  paidAuthorized: boolean;
}): 'free' | 'paid' | 'requested' | 'block' {
  if (!input.newSession) return 'requested';
  // 远程网关本来就没有免费目录，付费版是唯一线路，不应被当成“额度不足后的付费探测”。
  if (!input.freeCatalog) return input.freeRequested ? 'block' : 'requested';
  if (input.freeRequested) return input.freeAvailable ? 'free' : 'block';
  if (!input.paidRequested) return 'requested';
  if (input.freeAvailable) return 'free';
  return input.paidAuthorized ? 'paid' : 'block';
}

function textOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try { return String(error); } catch { return ''; }
}

export class LineHealthRegistry {
  private readonly entries = new Map<string, LineHealth>();
  private readonly now: () => Date;
  private readonly retentionMs: number;
  private readonly quotaRetryMs: number;
  private readonly cooldowns: Record<LineFault, number>;
  private readonly maxProbes: Record<LineFault, number>;

  constructor(options: RegistryOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.retentionMs = options.retentionMs ?? 60 * 60_000;
    this.quotaRetryMs = options.quotaRetryMs ?? 24 * 60 * 60_000;
    this.cooldowns = { ...DEFAULT_COOLDOWNS, ...options.cooldowns };
    this.maxProbes = { ...DEFAULT_MAX_PROBES, ...options.maxProbes };
  }

  recordFailure(key: LineKey, error: unknown): LineHealth | undefined {
    const classified = classifyFailure(error);
    if (!isLineFault(classified.code)) return undefined;
    const fault = classified.code;
    const now = this.now();
    const id = lineId(key);
    this.pruneExpired(now);
    const prior = this.entries.get(id);
    const wasProbe = Boolean(prior && prior.state === 'cooling' && prior.until &&
      Date.parse(prior.until) <= now.getTime());
    const failures = (prior?.failures ?? 0) + 1;
    const probes = (prior?.probes ?? 0) + (wasProbe ? 1 : 0);
    const maxProbes = this.maxProbes[fault];
    const resetAt = fault === 'quota-exhausted'
      ? extractQuotaResetAt(error, now, classified.retryAfterMs) ?? prior?.resetAt
      : undefined;
    const resetTime = resetAt ? Date.parse(resetAt) : Number.NaN;
    // 已知额度重置时间时，冷却窗口以重置时间为准；在此之前探测失败也不再提前转人工，
    // 否则次日额度恢复后线路会永远停在 unavailable。
    const waitingForReset = Number.isFinite(resetTime) && resetTime > now.getTime();
    const exhausted = fault !== 'credentials-missing' && probes >= maxProbes && !waitingForReset;
    const unavailable = fault === 'credentials-missing' || exhausted;
    const delay = unavailable ? undefined
      : waitingForReset ? resetTime - now.getTime()
        : this.cooldownFor(fault, failures, classified.retryAfterMs);
    const at = now.toISOString();
    const health: LineHealth = {
      key,
      state: unavailable ? 'unavailable' : 'cooling',
      fault,
      code: classified.code,
      mode: classified.mode,
      summary: redactSecrets(textOf(error)).slice(0, 600),
      suggestion: classified.suggestion,
      since: prior?.key && prior.fault === fault ? prior.since : at,
      updatedAt: at,
      ...(delay === undefined ? {} : { until: new Date(now.getTime() + delay).toISOString(), retryAfterMs: delay }),
      ...(resetAt ? { resetAt } : {}),
      failures,
      probes,
      maxProbes,
    };
    this.entries.set(id, health);
    return health;
  }

  /** 真实成功回执：立即解除冷却，并返回被解除的记录用于日志。 */
  recordSuccess(key: LineKey): LineHealth | undefined {
    const id = lineId(key);
    const prior = this.entries.get(id);
    this.entries.delete(id);
    return prior;
  }

  clear(key: LineKey): LineHealth | undefined {
    return this.recordSuccess(key);
  }

  availability(key: LineKey): LineAvailability {
    const now = this.now();
    this.pruneExpired(now);
    const id = lineId(key);
    const entry = this.entries.get(id);
    if (!entry) return { available: true, state: 'healthy' };
    // 额度重置时间已到：清掉旧失败计数，本次是真实恢复探测而不是继续人工阻塞。
    // 只认“记录时仍在未来、现在已到点”的重置；否则旧的重置时间会让失败线路无限自动探测。
    if (entry.fault === 'quota-exhausted' && entry.resetAt &&
        Date.parse(entry.resetAt) <= now.getTime() && Date.parse(entry.resetAt) > Date.parse(entry.updatedAt)) {
      this.entries.delete(id);
      return {
        available: true, state: 'healthy', fault: entry.fault, code: entry.code, mode: entry.mode,
        probe: true, until: entry.resetAt,
      };
    }
    if (entry.state === 'unavailable') {
      return {
        available: false, state: 'unavailable', fault: entry.fault, code: entry.code, mode: entry.mode,
        reason: `${FAULT_LABEL[entry.fault]}：${entry.summary}`,
        manual: true,
      };
    }
    const until = entry.until ? Date.parse(entry.until) : Number.NaN;
    if (Number.isFinite(until) && now.getTime() < until) {
      return {
        available: false, state: 'cooling', fault: entry.fault, code: entry.code, mode: entry.mode,
        reason: `${FAULT_LABEL[entry.fault]}冷却中：${entry.summary}`,
        until: entry.until, retryAfterMs: until - now.getTime(),
      };
    }
    if (entry.probes >= entry.maxProbes) {
      return {
        available: false, state: 'unavailable', fault: entry.fault, code: entry.code, mode: entry.mode,
        reason: `${FAULT_LABEL[entry.fault]}：恢复探测次数已用完（${entry.probes}/${entry.maxProbes}）。`,
        manual: true,
      };
    }
    return {
      available: true, state: 'healthy', fault: entry.fault, code: entry.code, mode: entry.mode,
      probe: true, ...(entry.until ? { until: entry.until } : {}),
    };
  }

  list(teamId?: string): LineHealth[] {
    this.pruneExpired(this.now());
    return [...this.entries.values()]
      .filter((entry) => !teamId || entry.key.teamId === teamId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((entry) => ({ ...entry, key: { ...entry.key } }));
  }

  private cooldownFor(fault: LineFault, failures: number, retryAfterMs?: number): number {
    if (fault === 'rate-limited' && retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) {
      return Math.min(Math.max(0, Math.round(retryAfterMs)), MAX_COOLDOWNS[fault]);
    }
    const base = this.cooldowns[fault];
    const multiplier = 2 ** Math.min(Math.max(failures - 1, 0), 5);
    return Math.min(Math.round(base * multiplier), MAX_COOLDOWNS[fault] || base);
  }

  private pruneExpired(now: Date): void {
    const cutoff = now.getTime() - this.retentionMs;
    for (const [id, entry] of this.entries) {
      // 凭据缺失等需人工处理的记录不能因缓存过期而被静默放行，必须由成功回执或人工清除。
      if (entry.state === 'unavailable' && entry.fault === 'credentials-missing') continue;
      // 额度耗尽要等真实重置或兜底 24 小时探测；缓存过期不能先把线路“悄悄放行”。
      if (entry.fault === 'quota-exhausted') {
        const resetAt = entry.resetAt ? Date.parse(entry.resetAt) : Number.NaN;
        if (Number.isFinite(resetAt)) {
          // 记录时仍在未来的重置时间已到点：允许恢复；记录时就已过期的旧重置时间不自动放行。
          if (resetAt <= now.getTime() && resetAt > Date.parse(entry.updatedAt)) this.entries.delete(id);
          continue;
        }
        if (now.getTime() - Date.parse(entry.updatedAt) < this.quotaRetryMs) continue;
        this.entries.delete(id);
        continue;
      }
      if (Date.parse(entry.updatedAt) < cutoff) this.entries.delete(id);
    }
  }
}
