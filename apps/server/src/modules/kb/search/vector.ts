import { cosineSimilarity, normalizeVector } from '@daex/core';

/**
 * 向量索引。
 *
 * K2 交付允许 sqlite-vec 或 LanceDB；本项目当前未内置这两个原生依赖，
 * 因此默认用「归一化 Float32 扁平索引 + 点积」：10k×256 维在毫秒级，
 * 且无原生扩展/部署成本。`tryLoadSqliteVec()` 预留了 sqlite-vec 能力探测，
 * 装了扩展的机器可切换（见 README/spike 说明）。
 */

export interface VectorHit {
  id: string;
  score: number;
}

export class FlatVectorIndex {
  private readonly ids: string[] = [];
  private readonly vectors: Float32Array[] = [];

  add(id: string, vector: ArrayLike<number>): void {
    this.ids.push(id);
    this.vectors.push(normalizeVector(Array.from(vector)));
  }

  get size(): number {
    return this.ids.length;
  }

  /** 余弦 topK；向量维度不一致时按较短维度计算（容错，不抛错）。 */
  search(query: ArrayLike<number>, topK = 50): VectorHit[] {
    if (this.ids.length === 0) return [];
    const normalized = normalizeVector(Array.from(query));
    const scored: VectorHit[] = [];
    for (let i = 0; i < this.vectors.length; i += 1) {
      scored.push({ id: this.ids[i] as string, score: cosineSimilarity(normalized, this.vectors[i] as Float32Array) });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }
}

/** 探测 sqlite-vec：当前构建未带扩展，返回 false（保留切换点）。 */
export function tryLoadSqliteVec(handle: { sqlite: { loadExtension?: (path: string) => void } }): boolean {
  if (typeof handle.sqlite.loadExtension !== 'function') return false;
  try {
    handle.sqlite.loadExtension('vec0');
    return true;
  } catch {
    return false;
  }
}