import type { Bm25Hit } from './bm25.ts';
import type { VectorHit } from './vector.ts';
import type { Citation, SearchChunk, SearchWeights } from './types.ts';
import { DEFAULT_WEIGHTS } from './types.ts';

const RRF_K = 60;

/**
 * Reciprocal Rank Fusion：按名次而不是原始分融合，避免 BM25 与余弦分数量纲不同。
 * 同一条 chunk 在两边都出现时分数相加。
 */
export function fuseRrf(
  bm25: Bm25Hit[],
  vector: VectorHit[],
  weights: SearchWeights = DEFAULT_WEIGHTS,
): Map<string, number> {
  const fused = new Map<string, number>();
  bm25.forEach((hit, index) => {
    fused.set(hit.id, (fused.get(hit.id) ?? 0) + weights.bm25 / (RRF_K + index + 1));
  });
  vector.forEach((hit, index) => {
    fused.set(hit.id, (fused.get(hit.id) ?? 0) + weights.vector / (RRF_K + index + 1));
  });
  return fused;
}

/**
 * 轻量 rerank：查询词覆盖率 + 连续短语命中 + 标题命中。
 * 不依赖外部 rerank 模型，保证离线可跑；接口保留，后续可替换为 cross-encoder。
 */
export function rerankScore(chunk: SearchChunk, query: string, fused: number): number {
  const q = query.trim().toLowerCase();
  if (!q) return fused;
  const text = chunk.text.toLowerCase();
  const title = chunk.title.toLowerCase();
  const terms = [...new Set(q.split(/\s+/).filter(Boolean))];
  const covered = terms.filter((term) => text.includes(term)).length;
  const coverage = terms.length === 0 ? 0 : covered / terms.length;
  const phrase = text.includes(q) ? 1 : 0;
  const titleHit = title.includes(q) ? 1 : 0;
  return fused * (1 + 0.6 * coverage + 0.8 * phrase + 0.4 * titleHit);
}

/** 引用：文件/页/偏移 + 片段（默认截 200 字符）。 */
export function toCitation(chunk: SearchChunk, snippetLength = 200): Citation {
  return {
    chunkId: chunk.id,
    documentId: chunk.documentId,
    sourcePath: chunk.sourcePath,
    title: chunk.title,
    ...(chunk.page === undefined ? {} : { page: chunk.page }),
    charOffset: chunk.charOffset,
    snippet: chunk.text.slice(0, snippetLength),
  };
}