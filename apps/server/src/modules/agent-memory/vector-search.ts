import type Database from 'better-sqlite3';

/** 一条向量的输入形状：OpenAI 返回 number[]，测试/上层也可给 Float32Array。 */
export type EmbeddingVector = ArrayLike<number>;

export interface EmbeddingCallOptions {
  signal?: AbortSignal;
}

/** 可注入的 Embedding 函数（测试用 mock；线上用 createOpenAiEmbedding）。 */
export type EmbeddingFunction = (
  texts: readonly string[],
  options?: EmbeddingCallOptions,
) => Promise<ReadonlyArray<EmbeddingVector>>;

export interface EmbeddingConfig {
  /** 用于 memory_embeddings.model 的稳定模型名；换模型后旧向量不参与新的向量召回。 */
  model: string;
  embed: EmbeddingFunction;
  /** 后台写入向量的单次请求超时，默认 15s；失败静默丢弃。 */
  timeoutMs?: number;
  /** 前台 search 生成查询向量的超时，默认 1.5s；超时后静默退回纯 FTS5。 */
  queryTimeoutMs?: number;
  /** 单次后台批量请求包含的条数，默认 16。 */
  batchSize?: number;
  /** 单条文本送入 Embedding API 前的字符上限，默认 6000。 */
  maxInputChars?: number;
}

export interface OpenAiEmbeddingConfig {
  /** 标准 OpenAI 兼容根地址，如 https://api.openai.com/v1、火山方舟 /api/v3、硅基流动 /v1。 */
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export const RRF_K = 60;

export interface RrfHit {
  id: string;
  score: number;
}

export interface EmbeddingQueueItem {
  kind: 'entry' | 'derivation';
  id: string;
  text: string;
}

export interface EmbeddingQueueStats {
  pending: number;
  indexed: number;
  failed: number;
}

function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return Array.from(text).slice(0, Math.max(1, maxChars)).join('');
}

/** 把任意数值数组校验并复制为 Float32Array；非有限值或空向量返回 null。 */
export function toFloat32Vector(values: unknown): Float32Array | null {
  if (!values || typeof values !== 'object') return null;
  const length = (values as { length?: unknown }).length;
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 1 || length > 65_536) return null;
  const source = values as ArrayLike<number>;
  const vector = new Float32Array(length);
  for (let index = 0; index < length; index++) {
    const value = Number(source[index]);
    if (!Number.isFinite(value)) return null;
    const rounded = Math.fround(value);
    if (!Number.isFinite(rounded)) return null;
    vector[index] = rounded;
  }
  return vector;
}

/** Float32Array 原始字节（紧凑存储：1536 维仅 6144 字节）。 */
export function encodeVector(values: ArrayLike<number>): Buffer {
  const vector = toFloat32Vector(values);
  if (!vector) throw new Error('无效的记忆向量');
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

/** 从 SQLite BLOB 还原 Float32Array；未 4 字节对齐时先复制，避免 RangeError。 */
export function decodeVector(blob: Uint8Array): Float32Array {
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  const length = Math.floor(bytes.byteLength / 4);
  if (length === 0) return new Float32Array(0);
  if (bytes.byteOffset % 4 === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, length);
  }
  const copy = new Uint8Array(length * 4);
  copy.set(bytes.subarray(0, length * 4));
  return new Float32Array(copy.buffer);
}

/** 余弦相似度：纯 Float32 循环，不做归一化存储。 */
export function cosineSimilarity(left: ArrayLike<number>, right: ArrayLike<number>): number {
  if (left.length !== right.length || left.length === 0) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  const similarity = dot / Math.sqrt(leftNorm * rightNorm);
  return Number.isFinite(similarity) ? similarity : 0;
}

/**
 * Reciprocal Rank Fusion：同一 ID 在多路召回中累加 1/(k+rank)，
 * 列表内重复 ID 只按第一个名次计一次。
 */
export function rrfFuse(lists: ReadonlyArray<ReadonlyArray<string>>, k: number = RRF_K): RrfHit[] {
  const safeK = Number.isFinite(k) && k >= 0 ? k : RRF_K;
  const scores = new Map<string, number>();
  for (const list of lists) {
    const seen = new Set<string>();
    let rank = 0;
    for (const id of list) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      rank += 1;
      scores.set(id, (scores.get(id) ?? 0) + 1 / (safeK + rank));
    }
  }
  // Map 保留首次出现顺序，Array.sort 稳定：同分时向量路（最先传入）优先。
  return [...scores.entries()].map(([id, score]) => ({ id, score })).sort((left, right) => right.score - left.score);
}

/**
 * FTS5 召回的时间衰减加权：BM25 越低越相关（取负得到 relevance），
 * 越旧衰减越低，但保留 0.5 底噪，避免全新但略相关的记忆完全压过长期重要事实。
 */
export function recencyWeightedScore(
  bm25: number,
  updatedAt: string,
  nowMs: number,
  halfLifeMs: number,
): number {
  if (!Number.isFinite(bm25)) return 0;
  const updated = Date.parse(updatedAt);
  const age = Number.isFinite(updated) ? Math.max(0, nowMs - updated) : 0;
  const decay = 0.5 ** (age / Math.max(1, halfLifeMs));
  return Math.max(0, -bm25) * (0.5 + 0.5 * decay);
}

/**
 * 给 Promise 套上硬超时：即使底层 mock/网络库不响应 AbortSignal，
 * 调用方也会按时拿到 rejection，绝不让 search/Deriver 挂起。
 */
export async function withTimeout<T>(
  label: string,
  task: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const timeout = Math.max(1, Number.isFinite(timeoutMs) ? Math.trunc(timeoutMs) : 1);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${label} 超时（${timeout}ms）`));
    }, timeout);
    timer.unref?.();
  });
  try {
    return await Promise.race([task(controller.signal), expired]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function embedWithTimeout(
  embed: EmbeddingFunction,
  texts: readonly string[],
  timeoutMs: number,
): Promise<ReadonlyArray<EmbeddingVector>> {
  return withTimeout('embedding', (signal) => embed(texts, { signal }), timeoutMs);
}

function pickEnv(env: NodeJS.ProcessEnv, ...names: string[]): string {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return '';
}

function positiveInt(raw: string | undefined): number | undefined {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * 标准 OpenAI 兼容 Embedding API（POST {baseUrl}/embeddings）。
 * 兼容 OpenAI、火山方舟（/api/v3）、硅基流动（/v1）等；不额外改写 baseUrl，
 * 仅在末尾缺少 /embeddings 时拼接。任何失败都向上抛，调用方负责静默降级。
 */
export function createOpenAiEmbedding(config: OpenAiEmbeddingConfig): EmbeddingFunction {
  const root = config.baseUrl.trim().replace(/\/+$/, '');
  if (!root) throw new Error('缺少 Embedding baseUrl');
  const endpoint = /\/embeddings$/i.test(root) ? root : `${root}/embeddings`;
  const fetchImpl = config.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1, config.timeoutMs ?? 10_000);
  return async (texts, callOptions) => {
    if (texts.length === 0) return [];
    if (callOptions?.signal?.aborted) throw new Error('embedding 已取消');
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    callOptions?.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const apiKey = config.apiKey?.trim();
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ model: config.model, input: texts }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Embedding 接口返回 HTTP ${response.status}`);
      const payload = (await response.json()) as { data?: unknown };
      if (!Array.isArray(payload.data)) throw new Error('Embedding 响应缺少 data');
      const indexed: Array<{ index: number; embedding: EmbeddingVector }> = [];
      for (let position = 0; position < payload.data.length; position++) {
        const item = payload.data[position] as { index?: unknown; embedding?: unknown } | null;
        if (!item || typeof item !== 'object' || !item.embedding || typeof item.embedding !== 'object') {
          throw new Error('Embedding 响应项缺少 embedding');
        }
        const index = typeof item.index === 'number' && Number.isInteger(item.index) ? item.index : position;
        indexed.push({ index, embedding: item.embedding as EmbeddingVector });
      }
      indexed.sort((left, right) => left.index - right.index);
      if (indexed.length !== texts.length) throw new Error('Embedding 响应条数不匹配');
      return indexed.map((item) => item.embedding);
    } finally {
      clearTimeout(timer);
      callOptions?.signal?.removeEventListener('abort', onAbort);
    }
  };
}

/**
 * 从环境变量读取 Embedding 配置；缺 baseUrl/model 时返回 undefined，
 * 由 SqliteMemoryBackend 静默保持纯 FTS5，不发起任何外部请求。
 */
export function readMemoryEmbeddingConfig(
  env: NodeJS.ProcessEnv,
  fetchImpl?: typeof fetch,
): EmbeddingConfig | undefined {
  const baseUrl = pickEnv(env, 'DAEX_MEMORY_EMBEDDING_BASE_URL', 'DAEX_EMBEDDING_BASE_URL');
  const model = pickEnv(env, 'DAEX_MEMORY_EMBEDDING_MODEL', 'DAEX_EMBEDDING_MODEL');
  if (!baseUrl || !model) return undefined;
  const apiKey = pickEnv(env, 'DAEX_MEMORY_EMBEDDING_API_KEY', 'DAEX_EMBEDDING_API_KEY');
  const requestTimeout = positiveInt(pickEnv(env, 'DAEX_MEMORY_EMBEDDING_TIMEOUT_MS'));
  const embed = createOpenAiEmbedding({
    baseUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
    ...(requestTimeout ? { timeoutMs: requestTimeout } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  const config: EmbeddingConfig = { model, embed };
  if (requestTimeout) config.timeoutMs = requestTimeout;
  const queryTimeout = positiveInt(pickEnv(env, 'DAEX_MEMORY_EMBEDDING_QUERY_TIMEOUT_MS'));
  if (queryTimeout) config.queryTimeoutMs = queryTimeout;
  const batchSize = positiveInt(pickEnv(env, 'DAEX_MEMORY_EMBEDDING_BATCH_SIZE'));
  if (batchSize) config.batchSize = batchSize;
  return config;
}

function idleYield(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * 低优先级、全局单并发的向量写入队列：
 * - enqueue 只入内存 Map，不阻塞 HTTP 主流程；
 * - 每批之间让出事件循环，失败只计数不抛出；
 * - 写入前复核条目仍存在且摘要未被覆盖，避免把已删除/旧版本内容写回索引。
 */
export class EmbeddingIndexer {
  private readonly pending = new Map<string, EmbeddingQueueItem>();
  private readonly sqlite: Database.Database;
  private readonly config: EmbeddingConfig;
  private readonly now: () => Date;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly maxInputChars: number;
  private worker: Promise<void> | undefined;
  private indexed = 0;
  private failed = 0;

  constructor(
    sqlite: Database.Database,
    config: EmbeddingConfig,
    now: () => Date = () => new Date(),
  ) {
    this.sqlite = sqlite;
    this.config = config;
    this.now = now;
    this.batchSize = Math.min(64, Math.max(1, Math.trunc(config.batchSize ?? 16)));
    this.timeoutMs = Math.max(1, Math.trunc(config.timeoutMs ?? 15_000));
    this.maxInputChars = Math.max(32, Math.trunc(config.maxInputChars ?? 6000));
  }

  enqueue(items: readonly EmbeddingQueueItem[]): void {
    let added = false;
    for (const item of items) {
      if (!item.id || !item.text.trim()) continue;
      this.pending.set(item.kind + '\0' + item.id, item);
      added = true;
    }
    if (added) this.kick();
  }

  stats(): EmbeddingQueueStats {
    return { pending: this.pending.size, indexed: this.indexed, failed: this.failed };
  }

  async whenIdle(): Promise<void> {
    while (this.worker || this.pending.size > 0) {
      if (!this.worker) this.kick();
      const worker = this.worker;
      if (worker) await worker;
    }
  }

  private kick(): void {
    if (this.worker || this.pending.size === 0) return;
    this.worker = this.drain()
      .catch(() => {
        /* 队列自身出错也不得影响主流程 */
      })
      .finally(() => {
        this.worker = undefined;
        if (this.pending.size > 0) this.kick();
      });
  }

  private async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await idleYield();
      const batch: EmbeddingQueueItem[] = [];
      while (batch.length < this.batchSize && this.pending.size > 0) {
        const first = this.pending.keys().next();
        if (first.done) break;
        const item = this.pending.get(first.value);
        this.pending.delete(first.value);
        if (item) batch.push(item);
      }
      if (batch.length === 0) continue;
      const live = batch.filter((item) => this.isLive(item));
      if (live.length === 0) continue;

      let vectors: ReadonlyArray<EmbeddingVector>;
      try {
        vectors = await embedWithTimeout(
          this.config.embed,
          live.map((item) => truncateChars(item.text, this.maxInputChars)),
          this.timeoutMs,
        );
      } catch {
        this.failed += live.length;
        continue;
      }
      if (!Array.isArray(vectors) || vectors.length !== live.length) {
        this.failed += live.length;
        continue;
      }

      const writes: Array<{ item: EmbeddingQueueItem; vector: Float32Array }> = [];
      for (let index = 0; index < live.length; index++) {
        const item = live[index]!;
        const vector = toFloat32Vector(vectors[index]);
        if (!vector || !this.isLive(item)) continue;
        writes.push({ item, vector });
      }
      if (writes.length === 0) continue;

      const updatedAt = this.now().toISOString();
      try {
        const insertEntry = this.sqlite.prepare(
          `INSERT INTO memory_embeddings (entry_id, model, dimensions, vector_blob, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(entry_id, model) DO UPDATE SET
             dimensions = excluded.dimensions,
             vector_blob = excluded.vector_blob,
             updated_at = excluded.updated_at`,
        );
        const insertDerivation = this.sqlite.prepare(
          `INSERT INTO memory_derivation_embeddings (derivation_id, model, dimensions, vector_blob, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(derivation_id, model) DO UPDATE SET
             dimensions = excluded.dimensions,
             vector_blob = excluded.vector_blob,
             updated_at = excluded.updated_at`,
        );
        const save = this.sqlite.transaction(() => {
          for (const { item, vector } of writes) {
            if (!this.isLive(item)) continue;
            const blob = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
            if (item.kind === 'entry') {
              insertEntry.run(item.id, this.config.model, vector.length, blob, updatedAt);
            } else {
              insertDerivation.run(item.id, this.config.model, vector.length, blob, updatedAt);
            }
          }
        });
        save();
        this.indexed += writes.length;
      } catch {
        this.failed += writes.length;
      }
    }
  }

  private isLive(item: EmbeddingQueueItem): boolean {
    try {
      if (item.kind === 'entry') {
        return Boolean(this.sqlite.prepare('SELECT 1 FROM memory_entries WHERE id = ? LIMIT 1').get(item.id));
      }
      const row = this.sqlite
        .prepare('SELECT summary FROM memory_derivations WHERE id = ? LIMIT 1')
        .get(item.id) as { summary: string } | undefined;
      return row?.summary === item.text;
    } catch {
      return false;
    }
  }
}
