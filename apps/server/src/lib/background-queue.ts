/**
 * TAN-11223：低优先级后台任务串行队列与协作式让步工具。
 *
 * - 默认最大并发度 1：Daxe Memory 同步、原生会话归档等非紧急任务排队执行，
 *   避免用户正在聊天流式输出或频繁切页时并发拉起多路同步、争抢 SQLite 写锁；
 * - 同 key 在排队/执行期间重复 enqueue 直接复用同一个 Promise（去重）；
 * - coalesceLatest 模式用于“整份快照覆盖写”：排队时替换为最新任务，执行中则补跑一次最新任务；
 * - 同一 key 两次启动之间可设置最小间隔（节流），到点后延迟启动而不是丢弃；
 * - 任务启动与批次之间通过 setImmediate 让出事件循环，让前台 HTTP 请求优先被响应。
 */

export type BackgroundTaskValue = unknown;

export interface BackgroundQueueOptions {
  /** 同一 key 两次启动之间的最小间隔（毫秒），默认 0。 */
  minIntervalMs?: number;
  /** 时钟，测试可注入。 */
  now?: () => number;
}

export interface EnqueueOptions {
  /** 覆盖该 key 的最小间隔（毫秒）。 */
  minIntervalMs?: number;
  /**
   * true 时重复入队以最新任务为准：
   * - 任务还没开始：直接替换待执行任务，仍复用原 Promise；
   * - 任务执行中：在本轮结束后按节流间隔补跑一次最新任务（中间任务合并）。
   * 默认 false，保留“同 key 只跑一次”的严格去重。
   */
  coalesceLatest?: boolean;
}

interface Entry {
  key: string;
  task: () => unknown;
  notBefore: number;
  intervalMs: number;
  started: boolean;
  nextTask?: () => unknown;
  promise: Promise<BackgroundTaskValue>;
  resolve: (value: BackgroundTaskValue) => void;
  reject: (reason: unknown) => void;
}

/** 让出一次事件循环：已就绪的 HTTP I/O 与定时器会先于后续批次执行。 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * 把大批量同步写拆成小批次，批次之间通过 setImmediate 让出事件循环。
 * 批次大小按调用方场景选择（建议 20～50 条）。
 */
export async function runInBatches<T>(
  items: readonly T[],
  batchSize: number,
  work: (batch: T[], batchIndex: number) => Promise<void> | void,
  yieldFn: () => Promise<void> = yieldToEventLoop,
): Promise<void> {
  const size = Math.max(1, Math.floor(batchSize));
  let batchIndex = 0;
  for (let offset = 0; offset < items.length; offset += size) {
    await work(items.slice(offset, offset + size), batchIndex++);
    if (offset + size < items.length) await yieldFn();
  }
}

/** 同一 key 去重、固定单并发、按 key 节流的轻量后台队列。 */
export class BackgroundQueue {
  private readonly entries = new Map<string, Entry>();
  private readonly pending: Entry[] = [];
  private readonly lastStartedAt = new Map<string, number>();
  private readonly drainWaiters: Array<() => void> = [];
  private runningCount = 0;
  private pumpScheduled = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** 后台队列固定最大并发度为 1：任何时候都只有一路同步在写 SQLite。 */
  private readonly concurrency = 1;
  private readonly minIntervalMs: number;
  private readonly now: () => number;

  constructor(options: BackgroundQueueOptions = {}) {
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? 0);
    this.now = options.now ?? Date.now;
  }

  /** 当前正在执行的任务数。 */
  get active(): number {
    return this.runningCount;
  }

  /** 排队中 + 执行中的任务数（按 key 去重后）。 */
  get size(): number {
    return this.entries.size;
  }

  enqueue<T = BackgroundTaskValue>(
    key: string,
    task: () => Promise<T> | T,
    options: EnqueueOptions = {},
  ): Promise<T> {
    const existing = this.entries.get(key);
    if (existing) {
      if (options.coalesceLatest) {
        if (existing.started) existing.nextTask = task;
        else existing.task = task;
      }
      return existing.promise as Promise<T>;
    }

    let resolve!: (value: BackgroundTaskValue) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<BackgroundTaskValue>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const interval = Math.max(0, options.minIntervalMs ?? this.minIntervalMs);
    const now = this.now();
    const last = this.lastStartedAt.get(key);
    const notBefore = last === undefined ? now : Math.max(now, last + interval);
    const entry: Entry = {
      key,
      task,
      notBefore,
      intervalMs: interval,
      started: false,
      promise,
      resolve,
      reject,
    };
    this.entries.set(key, entry);
    this.pending.push(entry);
    this.schedulePump();
    return promise as Promise<T>;
  }

  /** 等待当前排队与执行中的任务全部结束（测试/优雅关闭用）。 */
  drain(): Promise<void> {
    if (this.runningCount === 0 && this.pending.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.drainWaiters.push(resolve));
  }

  private schedulePump(): void {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    // 用 setImmediate 启动，而不是微任务：先让本轮 I/O/HTTP 回调得到处理。
    setImmediate(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  private pump(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    while (this.runningCount < this.concurrency) {
      const now = this.now();
      const index = this.pending.findIndex((entry) => entry.notBefore <= now);
      if (index === -1) break;
      const [next] = this.pending.splice(index, 1);
      if (next) this.start(next);
    }
    if (this.runningCount < this.concurrency && this.pending.length > 0) {
      const earliest = Math.min(...this.pending.map((entry) => entry.notBefore));
      const delay = Math.max(1, earliest - this.now());
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.schedulePump();
      }, delay);
    }
    this.maybeResolveDrain();
  }

  private start(entry: Entry): void {
    this.runningCount += 1;
    entry.started = true;
    this.lastStartedAt.set(entry.key, this.now());
    void Promise.resolve()
      .then(() => entry.task())
      .then(
        (value) => {
          // 执行期间又收到更新的任务（例如更新的会话快照）：补跑最新任务，Promise 以最后一轮为准。
          if (this.rescheduleLatest(entry)) return;
          this.finish(entry);
          entry.resolve(value);
        },
        (error) => {
          if (this.rescheduleLatest(entry)) return;
          this.finish(entry);
          entry.reject(error);
        },
      );
  }

  private rescheduleLatest(entry: Entry): boolean {
    if (!entry.nextTask) return false;
    entry.task = entry.nextTask;
    entry.nextTask = undefined;
    entry.started = false;
    const last = this.lastStartedAt.get(entry.key) ?? this.now();
    entry.notBefore = Math.max(this.now(), last + entry.intervalMs);
    this.runningCount -= 1;
    this.pruneThrottleState();
    this.pending.push(entry);
    this.schedulePump();
    this.maybeResolveDrain();
    return true;
  }

  private finish(entry: Entry): void {
    // 必须先移除 key 再 resolve：否则 await 后立刻重复入队会被误判为仍在执行。
    this.entries.delete(entry.key);
    this.runningCount -= 1;
    this.pruneThrottleState();
    this.schedulePump();
    this.maybeResolveDrain();
  }

  private pruneThrottleState(): void {
    if (this.lastStartedAt.size <= 512) return;
    const cutoff = this.now() - this.minIntervalMs;
    for (const [key, startedAt] of this.lastStartedAt) {
      if (this.lastStartedAt.size <= 512) break;
      if (startedAt <= cutoff && !this.entries.has(key)) this.lastStartedAt.delete(key);
    }
  }

  private maybeResolveDrain(): void {
    if (this.runningCount !== 0 || this.pending.length !== 0) return;
    for (const resolve of this.drainWaiters.splice(0)) resolve();
  }
}
