/** 知识库 API 客户端（K3 UI）：集合 / 源文件 / 上传 / 搜索 / 索引状态。 */
import { ApiError, type ApiClient } from '../../lib/api.ts';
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
export declare function adaptK2Hits(hits: K2SearchHit[] | undefined): SearchHit[];
export interface KbApi {
    listCollections(): Promise<Collection[]>;
    createCollection(name: string, description?: string): Promise<Collection>;
    deleteCollection(id: string): Promise<void>;
    listSources(collectionName: string): Promise<KbSource[]>;
    /** 按 ID 读取文档；带团队 ID 时服务端会核对集合 ACL。 */
    getDocument(documentId: string, teamId?: string | null): Promise<KbDocument>;
    upload(collectionName: string, file: File): Promise<{
        enqueued: number;
    }>;
    retrySource(sourceId: string): Promise<void>;
    search(collectionName: string, query: string, limit?: number): Promise<SearchHit[]>;
    status(collectionName: string): Promise<{
        collectionId: string;
    } & CollectionStats & {
        queue: unknown;
    }>;
    drain(): Promise<void>;
}
export declare function createKbApi(client?: ApiClient): KbApi;
export { ApiError };
