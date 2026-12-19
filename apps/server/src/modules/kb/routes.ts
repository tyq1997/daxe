import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { collectFiles, ingestFiles, KbIndexQueue } from './ingest.ts';
import { KbStore } from './store.ts';
import { actorIdFromRequest, type AuthzRoutesDeps } from '../authz/routes.ts';
import { authorizeTeam, type ResourceAction } from '../authz/policy.ts';

type KbCollectionRow = { id: string; name: string; description: string | null; createdAt: string; teamId: string | null };

// 一个集合可显式共享给多个团队。无 ACL 的旧集合仅在本地或启用全局读取的管理范围可见。
const scopedCollections = `
  FROM kb_collections c
  LEFT JOIN kb_collection_acl a ON a.collection_id = c.id AND a.team_id = @teamId
  WHERE (a.team_id IS NOT NULL OR (@unassigned AND NOT EXISTS (
    SELECT 1 FROM kb_collection_acl acl WHERE acl.collection_id = c.id
  )))`;

export interface KbRouteOptions {
  /** 测试可注入已打开的库；缺省时按 dbPath/环境懒打开，并在 app 关闭时关闭。 */
  handle?: DbHandle;
  auth?: AuthzRoutesDeps['auth'];
  /** 是否允许全局集合（app 注入 DAEX_KB_ALLOW_GLOBAL；缺省读进程环境）。 */
  allowGlobal?: boolean;
  /** app 传入的解析后路径，避免 KB 读不到 options.env。 */
  dbPath?: string;
}

const IngestBodySchema = z.object({
  collection: z.string().min(1).max(120),
  /** 目录或单个文件路径（绝对路径，或相对进程 cwd）。 */
  path: z.string().min(1).max(2000),
});

/**
 * 知识库 API。
 *
 * 约定：
 * - `POST /api/kb/ingest` 扫描 → 入队 → 立即返回（索引在后台跑），轮询 `/status` 看进度；
 * - 索引队列每个进程一个实例，串行处理（SQLite 单写者，并行无收益）。
 */
export function registerKbRoutes(app: FastifyInstance, options: KbRouteOptions = {}): void {
  // 上传走原始字节：Fastify 默认不认 octet-stream。
  // 只负责缓冲、不在 parser 内拒绝（KB/附件各自按业务校验大小并返回可读 413），
  // 避免 parser 报错绕过路由校验（TAN-9830 集成）。
  app.addContentTypeParser('application/octet-stream', (_request, payload, done) => {
    const chunks: Buffer[] = [];
    payload.on('data', (chunk: Buffer) => chunks.push(chunk));
    payload.on('end', () => done(null, Buffer.concat(chunks)));
    payload.on('error', (error) => done(error, undefined));
  });

  let handle: DbHandle | null = options.handle ?? null;
  let store: KbStore | null = null;
  let queue: KbIndexQueue | null = null;

  const ensureReady = (): { store: KbStore; queue: KbIndexQueue } => {
    if (store && queue) return { store, queue };
    if (!handle) {
      // 全新库直接调 /api/kb/ingest 时不能假设「外面已经迁移过」：
      // 懒打开后自己跑一次迁移（幂等），否则第一次请求 500。
      handle = openDatabase(options.dbPath);
      migrateDatabase(handle);
    }
    store = new KbStore(handle);
    queue = new KbIndexQueue(handle, store);
    const recovered = queue.recover();
    if (recovered > 0) {
      app.log.info({ recovered }, '[kb] 恢复上次未完成的索引作业');
      queue.kick();
    }
    return { store, queue };
  };

  function scopeFor(request: FastifyRequest, action: ResourceAction, requireLinkedAcl = false) {
    const team = request.headers['x-daex-team'];
    const alias = request.headers['x-daex-team-id'];
    for (const value of [team, alias]) {
      if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
        throw appError('VALIDATION_ERROR', '团队范围无效');
      }
    }
    const selected = typeof team === 'string' ? team.trim() : null;
    const linked = typeof alias === 'string' ? alias.trim() : null;
    if (selected && linked && selected !== linked) throw appError('VALIDATION_ERROR', '团队范围不一致');
    const teamId = selected ?? linked;
    if (!teamId) return { teamId: null, unassigned: 1 };
    const userId = actorIdFromRequest(request, options.auth);
    if (!userId) throw appError('UNAUTHORIZED', '请先登录');
    const grant = authorizeTeam(handle!, { userId, teamId, action, resourceType: 'kb' });
    if (!grant.allowed) throw appError('FORBIDDEN', grant.reason ?? '无权限');
    const globalEnabled = options.allowGlobal ?? process.env['DAEX_KB_ALLOW_GLOBAL'] === '1';
    // 显式团队文档深链及 GET 搜索沿用其专属 ACL，开启全局列表也不能放宽它们。
    const unassigned = !(linked && requireLinkedAcl) && action === 'read' && globalEnabled && (grant.role === 'owner' || grant.role === 'admin');
    return { teamId, unassigned: Number(unassigned) };
  }

  type CollectionScope = ReturnType<typeof scopeFor>;

  function readNamedCollection(name: string, scope: CollectionScope) {
    const row = handle!.sqlite.prepare(`SELECT c.id ${scopedCollections} AND c.name = @name`)
      .get({ ...scope, name }) as { id: string } | undefined;
    if (!row) throw appError('NOT_FOUND', '集合不存在或不可见');
    return row.id;
  }

  function requireCollection(id: string, scope: CollectionScope) {
    const found = handle!.sqlite.prepare(`SELECT c.id ${scopedCollections} AND c.id = @id`).get({ ...scope, id });
    if (!found) throw appError('NOT_FOUND', '集合不存在或不可见');
  }

  function writeCollection(
    request: FastifyRequest,
    name: string,
    { description, reuseVisible }: { description?: string; reuseVisible?: boolean } = {},
  ) {
    const { store } = ensureReady();
    const db = handle!.sqlite;
    return db.transaction(() => {
      const scope = scopeFor(request, 'write');
      const { teamId } = scope;
      const id = randomUUID();
      const row = db.prepare(
        `INSERT INTO kb_collections (id, name, description) VALUES (?, ?, ?)
         ON CONFLICT(name) DO NOTHING RETURNING created_at AS createdAt`,
      ).get(id, name, description ?? null) as { createdAt: string } | undefined;
      if (!row) {
        // 导入与上传支持按名称复用已有集合，不能借同名给旧集合追加团队。
        if (reuseVisible) {
          const existingId = readNamedCollection(name, scope);
          return { id: existingId };
        }
        throw appError('CONFLICT', `集合名称已被使用：${name}`);
      }
      if (teamId) db.prepare('INSERT INTO kb_collection_acl (collection_id, team_id) VALUES (?, ?)').run(id, teamId);
      return { id, name, description: description ?? null, createdAt: row.createdAt, teamId, stats: store.stats(id) };
    }).immediate();
  }

  // onClose 必须在注册阶段挂上：Fastify 启动后再 addHook 会抛
  // "Fastify instance is already listening"，而懒打开发生在首个请求里。
  app.addHook('onClose', async () => {
    if (handle && handle !== options.handle) {
      closeDatabase(handle);
      handle = null;
      store = null;
      queue = null;
    }
  });

  app.post('/api/kb/ingest', async (request) => {
    const { store, queue } = ensureReady();
    // 用 safeParse 而不是 parse：ZodError 不是 AppError，直接抛出会落到通用 500 出口。
    const parsed = IngestBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const details = parsed.error.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      }));
      throw appError('VALIDATION_ERROR', '请求参数校验失败', details);
    }
    const body = parsed.data;

    const stat = await import('node:fs').then((m) => m.statSync(body.path, { throwIfNoEntry: false }));
    if (!stat) throw appError('VALIDATION_ERROR', `路径不存在：${body.path}`);

    const files = stat.isDirectory() ? collectFiles(body.path).files : [body.path];

    const collectionId = writeCollection(request, body.collection, { reuseVisible: true }).id;
    const summary = ingestFiles(handle!, store, queue, collectionId, files);
    queue.kick();
    return { collectionId, ...summary, queue: queue.status() };
  });

  app.get('/api/kb/status', async (request) => {
    const { store, queue } = ensureReady();
    const query = request.query as { collection?: string };
    if (!query.collection) throw appError('VALIDATION_ERROR', 'collection 必填');
    const id = readNamedCollection(query.collection, scopeFor(request, 'read'));
    return { collectionId: id, ...store.stats(id), queue: queue.status() };
  });

  app.get('/api/kb/search', async (request) => {
    const { store } = ensureReady();
    const query = request.query as { collection?: string; q?: string; limit?: string };
    if (!query.collection) throw appError('VALIDATION_ERROR', 'collection 必填');
    if (!query.q?.trim()) throw appError('VALIDATION_ERROR', 'q 必填');
    const id = readNamedCollection(query.collection, scopeFor(request, 'read', true));
    const limit = Math.min(Number.parseInt(query.limit ?? '10', 10) || 10, 50);
    const hits = enrichHits(handle!, store.search(id, query.q, limit));
    return { query: query.q, hits, total: hits.length };
  });

  /**
   * K2 兼容的搜索入口（UI 用）：`POST /api/kb/search`。
   * K2 合入前返回 BM25 + 引用（`mode: 'bm25'`），字段形状与 TAN-9897 一致。
   */
  app.post('/api/kb/search', async (request) => {
    const { store } = ensureReady();
    const body = request.body as
      | { collection?: string; collectionId?: string; query?: string; q?: string; topK?: number; limit?: number }
      | undefined;
    const identifier = body?.collectionId ?? body?.collection;
    const query = body?.query ?? body?.q;
    if (!identifier) throw appError('VALIDATION_ERROR', 'collection 必填');
    if (!query?.trim()) throw appError('VALIDATION_ERROR', 'query 必填');
    const existing = handle!.sqlite
      .prepare(`SELECT c.id ${scopedCollections} AND (c.id = @identifier OR c.name = @identifier) LIMIT 1`)
      .get({ ...scopeFor(request, 'read'), identifier }) as { id: string } | undefined;
    if (!existing) throw appError('NOT_FOUND', `集合不存在：${identifier}`);
    const topK = Math.min(Math.max(Number(body?.topK ?? body?.limit) || 10, 1), 50);
    const hits = enrichHits(handle!, store.search(existing.id, query, topK));
    return {
      query,
      mode: 'bm25',
      indexed: 0,
      total: hits.length,
      hits: hits.map((hit) => ({
        chunkId: hit.chunkId,
        documentId: hit.documentId,
        title: hit.title,
        text: hit.body,
        score: hit.rank,
        bm25: hit.rank,
        vector: 0,
        citation: hit.citation,
      })),
    };
  });

  app.get('/api/kb/documents/:id', async (request, reply) => {
    ensureReady();
    const id = (request.params as { id?: string }).id ?? '';
    const row = handle!.sqlite
      .prepare(
        `SELECT d.id, d.collection_id AS collectionId, d.title, d.body, d.char_count AS charCount,
                s.path AS sourcePath, s.kind, s.mime AS mime
           FROM kb_documents d JOIN kb_sources s ON s.id = d.source_id
          WHERE d.id = ?`,
      )
      .get(id) as { collectionId: string } | undefined;
    if (!row) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '文档不存在' } });
    requireCollection(row.collectionId, scopeFor(request, 'read', true));
    return reply.send(row);
  });

  app.delete('/api/kb/sources/:id', async (request) => {
    const { store } = ensureReady();
    const params = request.params as { id: string };
    const row = handle!.sqlite
      .prepare('SELECT collection_id AS collectionId FROM kb_sources WHERE id = ?')
      .get(params.id) as { collectionId: string } | undefined;
    if (!row) throw appError('NOT_FOUND', 'source 不存在');
    requireCollection(row.collectionId, scopeFor(request, 'delete'));
    const result = store.deleteSource(params.id);
    return { ok: true, ...result };
  });

  /** 测试与运维用：等待队列跑完（HTTP 正常路径不阻塞）。 */
  // ---- K3 知识库 UI 需要的集合/源管理 ----

  app.get('/api/kb/collections', async (request) => {
    const { store } = ensureReady();
    const scope = scopeFor(request, 'read');
    const rows = handle!.sqlite.prepare(
      `SELECT c.id, c.name, c.description, c.created_at AS createdAt, a.team_id AS teamId
       ${scopedCollections} ORDER BY c.created_at ASC`,
    ).all(scope) as KbCollectionRow[];
    return {
      items: rows.map((row) => ({ ...row, stats: store.stats(row.id) })),
    };
  });

  app.post('/api/kb/collections', async (request) => {
    const parsed = CollectionBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '集合参数不合法');
    return writeCollection(request, parsed.data.name, { description: parsed.data.description });
  });

  app.delete('/api/kb/collections/:id', async (request) => {
    const { store } = ensureReady();
    const { id } = request.params as { id: string };
    requireCollection(id, scopeFor(request, 'delete'));
    for (const source of store.listSources(id)) {
      if (source.status !== 'deleted') store.deleteSource(source.id);
    }
    handle!.sqlite.prepare('DELETE FROM kb_collections WHERE id = ?').run(id);
    return { ok: true, id };
  });

  app.get('/api/kb/sources', async (request) => {
    const { store } = ensureReady();
    const { collection } = request.query as { collection?: string };
    if (!collection) throw appError('VALIDATION_ERROR', 'collection 必填');
    const collectionId = readNamedCollection(collection, scopeFor(request, 'read'));
    return { collectionId, items: store.listSources(collectionId) };
  });

  app.post('/api/kb/sources/:id/retry', async (request) => {
    const { store, queue } = ensureReady();
    const { id } = request.params as { id: string };
    const source = handle!.sqlite
      .prepare('SELECT id, collection_id AS collectionId FROM kb_sources WHERE id = ?')
      .get(id) as { id: string; collectionId: string } | undefined;
    if (!source) throw appError('NOT_FOUND', 'source 不存在');
    requireCollection(source.collectionId, scopeFor(request, 'write'));
    store.markSource(source.id, 'pending');
    const jobId = queue.enqueue(source.id);
    queue.kick();
    return { ok: true, id: source.id, jobId, collectionId: source.collectionId };
  });

  /** 浏览器无法提供服务器绝对路径：上传字节落盘后交给 ingest 走同一条索引链路。 */
  app.post('/api/kb/upload', async (request) => {
    const { store, queue } = ensureReady();
    const { collection } = request.query as { collection?: string };
    const name = String(request.headers['x-file-name'] ?? '').trim();
    if (!collection) throw appError('VALIDATION_ERROR', 'collection 必填');
    if (!name || /[\\/]/.test(name) || name.includes('\0')) throw appError('VALIDATION_ERROR', '文件名不合法');

    // 服务端白名单校验：客户端限制可被绕过，这里必须同规则再拦一次。
    const ext = name.toLowerCase().slice(name.lastIndexOf('.'));
    if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
      throw appError(
        'VALIDATION_ERROR',
        `不支持的文件类型 ${ext || '(无扩展名)'}；允许：${[...ALLOWED_UPLOAD_EXTENSIONS].join(' ')}`,
      );
    }
    const body = request.body as Buffer | undefined;
    if (!body || body.length === 0) throw appError('VALIDATION_ERROR', '文件为空');
    if (body.length > MAX_UPLOAD_BYTES) throw appError('VALIDATION_ERROR', '文件超过 20MB 限制');
    const collectionId = writeCollection(request, collection, { reuseVisible: true }).id;
    const dir = uploadDir();
    const target = join(dir, `${randomUUID()}-${name}`);
    writeFileSync(target, request.body as Buffer);
    const summary = ingestFiles(handle!, store, queue, collectionId, [target]);
    queue.kick();
    return { collectionId, path: target, ...summary, queue: queue.status() };
  });
  app.post('/api/kb/drain', async () => {
    const { queue } = ensureReady();
    const processed = await queue.drain();
    return { processed, queue: queue.status() };
  });
}

/** 与服务端一致的 20MB 上限。 */
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** 上传白名单（与 UI 提示一致）：文本/代码/PDF/DOCX。 */
const ALLOWED_UPLOAD_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.json',
  '.csv',
  '.pdf',
  '.docx',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.sql',
  '.yml',
  '.yaml',
]);

const CollectionBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional(),
});

/** 浏览器上传落盘目录（K3 UI 用）：`~/.daex/kb/uploads`，可用 DAEX_KB_UPLOAD_DIR 覆盖。 */
function uploadDir(): string {
  const dir = process.env['DAEX_KB_UPLOAD_DIR']?.trim() || join(homedir(), '.daex', 'kb', 'uploads');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 引用定位：正文偏移（indexOf 失败按 ordinal 估算）+ 页码（按 \f 计算）。 */
export function citationFor(body: string, chunkText: string, ordinal: number): { charOffset: number; page?: number } {
  const found = body.indexOf(chunkText);
  const charOffset = found >= 0 ? found : Math.min(body.length, ordinal * 800);
  const page = body.includes('\f') ? body.slice(0, charOffset).split('\f').length : undefined;
  return { charOffset, ...(page === undefined ? {} : { page }) };
}

/** 给 FTS 命中补引用：源文件路径 / 页码 / 正文偏移 / 片段。 */
function enrichHits(
  db: DbHandle,
  hits: Array<{ documentId: string; chunkId: string; title: string; body: string; rank: number }>,
): Array<{
  documentId: string;
  chunkId: string;
  title: string;
  body: string;
  rank: number;
  citation: { sourcePath: string; page?: number; charOffset: number; snippet: string };
}> {
  return hits.map((hit) => {
    const row = db.sqlite
      .prepare(
        'SELECT d.body AS body, s.path AS sourcePath, c.text AS chunkText, c.ordinal AS ordinal' +
          ' FROM kb_documents d JOIN kb_sources s ON s.id = d.source_id JOIN kb_chunks c ON c.id = ?' +
          ' WHERE d.id = ?',
      )
      .get(hit.chunkId, hit.documentId) as
      | { body: string; sourcePath: string; chunkText: string; ordinal: number }
      | undefined;
    const citation = citationFor(row?.body ?? hit.body, row?.chunkText ?? hit.body, row?.ordinal ?? 0);
    return {
      ...hit,
      citation: { sourcePath: row?.sourcePath ?? '', ...citation, snippet: hit.body.slice(0, 200) },
    };
  });
}
