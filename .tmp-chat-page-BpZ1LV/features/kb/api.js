/** 知识库 API 客户端（K3 UI）：集合 / 源文件 / 上传 / 搜索 / 索引状态。 */
import { createApiClient, ApiError } from "../../lib/api.js";
/** K2 → UI SearchHit：text→body、citation 展开 sourcePath/page/charOffset、score→rank。 */
export function adaptK2Hits(hits) {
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
export function createKbApi(client = createApiClient()) {
    return {
        async listCollections() {
            const data = await client.get('/api/kb/collections');
            return data.items ?? [];
        },
        createCollection(name, description) {
            return client.post('/api/kb/collections', { name, ...(description ? { description } : {}) });
        },
        async deleteCollection(id) {
            await client.delete(`/api/kb/collections/${encodeURIComponent(id)}`);
        },
        async listSources(collectionName) {
            const data = await client.get('/api/kb/sources', {
                query: { collection: collectionName },
            });
            return data.items ?? [];
        },
        async upload(collectionName, file) {
            const res = await fetch(`/api/kb/upload?collection=${encodeURIComponent(collectionName)}`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/octet-stream',
                    'x-file-name': file.name,
                    'x-daex-token': localStorage.getItem('daex.token') ?? '',
                },
                body: file,
            });
            const text = await res.text();
            const payload = text ? JSON.parse(text) : {};
            if (!res.ok)
                throw new Error(payload.error?.message ?? `上传失败（HTTP ${res.status}）`);
            return { enqueued: payload.enqueued ?? 0 };
        },
        async retrySource(sourceId) {
            await client.post(`/api/kb/sources/${encodeURIComponent(sourceId)}/retry`);
        },
        getDocument(documentId, teamId) {
            return client.get(`/api/kb/documents/${encodeURIComponent(documentId)}`, {
                headers: teamId ? { 'x-daex-team-id': teamId } : {},
            });
        },
        async search(collectionName, query, limit = 10) {
            // 优先 K2 的 POST /api/kb/search：入参 { collection, query, topK }，
            // 返回 { chunkId, documentId, text, bm25/vector/score, citation }；
            // 只有 404（旧服务端没有该路由）才回退 K1 的 GET 关键字检索。
            try {
                const data = await client.post('/api/kb/search', {
                    collection: collectionName,
                    query,
                    topK: limit,
                });
                return adaptK2Hits(data.hits);
            }
            catch (error) {
                if (!(error instanceof ApiError) || error.status !== 404)
                    throw error;
            }
            const data = await client.get('/api/kb/search', {
                query: { collection: collectionName, q: query, limit },
            });
            return data.hits ?? [];
        },
        status(collectionName) {
            return client.get(`/api/kb/status`, { query: { collection: collectionName } });
        },
        async drain() {
            await client.post('/api/kb/drain');
        },
    };
}
export { ApiError };
//# sourceMappingURL=api.js.map