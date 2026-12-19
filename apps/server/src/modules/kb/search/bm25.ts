/**
 * 轻量 BM25（无外部依赖）。
 *
 * 中文按「单字 + 相邻二字」切，英文/数字按词切；与 K1 的 FTS 切分口径一致，
 * 便于把 FTS 结果与本实现对照。10k chunks 内存索引在毫秒级。
 */

export interface Bm25Doc {
  id: string;
  text: string;
}

export interface Bm25Hit {
  id: string;
  score: number;
}

const K1 = 1.2;
const B = 0.75;

/** 中文单字 + 二字组合；英文/数字整词小写。 */
export function tokenize(text: string): string[] {
  const normalized = text.toLowerCase();
  const tokens: string[] = [];
  const latin = normalized.match(/[a-z0-9_]+/g) ?? [];
  tokens.push(...latin);
  const cjkRuns = normalized.match(/[\u3400-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length; i += 1) {
      tokens.push(run[i] as string);
      if (i + 1 < run.length) tokens.push(run.slice(i, i + 2));
    }
  }
  return tokens;
}

export class Bm25Index {
  private readonly docs: Bm25Doc[] = [];
  private readonly termFreq = new Map<string, Map<string, number>>();
  private readonly docLength = new Map<string, number>();
  private readonly postings = new Map<string, Set<string>>();
  private totalLength = 0;

  add(doc: Bm25Doc): void {
    const tokens = tokenize(doc.text);
    const tf = new Map<string, number>();
    for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    this.docs.push(doc);
    this.termFreq.set(doc.id, tf);
    this.docLength.set(doc.id, tokens.length);
    this.totalLength += tokens.length;
    for (const token of tf.keys()) {
      let set = this.postings.get(token);
      if (!set) {
        set = new Set();
        this.postings.set(token, set);
      }
      set.add(doc.id);
    }
  }

  get size(): number {
    return this.docs.length;
  }

  private idf(term: string): number {
    const df = this.postings.get(term)?.size ?? 0;
    if (df === 0) return 0;
    return Math.log(1 + (this.docs.length - df + 0.5) / (df + 0.5));
  }

  /** 返回 topK 命中；空查询返回空数组。 */
  search(query: string, topK = 50): Bm25Hit[] {
    const terms = tokenize(query);
    if (terms.length === 0) return [];
    const avgLength = this.docs.length === 0 ? 1 : this.totalLength / this.docs.length;
    const scores = new Map<string, number>();

    for (const term of terms) {
      const ids = this.postings.get(term);
      if (!ids) continue;
      const idf = this.idf(term);
      for (const id of ids) {
        const tf = this.termFreq.get(id)?.get(term) ?? 0;
        const length = this.docLength.get(id) ?? 1;
        const denom = tf + K1 * (1 - B + (B * length) / avgLength);
        const score = idf * ((tf * (K1 + 1)) / (denom || 1));
        scores.set(id, (scores.get(id) ?? 0) + score);
      }
    }

    return [...scores.entries()]
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}