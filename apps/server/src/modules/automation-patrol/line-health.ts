import type { FailureCode, RecoveryMode } from './contracts.ts';
import { classifyFailure, isGitTransportFailure, resetAtFromError, type FailureClassification } from './recovery.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import {
  mayRelay,
  type AccountProvider,
  type BillingType,
  type RelayErrorCode,
  type RelayOrderingStrategy,
} from '@daex/core';
import { planRelayRoute, type RelayRouteProfile } from '../dispatcher/selector.ts';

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
  return resetAtFromError(error, now, retryAfterMs);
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
    if (classified.code === 'network-transient' && isGitTransportFailure(error)) return undefined;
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

/* -------------------------------------------------------------------------- */
/* TAN-11215：账号 Profile 级冷却 / 熔断状态机                                 */
/* -------------------------------------------------------------------------- */

/**
 * Profile 级状态机与模型线路 `LineHealthRegistry` 分开：
 * - `LineKey` 描述「智能体 + 供应商 + 账号 + 模型」的一条模型线路；
 * - `ProfileLifecycle` 描述一个账号 Profile 的可用性，供账号接力调度器使用。
 *
 * 所有转移都是纯函数，时间一律由调用方传入，便于虚拟时钟回归冷却、单次恢复探测
 * 与 403/401 熔断。这里不读写数据库，也不接触任何登录态或凭据原文。
 */
export const PROFILE_FAULTS = [
  'rate-limited',
  'quota-exhausted',
  'credentials-missing',
  'permission-denied',
  'network-transient',
] as const;
export type ProfileFault = (typeof PROFILE_FAULTS)[number];
export type ProfileLifecycleState = 'healthy' | 'cooling' | 'circuit_open';
export type ProfileCircuitReason = 'risk' | 'probe-exhausted';

/** 403/风控与 401 凭据失效：必须立即熔断，且不得继续用其他账号硬撞重试。 */
export const PROFILE_RISK_FAULTS: readonly ProfileFault[] = [
  'permission-denied',
  'credentials-missing',
];

export function isProfileRiskFault(fault: string | null | undefined): fault is
  | 'permission-denied'
  | 'credentials-missing' {
  return fault === 'permission-denied' || fault === 'credentials-missing';
}

const PROFILE_COOLDOWN_DEFAULTS: Record<ProfileFault, number> = {
  'rate-limited': 60_000,
  'quota-exhausted': 10 * 60_000,
  'credentials-missing': 0,
  'permission-denied': 0,
  'network-transient': 15_000,
};
const PROFILE_MAX_COOLDOWNS: Record<ProfileFault, number> = {
  'rate-limited': 15 * 60_000,
  'quota-exhausted': 2 * 60 * 60_000,
  'credentials-missing': 0,
  'permission-denied': 0,
  'network-transient': 2 * 60_000,
};
const PROFILE_DEFAULT_MAX_PROBES: Record<ProfileFault, number> = {
  'rate-limited': 3,
  'quota-exhausted': 3,
  'credentials-missing': 0,
  'permission-denied': 0,
  'network-transient': 3,
};
const PROFILE_FAULT_LABELS: Record<ProfileFault, string> = {
  'rate-limited': '限流',
  'quota-exhausted': '额度不足',
  'credentials-missing': '凭据失效',
  'permission-denied': '权限拒绝/风控',
  'network-transient': '网络瞬断',
};
const PROFILE_FAULT_SUGGESTIONS: Record<ProfileFault, string> = {
  'rate-limited': '等待限流冷却结束后的单次受控恢复探测。',
  'quota-exhausted': '按额度重置时间冷却；到期后只允许一次受控恢复探测。',
  'credentials-missing': '立即熔断并告警；重新登录并探测成功，或人工重置后再使用。',
  'permission-denied': '立即熔断并告警；人工确认风控/权限问题并重置，或重新登录探测后再使用。',
  'network-transient': '短暂退避后允许一次受控恢复探测。',
};

export type ProfileLifecycle = {
  profileId: string;
  state: ProfileLifecycleState;
  fault: ProfileFault | null;
  code: FailureCode | null;
  summary: string | null;
  suggestion: string | null;
  since: string;
  updatedAt: string;
  cooldownUntil: string | null;
  resetAt: string | null;
  failures: number;
  probes: number;
  maxProbes: number;
  /** 冷却到期后的单次恢复探测已被占用；其他调用方必须等待探测结果。 */
  probePending: boolean;
  lastProbeAt: string | null;
  circuitReason: ProfileCircuitReason | null;
};

export type ProfileCircuitAlert = {
  type: 'circuit-open-alert';
  profileId: string;
  fault: ProfileFault;
  circuitReason: ProfileCircuitReason;
  code: FailureCode | null;
  summary: string;
  at: string;
};

export type ProfileLifecycleAvailability = {
  available: boolean;
  state: ProfileLifecycleState;
  probe: boolean;
  fault?: ProfileFault | null;
  reason?: string;
  until?: string;
  resetAt?: string;
  retryAfterMs?: number;
  manual?: boolean;
};

export function healthyProfileLifecycle(profileId: string, now: Date): ProfileLifecycle {
  const at = now.toISOString();
  return {
    profileId,
    state: 'healthy',
    fault: null,
    code: null,
    summary: null,
    suggestion: null,
    since: at,
    updatedAt: at,
    cooldownUntil: null,
    resetAt: null,
    failures: 0,
    probes: 0,
    maxProbes: 0,
    probePending: false,
    lastProbeAt: null,
    circuitReason: null,
  };
}

export function profileFaultFromCode(code: string | null | undefined): ProfileFault | null {
  return (PROFILE_FAULTS as readonly string[]).includes(code ?? '') ? (code as ProfileFault) : null;
}

function failureStatusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as Record<string, unknown>;
  for (const key of ['status', 'statusCode', 'httpStatus']) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && /^\d{3}$/.test(value)) return Number(value);
  }
  const response = record['response'];
  if (response && typeof response === 'object') {
    const value = (response as Record<string, unknown>)['status'];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

export type ProfileFailureClassification = {
  fault: ProfileFault | null;
  classified: FailureClassification;
};

/**
 * 在通用 `classifyFailure` 之上优先识别显式 403/风控与 401。
 * 文案里同时出现 403 与 unauthorized 时仍按 403（permission-denied）熔断。
 */
export function classifyProfileFailure(error: unknown): ProfileFailureClassification {
  const status = failureStatusOf(error);
  if (!status && isGitTransportFailure(error)) {
    const classified = classifyFailure(error);
    if (classified.code === 'network-transient') return { fault: null, classified };
  }
  const text = textOf(error);
  const rate = /rate[ _-]?limit|\b429\b|too many requests|throttl|限流|请求(?:过于)?频繁/i;
  if (status === 403 || /\b403\b|forbidden|permission[ _-]?denied|risk[ _-]?(?:control|blocked)|风控|账号.{0,8}(?:封禁|被封|冻结)|access denied/i.test(text)) {
    const base = classifyFailure(error);
    return {
      fault: 'permission-denied',
      classified: { ...base, code: 'permission-denied', mode: 'manual', suggestion: PROFILE_FAULT_SUGGESTIONS['permission-denied'] },
    };
  }
  if (status === 401 || /\b401\b|unauthorized|authentication failed|not logged in|login required|invalid.{0,12}(?:api.?key|token|credential)|token.{0,12}(?:expired|invalid)|未登录|登录.{0,16}(?:失效|过期|失败)/i.test(text)) {
    const base = classifyFailure(error);
    return {
      fault: 'credentials-missing',
      classified: { ...base, code: 'credentials-missing', mode: 'manual', suggestion: PROFILE_FAULT_SUGGESTIONS['credentials-missing'] },
    };
  }
  if (rate.test(text) && !/quota|额度|配额|insufficient/i.test(text)) {
    const base = classifyFailure(error);
    if (base.code === 'quota-exhausted') {
      // 429 文案里夹带 quota 时仍按限流处理：限流是短冷却，额度问题才需要 resetAt。
      return {
        fault: 'rate-limited',
        classified: { ...base, code: 'rate-limited', mode: 'auto', suggestion: PROFILE_FAULT_SUGGESTIONS['rate-limited'] },
      };
    }
  }
  const classified = classifyFailure(error);
  return { fault: profileFaultFromCode(classified.code), classified };
}

function profileCooldownDelay(
  fault: ProfileFault,
  failures: number,
  retryAfterMs: number | undefined,
  overrides?: Partial<Record<ProfileFault, number>>,
): number {
  if (fault === 'rate-limited' && retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(Math.round(retryAfterMs), 24 * 60 * 60_000);
  }
  const base = overrides?.[fault] ?? PROFILE_COOLDOWN_DEFAULTS[fault];
  const max = PROFILE_MAX_COOLDOWNS[fault] || base;
  const multiplier = 2 ** Math.min(Math.max(failures - 1, 0), 5);
  return Math.min(Math.round(base * multiplier), max);
}

export type ProfileFailureTransitionInput = {
  profileId?: string;
  previous?: ProfileLifecycle | null;
  error?: unknown;
  /** 调用方已确定 fault 时使用（例如重登探测失败）。 */
  fault?: ProfileFault;
  now: Date;
  retryAfterMs?: number;
  cooldowns?: Partial<Record<ProfileFault, number>>;
  maxProbes?: Partial<Record<ProfileFault, number>>;
};

export type ProfileFailureTransition = {
  lifecycle: ProfileLifecycle;
  alert: ProfileCircuitAlert | null;
  fault: ProfileFault | null;
  code: FailureCode | null;
  message: string;
};

function circuitAlertFor(lifecycle: ProfileLifecycle, now: Date): ProfileCircuitAlert {
  return {
    type: 'circuit-open-alert',
    profileId: lifecycle.profileId,
    fault: lifecycle.fault ?? 'permission-denied',
    circuitReason: lifecycle.circuitReason ?? 'risk',
    code: lifecycle.code,
    summary: lifecycle.summary ?? '',
    at: now.toISOString(),
  };
}

/**
 * 失败转移：
 * - quota/rate/network → cooling（解析 resetAt 优先，否则指数退避）；
 * - permission-denied / credentials-missing → 立即 circuit_open 并返回告警事件；
 * - cooling 到期后的恢复探测连续失败达到上限 → circuit_open(probe-exhausted)，
 *   等待人工重置或重新登录探测。
 */
export function profileFailureTransition(input: ProfileFailureTransitionInput): ProfileFailureTransition {
  const previous = input.previous ?? healthyProfileLifecycle(input.profileId ?? 'profile', input.now);
  const profileId = input.profileId ?? previous.profileId;
  const now = input.now;
  const at = now.toISOString();
  const classified = input.error === undefined ? null : classifyProfileFailure(input.error);
  const fault = input.fault ?? classified?.fault ?? null;
  if (!fault) {
    return {
      lifecycle: { ...previous, profileId },
      alert: null,
      fault: null,
      code: classified?.classified.code ?? null,
      message: classified ? textOf(input.error) : '',
    };
  }
  const code = classified?.classified.code ?? fault;
  const suggestion = classified?.classified.suggestion ?? PROFILE_FAULT_SUGGESTIONS[fault];
  const rawSummary = input.error === undefined ? '' : textOf(input.error).trim();
  const summary = rawSummary
    ? redactSecrets(rawSummary).slice(0, 600)
    : `${PROFILE_FAULT_LABELS[fault]}（${fault}）`;
  const retryAfterMs = input.retryAfterMs ?? classified?.classified.retryAfterMs;
  const wasCooling = previous.state === 'cooling';
  const cooldownMs = previous.cooldownUntil ? Date.parse(previous.cooldownUntil) : Number.NaN;
  const due = wasCooling && Number.isFinite(cooldownMs) && cooldownMs <= now.getTime();
  const wasProbe = wasCooling && (previous.probePending || due);
  const failures = previous.failures + 1;
  const probes = previous.probes + (wasProbe && !previous.probePending ? 1 : 0);
  const since = previous.state !== 'healthy' && previous.fault === fault ? previous.since : at;

  if (isProfileRiskFault(fault)) {
    const lifecycle: ProfileLifecycle = {
      profileId,
      state: 'circuit_open',
      fault,
      code,
      summary,
      suggestion,
      since,
      updatedAt: at,
      cooldownUntil: null,
      resetAt: null,
      failures,
      probes,
      maxProbes: 0,
      probePending: false,
      lastProbeAt: previous.lastProbeAt,
      circuitReason: 'risk',
    };
    return { lifecycle, alert: circuitAlertFor(lifecycle, now), fault, code, message: summary };
  }

  const configuredMaxProbes =
    input.maxProbes?.[fault] ??
    (previous.fault === fault && previous.maxProbes > 0
      ? previous.maxProbes
      : PROFILE_DEFAULT_MAX_PROBES[fault]);
  let resetAt: string | null = null;
  if (fault === 'quota-exhausted' || fault === 'rate-limited') {
    const extracted =
      extractQuotaResetAt(input.error, now, retryAfterMs) ??
      (previous.fault === fault && previous.resetAt ? previous.resetAt : undefined);
    if (extracted && Number.isFinite(Date.parse(extracted)) && Date.parse(extracted) > now.getTime()) {
      resetAt = extracted;
    }
  }
  const waitingForReset = Boolean(resetAt);
  const exhausted = wasProbe && probes >= configuredMaxProbes && !waitingForReset;
  if (exhausted) {
    const lifecycle: ProfileLifecycle = {
      profileId,
      state: 'circuit_open',
      fault,
      code,
      summary,
      suggestion,
      since,
      updatedAt: at,
      cooldownUntil: null,
      resetAt: null,
      failures,
      probes,
      maxProbes: configuredMaxProbes,
      probePending: false,
      lastProbeAt: previous.lastProbeAt,
      circuitReason: 'probe-exhausted',
    };
    return { lifecycle, alert: circuitAlertFor(lifecycle, now), fault, code, message: summary };
  }

  const delay = waitingForReset
    ? Date.parse(resetAt!) - now.getTime()
    : profileCooldownDelay(fault, failures, retryAfterMs, input.cooldowns);
  const cooldownUntil = new Date(now.getTime() + Math.max(0, delay)).toISOString();
  const lifecycle: ProfileLifecycle = {
    profileId,
    state: 'cooling',
    fault,
    code,
    summary,
    suggestion,
    since,
    updatedAt: at,
    cooldownUntil,
    resetAt,
    failures,
    probes,
    maxProbes: configuredMaxProbes,
    probePending: false,
    lastProbeAt: previous.lastProbeAt,
    circuitReason: null,
  };
  return { lifecycle, alert: null, fault, code, message: summary };
}

export type ProfileProbeStart = {
  allowed: boolean;
  probe: boolean;
  lifecycle: ProfileLifecycle;
  reason?: string;
};

/**
 * 占用冷却到期后的单次恢复探测。成功占用后 `probePending=true`，
 * 其他调用方在结果回执前都看到不可用，避免并发探测造成“多号硬撞”。
 */
export function startProfileRecoveryProbe(lifecycle: ProfileLifecycle, now: Date): ProfileProbeStart {
  if (lifecycle.state === 'healthy') {
    return { allowed: true, probe: false, lifecycle };
  }
  if (lifecycle.state === 'circuit_open') {
    return {
      allowed: false,
      probe: false,
      lifecycle,
      reason: '熔断中：仅人工重置或重新登录探测后恢复',
    };
  }
  const untilRaw = lifecycle.cooldownUntil ?? lifecycle.resetAt;
  const until = untilRaw ? Date.parse(untilRaw) : Number.NaN;
  if (!untilRaw || !Number.isFinite(until)) {
    return {
      allowed: false,
      probe: false,
      lifecycle,
      reason: '冷却终点缺失，按 fail-closed 处理并等待人工重置',
    };
  }
  if (now.getTime() < until) {
    return {
      allowed: false,
      probe: false,
      lifecycle,
      reason: `${PROFILE_FAULT_LABELS[lifecycle.fault ?? 'rate-limited']}冷却中，最早 ${untilRaw} 恢复探测`,
    };
  }
  if (lifecycle.probePending) {
    return { allowed: false, probe: false, lifecycle, reason: '恢复探测进行中，必须等待本次回执' };
  }
  const maxProbes = lifecycle.maxProbes || 1;
  if (lifecycle.probes >= maxProbes) {
    return { allowed: false, probe: false, lifecycle, reason: '恢复探测次数已用完，需人工重置或重新登录探测' };
  }
  const at = now.toISOString();
  return {
    allowed: true,
    probe: true,
    lifecycle: {
      ...lifecycle,
      probes: lifecycle.probes + 1,
      probePending: true,
      lastProbeAt: at,
      updatedAt: at,
    },
  };
}

export function profileLifecycleAvailability(
  lifecycle: ProfileLifecycle | null | undefined,
  now: Date,
): ProfileLifecycleAvailability {
  if (!lifecycle || lifecycle.state === 'healthy') {
    return { available: true, state: 'healthy', probe: false };
  }
  if (lifecycle.state === 'circuit_open') {
    const label = lifecycle.fault ? PROFILE_FAULT_LABELS[lifecycle.fault] : '线路';
    return {
      available: false,
      state: 'circuit_open',
      probe: false,
      manual: true,
      fault: lifecycle.fault,
      reason: `${label}熔断：${lifecycle.summary ?? '需人工重置或重新登录探测'}`,
    };
  }
  const untilRaw = lifecycle.cooldownUntil ?? lifecycle.resetAt;
  const until = untilRaw ? Date.parse(untilRaw) : Number.NaN;
  const label = lifecycle.fault ? PROFILE_FAULT_LABELS[lifecycle.fault] : '线路';
  if (!untilRaw || !Number.isFinite(until)) {
    return {
      available: false,
      state: 'cooling',
      probe: false,
      manual: true,
      fault: lifecycle.fault,
      reason: `${label}冷却终点缺失，等待人工重置`,
    };
  }
  if (now.getTime() < until) {
    return {
      available: false,
      state: 'cooling',
      probe: false,
      fault: lifecycle.fault,
      reason: `${label}冷却中：${lifecycle.summary ?? ''}`,
      until: untilRaw,
      ...(lifecycle.resetAt ? { resetAt: lifecycle.resetAt } : {}),
      retryAfterMs: until - now.getTime(),
    };
  }
  if (lifecycle.probePending) {
    return {
      available: false,
      state: 'cooling',
      probe: false,
      fault: lifecycle.fault,
      reason: `${label}恢复探测进行中（单次受控）`,
      until: untilRaw,
    };
  }
  if (lifecycle.probes >= (lifecycle.maxProbes || 1)) {
    return {
      available: false,
      state: 'cooling',
      probe: false,
      manual: true,
      fault: lifecycle.fault,
      reason: `${label}恢复探测次数已用完，需人工重置或重新登录探测`,
    };
  }
  return {
    available: true,
    state: 'cooling',
    probe: true,
    fault: lifecycle.fault,
    until: untilRaw,
    ...(lifecycle.resetAt ? { resetAt: lifecycle.resetAt } : {}),
  };
}

/** 自动可恢复的时间点（只算 cooling；circuit_open 只能人工重置/重登探测）。 */
export function profileLifecycleWakeAt(lifecycle: ProfileLifecycle | null | undefined): string | null {
  if (!lifecycle || lifecycle.state !== 'cooling' || lifecycle.probePending) return null;
  if (lifecycle.probes >= (lifecycle.maxProbes || 1)) return null;
  const times = [lifecycle.resetAt, lifecycle.cooldownUntil]
    .filter((value): value is string => Boolean(value && Number.isFinite(Date.parse(value))))
    .map((value) => Date.parse(value));
  if (times.length === 0) return null;
  return new Date(Math.min(...times)).toISOString();
}

export function recordProfileSuccess(lifecycle: ProfileLifecycle, now: Date): ProfileLifecycle {
  return healthyProfileLifecycle(lifecycle.profileId, now);
}

/**
 * 人工重置是熔断的唯一非探测出口：清空失败计数并恢复 healthy。
 * 重新登录探测由 `reloginProfileLifecycle` 表达，成功同样恢复 healthy。
 */
export function manualResetProfileLifecycle(profileId: string, now: Date): ProfileLifecycle {
  return healthyProfileLifecycle(profileId, now);
}

export type ProfileReloginOutcome =
  | { ok: true }
  | { ok: false; error?: unknown };

export function reloginProfileLifecycle(
  lifecycle: ProfileLifecycle,
  outcome: ProfileReloginOutcome,
  now: Date,
): { lifecycle: ProfileLifecycle; alert: ProfileCircuitAlert | null; recovered: boolean } {
  if (lifecycle.state !== 'circuit_open') {
    return { lifecycle, alert: null, recovered: lifecycle.state === 'healthy' };
  }
  if (outcome.ok) {
    return { lifecycle: healthyProfileLifecycle(lifecycle.profileId, now), alert: null, recovered: true };
  }
  const transition = profileFailureTransition({
    previous: { ...lifecycle, probes: lifecycle.probes + 1, probePending: false },
    error: outcome.error,
    fault: lifecycle.fault ?? undefined,
    now,
  });
  return { lifecycle: transition.lifecycle, alert: transition.alert, recovered: false };
}

/* -------------------------------------------------------------------------- */
/* TAN-11215：AccountRelayScheduler（同厂商串行锁 / 粘性 / 选路 / 唤醒）         */
/* -------------------------------------------------------------------------- */

export type AccountRelayPolicy = {
  candidates?: readonly string[];
  orderingStrategy?: RelayOrderingStrategy;
  maxConcurrentPerVendor?: number;
  allowedErrorCodes?: readonly string[];
  maxRelaysPerTask?: number;
  enabled?: boolean;
  id?: string;
  teamId?: string | null;
  projectId?: string | null;
};

type NormalizedAccountRelayPolicy = {
  candidates: string[];
  orderingStrategy: RelayOrderingStrategy;
  maxConcurrentPerVendor: number;
  allowedErrorCodes: string[];
  maxRelaysPerTask: number;
  enabled: boolean;
  id: string | null;
  teamId: string | null;
  projectId: string | null;
};

const DEFAULT_ACCOUNT_RELAY_ALLOWED_ERRORS = ['quota-exhausted', 'rate-limited'] as const;

function normalizeAccountRelayPolicy(
  policy: AccountRelayPolicy | undefined,
  fallbackCandidates: string[],
): NormalizedAccountRelayPolicy {
  const maxConcurrent = policy?.maxConcurrentPerVendor;
  const maxRelays = policy?.maxRelaysPerTask;
  return {
    candidates: [...new Set(policy?.candidates ?? fallbackCandidates)],
    orderingStrategy: policy?.orderingStrategy ?? 'cross-tool-first',
    maxConcurrentPerVendor:
      typeof maxConcurrent === 'number' && Number.isInteger(maxConcurrent) && maxConcurrent >= 1
        ? maxConcurrent
        : 1,
    allowedErrorCodes: [...(policy?.allowedErrorCodes ?? DEFAULT_ACCOUNT_RELAY_ALLOWED_ERRORS)],
    maxRelaysPerTask:
      typeof maxRelays === 'number' && Number.isInteger(maxRelays) && maxRelays >= 0 ? maxRelays : 3,
    enabled: policy?.enabled ?? true,
    id: policy?.id ?? null,
    teamId: policy?.teamId ?? null,
    projectId: policy?.projectId ?? null,
  };
}

export type AccountRelayProfileInput = {
  id: string;
  provider: AccountProvider;
  billingType?: BillingType;
  priority?: number;
  enabled?: boolean;
  agentId?: string | null;
  deviceId?: string | null;
  teamId?: string | null;
  label?: string | null;
  /** 从持久化记录恢复时的初始状态（只在新注册时生效）。 */
  state?: ProfileLifecycleState;
  cooldownUntil?: string | null;
  resetAt?: string | null;
  lastFaultCode?: string | null;
  lastErrorSummary?: string | null;
};

export type AccountRelayProfile = {
  id: string;
  provider: AccountProvider;
  billingType: BillingType;
  priority: number;
  enabled: boolean;
  agentId: string | null;
  deviceId: string;
  teamId: string | null;
  label: string | null;
};

export type AccountRelayAlert = ProfileCircuitAlert & {
  teamId: string | null;
  agentId: string | null;
  deviceId: string | null;
  provider: AccountProvider | null;
  label: string | null;
};

export type AccountRelayWake = {
  kind: 'account-relay-reset';
  at: string;
  earliestResetAt: string;
  teamId: string | null;
  deviceId: string | null;
  taskId: string | null;
  sessionKey: string | null;
  profileIds: string[];
  reason: 'all-exhausted';
};

export type AccountRelayBlockedProfile = {
  profileId: string;
  state: ProfileLifecycleState;
  reason:
    | 'cooling'
    | 'circuit-open'
    | 'risk-blocked'
    | 'probe-in-flight'
    | 'probe-exhausted'
    | 'cooldown-missing'
    | 'disabled'
    | 'missing'
    | 'serial-lock'
    | 'api-concurrency'
    | 'executor-unavailable'
    | 'unknown';
  until: string | null;
};

export type AccountRelayBlockReason =
  | 'policy-disabled'
  | 'no-candidates'
  | 'relay-not-allowed'
  | 'relay-limit'
  | 'risk-circuit-open'
  | 'all-exhausted'
  | 'serial-lock'
  | 'executor-unavailable';

export type AccountRelaySelectInput = {
  policy?: AccountRelayPolicy;
  sessionKey?: string | null;
  taskId?: string | null;
  teamId?: string | null;
  deviceId?: string | null;
  issueId?: string | null;
  currentProfileId?: string | null;
  currentProvider?: AccountProvider | null;
  /** 触发接力/换号的稳定原因码；初始选路或复用粘性账号时省略。 */
  errorCode?: string | null;
  relayCount?: number;
  /** dispatcher 评估为不可用的 Agent，不参与账号接力。 */
  unavailableAgentIds?: ReadonlySet<string>;
  /** 便于调用方在一次选择前同步 Profile 目录。 */
  profiles?: readonly AccountRelayProfileInput[];
  now?: Date;
};

export type AccountRelaySelected = {
  ok: true;
  status: 'selected';
  profile: AccountRelayProfile;
  profileId: string;
  /** 会话已绑定粘性 Profile。 */
  sticky: boolean;
  /** 本次直接沿用了原粘性 Profile（没有换号）。 */
  reusedSticky: boolean;
  probe: boolean;
  relayed: boolean;
  leaseKey: string;
  sessionKey: string | null;
  orderedCandidateIds: string[];
  acquiredAt: string;
};

export type AccountRelayBlocked = {
  ok: false;
  status: 'blocked';
  reason: AccountRelayBlockReason;
  message: string;
  earliestResetAt: string | null;
  wakeAt: string | null;
  requiresManualAction: boolean;
  sessionKey: string | null;
  leaseKey: null;
  blockedProfiles: AccountRelayBlockedProfile[];
  riskProfileId: string | null;
};

export type AccountRelaySelection = AccountRelaySelected | AccountRelayBlocked;

export type AccountRelayFailureContext = {
  sessionKey?: string | null;
  taskId?: string | null;
  deviceId?: string | null;
  policy?: AccountRelayPolicy;
  relayCount?: number;
  /** 调用方已从适配器结构化回执拿到精确故障码时直接使用，避免仅靠错误文案二次分类。 */
  fault?: ProfileFault;
  now?: Date;
};

export type AccountRelayFailureResult = {
  profileId: string;
  recorded: boolean;
  fault: ProfileFault | null;
  code: FailureCode | null;
  state: ProfileLifecycleState;
  circuitOpen: boolean;
  circuitReason: ProfileCircuitReason | null;
  alert: AccountRelayAlert | null;
  relayAllowed: boolean;
  requiresManualAction: boolean;
  earliestResetAt: string | null;
  lifecycle: ProfileLifecycle | null;
};

export type AccountRelaySchedulerOptions = {
  now?: () => Date;
  onAlert?: (alert: AccountRelayAlert) => void;
  onWake?: (wake: AccountRelayWake) => void;
  scheduleTimer?: (callback: () => void, delayMs: number) => unknown;
  cancelTimer?: (handle: unknown) => void;
  cooldowns?: Partial<Record<ProfileFault, number>>;
  maxProbes?: Partial<Record<ProfileFault, number>>;
};

type RelayLease = {
  leaseKey: string;
  profileId: string;
  sessionKey: string | null;
  deviceId: string;
  provider: AccountProvider;
  billingType: BillingType;
  probe: boolean;
  acquiredAt: string;
};

type RiskBlock = {
  profileId: string;
  fault: 'permission-denied' | 'credentials-missing';
  at: string;
};

type PendingWakeInternal = {
  key: string;
  wake: AccountRelayWake;
  atMs: number;
  profileIds: Set<string>;
};

function relayErrorCodeForFault(fault: ProfileFault): RelayErrorCode {
  switch (fault) {
    case 'quota-exhausted':
      return 'quota-exhausted';
    case 'rate-limited':
      return 'rate-limited';
    case 'credentials-missing':
      return 'auth-expired';
    case 'permission-denied':
      return 'risk-blocked';
    case 'network-transient':
      return 'provider-unavailable';
  }
}

function profileRiskFaultFromErrorCode(errorCode: string | null | undefined): 'permission-denied' | 'credentials-missing' | null {
  switch (errorCode) {
    case 'permission-denied':
    case 'risk-blocked':
    case '403':
      return 'permission-denied';
    case 'credentials-missing':
    case 'auth-expired':
    case '401':
      return 'credentials-missing';
    default:
      return null;
  }
}

function relayErrorCodeForInput(errorCode: string): RelayErrorCode | null {
  if (errorCode === 'quota-exhausted' || errorCode === 'rate-limited' || errorCode === 'auth-expired' ||
      errorCode === 'model-unavailable' || errorCode === 'provider-unavailable' || errorCode === 'timeout' ||
      errorCode === 'risk-blocked') {
    return errorCode;
  }
  if (errorCode === 'network-transient') return 'provider-unavailable';
  return null;
}

export class AccountRelayScheduler {
  private readonly now: () => Date;
  private readonly onAlert?: (alert: AccountRelayAlert) => void;
  private readonly onWake?: (wake: AccountRelayWake) => void;
  private readonly scheduleTimer?: (callback: () => void, delayMs: number) => unknown;
  private readonly cancelTimer?: (handle: unknown) => void;
  private readonly cooldowns?: Partial<Record<ProfileFault, number>>;
  private readonly maxProbes?: Partial<Record<ProfileFault, number>>;

  private readonly profiles = new Map<string, AccountRelayProfile>();
  private readonly lifecycles = new Map<string, ProfileLifecycle>();
  private readonly leases = new Map<string, RelayLease>();
  private readonly stickies = new Map<string, string>();
  private readonly riskBlocks = new Map<string, RiskBlock>();
  private readonly wakes = new Map<string, PendingWakeInternal>();
  private readonly alertLog: AccountRelayAlert[] = [];
  private readonly wakeLog: AccountRelayWake[] = [];
  private leaseSequence = 0;
  private timer: { handle: unknown; token: number; atMs: number } | null = null;
  private timerToken = 0;

  constructor(options: AccountRelaySchedulerOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.onAlert = options.onAlert;
    this.onWake = options.onWake;
    this.scheduleTimer = options.scheduleTimer;
    this.cancelTimer = options.cancelTimer;
    this.cooldowns = options.cooldowns;
    this.maxProbes = options.maxProbes;
  }

  upsertProfiles(profiles: readonly AccountRelayProfileInput[]): void {
    for (const input of profiles) this.upsertProfile(input);
  }

  upsertProfile(input: AccountRelayProfileInput): AccountRelayProfile {
    const previous = this.profiles.get(input.id);
    const profile: AccountRelayProfile = {
      id: input.id,
      provider: input.provider,
      billingType: input.billingType ?? previous?.billingType ?? 'subscription',
      priority: input.priority ?? previous?.priority ?? 100,
      enabled: input.enabled ?? previous?.enabled ?? true,
      agentId: input.agentId !== undefined ? input.agentId : previous?.agentId ?? null,
      deviceId: input.deviceId?.trim() || previous?.deviceId || 'local',
      teamId: input.teamId !== undefined ? input.teamId : previous?.teamId ?? null,
      label: input.label !== undefined ? input.label : previous?.label ?? null,
    };
    this.profiles.set(input.id, profile);
    if (previous?.enabled && !profile.enabled) {
      this.clearRiskBlocksForProfile(input.id);
      this.dropLeasesForProfile(input.id, this.now());
    }
    if (!this.lifecycles.has(input.id)) {
      const now = this.now();
      if (input.state === 'cooling' && (input.cooldownUntil || input.resetAt)) {
        const fault = profileFaultFromCode(input.lastFaultCode) ?? 'rate-limited';
        this.lifecycles.set(input.id, {
          ...healthyProfileLifecycle(input.id, now),
          state: 'cooling',
          fault,
          code: fault,
          summary: input.lastErrorSummary ? redactSecrets(input.lastErrorSummary).slice(0, 600) : null,
          suggestion: PROFILE_FAULT_SUGGESTIONS[fault],
          cooldownUntil: input.cooldownUntil ?? input.resetAt ?? null,
          resetAt: input.resetAt ?? null,
          maxProbes: this.maxProbes?.[fault] ?? PROFILE_DEFAULT_MAX_PROBES[fault],
        });
      } else if (input.state === 'circuit_open') {
        const fault = profileFaultFromCode(input.lastFaultCode) ?? 'permission-denied';
        this.lifecycles.set(input.id, {
          ...healthyProfileLifecycle(input.id, now),
          state: 'circuit_open',
          fault,
          code: fault,
          summary: input.lastErrorSummary ? redactSecrets(input.lastErrorSummary).slice(0, 600) : null,
          suggestion: PROFILE_FAULT_SUGGESTIONS[fault],
          circuitReason: isProfileRiskFault(fault) ? 'risk' : 'probe-exhausted',
        });
        // 从持久化记录恢复出的风控熔断同样要拦住同设备换号硬撞，直到人工重置/重登探测；
        // 但已停用的账号不再参与接力，不得锁死同设备其他正常账号或默认账号。
        if (profile.enabled && isProfileRiskFault(fault)) {
          this.addRiskBlocks(null, profile.deviceId, input.id, fault, now);
        }
      } else {
        this.lifecycles.set(input.id, healthyProfileLifecycle(input.id, now));
      }
    }
    return profile;
  }

  getProfile(profileId: string): AccountRelayProfile | undefined {
    const profile = this.profiles.get(profileId);
    return profile ? { ...profile } : undefined;
  }

  listProfileIds(): string[] {
    return [...this.profiles.keys()];
  }

  /** 移除已删除的账号 Profile，并清理其残留租约、粘性、唤醒与风控熔断锁。 */
  removeProfile(profileId: string, now: Date = this.now()): boolean {
    const existed = this.profiles.delete(profileId);
    this.lifecycles.delete(profileId);
    this.dropLeasesForProfile(profileId, now);
    this.clearRiskBlocksForProfile(profileId);
    for (const [scope, stickyId] of this.stickies) {
      if (stickyId === profileId) this.stickies.delete(scope);
    }
    let wakesChanged = false;
    for (const [key, entry] of this.wakes) {
      if (!entry.wake.profileIds.includes(profileId)) continue;
      const remaining = entry.wake.profileIds.filter((id) => id !== profileId);
      wakesChanged = true;
      if (remaining.length === 0) this.wakes.delete(key);
      else entry.wake.profileIds = remaining;
    }
    if (wakesChanged) this.armTimer();
    return existed;
  }

  /** 清理指向已删除或已停用账号的孤儿风控熔断锁，避免删号/停用后永久阻断同设备派单。 */
  pruneOrphanRiskBlocks(activeEnabledProfileIds: ReadonlySet<string>): number {
    let removed = 0;
    for (const [key, block] of this.riskBlocks) {
      if (!activeEnabledProfileIds.has(block.profileId)) {
        this.riskBlocks.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  lifecycle(profileId: string): ProfileLifecycle | null {
    const state = this.lifecycles.get(profileId);
    return state ? { ...state } : null;
  }

  listLifecycles(): ProfileLifecycle[] {
    return [...this.lifecycles.values()].map((state) => ({ ...state }));
  }

  alerts(): AccountRelayAlert[] {
    return this.alertLog.map((alert) => ({ ...alert }));
  }

  pendingWakes(): AccountRelayWake[] {
    return [...this.wakes.values()]
      .sort((left, right) => left.atMs - right.atMs)
      .map((entry) => ({ ...entry.wake, profileIds: [...entry.wake.profileIds] }));
  }

  nextWakeAt(): string | null {
    const first = [...this.wakes.values()].sort((left, right) => left.atMs - right.atMs)[0];
    return first ? first.wake.at : null;
  }

  activeLeases(): Array<Omit<RelayLease, 'leaseKey' | 'token'>> {
    return [...this.leases.values()].map(({ leaseKey: _leaseKey, ...lease }) => ({ ...lease }));
  }

  activeProfileIds(deviceId: string, provider: AccountProvider): string[] {
    return [
      ...new Set(
        [...this.leases.values()]
          .filter((lease) => lease.deviceId === deviceId && lease.provider === provider)
          .map((lease) => lease.profileId),
      ),
    ];
  }

  select(input: AccountRelaySelectInput): AccountRelaySelection {
    const now = input.now ?? this.now();
    this.flushDueWakes(now);
    if (input.profiles?.length) this.upsertProfiles(input.profiles);
    const allIds = [...this.profiles.keys()];
    const policy = normalizeAccountRelayPolicy(input.policy, allIds);
    const scopeKey = input.sessionKey ?? input.taskId ?? null;
    const leaseKey = scopeKey ?? this.nextLeaseKey();
    const scopeLease = scopeKey ? this.leases.get(scopeKey) : undefined;

    // 403/401：即使调用方忘了先 recordFailure，也不能继续换号；补记熔断后直接阻断。
    const riskFault = profileRiskFaultFromErrorCode(input.errorCode);
    let existingRisk = this.findRiskBlockForSelection(
      scopeKey, input.deviceId, policy, [input.currentProfileId],
    );
    if (riskFault) {
      if (!existingRisk) {
        const riskProfileId =
          input.currentProfileId ??
          (scopeKey ? this.stickies.get(scopeKey) : undefined) ??
          scopeLease?.profileId;
        const profile = riskProfileId ? this.profiles.get(riskProfileId) : undefined;
        if (profile) {
          this.applyFailure(profile, {
            fault: riskFault,
            error: new Error(
              riskFault === 'permission-denied' ? '403 风控/权限拒绝' : '401 凭据失效',
            ),
            context: {
              sessionKey: input.sessionKey,
              taskId: input.taskId,
              deviceId: input.deviceId,
              now,
            },
            now,
          });
        } else if (scopeKey || input.deviceId) {
          this.addRiskBlocks(scopeKey, input.deviceId ?? null, riskProfileId ?? 'unknown', riskFault, now);
        }
      }
      existingRisk = this.findRiskBlockForSelection(
        scopeKey, input.deviceId, policy, [input.currentProfileId],
      );
      return this.riskBlockedSelection(input, policy, scopeKey, existingRisk, now);
    }

    if (existingRisk) {
      return this.riskBlockedSelection(input, policy, scopeKey, existingRisk, now);
    }

    if (!policy.enabled) {
      return this.blockedSelection({
        input, policy, scopeKey, now,
        reason: 'policy-disabled',
        message: '账号接力策略已停用',
        blockedProfiles: this.describeBlockedProfiles(policy, new Set(), new Set(), now, null),
        earlierWake: false,
      });
    }

    if (input.errorCode) {
      const mapped = relayErrorCodeForInput(input.errorCode);
      if (!mapped || !policy.allowedErrorCodes.includes(mapped)) {
        return this.blockedSelection({
          input, policy, scopeKey, now,
          reason: 'relay-not-allowed',
          message: `错误码 ${input.errorCode} 不在接力策略白名单内`,
          blockedProfiles: this.describeBlockedProfiles(policy, new Set(), new Set(), now, null),
          earlierWake: false,
        });
      }
      const relayCount =
        typeof input.relayCount === 'number' && Number.isInteger(input.relayCount) && input.relayCount >= 0
          ? input.relayCount
          : 0;
      if (!mayRelay(policy, mapped, relayCount)) {
        return this.blockedSelection({
          input, policy, scopeKey, now,
          reason: 'relay-limit',
          message: `已达到单任务最大接力次数（${policy.maxRelaysPerTask}）`,
          blockedProfiles: this.describeBlockedProfiles(policy, new Set(), new Set(), now, null),
          earlierWake: true,
        });
      }
    }

    const stickyId = input.errorCode
      ? null
      : input.currentProfileId ?? (scopeKey ? this.stickies.get(scopeKey) : undefined);
    let triedStickyId: string | null = null;

    if (!input.errorCode && stickyId) {
      triedStickyId = stickyId;
      const stickyProfile = this.profiles.get(stickyId);
      const inPolicy = policy.candidates.includes(stickyId);
      if (stickyProfile && inPolicy && stickyProfile.enabled) {
        if (scopeLease && scopeLease.profileId === stickyId && this.leaseStillValid(scopeLease, now)) {
          return this.selectedResult(stickyProfile, {
            scopeKey, leaseKey: scopeLease.leaseKey, probe: scopeLease.probe, relayed: false,
            reusedSticky: true, orderedCandidateIds: [stickyId], now,
          });
        }
        const attempt = this.tryAcquireCandidate(stickyProfile, policy, input, scopeKey, leaseKey, now);
        if (attempt.ok) {
          const selection = attempt.selection;
          return { ...selection, reusedSticky: true, orderedCandidateIds: [stickyId] };
        }
      }
    }

    // 当前会话的旧租约若既不能复用也不能沿粘性继续，必须先释放，避免自己锁住接力。
    if (scopeLease) this.dropLease(scopeLease.leaseKey, now, false);

    const excludeProfileId = triedStickyId ?? input.currentProfileId ?? null;
    const excludeProfile = excludeProfileId ? this.profiles.get(excludeProfileId) : undefined;
    const currentProvider = input.currentProvider ?? excludeProfile?.provider ?? undefined;
    const candidateViews = policy.candidates
      .map((id) => this.profiles.get(id))
      .filter((profile): profile is AccountRelayProfile => Boolean(profile))
      .map((profile) => this.relayCandidateView(profile));
    const plan = planRelayRoute({
      policy: { candidates: policy.candidates, orderingStrategy: policy.orderingStrategy },
      profiles: candidateViews,
      currentProvider: currentProvider ?? null,
      excludeProfileId,
      now,
      unavailableAgentIds: input.unavailableAgentIds,
    });
    const orderedCandidateIds = plan.ordered.map((profile) => profile.id);
    const skippedByExecutor = new Set(plan.skippedByExecutor.map((profile) => profile.id));

    for (const view of plan.ordered) {
      const profile = this.profiles.get(view.id);
      if (!profile) continue;
      const attempt = this.tryAcquireCandidate(profile, policy, input, scopeKey, leaseKey, now);
      if (attempt.ok) {
        return {
          ...attempt.selection,
          relayed: Boolean(input.errorCode),
          reusedSticky: false,
          orderedCandidateIds,
        };
      }
    }

    const blockedProfiles = this.describeBlockedProfiles(
      policy, skippedByExecutor, new Set(orderedCandidateIds), now, scopeKey,
    );
    const reason = this.primaryBlockedReason(blockedProfiles, skippedByExecutor, orderedCandidateIds, policy);
    const earliestResetAt = this.earliestResetAt(policy, skippedByExecutor, now);
    return this.blockedSelection({ input, policy, scopeKey, now, reason, earliestResetAt, blockedProfiles });
  }

  recordFailure(
    profileId: string,
    error: unknown,
    context: AccountRelayFailureContext = {},
  ): AccountRelayFailureResult {
    const profile = this.profiles.get(profileId);
    if (!profile) throw new Error(`未知账号 Profile：${profileId}`);
    const now = context.now ?? this.now();
    return this.applyFailure(profile, { error, context, now, fault: context.fault });
  }

  private applyFailure(
    profile: AccountRelayProfile,
    input: {
      fault?: ProfileFault;
      error?: unknown;
      context: AccountRelayFailureContext;
      now: Date;
    },
  ): AccountRelayFailureResult {
    const { context, now } = input;
    const previous = this.lifecycles.get(profile.id) ?? healthyProfileLifecycle(profile.id, now);
    const classified = input.error === undefined && !input.fault ? null : classifyProfileFailure(input.error);
    const fault = input.fault ?? classified?.fault ?? null;
    if (!fault) {
      return {
        profileId: profile.id,
        recorded: false,
        fault: null,
        code: classified?.classified.code ?? null,
        state: previous.state,
        circuitOpen: previous.state === 'circuit_open',
        circuitReason: previous.circuitReason,
        alert: null,
        relayAllowed: false,
        requiresManualAction: false,
        earliestResetAt: profileLifecycleWakeAt(previous),
        lifecycle: { ...previous },
      };
    }
    // 同一 403/401 已熔断时不重复刷告警，也不重复累加失败计数。
    if (
      previous.state === 'circuit_open' &&
      previous.circuitReason === 'risk' &&
      previous.fault === fault &&
      isProfileRiskFault(fault)
    ) {
      return {
        profileId: profile.id,
        recorded: false,
        fault,
        code: previous.code,
        state: 'circuit_open',
        circuitOpen: true,
        circuitReason: 'risk',
        alert: null,
        relayAllowed: false,
        requiresManualAction: true,
        earliestResetAt: null,
        lifecycle: { ...previous },
      };
    }
    const transition = profileFailureTransition({
      profileId: profile.id,
      previous,
      error: input.error,
      fault: input.fault,
      now,
      cooldowns: this.cooldowns,
      maxProbes: this.maxProbes,
    });
    const lifecycle = transition.lifecycle;
    this.lifecycles.set(profile.id, lifecycle);
    this.dropLeasesForProfile(profile.id, now);

    let alert: AccountRelayAlert | null = null;
    if (transition.alert) {
      alert = {
        ...transition.alert,
        teamId: profile.teamId,
        agentId: profile.agentId,
        deviceId: profile.deviceId,
        provider: profile.provider,
        label: profile.label,
      };
      this.alertLog.push(alert);
      try {
        this.onAlert?.(alert);
      } catch {
        /* 告警订阅者异常不能破坏熔断状态机。 */
      }
    }

    if (isProfileRiskFault(fault)) {
      const deviceId = context.deviceId ?? profile.deviceId;
      this.addRiskBlocks(
        context.sessionKey ?? context.taskId ?? null,
        deviceId,
        profile.id,
        fault,
        now,
      );
    }

    let relayAllowed = true;
    if (context.policy) {
      const normalized = normalizeAccountRelayPolicy(context.policy, [...this.profiles.keys()]);
      relayAllowed =
        normalized.enabled &&
        mayRelay(
          normalized,
          relayErrorCodeForFault(fault),
          typeof context.relayCount === 'number' && Number.isInteger(context.relayCount) && context.relayCount >= 0
            ? context.relayCount
            : 0,
        );
    }
    if (isProfileRiskFault(fault)) relayAllowed = false;
    return {
      profileId: profile.id,
      recorded: true,
      fault,
      code: transition.code,
      state: lifecycle.state,
      circuitOpen: lifecycle.state === 'circuit_open',
      circuitReason: lifecycle.circuitReason,
      alert,
      relayAllowed,
      requiresManualAction: lifecycle.state === 'circuit_open',
      earliestResetAt: profileLifecycleWakeAt(lifecycle),
      lifecycle: { ...lifecycle },
    };
  }

  recordSuccess(
    profileId: string,
    context: { sessionKey?: string | null; taskId?: string | null; now?: Date } = {},
  ): { recovered: boolean; previousState: ProfileLifecycleState | null; lifecycle: ProfileLifecycle | null } {
    const now = context.now ?? this.now();
    const previous = this.lifecycles.get(profileId);
    if (!previous) return { recovered: false, previousState: null, lifecycle: null };
    if (previous.state === 'circuit_open') {
      // 熔断只能人工重置或重新登录探测恢复；普通成功回执不能直接放行。
      return { recovered: false, previousState: previous.state, lifecycle: { ...previous } };
    }
    const lifecycle = recordProfileSuccess(previous, now);
    this.lifecycles.set(profileId, lifecycle);
    this.clearRiskBlocksForProfile(profileId);
    return { recovered: true, previousState: previous.state, lifecycle: { ...lifecycle } };
  }

  manualReset(profileId: string, now: Date = this.now()): ProfileLifecycle {
    const profile = this.profiles.get(profileId);
    if (!profile) throw new Error(`未知账号 Profile：${profileId}`);
    const lifecycle = manualResetProfileLifecycle(profileId, now);
    this.lifecycles.set(profileId, lifecycle);
    this.clearRiskBlocksForProfile(profileId);
    return { ...lifecycle };
  }

  /**
   * 重新登录后的探测结果。`error` 省略表示探测成功；传入错误表示仍失败并保持熔断。
   * 这是除 `manualReset` 之外唯一能解除 circuit_open 的入口。
   */
  recordReloginProbe(
    profileId: string,
    error?: unknown,
    now: Date = this.now(),
  ): { recovered: boolean; lifecycle: ProfileLifecycle | null; alert: AccountRelayAlert | null } {
    const previous = this.lifecycles.get(profileId);
    if (!previous) return { recovered: false, lifecycle: null, alert: null };
    if (previous.state !== 'circuit_open') {
      return {
        recovered: previous.state === 'healthy',
        lifecycle: { ...previous },
        alert: null,
      };
    }
    if (error === undefined) {
      const lifecycle = healthyProfileLifecycle(profileId, now);
      this.lifecycles.set(profileId, lifecycle);
      this.clearRiskBlocksForProfile(profileId);
      return { recovered: true, lifecycle: { ...lifecycle }, alert: null };
    }
    const profile = this.profiles.get(profileId);
    const outcome = profileFailureTransition({
      profileId,
      previous: { ...previous, probes: previous.probes + 1, probePending: false },
      error,
      fault: previous.fault ?? undefined,
      now,
      cooldowns: this.cooldowns,
      maxProbes: this.maxProbes,
    });
    this.lifecycles.set(profileId, outcome.lifecycle);
    let alert: AccountRelayAlert | null = null;
    if (outcome.alert) {
      alert = {
        ...outcome.alert,
        teamId: profile?.teamId ?? null,
        agentId: profile?.agentId ?? null,
        deviceId: profile?.deviceId ?? null,
        provider: profile?.provider ?? null,
        label: profile?.label ?? null,
      };
      this.alertLog.push(alert);
      try {
        this.onAlert?.(alert);
      } catch {
        /* 忽略告警订阅者异常。 */
      }
    }
    return { recovered: false, lifecycle: { ...outcome.lifecycle }, alert };
  }

  /** 释放会话租约（默认保留粘性，下一次恢复/重试仍优先原号）。 */
  release(sessionOrLeaseKey: string, options: { keepSticky?: boolean } = {}): boolean {
    const now = this.now();
    const released = this.dropLease(sessionOrLeaseKey, now, true);
    if (options.keepSticky === false) this.stickies.delete(sessionOrLeaseKey);
    return released;
  }

  /** 任务/会话完成：释放租约并解除粘性。 */
  complete(sessionOrLeaseKey: string): boolean {
    const released = this.dropLease(sessionOrLeaseKey, this.now(), true);
    this.stickies.delete(sessionOrLeaseKey);
    return released;
  }

  flushDueWakes(now: Date = this.now()): AccountRelayWake[] {
    const nowMs = now.getTime();
    const due = [...this.wakes.values()]
      .filter((entry) => entry.atMs <= nowMs)
      .sort((left, right) => left.atMs - right.atMs);
    for (const entry of due) this.wakes.delete(entry.key);
    const fired: AccountRelayWake[] = [];
    for (const entry of due) {
      const wake = { ...entry.wake, profileIds: [...entry.wake.profileIds] };
      fired.push(wake);
      this.wakeLog.push(wake);
      try {
        this.onWake?.(wake);
      } catch {
        /* 轮巡唤醒回调异常不能阻塞其它到期唤醒。 */
      }
    }
    this.armTimer();
    return fired;
  }

  wakeHistory(): AccountRelayWake[] {
    return this.wakeLog.map((wake) => ({ ...wake, profileIds: [...wake.profileIds] }));
  }

  private nextLeaseKey(): string {
    this.leaseSequence += 1;
    return `anon:${this.leaseSequence}`;
  }

  private selectedResult(
    profile: AccountRelayProfile,
    input: {
      scopeKey: string | null;
      leaseKey: string;
      probe: boolean;
      relayed: boolean;
      reusedSticky: boolean;
      orderedCandidateIds: string[];
      now: Date;
    },
  ): AccountRelaySelected {
    return {
      ok: true,
      status: 'selected',
      profile: { ...profile },
      profileId: profile.id,
      sticky: Boolean(input.scopeKey),
      reusedSticky: input.reusedSticky,
      probe: input.probe,
      relayed: input.relayed,
      leaseKey: input.leaseKey,
      sessionKey: input.scopeKey,
      orderedCandidateIds: input.orderedCandidateIds,
      acquiredAt: input.now.toISOString(),
    };
  }

  private tryAcquireCandidate(
    profile: AccountRelayProfile,
    policy: NormalizedAccountRelayPolicy,
    input: AccountRelaySelectInput,
    scopeKey: string | null,
    leaseKey: string,
    now: Date,
  ): { ok: true; selection: AccountRelaySelected } | { ok: false; blocked: AccountRelayBlockedProfile } {
    const lifecycle = this.lifecycles.get(profile.id) ?? healthyProfileLifecycle(profile.id, now);
    if (!this.lifecycles.has(profile.id)) this.lifecycles.set(profile.id, lifecycle);
    if (!profile.enabled) {
      return { ok: false, blocked: { profileId: profile.id, state: lifecycle.state, reason: 'disabled', until: null } };
    }
    const availability = profileLifecycleAvailability(lifecycle, now);
    if (!availability.available) {
      return {
        ok: false,
        blocked: {
          profileId: profile.id,
          state: lifecycle.state,
          reason: this.availabilityBlockReason(lifecycle, availability),
          until: availability.until ?? null,
        },
      };
    }
    const lockBlocked = this.lockBlockReason(profile, policy, leaseKey);
    if (lockBlocked) {
      return { ok: false, blocked: { profileId: profile.id, state: lifecycle.state, reason: lockBlocked, until: null } };
    }
    let nextLifecycle = lifecycle;
    let probe = false;
    if (lifecycle.state === 'cooling') {
      const started = startProfileRecoveryProbe(lifecycle, now);
      if (!started.allowed) {
        return {
          ok: false,
          blocked: {
            profileId: profile.id,
            state: lifecycle.state,
            reason: this.availabilityBlockReason(lifecycle, profileLifecycleAvailability(lifecycle, now)),
            until: lifecycle.cooldownUntil ?? lifecycle.resetAt ?? null,
          },
        };
      }
      nextLifecycle = started.lifecycle;
      probe = started.probe;
      this.lifecycles.set(profile.id, nextLifecycle);
    }
    const lease: RelayLease = {
      leaseKey,
      profileId: profile.id,
      sessionKey: scopeKey,
      deviceId: profile.deviceId,
      provider: profile.provider,
      billingType: profile.billingType,
      probe,
      acquiredAt: now.toISOString(),
    };
    this.leases.set(leaseKey, lease);
    if (scopeKey) this.stickies.set(scopeKey, profile.id);
    return {
      ok: true,
      selection: this.selectedResult(profile, {
        scopeKey, leaseKey, probe, relayed: false, reusedSticky: false,
        orderedCandidateIds: [], now,
      }),
    };
  }

  private availabilityBlockReason(
    lifecycle: ProfileLifecycle,
    availability: ProfileLifecycleAvailability,
  ): AccountRelayBlockedProfile['reason'] {
    if (lifecycle.state === 'circuit_open') return 'circuit-open';
    if (availability.manual && !lifecycle.cooldownUntil && !lifecycle.resetAt) return 'cooldown-missing';
    if (lifecycle.probePending) return 'probe-in-flight';
    if (lifecycle.state === 'cooling' && lifecycle.probes >= (lifecycle.maxProbes || 1)) return 'probe-exhausted';
    if (availability.available) return 'unknown';
    return 'cooling';
  }

  private lockBlockReason(
    profile: AccountRelayProfile,
    policy: NormalizedAccountRelayPolicy,
    ignoreLeaseKey: string,
  ): 'serial-lock' | 'api-concurrency' | null {
    const active = [...this.leases.values()].filter((lease) => lease.leaseKey !== ignoreLeaseKey);
    if (profile.billingType === 'subscription') {
      const serialConflict = active.some(
        (lease) =>
          lease.profileId !== profile.id &&
          lease.billingType === 'subscription' &&
          lease.deviceId === profile.deviceId &&
          lease.provider === profile.provider,
      );
      return serialConflict ? 'serial-lock' : null;
    }
    // api_key 不走订阅串行锁；只遵守策略显式配置的同厂商并发上限。
    const apiIds = new Set(
      active
        .filter(
          (lease) =>
            lease.billingType === 'api_key' &&
            lease.deviceId === profile.deviceId &&
            lease.provider === profile.provider,
        )
        .map((lease) => lease.profileId),
    );
    apiIds.add(profile.id);
    return apiIds.size > Math.max(1, policy.maxConcurrentPerVendor) ? 'api-concurrency' : null;
  }

  private leaseStillValid(lease: RelayLease, _now: Date): boolean {
    const profile = this.profiles.get(lease.profileId);
    if (!profile || !profile.enabled) return false;
    const lifecycle = this.lifecycles.get(lease.profileId);
    if (!lifecycle || lifecycle.state === 'healthy') return true;
    return lifecycle.state === 'cooling' && lease.probe && lifecycle.probePending;
  }

  private dropLease(leaseKey: string, now: Date, rollbackProbe: boolean): boolean {
    const lease = this.leases.get(leaseKey);
    if (!lease) return false;
    this.leases.delete(leaseKey);
    if (rollbackProbe && lease.probe) {
      const lifecycle = this.lifecycles.get(lease.profileId);
      if (lifecycle && lifecycle.state === 'cooling' && lifecycle.probePending) {
        this.lifecycles.set(lease.profileId, {
          ...lifecycle,
          probePending: false,
          probes: Math.max(0, lifecycle.probes - 1),
          updatedAt: now.toISOString(),
        });
      }
    }
    return true;
  }

  private dropLeasesForProfile(profileId: string, now: Date): void {
    for (const lease of [...this.leases.values()]) {
      if (lease.profileId === profileId) this.dropLease(lease.leaseKey, now, false);
    }
  }

  private relayCandidateView(profile: AccountRelayProfile): RelayRouteProfile {
    const lifecycle = this.lifecycles.get(profile.id);
    return {
      id: profile.id,
      provider: profile.provider,
      priority: profile.priority,
      enabled: profile.enabled,
      billingType: profile.billingType,
      state: lifecycle?.state ?? 'healthy',
      cooldownUntil:
        lifecycle?.state === 'cooling' ? lifecycle.cooldownUntil ?? lifecycle.resetAt : null,
      agentId: profile.agentId ?? undefined,
      deviceId: profile.deviceId,
    };
  }

  private addRiskBlocks(
    scopeKey: string | null,
    deviceId: string | null,
    profileId: string,
    fault: 'permission-denied' | 'credentials-missing',
    now: Date,
  ): void {
    const at = now.toISOString();
    if (scopeKey) this.riskBlocks.set(`scope:${scopeKey}`, { profileId, fault, at });
    for (const device of new Set([deviceId, this.profiles.get(profileId)?.deviceId].filter(Boolean))) {
      this.riskBlocks.set(`device:${device}`, { profileId, fault, at });
    }
  }

  private findRiskBlock(scopeKey: string | null, deviceId: string | null | undefined): RiskBlock | null {
    if (scopeKey) {
      const scoped = this.riskBlocks.get(`scope:${scopeKey}`);
      if (scoped) return scoped;
    }
    if (deviceId) {
      const device = this.riskBlocks.get(`device:${deviceId}`);
      if (device) return device;
    }
    return null;
  }

  /** 输入未显式带 deviceId 时，也从候选 Profile 的归属设备发现同设备风控阻断。 */
  private findRiskBlockForSelection(
    scopeKey: string | null,
    inputDeviceId: string | null | undefined,
    policy: NormalizedAccountRelayPolicy,
    extraProfileIds: Array<string | null | undefined>,
  ): RiskBlock | null {
    const direct = this.findRiskBlock(scopeKey, inputDeviceId);
    if (direct) return direct;
    const ids = new Set<string>([...policy.candidates, ...extraProfileIds.filter((id): id is string => Boolean(id))]);
    for (const profileId of ids) {
      const profile = this.profiles.get(profileId);
      if (!profile) continue;
      const block = this.findRiskBlock(scopeKey, profile.deviceId);
      if (block) return block;
    }
    return null;
  }

  private clearRiskBlocksForProfile(profileId: string): void {
    for (const [key, block] of this.riskBlocks) {
      if (block.profileId === profileId) this.riskBlocks.delete(key);
    }
  }

  private riskBlockedSelection(
    input: AccountRelaySelectInput,
    policy: NormalizedAccountRelayPolicy,
    scopeKey: string | null,
    risk: RiskBlock | null,
    now: Date,
  ): AccountRelayBlocked {
    const blockedProfiles = this.describeBlockedProfiles(policy, new Set(), new Set(), now, scopeKey);
    const riskProfileId = risk?.profileId ?? null;
    if (riskProfileId && !blockedProfiles.some((entry) => entry.profileId === riskProfileId)) {
      const lifecycle = this.lifecycles.get(riskProfileId);
      blockedProfiles.unshift({
        profileId: riskProfileId,
        state: lifecycle?.state ?? 'circuit_open',
        reason: 'risk-blocked',
        until: null,
      });
    }
    return {
      ok: false,
      status: 'blocked',
      reason: 'risk-circuit-open',
      message:
        '403 风控/权限拒绝或 401 凭据失效触发熔断：已阻止继续换用其他账号硬撞重试，需人工重置或重新登录探测。',
      earliestResetAt: null,
      wakeAt: null,
      requiresManualAction: true,
      sessionKey: scopeKey,
      leaseKey: null,
      blockedProfiles,
      riskProfileId,
    };
  }

  private describeBlockedProfiles(
    policy: NormalizedAccountRelayPolicy,
    skippedByExecutor: ReadonlySet<string>,
    attemptedIds: ReadonlySet<string>,
    now: Date,
    ignoreLeaseKey: string | null,
  ): AccountRelayBlockedProfile[] {
    const seen = new Set<string>();
    const result: AccountRelayBlockedProfile[] = [];
    for (const profileId of policy.candidates) {
      if (seen.has(profileId)) continue;
      seen.add(profileId);
      const profile = this.profiles.get(profileId);
      if (!profile) {
        result.push({ profileId, state: 'healthy', reason: 'missing', until: null });
        continue;
      }
      const lifecycle = this.lifecycles.get(profileId) ?? healthyProfileLifecycle(profileId, now);
      if (!profile.enabled) {
        result.push({ profileId, state: lifecycle.state, reason: 'disabled', until: null });
        continue;
      }
      if (skippedByExecutor.has(profileId)) {
        result.push({ profileId, state: lifecycle.state, reason: 'executor-unavailable', until: null });
        continue;
      }
      const availability = profileLifecycleAvailability(lifecycle, now);
      if (!availability.available) {
        result.push({
          profileId,
          state: lifecycle.state,
          reason: this.availabilityBlockReason(lifecycle, availability),
          until: lifecycle.cooldownUntil ?? lifecycle.resetAt ?? null,
        });
        continue;
      }
      const lockReason = this.lockBlockReason(profile, policy, ignoreLeaseKey ?? '');
      if (lockReason) {
        result.push({ profileId, state: lifecycle.state, reason: lockReason, until: null });
        continue;
      }
      // 没被选中却仍可用：只可能是 sticky 排除（例如当前会话显式换号时排除了当前号）。
      result.push({
        profileId,
        state: lifecycle.state,
        reason: attemptedIds.has(profileId) ? 'unknown' : 'unknown',
        until: null,
      });
    }
    return result;
  }

  private earliestResetAt(
    policy: NormalizedAccountRelayPolicy,
    skippedByExecutor: ReadonlySet<string>,
    now: Date,
  ): string | null {
    let earliest: number | null = null;
    for (const profileId of policy.candidates) {
      const profile = this.profiles.get(profileId);
      if (!profile || !profile.enabled || skippedByExecutor.has(profileId)) continue;
      const wakeAt = profileLifecycleWakeAt(this.lifecycles.get(profileId));
      if (!wakeAt) continue;
      const at = Date.parse(wakeAt);
      if (Number.isFinite(at) && at > now.getTime() && (earliest === null || at < earliest)) earliest = at;
    }
    return earliest === null ? null : new Date(earliest).toISOString();
  }

  private primaryBlockedReason(
    blocked: AccountRelayBlockedProfile[],
    skippedByExecutor: ReadonlySet<string>,
    orderedIds: string[],
    policy: NormalizedAccountRelayPolicy,
  ): AccountRelayBlockReason {
    if (blocked.length === 0) return 'no-candidates';
    const healthReasons = new Set([
      'cooling', 'circuit-open', 'probe-in-flight', 'probe-exhausted', 'cooldown-missing',
    ]);
    if (blocked.every((entry) => entry.reason === 'disabled' || entry.reason === 'missing')) {
      return 'no-candidates';
    }
    if (blocked.some((entry) => entry.reason === 'serial-lock' || entry.reason === 'api-concurrency')) {
      return 'serial-lock';
    }
    if (skippedByExecutor.size > 0 && blocked.every((entry) => entry.reason === 'executor-unavailable' || healthReasons.has(entry.reason) || entry.reason === 'disabled' || entry.reason === 'missing')) {
      if (blocked.every((entry) => entry.reason === 'executor-unavailable')) return 'executor-unavailable';
    }
    if (blocked.every((entry) => healthReasons.has(entry.reason))) return 'all-exhausted';
    if (orderedIds.length === 0 && policy.candidates.length > 0) return 'all-exhausted';
    return 'all-exhausted';
  }

  private blockedSelection(args: {
    input: AccountRelaySelectInput;
    policy: NormalizedAccountRelayPolicy;
    scopeKey: string | null;
    now: Date;
    reason: AccountRelayBlockReason;
    message?: string;
    earliestResetAt?: string | null;
    earlierWake?: boolean;
    blockedProfiles: AccountRelayBlockedProfile[];
  }): AccountRelayBlocked {
    const { input, policy, scopeKey, now, reason, blockedProfiles } = args;
    const earliestResetAt =
      args.earliestResetAt !== undefined
        ? args.earliestResetAt
        : this.earliestResetAt(policy, new Set(), now);
    const wakeAt =
      earliestResetAt && args.earlierWake !== false && Date.parse(earliestResetAt) > 0
        ? earliestResetAt
        : null;
    if (wakeAt) this.scheduleWake(policy, input, scopeKey, wakeAt);
    const manualStates = blockedProfiles.length > 0 &&
      blockedProfiles.every((entry) =>
        entry.state === 'circuit_open' || entry.reason === 'disabled' || entry.reason === 'missing');
    return {
      ok: false,
      status: 'blocked',
      reason,
      message:
        args.message ??
        (reason === 'all-exhausted'
          ? `所有候选账号均在冷却或熔断中${earliestResetAt ? `；最早恢复时间 ${earliestResetAt}` : '；需人工重置或重新登录探测'}`
          : reason === 'serial-lock'
            ? '同设备同厂商的消费级订阅账号正被占用，严格串行锁阻止并发激活第二个订阅 Profile'
            : reason === 'executor-unavailable'
              ? '候选账号关联的 Agent 当前不可由 dispatcher 执行'
              : '当前没有可用的账号候选'),
      earliestResetAt,
      wakeAt,
      requiresManualAction: manualStates && !earliestResetAt,
      sessionKey: scopeKey,
      leaseKey: null,
      blockedProfiles,
      riskProfileId: null,
    };
  }

  private scheduleWake(
    policy: NormalizedAccountRelayPolicy,
    input: AccountRelaySelectInput,
    scopeKey: string | null,
    at: string,
  ): void {
    const atMs = Date.parse(at);
    if (!Number.isFinite(atMs)) return;
    const teamId = input.teamId ?? input.policy?.teamId ?? policy.teamId ?? null;
    const deviceId = input.deviceId ?? null;
    const key = `${teamId ?? ''}|${deviceId ?? ''}|${scopeKey ?? ''}`;
    const existing = this.wakes.get(key);
    const profileIds = new Set([
      ...(existing ? existing.profileIds : []),
      ...policy.candidates,
    ]);
    const wake: AccountRelayWake = {
      kind: 'account-relay-reset',
      at: new Date(atMs).toISOString(),
      earliestResetAt: new Date(atMs).toISOString(),
      teamId,
      deviceId,
      taskId: input.taskId ?? null,
      sessionKey: input.sessionKey ?? null,
      profileIds: [...profileIds],
      reason: 'all-exhausted',
    };
    if (existing && existing.atMs <= atMs) {
      existing.profileIds = profileIds;
      existing.wake.profileIds = [...profileIds];
      return;
    }
    this.wakes.set(key, { key, wake, atMs, profileIds });
    this.armTimer();
  }

  private armTimer(): void {
    const next = [...this.wakes.values()].sort((left, right) => left.atMs - right.atMs)[0];
    if (!next) {
      if (this.timer) this.cancelArmTimer(this.timer.handle);
      this.timer = null;
      return;
    }
    if (this.timer && this.timer.atMs <= next.atMs) return;
    if (this.timer) this.cancelArmTimer(this.timer.handle);
    const token = ++this.timerToken;
    const atMs = next.atMs;
    const callback = () => {
      if (token !== this.timerToken) return;
      this.timer = null;
      this.flushDueWakes();
    };
    const delay = Math.max(0, atMs - this.now().getTime());
    const handle = this.scheduleTimer
      ? this.scheduleTimer(callback, delay)
      : (() => {
          const timer = setTimeout(callback, delay);
          (timer as { unref?: () => void }).unref?.();
          return timer;
        })();
    this.timer = { handle, token, atMs };
  }

  private cancelArmTimer(handle: unknown): void {
    if (this.cancelTimer) {
      this.cancelTimer(handle);
      return;
    }
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}
