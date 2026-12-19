/** 知识库 API 客户端（K3 UI）：集合 / 源文件 / 上传 / 搜索 / 索引状态。 */
import { fetchWithSession } from '../../lib/session-fetch.ts';
import { createApiClient, ApiError, defaultToken, type ApiClient } from '../../lib/api.ts';
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../auth/session.ts';
import { readCurrentTeam } from '../teams/team-context.ts';

export type SourceStatus = 'pending' | 'indexing' | 'indexed' | 'failed' | 'unsupported' | 'deleted';

export interface CollectionStats {
  sources: number;
  indexed: number;
  failed: number;
  unsupported: number;
  documents: number;
  chunks: number;
}

export interface Collection {
  teamId?: string | null;
  id: string;
  name: string;
  description: string | null;
  createdAt: string;
  stats: CollectionStats;
}

export interface KbSource {
  id: string;
  collection_id: string;
  path: string;
  kind: string;
  status: SourceStatus;
  error: string | null;
  indexed_at: string | null;
}

/** TAN-11006：文档深链定位所需的实际文档元数据。 */
export interface KbDocument {
  id: string;
  collectionId: string;
  title: string;
  body: string;
  charCount: number;
  sourcePath: string;
  kind: string;
  mime: string;
}

export interface SearchHit {
  documentId: string;
  chunkId: string;
  title: string;
  body: string;
  rank: number;
  /** 服务端补充的源文件路径（引用定位用）。 */
  sourcePath?: string;
  /** K2 定位/评分字段（可选）。 */
  page?: number;
  charOffset?: number;
  bm25?: number;
  vector?: number;
  score?: number;
}

/** K2 的 POST /api/kb/search 命中（与 server 端 routes.ts 对齐）。 */
export interface K2SearchHit {
  chunkId: string;
  documentId: string;
  text: string;
  bm25?: number;
  vector?: number;
  score?: number;
  citation?: {
    chunkId?: string;
    documentId?: string;
    sourcePath?: string;
    title?: string;
    page?: number;
    charOffset?: number;
    snippet?: string;
  };
}

export interface K2SearchResponse {
  collectionId?: string;
  query?: string;
  mode?: string;
  hits?: K2SearchHit[];
  total?: number;
}

/** K2 → UI SearchHit：text→body、citation 展开 sourcePath/page/charOffset、score→rank。 */
export function adaptK2Hits(hits: K2SearchHit[] | undefined): SearchHit[] {
  return (hits ?? []).map((hit) => {
    const citation = hit.citation ?? {};
    return {
      documentId: hit.documentId,
      chunkId: hit.chunkId,
      title: citation.title ?? citation.sourcePath ?? hit.documentId,
      body: hit.text,
      rank: hit.score ?? hit.bm25 ?? 0,
      ...(citation.sourcePath ? { sourcePath: citation.sourcePath } : {}),
      ...(typeof citation.page === 'number' ? { page: citation.page } : {}),
      ...(typeof citation.charOffset === 'number' ? { charOffset: citation.charOffset } : {}),
      ...(typeof hit.bm25 === 'number' ? { bm25: hit.bm25 } : {}),
      ...(typeof hit.vector === 'number' ? { vector: hit.vector } : {}),
      ...(typeof hit.score === 'number' ? { score: hit.score } : {}),
    };
  });
}

export interface KbApi {
  listCollections(): Promise<Collection[]>;
  createCollection(name: string, description?: string): Promise<Collection>;
  deleteCollection(id: string): Promise<void>;
  listSources(collectionName: string): Promise<KbSource[]>;
  /** 按 ID 读取文档；带团队 ID 时服务端会核对集合 ACL。 */
  getDocument(documentId: string, teamId?: string | null): Promise<KbDocument>;
  upload(collectionName: string, file: File): Promise<{ enqueued: number }>;
  retrySource(sourceId: string): Promise<void>;
  search(collectionName: string, query: string, limit?: number): Promise<SearchHit[]>;
  status(collectionName: string): Promise<{ collectionId: string } & CollectionStats & { queue: unknown }>;
  drain(): Promise<void>;
}

export function createKbApi(client: ApiClient = createApiClient()): KbApi {
  return {
    async listCollections() {
      const data = await client.get<{ items?: Collection[] }>('/api/kb/collections');
      return data.items ?? [];
    },
    createCollection(name, description) {
      return client.post<Collection>('/api/kb/collections', { name, ...(description ? { description } : {}) });
    },
    async deleteCollection(id) {
      await client.delete<void>(`/api/kb/collections/${encodeURIComponent(id)}`);
    },
    async listSources(collectionName) {
      const data = await client.get<{ items?: KbSource[] }>('/api/kb/sources', {
        query: { collection: collectionName },
      });
      return data.items ?? [];
    },
    async upload(collectionName, file) {
      const bearer = createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY);
      const teamId = bearer && readCurrentTeam(localStorage);
      const res = await fetchWithSession(`/api/kb/upload?collection=${encodeURIComponent(collectionName)}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-file-name': file.name,
          'x-daex-token': defaultToken() ?? '',
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          ...(teamId ? { 'x-daex-team': teamId } : {}),
        },
        body: file,
      });
      const text = await res.text();
      const payload = text ? (JSON.parse(text) as { enqueued?: number; error?: { message?: string } }) : {};
      if (!res.ok) throw new Error(payload.error?.message ?? `上传失败（HTTP ${res.status}）`);
      return { enqueued: payload.enqueued ?? 0 };
    },
    async retrySource(sourceId) {
      await client.post<void>(`/api/kb/sources/${encodeURIComponent(sourceId)}/retry`);
    },
    getDocument(documentId, teamId) {
      return client.get<KbDocument>(`/api/kb/documents/${encodeURIComponent(documentId)}`, {
        headers: teamId ? { 'x-daex-team-id': teamId } : {},
      });
    },
    async search(collectionName, query, limit = 10) {
      // 优先 K2 的 POST /api/kb/search：入参 { collection, query, topK }，
      // 返回 { chunkId, documentId, text, bm25/vector/score, citation }；
      // 只有 404（旧服务端没有该路由）才回退 K1 的 GET 关键字检索。
      try {
        const data = await client.post<K2SearchResponse>('/api/kb/search', {
          collection: collectionName,
          query,
          topK: limit,
        });
        return adaptK2Hits(data.hits);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
      }

      const data = await client.get<{ hits?: SearchHit[] }>('/api/kb/search', {
        query: { collection: collectionName, q: query, limit },
      });
      return data.hits ?? [];
    },
    status(collectionName) {
      return client.get(`/api/kb/status`, { query: { collection: collectionName } }) as Promise<
        { collectionId: string } & CollectionStats & { queue: unknown }
      >;
    },
    async drain() {
      await client.post<void>('/api/kb/drain');
    },
  };
}

export { ApiError };
