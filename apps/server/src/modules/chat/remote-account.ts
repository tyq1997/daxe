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
  primary: quota.optional(),
  secondary: quota.optional(),
  checkedAt: z.string().datetime(),
}).optional().catch(undefined);
type Usage = NonNullable<z.infer<typeof remoteAccountSchema>>;
const reports = new WeakMap<DbHandle['sqlite'], Map<string, { at: number; usage: Usage }>>();

export function recordRemoteAccount(db: DbHandle, agentId: string, platform: string, signedIn: boolean, usage?: Usage) {
  let rows = reports.get(db.sqlite);
  if (!rows) reports.set(db.sqlite, rows = new Map());
  const key = platform + '/' + agentId;
  if (!signedIn) rows.delete(key);
  else if (usage && rows.get(key)?.usage.checkedAt !== usage.checkedAt) {
    rows.set(key, { at: Date.now(), usage });
  }
}

export function remoteAccount(db: DbHandle, agentId: string, platform: string) {
  const entry = reports.get(db.sqlite)?.get(platform + '/' + agentId);
  return entry && Date.now() - entry.at < 150_000 ? entry.usage : undefined;
}
