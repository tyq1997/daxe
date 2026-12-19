import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import {
  DEFAULT_DERIVER_MIN_CONFIDENCE,
  MemoryDeriver,
  readMemoryDeriverOptions,
  type DeriverOptions,
  type DeriverRunResult,
  type DeriverScope,
} from './deriver.ts';
import { buildMemoryFtsQuery, buildMemoryFtsText, memoryFtsTokens } from './memory-text.ts';
import {
  memoryDigest,
  memoryScopeIdentity,
  memorySessionId,
  type MemoryBackend,
  type MemoryBackendCheck,
  type MemoryBackendStatus,
  type MemoryListedMessage,
  type MemoryMessage,
  type MemoryRecord,
  type MemoryScopeKey,
  type MemorySearchHit,
} from './backend.ts';
import {
  cosineSimilarity,
  decodeVector,
  EmbeddingIndexer,
  embedWithTimeout,
  readMemoryEmbeddingConfig,
  recencyWeightedScore,
  rrfFuse,
  toFloat32Vector,
  type EmbeddingConfig,
} from './vector-search.ts';

export { buildMemoryFtsQuery, buildMemoryFtsText, memoryFtsTokens };

const MEMORY_SCHEMA_PATHS = [
  resolve(import.meta.dirname, '../../../drizzle/0098_memory_backend.sql'),
  resolve(import.meta.dirname, '../../../drizzle/0099_memory_vector_deriver.sql'),
];
let schemaSql: string | undefined;

/** 建表 DDL 与正式迁移共用同一份 SQL，所有语句均为 IF NOT EXISTS。 */
function memorySchemaSql(): string {
  return (schemaSql ??= MEMORY_SCHEMA_PATHS.map((path) => readFileSync(path, 'utf8')).join('\n'));
}

/** 幂等安装 memory_entries / memory_fts / memory_embeddings / memory_derivations。 */
export function installMemoryTables(sqlite: Database.Database): void {
  sqlite.exec(memorySchemaSql());
}

interface ListRow {
  id: string;
  content: string;
  author: string;
  metadataJson: string;
  createdAt: string;
}

interface ImportReferenceRow {
  rowid: number;
  id: string;
}

interface ReferenceCandidate {
  id: string;
  content: string;
}

interface FtsEntryRow {
  id: string;
  content: string;
  author: string;
  updatedAt: string;
  rowid: number;
  bm25: number;
}

interface VectorEntryRow {
  id: string;
  content: string;
  author: string;
  updatedAt: string;
  dimensions: number;
  blob: Uint8Array;
}

interface DerivationHitRow {
  id: string;
  summary: string;
  confidence: number;
  updatedAt: string;
}

interface VectorDerivationRow extends DerivationHitRow {
  dimensions: number;
  blob: Uint8Array;
}

export interface SqliteMemoryBackendOptions {
  now?: () => Date;
  /** FTS5 召回结果的时间衰减半衰期，默认 30 天。 */
  recencyHalfLifeMs?: number;
  /** 配置后启用 Float32 向量混合检索；未配置或调用失败时静默保持纯 FTS5。 */
  embedding?: EmbeddingConfig | null;
  /** 配置后启用事件驱动 Deriver（enabled 默认 true，可显式关闭；无 llm 时保持惰性）。 */
  deriver?: DeriverOptions | null;
  /** 参与 search 的推演结论最低置信度，默认 0.6。 */
  minDerivationConfidence?: number;
}

/**
 * 从环境变量构造可选引擎配置（以后台/启动层接线用）：
 * - DAEX_MEMORY_EMBEDDING_{BASE_URL,API_KEY,MODEL}（或 DAEX_EMBEDDING_*）
 * - DAEX_MEMORY_DERIVER_{ENABLED,BASE_URL,API_KEY,MODEL,BATCH_THRESHOLD,COOLDOWN_MS}
 * 任一未配置/不完整即不启用对应能力，保持纯 FTS5 与零外部调用。
 */
export function sqliteMemoryOptionsFromEnv(
  env: NodeJS.ProcessEnv,
  fetchImpl?: typeof fetch,
): SqliteMemoryBackendOptions {
  const embedding = readMemoryEmbeddingConfig(env, fetchImpl);
  const deriver = readMemoryDeriverOptions(env, fetchImpl);
  return {
    ...(embedding ? { embedding } : {}),
    ...(deriver ? { deriver } : {}),
  };
}

function titleOf(content: string, metadataJson: string): string {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (parsed && typeof parsed === 'object') metadata = parsed as Record<string, unknown>;
  } catch {
    // 历史/手工数据里的坏 JSON 不应阻塞列表。
  }
  const fileName = metadata['fileName'];
  if (typeof fileName === 'string') return fileName;
  return Array.from(content.trim().split(/\r?\n/, 1)[0] ?? '').slice(0, 80).join('');
}

function referenceTerms(query: string): string[] {
  const text = redactSecrets(query).replace(/相关实现决策、验收结果与交接$/, '');
  const words = [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(text)]
    .filter((item) => item.isWordLike && item.segment.length >= 2)
    .map((item) => item.segment);
  return [...new Set([...(text.match(/[a-z][a-z0-9_]*-\d+/gi) ?? []), ...words])]
    .filter((term) => !['项目', '帮我', '一下', '继续', '这个', '之前', '现在', '修改'].includes(term))
    .slice(0, 8);
}

/**
 * TAN-11224：内置 SQLite + FTS5 记忆后端。
 * 复用 Daxe 现有 better-sqlite3 连接（WAL），不新增外部服务或 native 依赖。
 */
export class SqliteMemoryBackend implements MemoryBackend {
  readonly injectContext = false;
  private readonly sqlite: Database.Database;
  private readonly clock: () => Date;
  private readonly halfLifeMs: number;
  private readonly minDerivationConfidence: number;
  private readonly embedding?: EmbeddingConfig;
  private readonly embedIndexer?: EmbeddingIndexer;
  readonly deriver?: MemoryDeriver;

  constructor(
    database: Database.Database | Pick<DbHandle, 'sqlite'>,
    options: SqliteMemoryBackendOptions = {},
  ) {
    this.sqlite = 'sqlite' in database ? database.sqlite : database;
    this.clock = options.now ?? (() => new Date());
    this.halfLifeMs = Math.max(1, Math.trunc(options.recencyHalfLifeMs ?? 30 * 24 * 60 * 60 * 1000));
    const confidence =
      options.minDerivationConfidence ??
      options.deriver?.minDerivationConfidence ??
      DEFAULT_DERIVER_MIN_CONFIDENCE;
    this.minDerivationConfidence = Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0.6;
    installMemoryTables(this.sqlite);

    const embedding = options.embedding;
    if (embedding && typeof embedding.embed === 'function' && embedding.model?.trim()) {
      this.embedding = { ...embedding, model: embedding.model.trim() };
      this.embedIndexer = new EmbeddingIndexer(this.sqlite, this.embedding, this.clock);
    }
    if (options.deriver) {
      const indexSummary =
        options.deriver.indexSummary ??
        ((derivationId: string, summary: string) => {
          this.embedIndexer?.enqueue([{ kind: 'derivation', id: derivationId, text: summary }]);
        });
      this.deriver = new MemoryDeriver(this.sqlite, { ...options.deriver, indexSummary }, this.clock);
    }
  }

  status(teamId: string): MemoryBackendStatus {
    return {
      configured: true,
      workspace: this.workspace(teamId),
      injectContext: false,
      engine: 'sqlite-fts5',
      message: '内置轻量记忆引擎 · 在线',
    };
  }

  async search(
    teamId: string,
    query: string,
    limit = 5,
    scope?: MemoryScopeKey,
  ): Promise<MemorySearchHit[]> {
    const redacted = redactSecrets(query);
    const expression = buildMemoryFtsQuery(redacted);
    if (!expression) return [];
    const take = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.trunc(limit))) : 5;
    const candidateLimit = Math.min(200, Math.max(20, take * 4));

    // 第一路：同步 FTS5 召回，再用时间衰减重排候选（BM25 越小越相关）。
    const ftsRows = this.searchFtsRows(teamId, expression, candidateLimit, scope);
    const ftsIds = this.rankByRecency(ftsRows).map((row) => row.id);
    const entryHits = new Map<string, MemorySearchHit>();
    for (const row of ftsRows) {
      entryHits.set(row.id, { id: row.id, content: row.content.slice(0, 4000), peerId: row.author });
    }

    // 第二路：有向量索引时生成查询向量并做进程内 Float32 余弦 Top-K；失败静默跳过。
    let queryVector: Float32Array | null = null;
    let vectorIds: string[] = [];
    if (this.embedding && this.embedIndexer && this.hasAnyVectorIndex(teamId, scope)) {
      queryVector = await this.embedQuery(redacted);
      if (queryVector) {
        const vectorHits = this.searchVectorEntries(teamId, scope, queryVector, candidateLimit);
        vectorIds = vectorHits.map((hit) => hit.id);
        for (const hit of vectorHits) {
          if (!entryHits.has(hit.id)) {
            entryHits.set(hit.id, { id: hit.id, content: hit.content.slice(0, 4000), peerId: hit.author });
          }
        }
      }
    }

    // 第三路：高置信度推演结论（词法 FTS + 可选向量），同样受作用域隔离。
    const derivationRows = this.searchDerivations(teamId, expression, candidateLimit, scope, queryVector);
    const derivationHits = new Map<string, MemorySearchHit>();
    for (const row of derivationRows) {
      derivationHits.set(row.id, { id: row.id, content: row.summary.slice(0, 4000), peerId: 'daxe-deriver' });
    }

    // RRF 融合三路并去重；同分时向量路优先（列表按 vector → FTS → derivation 传入）。
    const fused = rrfFuse([vectorIds, ftsIds, derivationRows.map((row) => row.id)]);
    const results: MemorySearchHit[] = [];
    for (const item of fused) {
      const hit = entryHits.get(item.id) ?? derivationHits.get(item.id);
      if (!hit) continue;
      results.push(hit);
      if (results.length >= take) break;
    }
    return results;
  }

  private entryScopeFilter(scope: MemoryScopeKey | undefined, alias: string): { sql: string; params: string[] } {
    if (!scope) return { sql: '', params: [] };
    const session = memorySessionId(scope);
    // 导入条目属于 import session，但通过 daxeImportScope 仍可被目标 scope 召回。
    return {
      sql: ` AND (${alias}.session_key = ? OR (${alias}.scope_type = 'import' AND json_extract(${alias}.metadata_json, '$.daxeImportScope') = ?))`,
      params: [session, session],
    };
  }

  private derivationScopeFilter(
    teamId: string,
    scope: MemoryScopeKey | undefined,
  ): { sql: string; params: string[] } {
    if (!scope) return { sql: '', params: [] };
    const identity = memoryScopeIdentity(teamId, scope);
    return {
      sql: ' AND (m.session_key = ? OR (m.derivation_id IS NULL AND d.scope_type = ? AND d.scope_id = ?))',
      params: [memorySessionId(scope), identity.scopeType, identity.scopeId],
    };
  }

  private searchFtsRows(
    teamId: string,
    expression: string,
    limit: number,
    scope?: MemoryScopeKey,
  ): FtsEntryRow[] {
    const filter = this.entryScopeFilter(scope, 'e');
    return this.sqlite
      .prepare(
        `SELECT e.id AS id, e.content AS content, e.author AS author,
                e.updated_at AS updatedAt, e.rowid AS rowid, bm25(memory_fts) AS bm25
           FROM memory_fts
           JOIN memory_entries e ON e.rowid = memory_fts.rowid
          WHERE memory_fts MATCH ? AND e.team_id = ?${filter.sql}
          ORDER BY bm25(memory_fts) ASC, e.updated_at DESC, e.rowid DESC
          LIMIT ?`,
      )
      .all(expression, teamId, ...filter.params, limit) as FtsEntryRow[];
  }

  private rankByRecency(rows: readonly FtsEntryRow[]): FtsEntryRow[] {
    const nowMs = this.clock().getTime();
    const scored = rows.map((row, index) => {
      return {
        row,
        index,
        score: recencyWeightedScore(row.bm25, row.updatedAt, nowMs, this.halfLifeMs),
      };
    });
    scored.sort((left, right) => right.score - left.score || left.index - right.index);
    return scored.map((item) => item.row);
  }

  private hasAnyVectorIndex(teamId: string, scope?: MemoryScopeKey): boolean {
    const model = this.embedding?.model;
    if (!model) return false;
    const entryFilter = this.entryScopeFilter(scope, 'e');
    const entry = this.sqlite
      .prepare(
        `SELECT 1 FROM memory_embeddings em
           JOIN memory_entries e ON e.id = em.entry_id
          WHERE em.model = ? AND e.team_id = ?${entryFilter.sql}
          LIMIT 1`,
      )
      .get(model, teamId, ...entryFilter.params);
    if (entry) return true;
    const derivationFilter = this.derivationScopeFilter(teamId, scope);
    const derivation = this.sqlite
      .prepare(
        `SELECT 1 FROM memory_derivation_embeddings de
           JOIN memory_derivations d ON d.id = de.derivation_id
           LEFT JOIN memory_derivation_meta m ON m.derivation_id = d.id
          WHERE de.model = ? AND d.team_id = ? AND d.confidence >= ?${derivationFilter.sql}
          LIMIT 1`,
      )
      .get(model, teamId, this.minDerivationConfidence, ...derivationFilter.params);
    return Boolean(derivation);
  }

  private async embedQuery(text: string): Promise<Float32Array | null> {
    const embedding = this.embedding;
    if (!embedding) return null;
    const maxChars = Math.max(64, Math.trunc(embedding.maxInputChars ?? 6000));
    const clipped = text.length <= maxChars ? text : Array.from(text).slice(0, maxChars).join('');
    const timeoutMs = Math.max(1, Math.trunc(embedding.queryTimeoutMs ?? 1500));
    try {
      const vectors = await embedWithTimeout(embedding.embed, [clipped], timeoutMs);
      if (!Array.isArray(vectors) || vectors.length === 0) return null;
      return toFloat32Vector(vectors[0]);
    } catch {
      return null;
    }
  }

  private searchVectorEntries(
    teamId: string,
    scope: MemoryScopeKey | undefined,
    queryVector: Float32Array,
    limit: number,
  ): Array<{ id: string; content: string; author: string; similarity: number }> {
    const embedding = this.embedding;
    if (!embedding) return [];
    const filter = this.entryScopeFilter(scope, 'e');
    const rows = this.sqlite
      .prepare(
        `SELECT e.id AS id, e.content AS content, e.author AS author, e.updated_at AS updatedAt,
                em.dimensions AS dimensions, em.vector_blob AS blob
           FROM memory_embeddings em
           JOIN memory_entries e ON e.id = em.entry_id
          WHERE em.model = ? AND e.team_id = ?${filter.sql}`,
      )
      .all(embedding.model, teamId, ...filter.params) as VectorEntryRow[];
    const scored: Array<{ row: VectorEntryRow; similarity: number }> = [];
    const queryLength = queryVector.length;
    for (const row of rows) {
      if (row.dimensions !== queryLength) continue;
      const vector = decodeVector(row.blob);
      if (vector.length !== queryLength) continue;
      const similarity = cosineSimilarity(queryVector, vector);
      if (similarity > 0) scored.push({ row, similarity });
    }
    scored.sort((left, right) => right.similarity - left.similarity);
    return scored.slice(0, limit).map(({ row, similarity }) => ({
      id: row.id,
      content: row.content,
      author: row.author,
      similarity,
    }));
  }

  private searchDerivations(
    teamId: string,
    expression: string,
    limit: number,
    scope: MemoryScopeKey | undefined,
    queryVector: Float32Array | null,
  ): DerivationHitRow[] {
    const filter = this.derivationScopeFilter(teamId, scope);
    const lexical = this.sqlite
      .prepare(
        `SELECT d.id AS id, d.summary AS summary, d.confidence AS confidence, d.updated_at AS updatedAt
           FROM memory_derivation_fts
           JOIN memory_derivations d ON d.rowid = memory_derivation_fts.rowid
           LEFT JOIN memory_derivation_meta m ON m.derivation_id = d.id
          WHERE memory_derivation_fts MATCH ? AND d.team_id = ? AND d.confidence >= ?${filter.sql}
          ORDER BY bm25(memory_derivation_fts) ASC, d.updated_at DESC, d.rowid DESC
          LIMIT ?`,
      )
      .all(expression, teamId, this.minDerivationConfidence, ...filter.params, limit) as DerivationHitRow[];

    let vector: DerivationHitRow[] = [];
    const embedding = this.embedding;
    if (queryVector && embedding) {
      const rows = this.sqlite
        .prepare(
          `SELECT d.id AS id, d.summary AS summary, d.confidence AS confidence, d.updated_at AS updatedAt,
                  de.dimensions AS dimensions, de.vector_blob AS blob
             FROM memory_derivation_embeddings de
             JOIN memory_derivations d ON d.id = de.derivation_id
             LEFT JOIN memory_derivation_meta m ON m.derivation_id = d.id
            WHERE de.model = ? AND d.team_id = ? AND d.confidence >= ?${filter.sql}`,
        )
        .all(embedding.model, teamId, this.minDerivationConfidence, ...filter.params) as VectorDerivationRow[];
      const scored: Array<{ row: VectorDerivationRow; similarity: number }> = [];
      const queryLength = queryVector.length;
      for (const row of rows) {
        if (row.dimensions !== queryLength) continue;
        const vectorValue = decodeVector(row.blob);
        if (vectorValue.length !== queryLength) continue;
        const similarity = cosineSimilarity(queryVector, vectorValue);
        if (similarity > 0) scored.push({ row, similarity });
      }
      scored.sort((left, right) => right.similarity - left.similarity);
      vector = scored.slice(0, limit).map(({ row }) => row);
    }

    if (lexical.length === 0 && vector.length === 0) return [];
    if (lexical.length === 0) return vector.slice(0, limit);
    if (vector.length === 0) return lexical.slice(0, limit);
    const byId = new Map<string, DerivationHitRow>();
    for (const row of [...vector, ...lexical]) if (!byId.has(row.id)) byId.set(row.id, row);
    return rrfFuse([vector.map((row) => row.id), lexical.map((row) => row.id)])
      .map((item) => byId.get(item.id))
      .filter((row): row is DerivationHitRow => Boolean(row))
      .slice(0, limit);
  }

  async remember(
    teamId: string,
    author: string,
    content: string,
    scope?: MemoryScopeKey,
  ): Promise<{ id: string | null; session: string }> {
    const { id, session } = await this.rememberEntries(teamId, author, [content], scope);
    return { id, session };
  }

  async rememberEntries(
    teamId: string,
    author: string,
    contents: readonly string[],
    scope?: MemoryScopeKey,
    fileName?: string,
  ): Promise<{ id: string | null; session: string; count: number }> {
    const session = memorySessionId(scope);
    const identity = memoryScopeIdentity(teamId, scope);
    const title = fileName === undefined ? '' : redactSecrets(fileName);
    const metadataJson = JSON.stringify(fileName === undefined ? {} : { fileName: title });
    const now = this.timestamp();
    const insertEntry = this.sqlite.prepare(
      `INSERT INTO memory_entries
         (id, team_id, scope_type, scope_id, session_key, author, content, metadata_json, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    );
    const insertFts = this.sqlite.prepare(
      'INSERT INTO memory_fts (rowid, content, search_text) VALUES (?, ?, ?)',
    );
    let firstId: string | null = null;
    const inserted: Array<{ id: string; text: string }> = [];
    const save = this.sqlite.transaction((items: readonly string[]) => {
      for (const raw of items) {
        const content = redactSecrets(raw);
        const id = `mem_${randomUUID()}`;
        const info = insertEntry.run(
          id, teamId, identity.scopeType, identity.scopeId, session, author, content, metadataJson, now, now,
        );
        const searchable = title ? title + '\n' + content : content;
        insertFts.run(
          info.lastInsertRowid,
          content,
          buildMemoryFtsText(searchable),
        );
        inserted.push({ id, text: searchable });
        if (firstId === null) firstId = id;
      }
    });
    save(contents);
    if (inserted.length > 0) {
      this.enqueueEntryEmbeddings(inserted);
      this.notifyDeriver(teamId, scope);
    }
    return { id: firstId, session, count: contents.length };
  }

  async rememberRecords(scope: MemoryScopeKey, author: string, records: readonly MemoryRecord[]): Promise<void> {
    const session = memorySessionId(scope);
    const identity = memoryScopeIdentity(scope.teamId, scope);
    const now = this.timestamp();
    const selectExisting = this.sqlite.prepare('SELECT 1 FROM memory_entries WHERE id = ? LIMIT 1');
    const insertEntry = this.sqlite.prepare(
      `INSERT OR IGNORE INTO memory_entries
         (id, team_id, scope_type, scope_id, session_key, author, content, metadata_json, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    );
    const insertFts = this.sqlite.prepare(
      'INSERT INTO memory_fts (rowid, content, search_text) VALUES (?, ?, ?)',
    );
    const inserted: Array<{ id: string; text: string }> = [];
    const save = this.sqlite.transaction((items: readonly MemoryRecord[]) => {
      const seen = new Set<string>();
      for (const record of items) {
        const recordDigest = memoryDigest(record.key);
        if (seen.has(recordDigest)) continue;
        seen.add(recordDigest);
        const idPrefix = `rec_${memoryDigest(`${scope.teamId}|${session}|${recordDigest}`)}`;
        // 同一 key 在同一分区只落一次；首条已存在说明整个 record 已入库。
        if (selectExisting.get(idPrefix + '_0')) continue;
        const title = redactSecrets(record.title);
        const content = redactSecrets(record.content);
        const metadataJson = JSON.stringify({ daxeRecord: recordDigest, fileName: title });
        const characters = Array.from(content);
        for (let offset = 0, part = 0; offset < characters.length; offset += 3500, part++) {
          const chunk = characters.slice(offset, offset + 3500).join('');
          const id = `${idPrefix}_${part}`;
          const info = insertEntry.run(
            id, scope.teamId, identity.scopeType, identity.scopeId, session, author, chunk, metadataJson, now, now,
          );
          if (info.changes > 0) {
            const searchable = title ? title + '\n' + chunk : chunk;
            insertFts.run(info.lastInsertRowid, chunk, buildMemoryFtsText(searchable));
            inserted.push({ id, text: searchable });
          }
        }
      }
    });
    save(records);
    if (inserted.length > 0) {
      this.enqueueEntryEmbeddings(inserted);
      this.notifyDeriver(scope.teamId, scope);
    }
  }

  async indexImport(
    scope: MemoryScopeKey,
    key: string,
    revision: string,
    offset: number,
    contents: string[],
    title: string,
  ): Promise<void> {
    const scopeSession = memorySessionId(scope);
    const importSession = `import-${memoryDigest(`${scope.teamId}|${scopeSession}|${key}|${revision}`)}`;
    const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0;
    const redactedTitle = redactSecrets(title);
    const metadataJson = JSON.stringify({
      fileName: redactedTitle,
      batch: safeOffset,
      daxeImportScope: scopeSession,
      importKey: key,
      importRevision: revision,
    });
    const now = this.timestamp();
    const insertEntry = this.sqlite.prepare(
      `INSERT OR IGNORE INTO memory_entries
         (id, team_id, scope_type, scope_id, session_key, author, content, metadata_json, revision, created_at, updated_at)
       VALUES (?, ?, 'import', ?, ?, 'daxe-local-import', ?, ?, 1, ?, ?)`,
    );
    const insertFts = this.sqlite.prepare(
      'INSERT INTO memory_fts (rowid, content, search_text) VALUES (?, ?, ?)',
    );
    const inserted: Array<{ id: string; text: string }> = [];
    const save = this.sqlite.transaction((items: string[]) => {
      items.forEach((raw, index) => {
        const content = redactSecrets(raw);
        const id = `imp_${memoryDigest(`${scope.teamId}|${scopeSession}|${key}|${revision}|${safeOffset}|${index}`)}`;
        const info = insertEntry.run(
          id, scope.teamId, key, importSession, content, metadataJson, now, now,
        );
        if (info.changes > 0) {
          const searchable = redactedTitle ? redactedTitle + '\n' + content : content;
          insertFts.run(
            info.lastInsertRowid,
            content,
            buildMemoryFtsText(searchable),
          );
          inserted.push({ id, text: searchable });
        }
      });
    });
    save(contents);
    if (inserted.length > 0) this.enqueueEntryEmbeddings(inserted);
  }

  async removeImportRevision(teamId: string, key: string, revision: string): Promise<void> {
    const select = this.sqlite.prepare(
      `SELECT rowid, id FROM memory_entries
        WHERE team_id = ? AND scope_type = 'import'
          AND json_extract(metadata_json, '$.importKey') = ?
          AND json_extract(metadata_json, '$.importRevision') = ?`,
    );
    this.sqlite.transaction(() => {
      const rows = select.all(teamId, key, revision) as ImportReferenceRow[];
      for (const row of rows) this.deleteEntryRow(row.rowid, row.id);
    })();
  }

  async projectReferences(scope: MemoryScopeKey, query: string): Promise<string[]> {
    if (!scope.projectId) return [];
    const session = memorySessionId(scope);
    const terms = referenceTerms(query);
    const candidates = new Map<string, ReferenceCandidate>();
    if (terms.length) {
      const findByTerm = this.sqlite.prepare(
        `SELECT id, content FROM memory_entries
          WHERE team_id = ? AND session_key = ?
            AND (instr(lower(coalesce(json_extract(metadata_json, '$.fileName'), '')), lower(?)) > 0
              OR instr(lower(content), lower(?)) > 0)
          ORDER BY updated_at DESC, rowid DESC
          LIMIT 24`,
      );
      for (const term of terms) {
        for (const row of findByTerm.all(scope.teamId, session, term, term) as ReferenceCandidate[]) {
          if (!candidates.has(row.id)) candidates.set(row.id, row);
        }
      }
    }
    if (!candidates.size) {
      const latest = this.sqlite
        .prepare(
          `SELECT content FROM memory_entries
            WHERE team_id = ? AND session_key = ?
            ORDER BY updated_at DESC, rowid DESC
            LIMIT 3`,
        )
        .all(scope.teamId, session) as Array<{ content: string }>;
      return latest.map((row) => row.content);
    }
    const rank = (item: ReferenceCandidate) => {
      // 只比正文，不让来源 ID 或后续查问记忆的对话挤掉原始决策。
      const body = item.content.split('\n来源：')[0]!.toLowerCase();
      const echo = /记忆.{0,12}(核验|查找|验证|来源)|(?:读取|查找|查询|回忆).{0,18}(记忆|交接资料)|(?:不|禁止).{0,5}调用.{0,4}工具|未找到就|找不到就/i.test(body);
      const matches = terms.reduce(
        (sum, term) => sum + (body.includes(term.toLowerCase()) ? (/\d+$/.test(term) ? 10 : 1) : 0),
        0,
      );
      const score = matches + (matches >= 2 && /\n约束：/.test(body) ? 1 : 0);
      return { content: item.content, echo, score };
    };
    const ranked = [...candidates.values()].map(rank).sort((left, right) => right.score - left.score);
    const facts = ranked.filter((item) => !item.echo && item.score > 0);
    return (facts.length ? facts : ranked).slice(0, 3).map((item) => item.content);
  }

  async listMessages(
    scope: MemoryScopeKey,
    page: number,
    query?: string,
    peerIds?: readonly string[],
  ): Promise<{ items: MemoryListedMessage[]; hasMore: boolean }> {
    if (peerIds && peerIds.length === 0) return { items: [], hasMore: false };
    const normalizedPage = Number.isFinite(page) ? Math.max(1, Math.trunc(page)) : 1;
    const term = query ? redactSecrets(query.trim()) : '';
    const conditions = ['team_id = ?', 'session_key = ?'];
    const params: unknown[] = [scope.teamId, memorySessionId(scope)];
    if (term) {
      conditions.push(
        "(instr(lower(content), lower(?)) > 0 OR instr(lower(coalesce(json_extract(metadata_json, '$.fileName'), '')), lower(?)) > 0)",
      );
      params.push(term, term);
    }
    if (peerIds) {
      conditions.push(`author IN (${peerIds.map(() => '?').join(',')})`);
      params.push(...peerIds);
    }
    const rows = this.sqlite
      .prepare(
        `SELECT id, content, author, metadata_json AS metadataJson, created_at AS createdAt
           FROM memory_entries
          WHERE ${conditions.join(' AND ')}
          ORDER BY created_at DESC, rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, 21, (normalizedPage - 1) * 20) as ListRow[];
    const hasMore = rows.length > 20;
    const items = rows.slice(0, 20).map((row) => ({
      id: row.id,
      title: titleOf(row.content, row.metadataJson),
      createdAt: row.createdAt,
      ...(row.author ? { peerId: row.author } : {}),
    }));
    return { items, hasMore };
  }

  async getMessage(scope: MemoryScopeKey, id: string): Promise<MemoryMessage> {
    const row = this.sqlite
      .prepare(
        `SELECT id, content, created_at AS createdAt FROM memory_entries
          WHERE id = ? AND team_id = ? AND session_key = ? LIMIT 1`,
      )
      .get(id, scope.teamId, memorySessionId(scope)) as MemoryMessage | undefined;
    if (!row) throw appError('NOT_FOUND', '记忆条目不存在');
    return { id: row.id, content: row.content, createdAt: row.createdAt };
  }

  async forget(teamId: string, scope: MemoryScopeKey): Promise<{ session: string; deleted: true }> {
    const session = memorySessionId(scope);
    const identity = memoryScopeIdentity(teamId, scope);
    const selectEntries = this.sqlite.prepare(
      `SELECT rowid, id FROM memory_entries
        WHERE team_id = ?
          AND (session_key = ?
            OR (scope_type = 'import' AND json_extract(metadata_json, '$.daxeImportScope') = ?))`,
    );
    const selectDerivations = this.sqlite.prepare(
      `SELECT d.rowid AS rowid, d.id AS id
         FROM memory_derivations d
         LEFT JOIN memory_derivation_meta m ON m.derivation_id = d.id
        WHERE d.team_id = ?
          AND (m.session_key = ?
            OR (m.derivation_id IS NULL AND d.scope_type = ? AND d.scope_id = ?))`,
    );
    const selectDerivationsBySource = this.sqlite.prepare(
      `SELECT d.rowid AS rowid, d.id AS id
         FROM memory_derivations d
        WHERE d.team_id = ?
          AND EXISTS (
            SELECT 1 FROM json_each(d.source_entry_ids_json)
             WHERE json_each.value = ?
          )`,
    );
    this.sqlite.transaction(() => {
      const entries = selectEntries.all(teamId, session, session) as ImportReferenceRow[];
      const removable = new Map<string, ImportReferenceRow>();
      for (const row of selectDerivations.all(
        teamId, session, identity.scopeType, identity.scopeId,
      ) as ImportReferenceRow[]) {
        removable.set(row.id, row);
      }
      for (const entry of entries) {
        for (const row of selectDerivationsBySource.all(teamId, entry.id) as ImportReferenceRow[]) {
          removable.set(row.id, row);
        }
        this.deleteEntryRow(entry.rowid, entry.id);
      }
      for (const row of removable.values()) this.deleteDerivationRow(row);
      this.sqlite
        .prepare('DELETE FROM memory_derivation_sources WHERE team_id = ? AND session_key = ?')
        .run(teamId, session);
      this.sqlite
        .prepare('DELETE FROM memory_deriver_state WHERE team_id = ? AND session_key = ?')
        .run(teamId, session);
    })();
    return { session, deleted: true as const };
  }

  async check(teamId: string): Promise<MemoryBackendCheck> {
    installMemoryTables(this.sqlite);
    const entries = (
      this.sqlite
        .prepare('SELECT COUNT(*) AS count FROM memory_entries WHERE team_id = ?')
        .get(teamId) as { count: number }
    ).count;
    const indexed = (
      this.sqlite.prepare('SELECT COUNT(*) AS count FROM memory_fts').get() as { count: number }
    ).count;
    const stored = (this.sqlite.prepare('SELECT COUNT(*) AS count FROM memory_entries').get() as {
      count: number;
    }).count;
    if (indexed !== stored) {
      throw appError('INTERNAL', 'SQLite FTS5 索引与记忆条目数量不一致', { indexed, stored });
    }
    return {
      ok: true as const,
      workspace: this.workspace(teamId),
      engine: 'sqlite-fts5',
      entries,
      message: '内置轻量记忆引擎 · 在线',
    };
  }

  /** 后台向量队列统计（只读观测，不参与业务路径）。 */
  embeddingStats(): { pending: number; indexed: number; failed: number } {
    return this.embedIndexer?.stats() ?? { pending: 0, indexed: 0, failed: 0 };
  }

  /** 等待后台向量写入与已入队推演结束；不会等待未来冷却期才触发的定时器。 */
  async flush(): Promise<void> {
    await this.embedIndexer?.whenIdle();
    await this.deriver?.flush();
    await this.embedIndexer?.whenIdle();
  }

  /** 手动立即触发该作用域的 Deriver（忽略阈值与冷却期，仍单并发 + 30s 超时）。 */
  async deriveNow(teamId: string, scope?: MemoryScopeKey): Promise<DeriverRunResult> {
    if (!this.deriver) return { ran: false, processed: 0, created: 0, updated: 0 };
    return this.deriver.triggerNow(this.deriverScope(teamId, scope));
  }

  /** 清理 Deriver 的一次性冷却定时器；长期运行的进程退出/测试清理时调用。 */
  close(): void {
    this.deriver?.close();
  }

  private workspace(teamId: string): string {
    return `sqlite-memory-${memoryDigest(teamId)}`;
  }

  private timestamp(): string {
    return this.clock().toISOString();
  }

  private enqueueEntryEmbeddings(entries: readonly { id: string; text: string }[]): void {
    this.embedIndexer?.enqueue(
      entries.map((entry) => ({ kind: 'entry' as const, id: entry.id, text: entry.text })),
    );
  }

  private deriverScope(teamId: string, scope?: MemoryScopeKey): DeriverScope {
    const identity = memoryScopeIdentity(teamId, scope);
    return {
      teamId,
      sessionKey: memorySessionId(scope),
      scopeType: identity.scopeType,
      scopeId: identity.scopeId,
    };
  }

  private notifyDeriver(teamId: string, scope?: MemoryScopeKey): void {
    this.deriver?.notify(this.deriverScope(teamId, scope));
  }

  private deleteDerivationRow(row: ImportReferenceRow): void {
    this.sqlite.prepare('DELETE FROM memory_derivation_fts WHERE rowid = ?').run(row.rowid);
    this.sqlite.prepare('DELETE FROM memory_derivation_embeddings WHERE derivation_id = ?').run(row.id);
    this.sqlite.prepare('DELETE FROM memory_derivation_meta WHERE derivation_id = ?').run(row.id);
    this.sqlite.prepare('DELETE FROM memory_derivations WHERE rowid = ?').run(row.rowid);
  }

  private deleteEntryRow(rowid: number, id: string): void {
    this.sqlite.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(rowid);
    this.sqlite.prepare('DELETE FROM memory_embeddings WHERE entry_id = ?').run(id);
    this.sqlite.prepare('DELETE FROM memory_derivation_sources WHERE entry_id = ?').run(id);
    this.sqlite.prepare('DELETE FROM memory_entries WHERE rowid = ?').run(rowid);
  }
}
