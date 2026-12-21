/** TAN-11006：知识库文档深链 `#/kb?doc=<documentId>` 的生成与解析。 */
export const KB_DOC_QUERY = 'doc';
export function kbDocumentHref(documentId) {
    return `#/kb?${KB_DOC_QUERY}=${encodeURIComponent(documentId)}`;
}
/** 从 hash 中取文档 ID；没有 doc 参数或为空时返回 null。 */
export function documentIdFromHash(hash) {
    const [rawPath, query] = hash.replace(/^#/, '').split('?');
    const path = rawPath?.replace(/^\//, '') ?? '';
    if (path !== 'kb' || !query)
        return null;
    const value = new URLSearchParams(query).get(KB_DOC_QUERY)?.trim();
    return value || null;
}
//# sourceMappingURL=document-link.js.map