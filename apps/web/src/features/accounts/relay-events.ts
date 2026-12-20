/**
 * TAN-11217：账号接力事件读取与解析。
 *
 * 事件事实来源是 patrol 日志表里 action 以「账号接力」开头的条目：
 * `detail` 为脱敏后的 JSON：
 * {
 *   sourceProfileId, sourceProfileLabel, sourceProvider,
 *   targetProfileId, targetProfileLabel, targetProvider,
 *   faultCode, mode: 'native-resume' | 'cross-tool-handoff',
 *   result: 'succeeded' | 'failed' | 'exhausted',
 *   earliestResetAt
 * }
 * 无法解析的日志一律忽略，不把原始 detail（可能含长文本）直接渲染到页面。
 */
import type {
  AccountRelayEvent,
  RelayEventMode,
  RelayEventResult,
} from './model.ts';
import { faultCodeLabel } from './model.ts';

export const ACCOUNT_RELAY_LOG_PREFIX = '账号接力';

export interface RelayEventLogRow {
  id: number | string;
  createdAt?: string;
  at?: string;
  action: string;
  detail: string;
  teamId?: string | null;
  patrolId?: string | null;
  issueId?: string | null;
  issueIdentifier?: string | null;
}

function text(value: unknown, max = 160): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function normalizeMode(value: unknown): RelayEventMode | null {
  if (value === 'native-resume' || value === 'same-tool-resume' || value === 'same-tool') {
    return 'native-resume';
  }
  if (value === 'cross-tool-handoff' || value === 'cross-tool' || value === 'handoff') {
    return 'cross-tool-handoff';
  }
  return null;
}

function normalizeResult(value: unknown): RelayEventResult | null {
  if (value === 'succeeded' || value === 'success') return 'succeeded';
  if (value === 'failed' || value === 'failure') return 'failed';
  if (value === 'exhausted' || value === 'all-exhausted' || value === 'blocked') return 'exhausted';
  return null;
}

export function isAccountRelayLogAction(action: string): boolean {
  return typeof action === 'string' && action.trim().startsWith(ACCOUNT_RELAY_LOG_PREFIX);
}

export function parseAccountRelayEvent(row: RelayEventLogRow): AccountRelayEvent | null {
  if (!row || !isAccountRelayLogAction(row.action)) return null;
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(row.detail);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    parsed = value as Record<string, unknown>;
  } catch {
    return null;
  }
  const sourceProfileLabel =
    text(parsed['sourceProfileLabel']) ?? text(parsed['sourceLabel']) ?? text(parsed['label']);
  if (!sourceProfileLabel) return null;
  const targetProfileLabel =
    text(parsed['targetProfileLabel']) ?? text(parsed['targetLabel']);
  const sourceProvider = text(parsed['sourceProvider'], 32);
  const targetProvider = text(parsed['targetProvider'], 32);
  const mode =
    normalizeMode(parsed['mode']) ??
    (sourceProvider && targetProvider && sourceProvider !== targetProvider
      ? 'cross-tool-handoff'
      : 'native-resume');
  const result =
    normalizeResult(parsed['result']) ?? (targetProfileLabel ? 'succeeded' : 'exhausted');
  const at = row.at ?? row.createdAt ?? '';
  if (!at) return null;
  const earliestResetAt = text(parsed['earliestResetAt'], 64);
  return {
    id: row.id,
    at,
    teamId: row.teamId ?? null,
    patrolId: row.patrolId ?? null,
    issueId: row.issueId ?? null,
    issueIdentifier: row.issueIdentifier ?? text(parsed['issueIdentifier'], 64),
    sourceProfileId: text(parsed['sourceProfileId'], 128),
    sourceProfileLabel,
    sourceProvider,
    targetProfileId: text(parsed['targetProfileId'], 128),
    targetProfileLabel,
    targetProvider,
    faultCode: text(parsed['faultCode'], 64) ?? 'quota-exhausted',
    mode,
    result,
    earliestResetAt: earliestResetAt && Number.isFinite(Date.parse(earliestResetAt))
      ? earliestResetAt
      : null,
    detail: row.detail,
  };
}

export function sortRelayEvents(events: readonly AccountRelayEvent[]): AccountRelayEvent[] {
  return [...events].sort((left, right) => {
    const leftAt = Date.parse(left.at);
    const rightAt = Date.parse(right.at);
    if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt) {
      return rightAt - leftAt;
    }
    return Number(right.id) - Number(left.id);
  });
}

export function extractRelayEvents(rows: readonly RelayEventLogRow[]): AccountRelayEvent[] {
  const events: AccountRelayEvent[] = [];
  for (const row of rows) {
    const event = parseAccountRelayEvent(row);
    if (event) events.push(event);
  }
  return sortRelayEvents(events);
}

/** 紧凑时间线条目文案，例如 `05:12 · Codex-主号 额度耗尽 → 跨工具接力至 Antigravity-主号`。 */
export function relayEventSentence(event: AccountRelayEvent): string {
  const fault = faultCodeLabel(event.faultCode);
  if (event.result === 'exhausted' || !event.targetProfileLabel) {
    return `${event.sourceProfileLabel} ${fault} → 全部候选耗尽`;
  }
  if (event.mode === 'native-resume') {
    return `${event.sourceProfileLabel} ${fault} → 同工具原生 Resume 至 ${event.targetProfileLabel}`;
  }
  return `${event.sourceProfileLabel} ${fault} → 跨工具接力至 ${event.targetProfileLabel}`;
}

/** 取最近 N 条（已按时间倒序）。 */
export function recentRelayEvents(
  events: readonly AccountRelayEvent[],
  limit = 50,
): AccountRelayEvent[] {
  return sortRelayEvents(events).slice(0, Math.max(0, limit));
}
