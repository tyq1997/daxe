import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { redactSecrets } from '../secrets/crypto.ts';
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

const MEMORY_SCHEMA_PATH = resolve(import.meta.dirname, '../../../drizzle/0098_memory_backend.sql');
let schemaSql: string | undefined;

/** 建表 DDL 与正式迁移共用同一份 SQL，所有语句均为 IF NOT EXISTS。 */
function memorySchemaSql(): string {
  return (schemaSql ??= readFileSync(MEMORY_SCHEMA_PATH, 'utf8'));
}

/** 幂等安装 memory_entries / memory_fts / memory_embeddings / memory_derivations。 */
export function installMemoryTables(sqlite: Database.Database): void {
  sqlite.exec(memorySchemaSql());
}

const CJK_HAN = /[\p{Script=Han}]/gu;

function latinWordTokens(raw: string): string[] {
  const whole = raw.toLowerCase();
  const parts = raw
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2')
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.toLowerCase());
  return parts.length > 1 ? [whole, ...parts] : [whole];
}

/**
 * 纯 TypeScript 分词：中文按重叠 bigram 切分（单字 run 保留单字），
 * 英文/数字按 unicode 词元切分并补 camelCase 子词，标点只作分隔符。
 */
export function memoryFtsTokens(text: string): string[] {
  const normalized = text.normalize('NFKC');
  const tokens: string[] = [];
  const pattern = /(\p{Script=Han}+)|([\p{L}\p{N}]+)/gu;
  for (const match of normalized.matchAll(pattern)) {
    const han = match[1];
    if (han) {
      const characters = Array.from(han);
      if (characters.length === 1) {
        tokens.push(characters[0]!);
      } else {
        for (let index = 0; index < characters.length - 1; index++) {
          tokens.push(characters[index]! + characters[index + 1]!);
        }
      }
      continue;
    }
    const word = match[2];
    if (word) tokens.push(...latinWordTokens(word));
  }
  return tokens;
}

/**
 * FTS5 索引文本：主词元 + 去重后的中文单字（仅位于末尾，支持单字查询且不打断
 * 多字 bigram 短语的相邻关系）。
 */
export function buildMemoryFtsText(text: string): string {
  const normalized = text.normalize('NFKC');
  const tokens = memoryFtsTokens(normalized);
  const unigrams: string[] = [];
  const seen = new Set<string>();
  for (const match of normalized.matchAll(CJK_HAN)) {
    const character = match[0];
    if (!seen.has(character)) {
      seen.add(character);
      unigrams.push(character);
    }
  }
  return [...tokens, ...unigrams].join(' ');
}

/**
 * 把查询构造成 FTS5 MATCH 表达式：空白分隔的每个词是一个短语，
 * 词与词之间 AND；所有 token 均来自白名单分词器，避免 FTS 语法注入。
 */
export function buildMemoryFtsQuery(query: string): string {
  const normalized = query.normalize('NFKC').trim();
  if (!normalized) return '';
  const phrases: string[] = [];
  for (const term of normalized.split(/\s+/)) {
    const tokens = memoryFtsTokens(term);
    if (!tokens.length) continue;
    phrases.push(`"${tokens.join(' ').replace(/"/g, '""')}"`);
  }
  return phrases.join(' AND ');
}

interface EntryRow {
  id: string;
  content: string;
  author: string;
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

  constructor(
    database: Database.Database | Pick<DbHandle, 'sqlite'>,
    options: { now?: () => Date } = {},
  ) {
    this.sqlite = 'sqlite' in database ? database.sqlite : database;
    this.clock = options.now ?? (() => new Date());
    installMemoryTables(this.sqlite);
  }

  status(teamId: string): MemoryBackendStatus {
    return {
      configured: true,
      workspace: this.workspace(teamId),
      injectContext: false,
      engine: 'sqlite-fts5',
    };
  }

  async search(
    teamId: string,
    query: string,
    limit = 5,
    scope?: MemoryScopeKey,
  ): Promise<MemorySearchHit[]> {
    const expression = buildMemoryFtsQuery(redactSecrets(query));
    if (!expression) return [];
    const take = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.trunc(limit))) : 5;
    const conditions = ['memory_fts MATCH ?', 'e.team_id = ?'];
    const params: unknown[] = [expression, teamId];
    if (scope) {
      const session = memorySessionId(scope);
      // 导入条目属于 import session，但通过 daxeImportScope 仍可被目标 scope 召回。
      conditions.push(
        "(e.session_key = ? OR (e.scope_type = 'import' AND json_extract(e.metadata_json, '$.daxeImportScope') = ?))",
      );
      params.push(session, session);
    }
    const rows = this.sqlite
      .prepare(
        `SELECT e.id, e.content, e.author
           FROM memory_fts
           JOIN memory_entries e ON e.rowid = memory_fts.rowid
          WHERE ${conditions.join(' AND ')}
          ORDER BY bm25(memory_fts) ASC, e.updated_at DESC, e.rowid DESC
          LIMIT ?`,
      )
      .all(...params, take) as EntryRow[];
    return rows.map((row) => ({
      id: row.id,
      content: row.content.slice(0, 4000),
      peerId: row.author,
    }));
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
    const save = this.sqlite.transaction((items: readonly string[]) => {
      for (const raw of items) {
        const content = redactSecrets(raw);
        const id = `mem_${randomUUID()}`;
        const info = insertEntry.run(
          id, teamId, identity.scopeType, identity.scopeId, session, author, content, metadataJson, now, now,
        );
        insertFts.run(
          info.lastInsertRowid,
          content,
          buildMemoryFtsText(title ? title + '\n' + content : content),
        );
        if (firstId === null) firstId = id;
      }
    });
    save(contents);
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
            insertFts.run(info.lastInsertRowid, chunk, buildMemoryFtsText(title ? title + '\n' + chunk : chunk));
          }
        }
      }
    });
    save(records);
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
    const save = this.sqlite.transaction((items: string[]) => {
      items.forEach((raw, index) => {
        const content = redactSecrets(raw);
        const id = `imp_${memoryDigest(`${scope.teamId}|${scopeSession}|${key}|${revision}|${safeOffset}|${index}`)}`;
        const info = insertEntry.run(
          id, scope.teamId, key, importSession, content, metadataJson, now, now,
        );
        if (info.changes > 0) {
          insertFts.run(
            info.lastInsertRowid,
            content,
            buildMemoryFtsText(redactedTitle ? redactedTitle + '\n' + content : content),
          );
        }
      });
    });
    save(contents);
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
    const select = this.sqlite.prepare(
      `SELECT rowid, id FROM memory_entries
        WHERE team_id = ?
          AND (session_key = ?
            OR (scope_type = 'import' AND json_extract(metadata_json, '$.daxeImportScope') = ?))`,
    );
    this.sqlite.transaction(() => {
      const rows = select.all(teamId, session, session) as ImportReferenceRow[];
      for (const row of rows) {
        this.sqlite
          .prepare(
            `DELETE FROM memory_derivations
              WHERE team_id = ? AND EXISTS (
                SELECT 1 FROM json_each(memory_derivations.source_entry_ids_json)
                WHERE json_each.value = ?
              )`,
          )
          .run(teamId, row.id);
        this.deleteEntryRow(row.rowid, row.id);
      }
      this.sqlite
        .prepare('DELETE FROM memory_derivations WHERE team_id = ? AND scope_type = ? AND scope_id = ?')
        .run(teamId, identity.scopeType, identity.scopeId);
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
    return { ok: true as const, workspace: this.workspace(teamId), engine: 'sqlite-fts5', entries };
  }

  private workspace(teamId: string): string {
    return `sqlite-memory-${memoryDigest(teamId)}`;
  }

  private timestamp(): string {
    return this.clock().toISOString();
  }

  private deleteEntryRow(rowid: number, id: string): void {
    this.sqlite.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(rowid);
    this.sqlite.prepare('DELETE FROM memory_embeddings WHERE entry_id = ?').run(id);
    this.sqlite.prepare('DELETE FROM memory_entries WHERE rowid = ?').run(rowid);
  }
}
