import { randomUUID } from 'node:crypto';
import type { KbSearchHit, KbSourceStatus } from '@daex/core';
import type { DbHandle } from '../../db/client.ts';
import { segmentForFts, toMatchQuery } from './segment.ts';
import { hashText, type Chunk } from './chunk.ts';

export interface SourceRow {
  id: string;
  collection_id: string;
  path: string;
  kind: string;
  size_bytes: number;
  content_hash: string;
  mtime_ms: number;
  status: KbSourceStatus;
  error: string | null;
  indexed_at: string | null;
}

export interface UpsertSourceResult {
  id: string;
  /** false 表示内容 hash 未变，可跳过重索引（增量重建的关键）。 */
  changed: boolean;
}

function nowIso(): string {
  return new Date().toISOString();
}

export class KbStore {
  private readonly handle: DbHandle;

  constructor(handle: DbHandle) {
    this.handle = handle;
  }

  private get sqlite() {
    return this.handle.sqlite;
  }

  ensureCollection(name: string, description?: string): string {
    const existing = this.sqlite
      .prepare('SELECT id FROM kb_collections WHERE name = ?')
      .get(name) as { id: string } | undefined;
    if (existing) return existing.id;
    const id = randomUUID();
    this.sqlite
      .prepare('INSERT INTO kb_collections (id, name, description) VALUES (?, ?, ?)')
      .run(id, name, description ?? null);
    return id;
  }

  /** 登记源文件；内容 hash 未变返回 changed=false，调用方据此跳过解析与切块。 */
  upsertSource(input: {
    collectionId: string;
    path: string;
    kind: string;
    sizeBytes: number;
    contentHash: string;
    mtimeMs: number;
  }): UpsertSourceResult {
    const existing = this.sqlite
      .prepare('SELECT id, content_hash FROM kb_sources WHERE collection_id = ? AND path = ?')
      .get(input.collectionId, input.path) as { id: string; content_hash: string } | undefined;

    if (existing) {
      const changed = existing.content_hash !== input.contentHash;
      this.sqlite
        .prepare(
          `UPDATE kb_sources
             SET kind = ?, size_bytes = ?, content_hash = ?, mtime_ms = ?,
                 status = ?, error = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.kind,
          input.sizeBytes,
          input.contentHash,
          input.mtimeMs,
          changed ? 'pending' : 'indexed',
          nowIso(),
          existing.id,
        );
      return { id: existing.id, changed };
    }

    const id = randomUUID();
    this.sqlite
      .prepare(
        `INSERT INTO kb_sources
           (id, collection_id, path, kind, size_bytes, content_hash, mtime_ms, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      )
      .run(
        id,
        input.collectionId,
        input.path,
        input.kind,
        input.sizeBytes,
        input.contentHash,
        input.mtimeMs,
      );
    return { id, changed: true };
  }

  markSource(id: string, status: KbSourceStatus, error: string | null = null): void {
    this.sqlite
      .prepare(
        `UPDATE kb_sources
            SET status = ?, error = ?, indexed_at = CASE WHEN ? = 'indexed' THEN ? ELSE indexed_at END,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(status, error, status, nowIso(), nowIso(), id);
  }

  /**
   * 写入文档与分块：同一事务内先清旧数据（含 FTS 行）再写新数据，
   * 保证「重建索引」不会留下幽灵命中。
   */
  indexDocument(input: {
    collectionId: string;
    sourceId: string;
    title: string;
    body: string;
    chunks: Chunk[];
  }): string {
    const { collectionId, sourceId, title, body, chunks } = input;
    const existing = this.sqlite
      .prepare('SELECT id FROM kb_documents WHERE source_id = ?')
      .get(sourceId) as { id: string } | undefined;
    const documentId = existing?.id ?? randomUUID();

    const apply = this.sqlite.transaction(() => {
      if (existing) {
        this.sqlite.prepare('DELETE FROM kb_fts WHERE document_id = ?').run(documentId);
        this.sqlite.prepare('DELETE FROM kb_chunks WHERE document_id = ?').run(documentId);
        this.sqlite
          .prepare(
            `UPDATE kb_documents
                SET title = ?, body = ?, chunk_count = ?, char_count = ?, updated_at = ?
              WHERE id = ?`,
          )
          .run(title, body, chunks.length, body.length, nowIso(), documentId);
      } else {
        this.sqlite
          .prepare(
            `INSERT INTO kb_documents (id, collection_id, source_id, title, body, chunk_count, char_count)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(documentId, collectionId, sourceId, title, body, chunks.length, body.length);
      }

      const insertChunk = this.sqlite.prepare(
        `INSERT INTO kb_chunks (id, document_id, ordinal, text, char_count, content_hash)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = this.sqlite.prepare(
        'INSERT INTO kb_fts (document_id, chunk_id, collection_id, title, body) VALUES (?, ?, ?, ?, ?)',
      );
      const segTitle = segmentForFts(title);
      for (const chunk of chunks) {
        const chunkId = randomUUID();
        insertChunk.run(chunkId, documentId, chunk.ordinal, chunk.text, chunk.charCount, chunk.contentHash);
        // 每个分块一行 FTS：搜索命中到块而不是整篇文档，召回更精确。
        insertFts.run(documentId, chunkId, collectionId, segTitle, segmentForFts(chunk.text));
      }
    });

    apply();
    return documentId;
  }

  search(collectionId: string, query: string, limit = 10): KbSearchHit[] {
    const match = toMatchQuery(query);
    if (!match) return [];
    const rows = this.sqlite
      .prepare(
        `SELECT f.document_id AS documentId,
                f.chunk_id    AS chunkId,
                d.title       AS title,
                c.text        AS body,
                bm25(kb_fts)  AS rank
           FROM kb_fts f
           JOIN kb_documents d ON d.id = f.document_id
           JOIN kb_chunks    c ON c.id = f.chunk_id
          WHERE kb_fts MATCH ?
            AND f.collection_id = ?
          ORDER BY rank
          LIMIT ?`,
      )
      .all(match, collectionId, limit) as KbSearchHit[];
    return rows;
  }

  /** 删除源文件：级联清掉 document/chunks，并显式清 FTS（FTS 表没有外键）。 */
  deleteSource(sourceId: string): { deletedDocuments: number } {
    const docs = this.sqlite
      .prepare('SELECT id FROM kb_documents WHERE source_id = ?')
      .all(sourceId) as { id: string }[];
    const apply = this.sqlite.transaction(() => {
      for (const doc of docs) {
        this.sqlite.prepare('DELETE FROM kb_fts WHERE document_id = ?').run(doc.id);
        this.sqlite.prepare('DELETE FROM kb_chunks WHERE document_id = ?').run(doc.id);
        this.sqlite.prepare('DELETE FROM kb_documents WHERE id = ?').run(doc.id);
      }
      this.sqlite.prepare('DELETE FROM kb_index_jobs WHERE source_id = ?').run(sourceId);
      this.sqlite.prepare('DELETE FROM kb_sources WHERE id = ?').run(sourceId);
    });
    apply();
    return { deletedDocuments: docs.length };
  }

  stats(collectionId: string): {
    sources: number;
    indexed: number;
    failed: number;
    unsupported: number;
    documents: number;
    chunks: number;
  } {
    const one = (sql: string) => (this.sqlite.prepare(sql).get(collectionId) as { n: number }).n;
    return {
      sources: one("SELECT COUNT(*) AS n FROM kb_sources WHERE collection_id = ? AND status != 'deleted'"),
      indexed: one("SELECT COUNT(*) AS n FROM kb_sources WHERE collection_id = ? AND status = 'indexed'"),
      failed: one("SELECT COUNT(*) AS n FROM kb_sources WHERE collection_id = ? AND status = 'failed'"),
      unsupported: one(
        "SELECT COUNT(*) AS n FROM kb_sources WHERE collection_id = ? AND status = 'unsupported'",
      ),
      documents: one('SELECT COUNT(*) AS n FROM kb_documents WHERE collection_id = ?'),
      chunks: one(
        'SELECT COUNT(*) AS n FROM kb_chunks c JOIN kb_documents d ON d.id = c.document_id WHERE d.collection_id = ?',
      ),
    };
  }

  findByPath(collectionId: string, path: string): SourceRow | undefined {
    return this.sqlite
      .prepare('SELECT * FROM kb_sources WHERE collection_id = ? AND path = ?')
      .get(collectionId, path) as SourceRow | undefined;
  }

  listSources(collectionId: string): SourceRow[] {
    return this.sqlite
      .prepare('SELECT * FROM kb_sources WHERE collection_id = ? ORDER BY path')
      .all(collectionId) as SourceRow[];
  }

  fileHash(text: string): string {
    return hashText(text);
  }
}