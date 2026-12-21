import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';

const quota = z.object({
  label: z.enum(['5h', 'weekly', '7d']),
  remainingPercent: z.number().min(0).max(100),
  windowSeconds: z.number().int().positive().max(31_536_000),
  resetAt: z.string().datetime().nullable(),
}).transform((q) => ({ ...q, usedPercent: 100 - q.remainingPercent, resetAfterSeconds: null }));

// Optional telemetry must not break an otherwise valid heartbeat. Never store the raw report.
export const remoteAccountSchema = z.object({
  accountEmail: z.string().email().max(254).optional(),
  planType: z.string().regex(/^[a-z0-9 _-]{1,32}$/i).optional(),
  primary: quota.optional().catch(undefined),
  secondary: quota.optional().catch(undefined),
  checkedAt: z.string().datetime(),
}).optional().catch(undefined);
type Usage = NonNullable<z.infer<typeof remoteAccountSchema>>;
type Report = { at: number; usage: Usage; quotaAt?: number; fallback?: boolean };
const reports = new WeakMap<DbHandle['sqlite'], Map<string, Report>>();
const refreshes = new WeakMap<DbHandle['sqlite'], Map<string, { requested: number; consumed: boolean }>>();
const maxAge = 150_000;

// Ask the authenticated bridge on its next poll. Repeated clicks and multiple
// windows should never cause a burst of CLI processes on the remote computer.
export function requestRemoteQuota(db: DbHandle, agentId: string) {
  let entries = refreshes.get(db.sqlite);
  if (!entries) refreshes.set(db.sqlite, entries = new Map());
  const last = entries.get(agentId);
  if (!last || Date.now() - last.requested >= 15_000) entries.set(agentId, { requested: Date.now(), consumed: false });
}

export function takeRemoteQuotaRequest(db: DbHandle, agentId: string) {
  const entry = refreshes.get(db.sqlite)?.get(agentId);
  if (!entry || entry.consumed || Date.now() - entry.requested >= 30_000) return false;
  entry.consumed = true;
  return true;
}

export function recordRemoteAccount(db: DbHandle, agentId: string, platform: string, signedIn: boolean, usage?: Usage) {
  let rows = reports.get(db.sqlite);
  if (!rows) reports.set(db.sqlite, rows = new Map());
  const key = platform + '/' + agentId;
  if (!signedIn) {
    rows.delete(key);
    refreshes.get(db.sqlite)?.delete(agentId);
    return;
  }
  if (!usage) return;
  const now = Date.now();
  const old = rows.get(key);
  // A bridge repeats the same sample on every poll. A replay must never
  // renew its TTL or revive an expired quota after a network outage.
  if (old && Date.parse(old.usage.checkedAt) >= Date.parse(usage.checkedAt)) return;
  if (usage.primary || usage.secondary) {
    rows.set(key, { at: now, quotaAt: now, usage });
  } else if (usage.accountEmail && old?.usage.accountEmail === usage.accountEmail && old.quotaAt &&
      now - old.quotaAt < maxAge && (!usage.planType || usage.planType === old.usage.planType)) {
    rows.set(key, { at: now, quotaAt: old.quotaAt, fallback: true,
      usage: { ...usage, primary: old.usage.primary, secondary: old.usage.secondary } });
  } else rows.set(key, { at: now, usage });
}

export function remoteAccount(db: DbHandle, agentId: string, platform: string): (Usage & { note?: string }) | undefined {
  const entry = reports.get(db.sqlite)?.get(platform + '/' + agentId);
  if (!entry || Date.now() - entry.at >= maxAge) return;
  if (!entry.fallback) return entry.usage;
  if (entry.quotaAt && Date.now() - entry.quotaAt < maxAge) {
    return { ...entry.usage, note: '远程额度暂时无法刷新，显示上次读数' };
  }
  const { primary, secondary, ...identity } = entry.usage;
  return identity;
}
