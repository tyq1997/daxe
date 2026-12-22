import type { FailureCode, RecoveryMode } from './contracts.ts';
import { isStorageFull, storageFullSuggestion } from './storage.ts';
import {
  detectAccountFault,
  durationMsFromText,
  resetAtFromError,
  resetAtFromText,
  type AgentFaultCode,
} from '@daex/core';
export { resetAtFromError } from '@daex/core';

/**
 * TAN-11160 失败恢复策略。
 *
 * 这里只做确定性的分类/排期，不读写数据库、不调用智能体，便于用虚拟时钟做边界回归。
 * 服务层负责把结果持久化到 Task.recovery，并按 nextRetryAt 唤醒轮巡。
 */

/** 第一次失败后依次等待 30 秒、2 分钟、5 分钟；等待前再叠加 0~20% 抖动。 */
export const recoveryBackoffMs = [30_000, 120_000, 300_000] as const;
/** 连续失败 4 次（首次 + 3 次自动恢复）后停止自动重试，转人工处理。 */
export const maxRecoveryAttempts = 4;
export const recoveryJitterRatio = 0.2;

export type FailureClassification = {
  code: FailureCode;
  mode: RecoveryMode;
  suggestion: string;
  retryAfterMs?: number;
  /** TAN-11214：可接力的账号级故障码（quota/rate/credentials/permission）。 */
  faultCode?: AgentFaultCode;
  /** 上游给出的重置时间（ISO 8601 UTC），仅在可解析时给出。 */
  resetAt?: string;
};

type Rule = {
  code: FailureCode;
  mode: RecoveryMode;
  suggestion: string;
  pattern: RegExp;
};

/**
 * 顺序即优先级：限流/仓库锁/依赖/凭据/权限/用户输入要优先于泛化的网络与未知错误。
 * 原因码是稳定契约，修改匹配条件时不要改已有码。
 */
const rules: Rule[] = [
  { code: 'rate-limited', mode: 'auto',
    suggestion: '服务端限流，按服务端要求的等待时间后自动重试。',
    pattern: /\b429\b|rate[ _-]?limit|too many requests|throttl|限流|请求(?:过于)?频繁|try again later|稍后再试|retry[-_ ]?after/i },
  { code: 'quota-exhausted', mode: 'manual',
    suggestion: '额度已用尽，请切换付费模型或补充额度后恢复。',
    pattern: /quota[_ -]?(?:exceeded|exhausted|reached)|insufficient[_ ]quota|resource[_ -]?exhausted|usage[ _-]?limit|usage_limit_reached|(?:5[- ]?hour|weekly|daily|monthly)[ _-]?(?:limit|quota)|(?:hit|reached).{0,16}(?:usage|weekly|daily|monthly|plan) limit|out of credits?|credit(?:s)? (?:balance|exhausted|depleted|used up)|(?:免费|模型|今日|当日|本月|周).{0,24}(?:额度|次数|用量|配额|限额).{0,10}(?:已用完|已耗尽|用尽|不足|达到上限|已达上限)|(?:额度|次数|用量|配额|限额).{0,10}(?:已用完|已耗尽|已达上限)|消耗积分使用该模型/i },
  { code: 'repository-locked', mode: 'waiting',
    suggestion: '等待仓库锁释放；Daxe 会自动复查，仍失败时请关闭其他 Git 进程后提交说明。',
    pattern: /index\.lock|another git process|repository.{0,20}lock|仓库.{0,12}(?:锁|占用)|lock file|unable to create.{0,40}lock|database is locked|sqlite_busy|resource temporarily unavailable|资源被占用/i },
  { code: 'dependency-waiting', mode: 'waiting',
    suggestion: '等待依赖完成后自动重试；依赖已变化时请提交处理说明。',
    pattern: /依赖|depends? on|blocked by|blocking issue|等待.{0,16}(?:完成|依赖|上游)|waiting for|上游(?:事项|任务|提交)|前置(?:事项|依赖)/i },
  { code: 'credentials-missing', mode: 'manual',
    suggestion: '请先完成登录或补齐凭据后恢复。',
    pattern: /authentication (?:failed|required|expired)|could not read username|terminal prompts disabled|\b401\b|unauthorized|invalid.{0,12}(?:api.?key|token|credential)|missing.{0,24}(?:credential|token|api.?key|secret)|no credentials|not logged in|login required|token.{0,8}(?:expired|invalid|revoked)|session.{0,8}(?:expired|invalid)|未登录|登录.{0,16}(?:失效|过期|失败)|缺少.{0,16}(?:凭据|密钥|令牌|token|key|账号)|凭据|credential|api[ _-]?key|access[ _-]?token|密钥|私钥|(?:等待|需要|缺少|未完成).{0,16}授权|授权.{0,8}(?:失败|过期|失效|待|未完成|不足)/i },
  { code: 'permission-denied', mode: 'manual',
    suggestion: '请团队管理员补齐权限后恢复。',
    pattern: /\b403\b|forbidden|permission denied|not authorized|access denied|\bEACCES\b|\bEPERM\b|terms? of (?:service|use)|\btos\b|risk[ _-]?(?:verification|check|control)|verify (?:your )?account|unusual activity|account.{0,24}(?:disabled|suspended|banned|deactivated)|country.{0,24}not supported|无权限|权限不足|没有权限|未授权|(?:需要|缺少|申请|授予).{0,12}权限|权限.{0,8}(?:不足|被拒|被拒绝)|风控|风险验证|账号.{0,8}(?:封禁|禁用|停用)|地区不支持/i },
  { code: 'repository-protected', mode: 'manual',
    suggestion: '核对项目地址、dev 分支与本机工作树。不会覆盖已有文件或更改不匹配的远端。',
    pattern: /仓库保护已生效|仓库地址不匹配|(?:找到|识别到)多个仓库地址|origin 的读取和推送地址不一致|remote branch dev not found|couldn.t find remote ref (?:refs\/heads\/)?dev|repository .*not found/i },
  { code: 'repository-invalid', mode: 'auto',
    suggestion: '将复查托管仓库的 origin、HEAD 和 dev。必要时隔离未完成的克隆，验证通过再续跑。',
    pattern: /(?:'origin'|origin) does not appear to be a git repository|no such remote.{0,6}origin|not a git repository|bad object (?:HEAD|refs\/)|Git 操作失败（(?:fsck|rev-parse)）.*(?:bad object|needed a single revision|invalid object)|克隆后 HEAD/i },
  { code: 'user-input-required', mode: 'manual',
    suggestion: '请补充所需信息或做出决策后提交处理说明。',
    pattern: /input[-_ ]?required|needs?[-_ ]?input|requires?[-_ ]?(?:user|action|decision)|需要用户|等待用户|需用户|用户决策|人工确认|需要人工|需要确认|等待确认|请提供|请补充|请确认|缺少上下文|补充(?:资料|信息)|BLOCKED[：:]\s*(?:缺少|需要|请)/i },
  { code: 'merge-repair-exhausted', mode: 'manual',
    suggestion: '在原执行会话处理冲突，验证后提交处理说明。',
    pattern: /合并返修连续失败|自动合并返修连续失败|连续失败 2 次/i },
  { code: 'user-cancelled', mode: 'manual',
    suggestion: '用户已取消本轮执行，Daxe 不会自动重开第二会话；确认后可提交处理说明重新开始。',
    pattern: /用户(?:已)?取消(?:本轮|执行)|用户取消本轮/i },
  { code: 'duplicate-suspected', mode: 'manual',
    suggestion: '疑似与已有事项重复实现；确认不重复时提交处理说明继续，确实重复则关闭本事项。',
    pattern: /疑似重复实现/ },
  { code: 'session-status-unavailable', mode: 'manual',
    suggestion: '确认原会话已经停止，核对原工作树后再提交恢复说明。',
    pattern: /无法读取原会话状态/ },
  { code: 'session-unrecoverable', mode: 'manual',
    suggestion: '原会话无法恢复；已保留原工作树与交接记录，可在开启允许接力策略或人工核实后继续。',
    pattern: /原会话(?:不存在|已失效|已删除|已归档|已损坏|无法恢复|目录不匹配)|会话(?:不存在|已过期|已删除|已损坏|不可恢复|无法恢复)|(?:session|conversation|thread)\s+(?:not\s+found|missing|expired|deleted|archived|corrupt(?:ed)?|gone|invalid|unrecoverable)|no such (?:session|conversation|thread)|cannot resume (?:session|conversation|thread)|unrecoverable session|session_not_found|WorkBuddy 原会话目录不匹配/i },
  { code: 'execution-stalled', mode: 'auto',
    suggestion: 'Daxe 先确认原会话停止，再从原阶段恢复；反复无进展时检查会话进程和工具授权。',
    pattern: /疑似卡死|执行会话.{0,24}(?:无进展|仅有心跳|无首个响应)|硬超时|超过 29 分钟|未收到可核实的会话回执|连续.{0,12}分钟未收到.{0,20}(?:有效输出|工具进展)|未收到.{0,20}(?:有效输出|工具进展)/i },
  { code: 'session-interrupted', mode: 'auto',
    suggestion: 'Daxe 会先核实原会话；仍无法核实交付时请提交恢复说明。',
    pattern: /上次操作中断|原会话状态待核实|原会话仍在运行|原会话仍有回合|DSH 未返回本次请求的文本回复/i },
  { code: 'verification-resource', mode: 'auto',
    suggestion: '等待本机验证资源释放后重新验收原交付。',
    pattern: /^验证(?:进程内存不足|资源占用)/ },
  { code: 'network-transient', mode: 'auto',
    suggestion: '检查网络后恢复；Daxe 将按 30 秒、2 分钟、5 分钟的退避自动重试。',
    // Gitee/GitHub 走 Windows schannel 时常出现 TLS 握手失败，属瞬时网络故障，不能按 unknown 消耗返修次数。
    pattern: /unexpected disconnect|remote end hung up|early EOF|RPC failed.*curl (?:18|28|35|52|55|56)|Git 操作失败（fetch）：Command failed: git .*fetch --no-tags|ERR_PNPM_FETCH_5\d\d|\b(?:ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|ENETUNREACH)\b|socket hang up|network error|fetch failed|connection (?:reset|closed|refused)|temporarily unavailable|SSL[ /]?TLS|schannel|handshake (?:failure|timeout)|unable to access|could not resolve host|无输出（code=|killed=true|Command failed:.*\bagy(?:\.exe)?\s+models|\b50[234]\b|网络|连接(?:中断|超时|失败)|断网|超时/i },
];

const fallback: FailureClassification = {
  code: 'unknown', mode: 'auto',
  suggestion: '检查智能体在线状态、权限和原会话回执，处理后提交说明。',
};

function textOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try { return String(error); } catch { return ''; }
}

/** A remote worktree failure precedes inference and must not cool down a shared model. */
export function isGitTransportFailure(error: unknown): boolean {
  const text = textOf(error);
  if (/certificate|authentication failed|\b(?:403|401)\b|permission denied/i.test(text)) return false;
  return /fatal:\s*unable to access|Git 操作失败（(?:clone|fetch|push|ls-remote)）|git (?:clone|fetch|push|ls-remote)\b|RPC failed.*curl/i.test(text)
    && /TLS connect error|unexpected eof|early EOF|connection (?:was )?reset|recv failure|SSL_ERROR_SYSCALL|remote end hung up|curl (?:18|28|35|52|55|56|92)\b|timed out|could not resolve host|unexpected disconnect|超时/i.test(text);
}

function numericWait(value: unknown, unit: 's' | 'ms'): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return unit === 's' ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== 'string') return;
  const text = value.trim();
  if (!text) return;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.round(Number(text) * (unit === 's' ? 1000 : 1));
  const match = /^(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:ond)?s?|m|min(?:ute)?s?|h|hours?|秒|分钟|小时)$/i.exec(text);
  if (!match) {
    const date = Date.parse(text);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
  }
  const amount = Number(match[1]);
  const suffix = match[2]!.toLowerCase();
  if (suffix === 'ms' || suffix.startsWith('millisecond')) return Math.round(amount);
  if (suffix.startsWith('h') || suffix === '小时') return Math.round(amount * 3_600_000);
  if (suffix.startsWith('m') || suffix === '分钟') return Math.round(amount * 60_000);
  return Math.round(amount * 1000);
}

function headerValue(error: unknown, name: string): unknown {
  if (!error || typeof error !== 'object') return;
  const record = error as Record<string, unknown>;
  const headers = record['headers'];
  if (headers && typeof headers === 'object') {
    const get = (headers as { get?: unknown }).get;
    if (typeof get === 'function') {
      const value = (get as (key: string) => unknown).call(headers, name);
      if (value !== null && value !== undefined) return value;
    }
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === name.toLowerCase()) return value;
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === name.toLowerCase()) return value;
  }
}

/** 读取服务端等待时间；支持 retryAfterMs / Retry-After 头 / 消息里的“请等待 2 分钟”。 */
export function retryAfterMsFrom(error: unknown, now: Date = new Date()): number | undefined {
  const direct = headerValue(error, 'retryafterms');
  const fromMs = numericWait(direct, 'ms');
  if (fromMs !== undefined) return fromMs;
  const header = numericWait(headerValue(error, 'retry-after'), 's');
  if (header !== undefined) return header;
  const text = textOf(error);
  const headerText = /retry[-_ ]?after\s*[:：=]?\s*["']?([^\r\n;]{1,120})/i.exec(text);
  if (headerText) {
    const raw = headerText[1]!.trim();
    const bare = /^(\d+(?:\.\d+)?)/.exec(raw);
    if (bare) {
      const rest = raw.slice(bare[0].length).trim();
      // 纯数字（含句号/逗号/右括号收尾）按 HTTP 语义是秒；后跟单位才交给时长解析。
      if (!rest || !/^[a-z\u4e00-\u9fff]/i.test(rest)) {
        return Math.round(Number(bare[1]) * 1000);
      }
    }
    const duration = durationMsFromText(raw);
    if (duration !== undefined) return duration;
    const date = Date.parse(raw);
    if (Number.isFinite(date)) return Math.max(0, date - now.getTime());
  }
  const wait = /(?:请|需|等待|wait(?:ing)?|after)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:ond)?s?|m|min(?:ute)?s?|h|hours?|秒|分钟|小时)\s*(?:后|之后|再|retry)?/i.exec(text);
  if (wait) {
    const amount = Number(wait[1]);
    const unit = wait[2]!.toLowerCase();
    if (unit === 'ms' || unit.startsWith('millisecond')) return Math.round(amount);
    if (unit.startsWith('h') || unit === '小时') return Math.round(amount * 3_600_000);
    if (unit.startsWith('m') || unit === '分钟') return Math.round(amount * 60_000);
    return Math.round(amount * 1000);
  }
  // reset_at / resets at 2026-... / try again at 7:58 PM / Resets in 2h24m51s。
  const resetAt = resetAtFromText(text, now);
  if (resetAt) {
    const time = Date.parse(resetAt);
    if (Number.isFinite(time)) return Math.max(0, time - now.getTime());
  }
  return undefined;
}

function failureCodeOf(error: unknown): FailureCode | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = (error as { faultCode?: unknown }).faultCode;
  if (typeof candidate !== 'string') return undefined;
  return rules.some((rule) => rule.code === candidate) ? (candidate as FailureCode) : undefined;
}

function classificationFor(
  code: FailureCode,
  base: { retryAfterMs?: number; resetAt?: string },
): FailureClassification {
  const rule = rules.find((item) => item.code === code);
  const faultCode =
    code === 'quota-exhausted' || code === 'rate-limited' ||
    code === 'credentials-missing' || code === 'permission-denied'
      ? code
      : undefined;
  return {
    code,
    mode: rule?.mode ?? fallback.mode,
    suggestion: rule?.suggestion ?? fallback.suggestion,
    ...(base.retryAfterMs === undefined ? {} : { retryAfterMs: base.retryAfterMs }),
    ...(faultCode ? { faultCode } : {}),
    ...(base.resetAt ? { resetAt: base.resetAt } : {}),
  };
}

export function classifyFailure(error: unknown, now: Date = new Date()): FailureClassification {
  if (isStorageFull(error)) return { code: 'storage-full', mode: 'manual', suggestion: storageFullSuggestion };
  const text = textOf(error);
  let retryAfterMs = retryAfterMsFrom(error, now);
  const structured = failureCodeOf(error);
  if (!structured && isGitTransportFailure(error)) {
    return { code: 'network-transient', mode: 'auto', suggestion: '执行设备与 Git 远端连接中断，请检查仓库网络后重试原阶段。' };
  }
  if (!structured && /(?:dsh desktop host|deepseek harness).{0,100}(?:3758096392|0xe0000008|heap out of memory)\b/i.test(text)) {
    return { code: 'session-interrupted', mode: 'auto',
      suggestion: 'DSH 宿主内存分配失败。检查远程负载及宿主堆使用率，重连后核对原会话和工作树。' };
  }
  const detected = detectAccountFault(text);
  let code: FailureCode | undefined = structured ?? detected;
  if (!code) {
    for (const rule of rules) {
      if (rule.code === 'dependency-waiting' && /依赖下载网络中断/.test(text)) continue;
      if (rule.pattern.test(text)) {
        code = rule.code;
        break;
      }
    }
  }
  if (!code) {
    return {
      ...fallback,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }
  const resetAt =
    code === 'quota-exhausted' || code === 'rate-limited'
      ? resetAtFromError(error, now, retryAfterMs)
      : undefined;
  if (
    code === 'rate-limited' &&
    retryAfterMs === undefined &&
    resetAt &&
    Number.isFinite(Date.parse(resetAt))
  ) {
    retryAfterMs = Math.max(0, Date.parse(resetAt) - now.getTime());
  }
  return classificationFor(code, { retryAfterMs, resetAt });
}

/** 已知原因码时取固定的恢复模式，用于线路冷却等自带结构化的错误。 */
export function recoveryModeFor(code: FailureCode): RecoveryMode {
  if (code === 'storage-full') return 'manual';
  return rules.find((rule) => rule.code === code)?.mode ?? fallback.mode;
}

/**
 * 第 attempt 次连续失败之后的退避（attempt 从 1 开始）。
 * 超出退避表时沿用最后一次的基准，但调用方不应再安排新的自动重试。
 */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const index = Math.min(Math.max(Math.trunc(attempt), 1), recoveryBackoffMs.length) - 1;
  const base = recoveryBackoffMs[index]!;
  const fraction = Math.min(Math.max(random(), 0), 0.999_999);
  return base + Math.floor(base * recoveryJitterRatio * fraction);
}

/**
 * 计算下一次恢复时间。服务端给出的等待时间优先（限流），否则使用本地退避。
 * 达到最大连续失败次数时返回 undefined，表示自动重试耗尽。
 */
export function nextRecoveryAt(attempt: number, now: Date,
  options: { random?: () => number; retryAfterMs?: number } = {}): number | undefined {
  if (attempt >= maxRecoveryAttempts) return undefined;
  const serverWait = options.retryAfterMs;
  if (serverWait !== undefined && Number.isFinite(serverWait)) {
    return now.getTime() + Math.max(0, Math.floor(serverWait));
  }
  return now.getTime() + backoffDelay(attempt, options.random);
}

/**
 * 该失败是否消耗代码返修次数。只有来源不明的真实执行失败才计入；
 * 网络、限流、仓库锁、依赖、权限/凭据、用户输入等环境故障不计。
 */
export function consumesRepairBudget(code: FailureCode): boolean {
  return code === 'unknown' || code === 'merge-repair-exhausted';
}

/** 同一错误在多次重试中是否仍可自动恢复。manual 不排期。 */
export function isAutomaticRecovery(mode: RecoveryMode): boolean {
  return mode === 'auto' || mode === 'waiting';
}

/**
 * 轮巡的「自动解阻塞」：除了未知失败，还允许执行智能体在原工作树里真正动手处理
 * 常见人工阻塞（合并返修耗尽、需要补充信息、执行卡死/中断等），处理不了再保持阻塞。
 * 明确需要外部凭据/权限/用户取消等仍不自动尝试。
 */
export const AUTO_UNBLOCK_CODES: readonly FailureCode[] = [
  'unknown', 'merge-repair-exhausted', 'user-input-required', 'execution-stalled', 'session-interrupted',
];
export function canAutoUnblock(code: FailureCode): boolean {
  return AUTO_UNBLOCK_CODES.includes(code);
}
