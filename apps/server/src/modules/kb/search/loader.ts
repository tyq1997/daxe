import type { DbHandle } from '../../../db/client.ts';
import type { SearchChunk } from './types.ts';

/**
 * 从 K1 的 `kb_chunks / kb_documents / kb_sources` 读分块，并计算：
 * - `sourcePath`：引用定位到源文件；
 * - `charOffset`：在文档正文中的起始偏移（按分块顺序在 body 中向后查找）；
 * - `page`：若正文含分页符（PDF 抽取常见 `\f`），按分页符估算页码。
 *
 * K1 目前没有单独的 page 字段，因此页码是「能算则算」；偏移始终可得。
 */
export function loadSearchChunks(handle: DbHandle, collectionId: string, limit = 100_000): SearchChunk[] {
  const rows = handle.sqlite
    .prepare(
      `SELECT c.id            AS id,
              c.document_id   AS documentId,
              c.ordinal       AS ordinal,
              c.text          AS text,
              d.title         AS title,
              d.body          AS body,
              s.path          AS sourcePath
         FROM kb_chunks c
         JOIN kb_documents d ON d.id = c.document_id
         JOIN kb_sources   s ON s.id = d.source_id
        WHERE d.collection_id = ?
        ORDER BY c.document_id, c.ordinal
        LIMIT ?`,
    )
    .all(collectionId, limit) as Array<{
    id: string;
    documentId: string;
    ordinal: number;
    text: string;
    title: string;
    body: string;
    sourcePath: string;
  }>;

  const cursorByDoc = new Map<string, number>();
  const pageBreaksByDoc = new Map<string, number[]>();
  const chunks: SearchChunk[] = [];

  for (const row of rows) {
    const cursor = cursorByDoc.get(row.documentId) ?? 0;
    let found = row.body.indexOf(row.text, cursor);
    if (found < 0) found = row.body.indexOf(row.text);
    const charOffset = found >= 0 ? found : cursor;
    cursorByDoc.set(row.documentId, found >= 0 ? charOffset + row.text.length : cursor);

    let page: number | undefined;
    if (row.body.includes('\f')) {
      let breaks = pageBreaksByDoc.get(row.documentId);
      if (!breaks) {
        breaks = [];
        for (let i = 0; i < row.body.length; i += 1) {
          if (row.body.charCodeAt(i) === 12) breaks.push(i);
        }
        pageBreaksByDoc.set(row.documentId, breaks);
      }
      page = breaks.filter((index) => index < charOffset).length + 1;
    }

    chunks.push({
      id: row.id,
      documentId: row.documentId,
      sourcePath: row.sourcePath,
      title: row.title,
      ordinal: row.ordinal,
      text: row.text,
      charOffset,
      ...(page === undefined ? {} : { page }),
    });
  }
  return chunks;
}
