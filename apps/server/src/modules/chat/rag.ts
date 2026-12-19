import type { DbHandle } from '../../db/client.ts';
import { HybridSearchEngine, loadSearchChunks } from '../kb/search/index.ts';
import { toCitation } from '../kb/search/hybrid.ts';
import type { Citation, SearchHit } from '../kb/search/types.ts';
import { estimateTokens } from './prompt.ts';

/** 知识库集合 ACL：调用方按团队/成员实现；RAG 层不猜权限。 */
export interface RagAcl {
  canRead(collectionId: string): boolean;
}

export interface RagOptions {
  teamId: string;
  query: string;
  /** 指定集合；缺省扫描该团队可读的全部集合。 */
  collectionId?: string;
  topK?: number;
  /** 注入 RAG 的 token 预算，默认 800。 */
  maxTokens?: number;
  acl: RagAcl;
}

export interface RagReference {
  index: number;
  citation: Citation;
  score: number;
}

export interface RagResult {
  /** 可直接追加到 system prompt 的参考资料块。 */
  context: string;
  references: RagReference[];
  estimatedTokens: number;
  truncated: boolean;
  /** 被 ACL 或空集合过滤掉的集合 id。 */
  deniedCollectionIds: string[];
}

/** 默认 SQL ACL：kb_collection_acl 中必须显式授权；没有记录即拒绝（最小权限）。 */
export function createSqlRagAcl(handle: DbHandle, teamId: string): RagAcl {
  return {
    canRead(collectionId: string): boolean {
      if (!teamId) return false;
      try {
        return Boolean(
          handle.sqlite
            .prepare('SELECT 1 FROM kb_collection_acl WHERE collection_id = ? AND team_id = ?')
            .get(collectionId, teamId),
        );
      } catch {
        return false;
      }
    },
  };
}

/** 列出集合；指定 collectionId 时只返回该集合。 */
export function listCollections(handle: DbHandle, collectionId?: string): Array<{ id: string; name: string }> {
  const rows = collectionId
    ? handle.sqlite.prepare('SELECT id, name FROM kb_collections WHERE id = ?').all(collectionId)
    : handle.sqlite.prepare('SELECT id, name FROM kb_collections ORDER BY name').all();
  return rows as Array<{ id: string; name: string }>;
}

function renderContext(references: RagReference[]): string {
  if (references.length === 0) return '';
  return [
    '参考资料（回答必须带 [n] 引用，引用来源如下）：',
    ...references.map(({ index, citation }) =>
      `[${index}] ${citation.title} — ${citation.sourcePath}${citation.page ? ` p.${citation.page}` : ''}#${citation.charOffset}\n${citation.snippet}`,
    ),
  ].join('\n\n');
}

/**
 * 检索 → 混合排序 → 引用 → token 预算裁剪。
 *
 * 每个集合独立建引擎，避免不同集合的 chunk id/权限混在一起；按 score 合并后再裁剪。
 */
export async function buildRagContext(handle: DbHandle, options: RagOptions): Promise<RagResult> {
  const query = options.query.trim();
  if (!query) return { context: '', references: [], estimatedTokens: 0, truncated: false, deniedCollectionIds: [] };

  const collections = listCollections(handle, options.collectionId);
  const allowed: Array<{ id: string; name: string }> = [];
  const deniedCollectionIds: string[] = [];
  for (const collection of collections) {
    if (options.acl.canRead(collection.id)) allowed.push(collection);
    else deniedCollectionIds.push(collection.id);
  }

  const allHits: Array<{ hit: SearchHit; collectionId: string }> = [];
  const topK = Math.max(1, Math.min(options.topK ?? 6, 20));
  for (const collection of allowed) {
    const chunks = loadSearchChunks(handle, collection.id);
    if (chunks.length === 0) continue;
    const engine = new HybridSearchEngine(chunks);
    const hits = await engine.search(query, { topK });
    for (const hit of hits) allHits.push({ hit, collectionId: collection.id });
  }
  allHits.sort((a, b) => b.hit.score - a.hit.score);

  const maxTokens = Math.max(100, options.maxTokens ?? 800);
  const references: RagReference[] = [];
  let context = '';
  let truncated = false;
  for (const { hit } of allHits) {
    const citation = hit.citation ?? toCitation(hit.chunk);
    const candidate = { index: references.length + 1, citation, score: hit.score };
    const next = [...references, candidate];
    const nextContext = renderContext(next);
    if (estimateTokens(nextContext) > maxTokens) {
      truncated = true;
      break;
    }
    references.push(candidate);
    context = nextContext;
  }

  return {
    context,
    references,
    estimatedTokens: estimateTokens(context),
    truncated: truncated || deniedCollectionIds.length > 0,
    deniedCollectionIds,
  };
}

/** 把 RAG 参考资料追加到系统提示；空结果保持原样，便于无知识库场景降级。 */
export function injectRagPrompt(system: string, rag: RagResult): string {
  return rag.context ? `${system}\n\n${rag.context}` : system;
}
