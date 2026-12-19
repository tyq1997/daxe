/** K2 检索类型：分块、命中与引用。 */

export interface SearchChunk {
  id: string;
  documentId: string;
  /** 源文件路径（引用用，直接来自 kb_sources.path）。 */
  sourcePath: string;
  title: string;
  ordinal: number;
  text: string;
  /** PDF 等分页文档的页码（K1 未保留时为空）。 */
  page?: number;
  /** 该分块在文档正文中的起始字符偏移（引用可定位）。 */
  charOffset: number;
  /** 预计算的归一化向量；为空时该分块只参与 BM25。 */
  embedding?: Float32Array;
}

/** 引用：文件 + 页 + 偏移 + 片段，回答可追溯到原文。 */
export interface Citation {
  chunkId: string;
  documentId: string;
  sourcePath: string;
  title: string;
  page?: number;
  charOffset: number;
  snippet: string;
}

export interface SearchHit {
  chunk: SearchChunk;
  /** 原始 BM25 分（未命中为 0）。 */
  bm25: number;
  /** 向量余弦相似度（未命中为 0）。 */
  vector: number;
  /** 融合分（RRF）。 */
  fused: number;
  /** rerank 后的最终分。 */
  score: number;
  citation: Citation;
}

export interface SearchWeights {
  bm25: number;
  vector: number;
}

export interface SearchOptions {
  topK?: number;
  weights?: SearchWeights;
  /** 候选池大小（BM25/向量各取多少条进入融合）。 */
  candidates?: number;
  /** 是否启用 rerank（默认 true）。 */
  rerank?: boolean;
}

export const DEFAULT_WEIGHTS: SearchWeights = { bm25: 1, vector: 1 };