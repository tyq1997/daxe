/**
 * 同步协议纯逻辑（TAN-9886 / M6-3）：字段级 LWW、append-only、确定性排序。
 * TAN-11175 起 project/milestone 也走增量事件；team 只承载本地 → 云端映射。
 */

export type SyncEntityType = 'issue' | 'comment' | 'activity' | 'project' | 'milestone' | 'team';

export interface SyncMutation {
  /** 客户端生成的幂等 id（同一 mutation 重放只生效一次）。 */
  id: string;
  entityType: SyncEntityType;
  entityId: string;
  op: 'create' | 'update' | 'delete';
  /** 只包含本次修改的字段（issue 用列名；comment 用 body）。 */
  fields: Record<string, unknown>;
  /** 客户端看到的实体 version（用于冲突/审计）。 */
  baseVersion: number;
  /** 客户端本地时间（ISO）；LWW 的第一比较键。 */
  clientAt: string;
  /** 设备/客户端 id；LWW 的第二比较键（打破同毫秒并发）。 */
  deviceId: string;
  clientId: string;
}

export interface FieldVersion {
  field: string;
  clientAt: string;
  deviceId: string;
}

export interface MergeResult {
  /** 最终胜出的字段值。 */
  fields: Record<string, unknown>;
  /** 因 LWW 输掉而丢弃的字段（保留双方值供审计）。 */
  conflicts: Array<{ field: string; winner: 'incoming' | 'existing'; existing?: unknown }>;
  /** 本次实际采用的字段（与输入相同，便于阅读）。 */
  accepted: string[];
}

/** 稳定比较：先 clientAt，再 deviceId，最后 field 名（保证同输入不同顺序结果一致）。 */
export function compareVersion(a: { clientAt: string; deviceId: string }, b: { clientAt: string; deviceId: string }): number {
  if (a.clientAt !== b.clientAt) return a.clientAt < b.clientAt ? -1 : 1;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  return 0;
}

/**
 * 字段级 LWW：每个字段独立比较 (clientAt, deviceId)，与到达顺序无关。
 * `current` 是服务端已记录的字段版本与值；`incoming` 是本次 mutation。
 */
export function mergeLww(
  current: Record<string, { version: FieldVersion; value: unknown }>,
  incoming: { fields: Record<string, unknown>; clientAt: string; deviceId: string },
): MergeResult {
  const fields: Record<string, unknown> = {};
  const conflicts: MergeResult['conflicts'] = [];
  const accepted: string[] = [];
  for (const [field, value] of Object.entries(incoming.fields)) {
    const existing = current[field];
    if (!existing) {
      fields[field] = value;
      accepted.push(field);
      continue;
    }
    const winner = compareVersion(
      { clientAt: incoming.clientAt, deviceId: incoming.deviceId },
      { clientAt: existing.version.clientAt, deviceId: existing.version.deviceId },
    );
    if (winner >= 0) {
      fields[field] = value;
      accepted.push(field);
      if (winner === 0) {
        // 完全相同的版本：同值幂等，不记冲突
        if (JSON.stringify(existing.value) !== JSON.stringify(value)) {
          conflicts.push({ field, winner: 'incoming', existing: existing.value });
        }
      } else if (JSON.stringify(existing.value) !== JSON.stringify(value)) {
        conflicts.push({ field, winner: 'incoming', existing: existing.value });
      }
    } else if (JSON.stringify(existing.value) !== JSON.stringify(value)) {
      conflicts.push({ field, winner: 'existing', existing: existing.value });
    }
  }
  return { fields, conflicts, accepted };
}

/** 确定性排序（服务端应用顺序 / 审计展示用）。 */
export function sortMutations(mutations: readonly SyncMutation[]): SyncMutation[] {
  return [...mutations].sort((a, b) => {
    const byTime = a.clientAt.localeCompare(b.clientAt);
    if (byTime !== 0) return byTime;
    const byDevice = a.deviceId.localeCompare(b.deviceId);
    if (byDevice !== 0) return byDevice;
    return a.id.localeCompare(b.id);
  });
}

/** append-only 合并：评论/活动只追加，按 (clientAt, deviceId, id) 稳定排序，幂等去重。 */
export function appendOnlyMerge<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly (T & { clientAt: string; deviceId: string })[],
): T[] {
  const seen = new Set(existing.map((item) => item.id));
  const added = incoming.filter((item) => !seen.has(item.id));
  const sorted = [...existing, ...added].sort((a, b) => {
    const av = a as T & { clientAt?: string; deviceId?: string };
    const bv = b as T & { clientAt?: string; deviceId?: string };
    const byTime = (av.clientAt ?? '').localeCompare(bv.clientAt ?? '');
    if (byTime !== 0) return byTime;
    const byDevice = (av.deviceId ?? '').localeCompare(bv.deviceId ?? '');
    if (byDevice !== 0) return byDevice;
    return a.id.localeCompare(b.id);
  });
  return sorted;
}

export interface SyncChange {
  seq: number;
  entityType: SyncEntityType;
  entityId: string;
  op: SyncMutation['op'];
  fields: Record<string, unknown>;
  version: number;
  clientAt: string;
  deviceId: string;
}

export interface PullResult {
  changes: SyncChange[];
  nextCursor: number;
  hasMore: boolean;
  /** 服务端当前的最小/最大 seq（调试用）。 */
  range: { min: number; max: number };
}
