/**
 * TAN-11216：账号接力的统一审计轨迹。
 *
 * 轨迹只包含非敏感元数据（Profile 标签/供应商、故障码、模式、冷却时间、会话引用）。
 * 所有自由文本在落库/发事件前统一脱敏；绝不携带 OAuth 令牌、API Key 或登录态文件内容。
 * TAN-11217 的账号接力 UI 读取 `账号接力` 前缀日志的 detail JSON，字段名保持稳定。
 */
import { redactSecrets } from '../secrets/crypto.ts';

export type AccountRelayMode = 'native-resume' | 'cross-tool-handoff';
export type AccountRelayResult = 'succeeded' | 'failed' | 'exhausted';

export type AccountRelayAuditEvent = {
  sourceProfileId: string | null;
  sourceProfileLabel: string;
  sourceProvider: string | null;
  targetProfileId: string | null;
  targetProfileLabel: string | null;
  targetProvider: string | null;
  faultCode: string;
  mode: AccountRelayMode;
  result: AccountRelayResult;
  earliestResetAt: string | null;
  sourceCooldownUntil: string | null;
  sessionRef: string | null;
  leaseEpoch: number | null;
  relayIndex?: number;
  targetAgentId?: string | null;
  handoffId?: string | null;
  fallbackFrom?: AccountRelayMode;
  reason?: string;
};

export type AccountRelayAuditInput = {
  sourceProfileId?: string | null;
  sourceProfileLabel?: string | null;
  sourceProvider?: string | null;
  targetProfileId?: string | null;
  targetProfileLabel?: string | null;
  targetProvider?: string | null;
  faultCode: string;
  mode: AccountRelayMode;
  result: AccountRelayResult;
  earliestResetAt?: string | null;
  sourceCooldownUntil?: string | null;
  sessionRef?: string | null;
  leaseEpoch?: number | null;
  relayIndex?: number;
  targetAgentId?: string | null;
  handoffId?: string | null;
  fallbackFrom?: AccountRelayMode;
  reason?: string | null;
};

function text(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const safe = redactSecrets(value).trim();
  return safe ? safe.slice(0, max) : null;
}

function timestamp(value: string | null | undefined): string | null {
  const safe = text(value, 64);
  return safe && Number.isFinite(Date.parse(safe)) ? new Date(safe).toISOString() : null;
}

/** 生成脱敏后的轨迹对象；所有字段都有确定形状，便于 JSON 落日志与 SSE 回放。 */
export function buildAccountRelayAudit(input: AccountRelayAuditInput): AccountRelayAuditEvent {
  const sourceProfileLabel =
    text(input.sourceProfileLabel, 120) ?? text(input.sourceProfileId, 120) ?? '默认账号';
  const audit: AccountRelayAuditEvent = {
    sourceProfileId: text(input.sourceProfileId, 128),
    sourceProfileLabel,
    sourceProvider: text(input.sourceProvider, 32),
    targetProfileId: text(input.targetProfileId, 128),
    targetProfileLabel: text(input.targetProfileLabel, 120),
    targetProvider: text(input.targetProvider, 32),
    faultCode: text(input.faultCode, 64) ?? 'quota-exhausted',
    mode: input.mode,
    result: input.result,
    earliestResetAt: timestamp(input.earliestResetAt),
    sourceCooldownUntil: timestamp(input.sourceCooldownUntil),
    sessionRef: text(input.sessionRef, 160),
    leaseEpoch:
      typeof input.leaseEpoch === 'number' && Number.isFinite(input.leaseEpoch)
        ? Math.trunc(input.leaseEpoch)
        : null,
  };
  if (typeof input.relayIndex === 'number' && Number.isFinite(input.relayIndex)) {
    audit.relayIndex = Math.trunc(input.relayIndex);
  }
  const targetAgentId = text(input.targetAgentId, 128);
  if (targetAgentId) audit.targetAgentId = targetAgentId;
  const handoffId = text(input.handoffId, 128);
  if (handoffId) audit.handoffId = handoffId;
  if (input.fallbackFrom) audit.fallbackFrom = input.fallbackFrom;
  const reason = text(input.reason, 400);
  if (reason) audit.reason = reason;
  return audit;
}

/** 账号接力日志的 action 必须以此前缀开头（TAN-11217 /api/account-relay-events 约定）。 */
export const ACCOUNT_RELAY_ACTION_PREFIX = '账号接力';

export function accountRelayLogAction(suffix?: string): string {
  return suffix ? `${ACCOUNT_RELAY_ACTION_PREFIX}：${suffix}` : ACCOUNT_RELAY_ACTION_PREFIX;
}

/** 面向事项评论/活动时间线的人可读摘要（不含敏感原文）。 */
export function formatAccountRelaySummary(event: AccountRelayAuditEvent): string {
  const source = event.sourceProfileLabel;
  const fault = event.faultCode;
  if (event.result === 'exhausted' || !event.targetProfileLabel) {
    const reset = event.earliestResetAt ? `；重置时间：${event.earliestResetAt}` : '';
    const reason = event.reason ? `；${event.reason}` : '';
    return `账号接力：${source} ${fault} → 全部候选耗尽${reset}${reason}`;
  }
  const target = event.targetProfileLabel;
  const mode = event.mode === 'native-resume' ? '同工具原生 Resume' : '跨工具上下文 Handoff';
  const cooldown = event.sourceCooldownUntil ? `；原账号冷却至 ${event.sourceCooldownUntil}` : '';
  const session = event.sessionRef ? `；新会话 ${event.sessionRef}` : '';
  const fallback = event.fallbackFrom === 'native-resume' ? '（原生 Resume 失败后降级）' : '';
  return `账号接力：${source} ${fault} → ${mode} 至 ${target}${fallback}${cooldown}${session}`;
}
