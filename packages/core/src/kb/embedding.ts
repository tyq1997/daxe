/**
 * Embedding 抽象（K2）。
 *
 * - 线上：走统一模型网关的 OpenAI 兼容 `/embeddings`（`EmbeddingFn` 由服务端注入）；
 * - 离线/测试：`hashEmbedding()` 生成确定性向量，保证召回测试可复现；
 * - 通用工具：批量 embed、L2 归一化、余弦相似度。
 *
 * 这里只做纯函数与协议，不读密钥、不发请求，便于 core 包被前后端共用。
 */

export const EMBEDDING_DIM = 256;

/** 一次 embedding 调用：输入文本数组，返回等长向量数组。 */
export type EmbeddingFn = (texts: string[]) => Promise<number[][]>;

export interface EmbedBatchOptions {
  batchSize?: number;
  /** 单批超时（毫秒）。 */
  timeoutMs?: number;
  /** 失败重试次数（指数退避）。 */
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** 分批调用 embedding，保持顺序；单批超时会中止该批并抛出可读错误。 */
export async function embedTexts(
  texts: string[],
  fn: EmbeddingFn,
  options: EmbedBatchOptions = {},
): Promise<number[][]> {
  const batchSize = Math.max(1, options.batchSize ?? 64);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const retries = Math.max(0, options.retries ?? 2);
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  const out: number[][] = [];
  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const vectors = await withTimeout(fn(batch), timeoutMs, `embedding 批次超时（${timeoutMs}ms）`);
        if (vectors.length !== batch.length) {
          throw new Error(`embedding 返回数量不符：期望 ${batch.length}，实际 ${vectors.length}`);
        }
        out.push(...vectors);
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < retries) await sleep(2 ** attempt * 100);
      }
    }
    if (lastError) throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
  return out;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** L2 归一化（零向量原样返回）。 */
export function normalizeVector(vector: number[]): Float32Array {
  const out = new Float32Array(vector.length);
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm === 0) return out;
  for (let i = 0; i < vector.length; i += 1) out[i] = (vector[i] as number) / norm;
  return out;
}

/** 余弦相似度；入参需已归一化时结果即点积。 */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < length; i += 1) {
    const va = a[i] as number;
    const vb = b[i] as number;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/**
 * 确定性哈希 embedding：把文本切成 n-gram 后哈希到固定维度。
 * 仅用于离线测试/无 Key 时的降级；语义质量不如真实模型，但可复现。
 */
export function hashEmbedding(text: string, dim = EMBEDDING_DIM): number[] {
  const vector = new Array<number>(dim).fill(0);
  const tokens = tokenizeForEmbedding(text);
  for (const token of tokens) {
    const hash = fnv1a(token);
    const index = hash % dim;
    const sign = ((hash >>> 16) & 1) === 1 ? 1 : -1;
    vector[index] = (vector[index] as number) + sign;
  }
  return vector;
}

function tokenizeForEmbedding(text: string): string[] {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const tokens: string[] = [];
  const latin = normalized.match(/[a-z0-9_]+/g) ?? [];
  tokens.push(...latin);
  const cjk = normalized.match(/[\u3400-\u9fff]+/g) ?? [];
  for (const run of cjk) {
    for (let i = 0; i < run.length; i += 1) {
      tokens.push(run[i] as string);
      if (i + 1 < run.length) tokens.push(run.slice(i, i + 2));
    }
  }
  return tokens;
}

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export interface HttpEmbeddingOptions {
  /** 网关的 OpenAI 兼容 baseUrl，如 `http://127.0.0.1:5181/v1`。 */
  baseUrl: string;
  apiKey?: string;
  model?: string;
  /** 注入 fetch 便于测试。 */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * 走统一网关的 OpenAI 兼容 `/embeddings`。
 *
 * 服务端 `/v1/embeddings` 会按 provider 解析密钥并转发；本函数只负责 HTTP 形状，
 * 不直接接触厂商密钥（apiKey 由调用方按网关鉴权注入，可为空）。
 */
export function createHttpEmbeddingFn(options: HttpEmbeddingOptions): EmbeddingFn {
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = `${options.baseUrl.replace(/\/+$/, '')}/embeddings`;
  const model = options.model ?? 'text-embedding-3-small';

  return async (texts: string[]): Promise<number[][]> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
    timer.unref?.();
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
        },
        body: JSON.stringify({ model, input: texts }),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`embedding 网关失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
      }
      const payload = JSON.parse(text) as { data?: Array<{ embedding?: number[] }> };
      const vectors = (payload.data ?? []).map((item) => item.embedding ?? []);
      if (vectors.length !== texts.length) {
        throw new Error(`embedding 网关返回数量不符：期望 ${texts.length}，实际 ${vectors.length}`);
      }
      return vectors;
    } finally {
      clearTimeout(timer);
    }
  };
}
