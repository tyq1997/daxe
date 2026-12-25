/**
 * 用户按日活跃记录辅助（Asia/Shanghai 自然日 YYYY-MM-DD）。
 *
 * 将 login / session / device 三类活跃事件按 (user_id, day_key) 幂等写入
 * user_daily_activity，防止单值时间戳跨日覆盖导致历史日活丢失。
 */

import type { DbHandle } from '../../db/client.ts';

export type UserActivitySource = 'login' | 'session' | 'device';

export const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export function shanghaiDayKey(date: Date): string {
  const shifted = new Date(date.getTime() + SHANGHAI_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function shanghaiDayStartUtcMs(dayKey: string): number {
  const [y, m, d] = dayKey.split('-').map(Number);
  return Date.UTC(y!, m! - 1, d!) - SHANGHAI_OFFSET_MS;
}

export function toShanghaiDayKeyFromIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return shanghaiDayKey(new Date(ms));
}

export function recordUserDailyActivity(
  sqlite: DbHandle['sqlite'],
  userId: string | null | undefined,
  nowMs: number,
  source: UserActivitySource,
): void {
  if (!userId) return;
  const dayKey = shanghaiDayKey(new Date(nowMs));
  const nowIso = new Date(nowMs).toISOString();
  try {
    sqlite
      .prepare(
        `INSERT INTO user_daily_activity (user_id, day_key, first_seen_at, last_seen_at, sources)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, day_key) DO UPDATE SET
           first_seen_at = MIN(user_daily_activity.first_seen_at, excluded.first_seen_at),
           last_seen_at = MAX(user_daily_activity.last_seen_at, excluded.last_seen_at),
           sources = CASE
             WHEN instr(',' || user_daily_activity.sources || ',', ',' || excluded.sources || ',') > 0
               THEN user_daily_activity.sources
             ELSE user_daily_activity.sources || ',' || excluded.sources
           END`,
      )
      .run(userId, dayKey, nowIso, nowIso, source);
  } catch {
    // 极简测试库可能尚未迁移 user_daily_activity 表或只读库，忽略即可
  }
}
