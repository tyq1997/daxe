/** TAN-11006：知识库文档深链 `#/kb?doc=<documentId>` 的生成与解析。 */
export declare const KB_DOC_QUERY = "doc";
export declare function kbDocumentHref(documentId: string): string;
/** 从 hash 中取文档 ID；没有 doc 参数或为空时返回 null。 */
export declare function documentIdFromHash(hash: string): string | null;
