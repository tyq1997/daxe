import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chunkText, DEFAULT_CHUNK_OPTIONS, hashText, type Chunk } from './chunk.ts';
import { classifyKind, extractText, inferTitle } from './extract.ts';
import type { DbHandle } from '../../db/client.ts';
import type { KbStore } from './store.ts';

export interface IngestSummary {
  scanned: number;
  enqueued: number;
  skippedUnchanged: number;
  unsupported: number;
}

export interface QueueItem {
  jobId: string;
  sourceId: string;
}

export interface QueueStatus {
  queued: number;
  running: number;
  done: number;
  failed: number;
}

/** 跳过的目录：不把依赖、构建产物、数据目录吃进知识库。 */
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.data',
  'dist',
  'build',
  'coverage',
  '.turbo',
  '.next',
]);

const MAX_FILE_BYTES = 8 * 1024 * 1024;

/** 递归收集文件；超过大小上限的跳过并计入 unsupported。 */
export function collectFiles(root: string): { files: string[]; tooLarge: string[] } {
  const files: string[] = [];
  const tooLarge: string[] = [];

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const full = join(dir, entry.name);
      if (statSync(full).size > MAX_FILE_BYTES) {
        tooLarge.push(full);
        continue;
      }
      files.push(full);
    }
  };

  walk(resolve(root));
  return { files, tooLarge };
}

/**
 * 索引队列。
 *
 * 设计：DB 里 `kb_index_jobs` 是事实来源，内存里只保存待处理 id 的 FIFO。
 * 这样进程崩溃后遗留的 `queued` 作业可以在下次启动被重新扫描（`recover()`），
 * 而不是永久卡在 running。
 */
export class KbIndexQueue {
  private readonly pending: QueueItem[] = [];
  private readonly handle: DbHandle;
  private readonly store: KbStore;
  private drainPromise: Promise<void> | null = null;

  constructor(handle: DbHandle, store: KbStore) {
    this.handle = handle;
    this.store = store;
  }

  enqueue(sourceId: string): string {
    const jobId = randomUUID();
    this.handle.sqlite
      .prepare('INSERT INTO kb_index_jobs (id, source_id, status) VALUES (?, ?, ?)')
      .run(jobId, sourceId, 'queued');
    this.pending.push({ jobId, sourceId });
    return jobId;
  }

  /** 把上次进程遗留的 queued/running 作业重新入队。 */
  recover(): number {
    const rows = this.handle.sqlite
      .prepare("SELECT id, source_id FROM kb_index_jobs WHERE status IN ('queued', 'running')")
      .all() as { id: string; source_id: string }[];
    for (const row of rows) {
      this.handle.sqlite
        .prepare("UPDATE kb_index_jobs SET status = 'queued', updated_at = ? WHERE id = ?")
        .run(new Date().toISOString(), row.id);
      this.pending.push({ jobId: row.id, sourceId: row.source_id });
    }
    return rows.length;
  }

  /** 触发后台处理（不 await）；测试里用 drain() 等确定结果。 */
  kick(): void {
    if (this.drainPromise) return;
    this.drainPromise = this.drain()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.drainPromise = null;
      });
  }

  /** 串行处理所有待办；返回处理条数。 */
  async drain(): Promise<number> {
    let processed = 0;
    while (this.pending.length > 0) {
      const item = this.pending.shift()!;
      await this.processOne(item);
      processed += 1;
    }
    return processed;
  }

  private async processOne(item: QueueItem): Promise<void> {
    const mark = (status: string, error: string | null = null) => {
      this.handle.sqlite
        .prepare(
          'UPDATE kb_index_jobs SET status = ?, attempts = attempts + 1, error = ?, updated_at = ? WHERE id = ?',
        )
        .run(status, error, new Date().toISOString(), item.jobId);
    };

    const source = this.handle.sqlite
      .prepare('SELECT * FROM kb_sources WHERE id = ?')
      .get(item.sourceId) as
      | { id: string; collection_id: string; path: string; content_hash: string }
      | undefined;
    if (!source) {
      mark('failed', 'source 已被删除');
      return;
    }

    mark('running');
    this.store.markSource(source.id, 'indexing');

    try {
      const extracted = await extractText(source.path);
      if (extracted.error) {
        // 格式不支持 vs 解析失败：前者不算故障，避免把「没装解析器」当错误刷告警。
        if (extracted.kind === 'unsupported' || !extracted.text) {
          this.store.markSource(source.id, 'unsupported', extracted.error);
          mark('done');
          return;
        }
        this.store.markSource(source.id, 'failed', extracted.error);
        mark('failed', extracted.error);
        return;
      }

      const chunks: Chunk[] = chunkText(extracted.text, DEFAULT_CHUNK_OPTIONS);
      const title = inferTitle(source.path, extracted.text);
      if (chunks.length === 0) {
        this.store.markSource(source.id, 'unsupported', '文件没有可索引的文本内容');
        mark('done');
        return;
      }

      this.store.indexDocument({
        collectionId: source.collection_id,
        sourceId: source.id,
        title,
        body: extracted.text,
        chunks,
      });
      this.store.markSource(source.id, 'indexed');
      mark('done');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.store.markSource(source.id, 'failed', message);
      mark('failed', message);
    }
  }

  status(): QueueStatus {
    const rows = this.handle.sqlite
      .prepare('SELECT status, COUNT(*) AS n FROM kb_index_jobs GROUP BY status')
      .all() as { status: string; n: number }[];
    const map = new Map(rows.map((r) => [r.status, r.n]));
    const get = (k: string) => map.get(k) ?? 0;
    return { queued: get('queued'), running: get('running'), done: get('done'), failed: get('failed') };
  }
}

/**
 * 摄取入口：扫描目录 → 逐文件算 hash → 仅内容变化的入队。
 *
 * 增量重建的核心就在 `upsertSource().changed`：hash 相同直接跳过，
 * 不重复解析、不重写 chunks，也不会让 FTS 抖动。
 */
export function ingestFiles(
  handle: DbHandle,
  store: KbStore,
  queue: KbIndexQueue,
  collectionId: string,
  files: string[],
): IngestSummary {
  let enqueued = 0;
  let skippedUnchanged = 0;
  let unsupported = 0;

  for (const file of files) {
    const buffer = readFileSync(file);
    const contentHash = hashText(buffer.toString('base64'));
    const kind = classifyKind(file);
    const stat = statSync(file);

    const { id, changed } = store.upsertSource({
      collectionId,
      path: file,
      kind,
      sizeBytes: stat.size,
      contentHash,
      mtimeMs: Math.round(stat.mtimeMs),
    });

    if (!changed) {
      skippedUnchanged += 1;
      continue;
    }
    if (kind === 'unsupported') {
      store.markSource(id, 'unsupported', `暂不支持的文件类型：${extname(file) || basename(file)}`);
      unsupported += 1;
      continue;
    }
    queue.enqueue(id);
    enqueued += 1;
  }

  return { scanned: files.length, enqueued, skippedUnchanged, unsupported };
}

/** 把相对路径转成稳定展示用路径（Windows 反斜杠统一为 /）。 */
export function normalizePath(root: string, file: string): string {
  return relative(root, file).replace(/\\/g, '/');
}