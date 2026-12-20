import type { AgentFaultCode } from '@daex/protocol';

/**
 * TAN-11214：Codex / Antigravity 账号级故障分类与重置时间解析。
 *
 * 只在这里放纯函数，适配器与调度恢复共用同一口径：
 * - 401 / 登录失效等 → credentials-missing（立即熔断）；
 * - 403 / Forbidden / ToS 禁用 / 风控验证等 → permission-denied（立即熔断）；
 * - 额度、5 小时/周限额等 → quota-exhausted（可接力）；
 * - 429 / Rate limit / too many requests → rate-limited（可接力）。
 *
 * 优先级固定为：账号权限 → 凭据 → 额度 → 限流。因此「403 + rate limit」不会被误判成限流，
 * 「429 + QUOTA_EXHAUSTED」也不会被误判成普通限流。
 */

const PERMISSION_EXPLICIT_PATTERNS: readonly RegExp[] = [
  /\b403\b/,
  /\bforbidden\b/i,
  /\bterms? of (?:service|use)\b/i,
  /\btos\b/i,
  /\bterms?[ _-]?(?:violation|breach)\b/i,
  /violation of (?:the )?(?:terms|policy|tos)/i,
  /misalignment_policy_violation|content_policy_violation/i,
  /\brisk[ _-]?(?:verification|check|control)\b/i,
  /\bverify (?:your )?account\b/i,
  /\baccount[ _-]?(?:verification|review|restriction)\b/i,
  /\bunusual activity\b|\bsuspicious activity\b/i,
  /\baccount (?:has been |is |was )?(?:disabled|suspended|banned|blocked|deactivated|restricted)\b/i,
  /country,?\s*region,?\s*or territory not supported/i,
  /\bregion (?:is )?not supported\b|\bunsupported (?:country|region)\b/i,
  /风控|风险验证|安全验证|身份验证/i,
  /账号.{0,8}(?:封禁|禁用|停用|冻结)/i,
  /违反.{0,10}(?:服务条款|使用条款|用户协议)/i,
  /(?:服务条款|使用条款|用户协议).{0,12}(?:违反|禁用|终止)/i,
  /地区不支持/,
];

const PERMISSION_GENERIC_PATTERNS: readonly RegExp[] = [
  /\bpermission denied\b/i,
  /\baccess denied\b/i,
  /\bnot authori[sz]ed\b/i,
  /\binsufficient permissions?\b/i,
  /无权限|权限不足|没有权限|未授权|禁止访问|访问被拒绝|权限.{0,6}(?:被拒|被拒绝)/i,
];

const SANDBOX_CONTEXT_PATTERNS: readonly RegExp[] = [
  /\bsandbox\b/i,
  /\bread-only file system\b/i,
  /\boperation not permitted\b/i,
];

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\b401\b/,
  /\bunauthori[sz]ed\b/i,
  /\bauthentication (?:required|failed|expired|error)\b/i,
  /\bnot logged in\b|\blogin required\b/i,
  /\bplease (?:run\s+)?(?:codex\s+|claude\s+|agy\s+)?(?:log|sign)[ _-]?in\b/i,
  /\blog[ _-]?in (?:failed|expired|required)\b/i,
  /\bsession (?:expired|invalid)\b/i,
  /\bno (?:codex )?credentials\b|\bcredentials? (?:were )?not found\b/i,
  /\bmissing (?:credentials?|api[ _-]?key|token|auth)\b/i,
  /\binvalid (?:api[ _-]?key|token|credential)\b/i,
  /\btoken (?:expired|invalid|revoked)\b|\brefresh token\b/i,
  /未登录|请先登录|登录.{0,12}(?:失效|过期|失败|已过期)/i,
  /缺少.{0,12}(?:凭据|密钥|令牌|token|key|账号)/i,
  /凭据.{0,8}(?:失效|过期|缺失)|认证失败|授权.{0,8}(?:失效|过期)/i,
];

const QUOTA_PATTERNS: readonly RegExp[] = [
  /\bquota\b|\bquota[ _-]?(?:exceeded|exhausted|reached)\b/i,
  /\binsufficient[ _-]?quota\b|\bquota[ _-]?exhausted\b/i,
  /\bresource[ _-]?exhausted\b/i,
  /\busage[ _-]?limit\b|\busage_limit_reached\b/i,
  /\bhit (?:your )?(?:usage|weekly|daily|monthly|plan) limit\b/i,
  /\breached (?:your |the )?(?:usage|weekly|daily|monthly|plan) limit\b/i,
  /\bout of credits?\b|\bcredit(?:s)? (?:balance|exhausted|depleted|used up|is empty)\b/i,
  /\bno credits? remaining\b|\binsufficient credits?\b/i,
  /\b(?:5[ _-]?hour(?:ly)?|weekly|daily|monthly|rolling)[ _-]?(?:usage |limit|quota)\b/i,
  /\b(?:weekly|5[ _-]?hour|daily|monthly|plan)[ _-]?(?:limit|quota)\b/i,
  /额度|配额|周限额|5\s*小时.{0,6}(?:限额|额度|限制)|(?:每日|每天|每周|每月|本月|今日).{0,8}(?:限额|额度)/i,
  /免费.{0,8}(?:额度|次数).{0,8}(?:用完|用尽|耗尽|不足)|(?:次数|积分).{0,4}(?:用完|用尽|耗尽|不足)/i,
];

const RATE_PATTERNS: readonly RegExp[] = [
  /\b429\b|\brate[ _-]?limit|\btoo many requests\b|\bthrottl/i,
  /\brequest limit exceeded\b|\boverloaded\b|\btry again later\b/i,
  /稍后再试|请求.{0,4}频繁|限流|限速/i,
];

function matches(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/** 明确的账号级权限/风控信号（不含泛化的 permission denied，避免把沙箱错误当封号）。 */
export function hasExplicitAccountPermissionFault(text: string): boolean {
  return matches(PERMISSION_EXPLICIT_PATTERNS, text);
}

/**
 * 识别账号级故障。无法确认时返回 undefined，不猜。
 * 泛化的 permission denied 由调度层现有规则兜底，适配器只在有明确信号时输出 faultCode。
 */
export function detectAccountFault(text: string): AgentFaultCode | undefined {
  if (!text || !text.trim()) return undefined;
  const sandboxContext = matches(SANDBOX_CONTEXT_PATTERNS, text);
  if (
    hasExplicitAccountPermissionFault(text) ||
    (matches(PERMISSION_GENERIC_PATTERNS, text) && !sandboxContext)
  ) {
    return 'permission-denied';
  }
  if (matches(CREDENTIAL_PATTERNS, text)) return 'credentials-missing';
  if (matches(QUOTA_PATTERNS, text)) return 'quota-exhausted';
  if (matches(RATE_PATTERNS, text)) return 'rate-limited';
  return undefined;
}

const UNIT_MS: Record<string, number> = {
  ms: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
  毫秒: 1,
  秒: 1_000,
  秒钟: 1_000,
  分: 60_000,
  分钟: 60_000,
  时: 3_600_000,
  小时: 3_600_000,
  天: 86_400_000,
  周: 604_800_000,
};

const DURATION_UNITS =
  'milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|毫秒|秒钟|秒|分钟|分|小时|时|天|周';
const DURATION_TOKEN_RE = new RegExp(
  `(\\d+(?:\\.\\d+)?)\\s*(${DURATION_UNITS})(?![a-z])`,
  'gi',
);

/** 把 `2h24m51s` / `2 hours 15 minutes` / `2 小时` 等累计为毫秒。 */
export function durationMsFromText(text: string): number | undefined {
  if (!text) return undefined;
  let total = 0;
  let found = false;
  for (const match of text.matchAll(DURATION_TOKEN_RE)) {
    const amount = Number(match[1]);
    const unit = UNIT_MS[match[2]!.toLowerCase()];
    if (!Number.isFinite(amount) || amount < 0 || unit === undefined) continue;
    total += amount * unit;
    found = true;
  }
  return found ? Math.round(total) : undefined;
}

function iso(value: Date): string | undefined {
  const time = value.getTime();
  return Number.isFinite(time) ? value.toISOString() : undefined;
}

function fromEpoch(raw: number): string | undefined {
  if (!Number.isFinite(raw) || raw <= 0) return undefined;
  // 10 位是秒级 epoch，13 位是毫秒级 epoch。
  if (raw >= 1e12) return iso(new Date(raw));
  if (raw >= 1e9) return iso(new Date(raw * 1_000));
  return undefined;
}

function parseTimestampString(input: string): string | undefined {
  const raw = input.trim().replace(/^["']|["']$/g, '');
  if (!raw) return undefined;
  if (/^\d{10,13}$/.test(raw)) return fromEpoch(Number(raw));
  const match =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?(?:\s*(Z|[+-]\d{2}:?\d{2}))?$/i.exec(
      raw,
    );
  if (!match) return undefined;
  const [, year, month, day, hour = '00', minute = '00', second = '00', fraction = '0', zone] =
    match;
  const milliseconds = Number(fraction.padEnd(3, '0').slice(0, 3));
  if (zone) {
    const normalizedZone = zone.toUpperCase() === 'Z' ? 'Z' : zone.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
    const parsed = Date.parse(
      `${year}-${month}-${day}T${hour}:${minute}:${second}.${String(milliseconds).padStart(3, '0')}${normalizedZone}`,
    );
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
  }
  // 没有时区时按本机本地时间解释（CLI 的 “try again at 7:58 PM” 就是本地时间）。
  const local = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    milliseconds,
  );
  if (
    local.getFullYear() !== Number(year) ||
    local.getMonth() !== Number(month) - 1 ||
    local.getDate() !== Number(day)
  ) {
    return undefined;
  }
  return iso(local);
}

/** 解析 reset_at / resetAt / quotaResetTimeStamp / retry-after 等字段值。 */
function parseStructuredResetValue(
  value: unknown,
  now: Date,
  key: string,
): string | undefined {
  const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    if (normalizedKey.endsWith('ms')) return iso(new Date(now.getTime() + value));
    if (normalizedKey.includes('retryafter') || normalizedKey.includes('resetafter') || normalizedKey.includes('resetin')) {
      return iso(new Date(now.getTime() + value * 1_000));
    }
    return fromEpoch(value);
  }
  if (typeof value !== 'string') return undefined;
  const raw = value.trim().replace(/^["']|["']$/g, '');
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    return parseStructuredResetValue(Number(raw), now, key);
  }
  const timestamp = parseTimestampString(raw);
  if (timestamp) return timestamp;
  const duration = durationMsFromText(raw);
  if (duration !== undefined && duration > 0) {
    return iso(new Date(now.getTime() + duration));
  }
  if (normalizedKey.includes('retryafter')) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return undefined;
}

const RESET_KEYS = new Set([
  'reset',
  'resetat',
  'resetsat',
  'resettime',
  'resettimeutc',
  'resettimestamp',
  'quotaresettimestamp',
  'quotaresettime',
  'windowresettime',
  'nextresetat',
  'nextresettime',
  'resetdate',
  'resetafter',
  'resetin',
]);
const RETRY_KEYS = new Set(['retryafter', 'retryafterms']);

function ownResetKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return RESET_KEYS.has(normalized) || RETRY_KEYS.has(normalized);
}

function findStructuredReset(
  value: unknown,
  now: Date,
  depth = 0,
  seen = new WeakSet<object>(),
): string | undefined {
  if (value === null || value === undefined || depth > 5) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findStructuredReset(item, now, depth + 1, seen);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  const record = value as Record<string, unknown>;
  // 先检查当前层的明确字段（含 Headers.get）。
  const getter = (record as { get?: unknown }).get;
  if (typeof getter === 'function') {
    for (const key of ['retry-after', 'retryafter', 'x-ratelimit-reset', 'x-ratelimit-reset-after', 'reset_at', 'resetAt']) {
      try {
        const got = (getter as (name: string) => unknown).call(value, key);
        if (got !== null && got !== undefined) {
          const parsed = parseStructuredResetValue(got, now, key);
          if (parsed) return parsed;
        }
      } catch {
        /* 某些 headers 实现不支持 get */
      }
    }
  }
  for (const [key, entry] of Object.entries(record)) {
    if (!ownResetKey(key)) continue;
    const parsed = parseStructuredResetValue(entry, now, key);
    if (parsed) return parsed;
  }
  for (const entry of Object.values(record)) {
    if (entry === null || typeof entry !== 'object') continue;
    const found = findStructuredReset(entry, now, depth + 1, seen);
    if (found) return found;
  }
  return undefined;
}

function errorTextOf(value: unknown, depth = 0): string {
  if (depth > 4 || value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.message;
  if (typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of [
    'message',
    'stderr',
    'stdout',
    'error',
    'detail',
    'details',
    'body',
    'reason',
    'additionalDetails',
    'additional_details',
  ]) {
    const nested = errorTextOf(record[key], depth + 1);
    if (nested) parts.push(nested);
  }
  return parts.join('\n');
}

function retryAfterHeaderFromText(text: string, now: Date): string | undefined {
  const header = /\bretry[ _-]?after["']?\s*[:=]\s*["']?([^"'\r\n,;}]+)/i.exec(text);
  if (!header?.[1]) return undefined;
  const raw = header[1].trim();
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    return iso(new Date(now.getTime() + Number(raw) * 1_000));
  }
  const timestamp = parseTimestampString(raw);
  if (timestamp) return timestamp;
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) return new Date(parsedDate).toISOString();
  const duration = durationMsFromText(raw);
  return duration !== undefined && duration > 0
    ? iso(new Date(now.getTime() + duration))
    : undefined;
}

const RESET_CONTEXT_RE = /(?:reset|try again|available again|quota|usage limit|rate limit|limit|限额|额度|配额|重置|恢复)/i;

function hasResetContext(text: string, index: number, length: number): boolean {
  const before = text.slice(Math.max(0, index - 96), index);
  const after = text.slice(index + length, index + length + 24);
  return RESET_CONTEXT_RE.test(before) || RESET_CONTEXT_RE.test(after);
}

function fromLocalClock(now: Date, hour: number, minute: number, meridiem?: string): string | undefined {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined;
  let hours = hour;
  if (meridiem) {
    const suffix = meridiem.toLowerCase();
    if (hours < 1 || hours > 12) return undefined;
    hours = hours % 12 + (suffix === 'pm' ? 12 : 0);
  }
  const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, minute, 0, 0);
  if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 1);
  return iso(candidate);
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function fromMonthName(now: Date, body: string, depth: number): string | undefined {
  const match =
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?(?:[,\s]+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?/i.exec(body);
  if (!match) return undefined;
  const month = MONTHS[match[1]!.slice(0, 3).toLowerCase()];
  if (month === undefined) return undefined;
  const day = Number(match[2]);
  const explicitYear = match[3] ? Number(match[3]) : undefined;
  const hour = match[4] !== undefined ? Number(match[4]) : 0;
  const minute = match[5] !== undefined ? Number(match[5]) : 0;
  for (let year = explicitYear ?? now.getFullYear(); year <= (explicitYear ?? now.getFullYear()) + 1; year += 1) {
    let hours = hour;
    if (match[6]) {
      if (hours < 1 || hours > 12) continue;
      hours = hours % 12 + (match[6].toLowerCase() === 'pm' ? 12 : 0);
    }
    const candidate: Date = new Date(year, month, day, hours, minute, 0, 0);
    if (candidate.getMonth() !== month || candidate.getDate() !== day) continue;
    if (!explicitYear && candidate.getTime() <= now.getTime() && depth === 0) continue;
    return iso(candidate);
  }
  return undefined;
}

function relativeResetDuration(text: string): number | undefined {
  const durationBody = `(\\d+(?:\\.\\d+)?\\s*(?:${DURATION_UNITS})(?:[\\s,，]*(?:and\\s*)?\\d+(?:\\.\\d+)?\\s*(?:${DURATION_UNITS}))*)`;
  const patterns: readonly RegExp[] = [
    new RegExp(
      `(?:reset(?:s|ting)?|try again|available again|retry|wait)\\b[^.\\n;!?]{0,48}?\\b(?:in|after)\\s+${durationBody}`,
      'i',
    ),
    new RegExp(`(?:wait|等待|请等待|需等待)\\s*[:：]?\\s*${durationBody}`, 'i'),
    new RegExp(
      `(?:额度|配额|quota|limit)[^。\\n]{0,28}?(?:重置|恢复|reset)[^。\\n]{0,16}?\\s*${durationBody}`,
      'i',
    ),
    new RegExp(`${durationBody}\\s*(?:后|之后)\\s*(?:重置|恢复)`, 'i'),
    new RegExp(`(?:reset(?:s|ting)?|try again)\\s*[:=]?\\s*${durationBody}`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match?.[1]) continue;
    const ms = durationMsFromText(match[1]);
    if (ms !== undefined && ms > 0) return ms;
  }
  return undefined;
}

/**
 * 从错误文案/回执中提取重置时间，统一返回 ISO 8601 UTC。
 * 支持 reset_at / resetAt / quotaResetTimeStamp、retry-after、绝对日期、
 * Codex 的本地钟点（try again at 7:58 PM）以及 5 小时/周限额的相对时长。
 */
export function resetAtFromText(text: string, now: Date = new Date()): string | undefined {
  if (!text || !text.trim()) return undefined;

  // 1) 明确的 key/value 字段（JSON 或日志文本）：reset_at / resets_at / quotaResetTimeStamp ...
  const keyValue =
    /(?:quota[_\s-]?reset[_\s-]?(?:timestamp|time)|reset(?:s)?[_\s-]?(?:at|time|timestamp)|next[_\s-]?reset[_\s-]?(?:at|time)|window[_\s-]?reset[_\s-]?(?:at|time))["']?\s*[:=]\s*["']?([^"',;\r\n}]+)/gi;
  for (const match of text.matchAll(keyValue)) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    const parsed = parseStructuredResetValue(raw, now, 'resetat');
    if (parsed) return parsed;
  }

  // 2) 文案里的 ISO 日期时间（必须有 reset/limit 上下文，避免把普通日志时间当重置时间）。
  const isoPattern =
    /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
  for (const match of text.matchAll(isoPattern)) {
    if (!hasResetContext(text, match.index ?? 0, match[0].length)) continue;
    const parsed = parseTimestampString(match[0]);
    if (parsed) return parsed;
  }

  // 3) Retry-After 头或文本。
  const retryAfter = retryAfterHeaderFromText(text, now);
  if (retryAfter) return retryAfter;

  // 4) 英文月份日期（Dec 20, 2026 3:00 PM / December 22 at 10:00）。
  const monthPattern =
    /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*\d{4})?(?:[,\s]+(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?/gi;
  for (const match of text.matchAll(monthPattern)) {
    if (!hasResetContext(text, match.index ?? 0, match[0].length)) continue;
    const parsed = fromMonthName(now, match[0], 0);
    if (parsed) return parsed;
  }

  // 5) 本地钟点：try again at 7:58 PM / resets at 18:30 / 重置时间 09:15。
  const clockPatterns: readonly RegExp[] = [
    /(?:try again|reset(?:s)?|available again|恢复|重置)[^.\n;]{0,32}?(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i,
    /(?:try again|reset(?:s)?|available again)[^.\n;]{0,24}?(\d{1,2})\s*(am|pm)\b/i,
  ];
  for (const pattern of clockPatterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const parsed = fromLocalClock(now, Number(match[1]), Number(match[2] ?? 0), match[3]);
    if (parsed) return parsed;
  }

  // 6) 相对时长：Resets in 2h24m51s / 3 小时后重置 / 5 小时或周限额重置。
  const relative = relativeResetDuration(text);
  if (relative !== undefined) return iso(new Date(now.getTime() + relative));

  return undefined;
}

/** 先看错误对象上的结构化字段，再看文本；最后才用调用方已经解析出的 retryAfterMs。 */
export function resetAtFromError(
  error: unknown,
  now: Date = new Date(),
  retryAfterMs?: number,
): string | undefined {
  const structured = findStructuredReset(error, now);
  if (structured) return structured;
  const text = errorTextOf(error);
  const parsed = text ? resetAtFromText(text, now) : undefined;
  if (parsed) return parsed;
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return iso(new Date(now.getTime() + Math.round(retryAfterMs)));
  }
  return undefined;
}

export type { AgentFaultCode };
