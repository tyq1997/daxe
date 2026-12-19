/**
 * TAN-11158：按团队合并轮巡唤醒事件。
 *
 * 交付、审核、合并、依赖变化、执行名额释放会在很短时间内连续发生；逐条触发扫描会
 * 抢同一把扫描锁并重复读取同一批事项。这里按团队做一次短窗口合并，同一事件键在窗口内
 * 只保留一次，串行执行；执行期间到达的新事件落到下一批，不会丢失也不会并发扫描。
 */

export type PatrolWakeKind =
  | 'restart'
  | 'settings'
  | 'issue'
  | 'dependency'
  | 'delivery'
  | 'review'
  | 'merge'
  | 'slot';

export type PatrolWakeEvent = {
  teamId: string;
  kind: PatrolWakeKind;
  issueId?: string;
  /** 窗口内去重键；同一键重复投递只算一次。默认由 kind + issueId 组成。 */
  key?: string;
  /** 事件发生时间（毫秒）。用于统计事件到派发队列的延迟。 */
  at?: number;
};

export type PatrolWakeBatch = {
  teamId: string;
  events: PatrolWakeEvent[];
  /** 本批最早事件时间。 */
  startedAt: number;
  /** 合并窗口结束、准备扫描的时间。 */
  dispatchedAt: number;
};

type Bucket = {
  events: PatrolWakeEvent[];
  keys: Set<string>;
  earliest: number;
  firstQueuedAt: number;
  timer?: ReturnType<typeof setTimeout>;
};

export class PatrolWakeQueue {
  private readonly buckets = new Map<string, Bucket>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly coalesceMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private readonly run: (batch: PatrolWakeBatch) => Promise<void>;
  private readonly onError?: (error: unknown, batch: PatrolWakeBatch) => void;
  private closed = false;

  constructor(run: (batch: PatrolWakeBatch) => Promise<void>, options: {
    coalesceMs?: number;
    maxWaitMs?: number;
    now?: () => number;
    onError?: (error: unknown, batch: PatrolWakeBatch) => void;
  } = {}) {
    this.run = run;
    this.coalesceMs = Math.max(0, options.coalesceMs ?? 20);
    this.maxWaitMs = Math.max(this.coalesceMs, options.maxWaitMs ?? 500);
    this.now = options.now ?? Date.now;
    this.onError = options.onError;
  }

  /** 接受一条事件；同一窗口内重复键返回 false。 */
  notify(event: PatrolWakeEvent): boolean {
    if (this.closed) return false;
    const at = Number.isFinite(event.at) ? event.at! : this.now();
    const key = event.key ?? `${event.kind}|${event.issueId ?? ''}`;
    const now = this.now();
    let bucket = this.buckets.get(event.teamId);
    if (!bucket) {
      bucket = { events: [], keys: new Set(), earliest: at, firstQueuedAt: now };
      this.buckets.set(event.teamId, bucket);
    }
    if (bucket.keys.has(key)) return false;
    bucket.keys.add(key);
    bucket.events.push({ ...event, at });
    bucket.earliest = Math.min(bucket.earliest, at);
    if (bucket.timer) return true;
    // 短窗口合并突发事件；持续有新事件时也不能无限等待，最多 maxWaitMs。
    const wait = Math.max(0, Math.min(this.coalesceMs, bucket.firstQueuedAt + this.maxWaitMs - now));
    bucket.timer = setTimeout(() => {
      bucket!.timer = undefined;
      void this.flush(event.teamId);
    }, wait);
    bucket.timer.unref?.();
    return true;
  }

  /** 立即结算一个团队（测试或关闭前使用）；与定时结算走同一条串行链。 */
  async flush(teamId: string): Promise<void> {
    const bucket = this.buckets.get(teamId);
    if (!bucket || bucket.events.length === 0) return;
    if (bucket.timer) clearTimeout(bucket.timer);
    this.buckets.delete(teamId);
    const batch: PatrolWakeBatch = {
      teamId,
      events: bucket.events,
      startedAt: bucket.earliest,
      dispatchedAt: this.now(),
    };
    const previous = this.chains.get(teamId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      if (this.closed) return;
      try {
        await this.run(batch);
      } catch (error) {
        this.onError?.(error, batch);
      }
    });
    this.chains.set(teamId, next);
    try {
      await next;
    } finally {
      if (this.chains.get(teamId) === next) this.chains.delete(teamId);
    }
  }

  pending(teamId?: string): number {
    if (teamId) return this.buckets.get(teamId)?.events.length ?? 0;
    return [...this.buckets.values()].reduce((total, bucket) => total + bucket.events.length, 0);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const bucket of this.buckets.values()) if (bucket.timer) clearTimeout(bucket.timer);
    this.buckets.clear();
    await Promise.allSettled([...this.chains.values()]);
  }
}

/** 最近秩百分位；空样本返回 null。 */
export function percentile(values: readonly number[], percent: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percent / 100) * sorted.length) - 1));
  return sorted[rank] ?? null;
}
