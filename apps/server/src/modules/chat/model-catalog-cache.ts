/**
 * Small bounded cache with stale-while-revalidate semantics for expensive
 * model-catalog discovery (ACP/Codex/Antigravity CLI handshakes).
 *
 * - fresh entries are returned without calling the loader;
 * - stale entries are returned immediately while one background refresh runs;
 * - misses await one shared load and reject with the loader's error;
 * - a writer (for example PATCH /settings) can overwrite an entry while a
 *   stale refresh is in flight without the older refresh overwriting it later.
 */
export interface SwrCacheOptions {
  ttlMs: number;
  max?: number;
  now?: () => number;
}

export interface SwrLookup<T> {
  value: T;
  cached: boolean;
  stale: boolean;
}

type Entry<T> = { value: T; at: number };

export class SwrCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly pending = new Map<string, Promise<T>>();
  private readonly ttlMs: number;
  private readonly max: number;
  private readonly clock: () => number;

  constructor(options: SwrCacheOptions) {
    if (!Number.isFinite(options.ttlMs) || options.ttlMs < 0) throw new RangeError('ttlMs must be non-negative');
    this.ttlMs = options.ttlMs;
    this.max = Math.max(1, options.max ?? 256);
    this.clock = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  private touch(key: string, entry: Entry<T>): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private store(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, { value, at: this.clock() });
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  set(key: string, value: T): void {
    this.store(key, value);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  deleteIf(predicate: (key: string) => boolean): void {
    for (const key of [...this.entries.keys()]) {
      if (predicate(key)) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
    this.pending.clear();
  }

  private start(key: string, loader: () => Promise<T>): Promise<T> {
    const inflight = this.pending.get(key);
    if (inflight) return inflight;
    const previous = this.entries.get(key);
    const promise = loader().then((value) => {
      // If a writer replaced the entry while this load was in flight, keep the
      // writer's newer value. Do not resurrect a value after a delete either.
      if (this.entries.get(key) === previous) this.store(key, value);
      return value;
    }).finally(() => {
      if (this.pending.get(key) === promise) this.pending.delete(key);
    });
    this.pending.set(key, promise);
    return promise;
  }

  async get(key: string, loader: () => Promise<T>): Promise<SwrLookup<T>> {
    const entry = this.entries.get(key);
    if (entry) {
      const stale = this.clock() - entry.at >= this.ttlMs;
      this.touch(key, entry);
      if (stale && !this.pending.has(key)) {
        // Background refresh: return the stale value to this caller, keep
        // failures silent (the stale value remains usable) and clear pending.
        void this.start(key, loader).catch(() => undefined);
      }
      return { value: entry.value, cached: true, stale };
    }
    const value = await this.start(key, loader);
    return { value, cached: false, stale: false };
  }

  /** Read a cached value without starting a refresh (used to answer before provider setup). */
  peek(key: string): SwrLookup<T> | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.touch(key, entry);
    return { value: entry.value, cached: true, stale: this.clock() - entry.at >= this.ttlMs };
  }
}
