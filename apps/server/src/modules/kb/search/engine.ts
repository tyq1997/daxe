import { embedTexts, hashEmbedding, type EmbeddingFn } from '@daex/core';
import { Bm25Index } from './bm25.ts';
import { fuseRrf, rerankScore, toCitation } from './hybrid.ts';
import type { SearchChunk, SearchHit, SearchOptions } from './types.ts';
import { FlatVectorIndex } from './vector.ts';

/**
 * 混合检索（K2）：BM25 + 向量 → RRF 融合 → rerank → top-k → 引用。
 *
 * - `embed` 缺省用确定性 `hashEmbedding`（离线/测试可复现）；线上注入网关 embedding。
 * - 索引一次构建，内存中完成检索；10k chunks 的 P95 在验收脚本里度量。
 */
export class HybridSearchEngine {
  private readonly bm25 = new Bm25Index();
  private readonly vectors = new FlatVectorIndex();
  private readonly chunks = new Map<string, SearchChunk>();

  private readonly embed: EmbeddingFn | null;

  constructor(chunks: SearchChunk[], embed: EmbeddingFn | null = null) {
    this.embed = embed;
    for (const chunk of chunks) {
      this.chunks.set(chunk.id, chunk);
      this.bm25.add({ id: chunk.id, text: `${chunk.title}\n${chunk.text}` });
      const vector = chunk.embedding;
      if (vector) this.vectors.add(chunk.id, vector);
    }
  }

  get size(): number {
    return this.chunks.size;
  }

  /** 为缺失向量的分块补 embedding（批次可注入，默认 hash）。 */
  async indexEmbeddings(embed: EmbeddingFn = this.embed ?? defaultEmbed): Promise<number> {
    const missing = [...this.chunks.values()].filter((chunk) => !chunk.embedding);
    if (missing.length === 0) return 0;
    const vectors = await embedTexts(
      missing.map((chunk) => `${chunk.title}\n${chunk.text}`),
      embed,
    );
    missing.forEach((chunk, index) => {
      const vector = vectors[index] as number[];
      chunk.embedding = Float32Array.from(vector);
      this.vectors.add(chunk.id, vector);
    });
    return missing.length;
  }

  async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    const topK = Math.max(1, options.topK ?? 10);
    const candidates = Math.max(topK, options.candidates ?? 50);
    const weights = options.weights ?? { bm25: 1, vector: 1 };

    const bm25Hits = this.bm25.search(query, candidates);
    const queryVector = await this.embedQuery(query);
    const vectorHits = queryVector ? this.vectors.search(queryVector, candidates) : [];

    const fused = fuseRrf(bm25Hits, vectorHits, weights);
    const bm25Scores = new Map(bm25Hits.map((hit) => [hit.id, hit.score]));
    const vectorScores = new Map(vectorHits.map((hit) => [hit.id, hit.score]));

    const hits: SearchHit[] = [];
    for (const [id, fusedScore] of fused) {
      const chunk = this.chunks.get(id);
      if (!chunk) continue;
      const score = options.rerank === false ? fusedScore : rerankScore(chunk, query, fusedScore);
      hits.push({
        chunk,
        bm25: bm25Scores.get(id) ?? 0,
        vector: vectorScores.get(id) ?? 0,
        fused: fusedScore,
        score,
        citation: toCitation(chunk),
      });
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, topK);
  }

  private async embedQuery(query: string): Promise<number[] | null> {
    if (this.vectors.size === 0) return null;
    if (!this.embed) return hashEmbedding(query);
    const [vector] = await embedTexts([query], this.embed, { batchSize: 1 });
    return vector ?? null;
  }
}

async function defaultEmbed(texts: string[]): Promise<number[][]> {
  return texts.map((text) => hashEmbedding(text));
}

export { tokenize } from './bm25.ts';
export { toCitation, rerankScore, fuseRrf } from './hybrid.ts';
export * from './types.ts';
