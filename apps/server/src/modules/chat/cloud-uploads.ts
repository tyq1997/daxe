import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import type { CloudChatIdentity } from './cloud-service.ts';

export const CLOUD_UPLOAD_CHUNK_SIZE = 256 * 1024;
export const CLOUD_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
export const CLOUD_UPLOAD_MAX_PER_TURN = 4;

export interface CloudAttachmentMeta {
  id: string;
  name: string;
  type: string;
  size: number;
  sha256: string;
}

export interface CloudUploadRow {
  id: string;
  threadId: string;
  userId: string;
  name: string;
  type: string;
  size: number;
  sha256: string;
  received: number;
  status: 'uploading' | 'complete';
  createdAt: string;
  updatedAt: string;
}

const UPLOAD_ID_RE = /^upl_[a-f0-9-]{36}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
// eslint-disable-next-line no-control-regex -- filenames must not contain control characters
const SAFE_FILENAME_RE = /^[^/\\:\x00-\x1f<>|?*"]+$/;

function uploadRootFor(handle: DbHandle): string {
  const dbPath = (handle as { path?: string }).path;
  if (dbPath && dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
    return join(dirname(dbPath), 'cloud-chat-uploads');
  }
  return join(tmpdir(), 'daex-cloud-chat-uploads');
}

function sanitizeName(raw: string): string {
  const trimmed = basename(raw.trim()).slice(0, 180);
  if (!trimmed || !SAFE_FILENAME_RE.test(trimmed)) {
    throw appError('VALIDATION_ERROR', '附件文件名不合法');
  }
  return trimmed;
}

export class CloudChatUploads {
  private readonly handle: DbHandle;
  private readonly root: string;
  private readonly now: () => number;

  constructor(handle: DbHandle, options: { root?: string; now?: () => number } = {}) {
    this.handle = handle;
    this.root = options.root ?? uploadRootFor(handle);
    this.now = options.now ?? (() => Date.now());
    this.ensureTable();
  }

  private ensureTable(): void {
    this.handle.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS chat_cloud_uploads (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        received INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'uploading',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_cloud_uploads_thread
        ON chat_cloud_uploads (thread_id, user_id);
    `);
  }

  private payloadPath(id: string): string {
    return join(this.root, id, 'payload.bin');
  }

  private requireOwnedRow(identity: CloudChatIdentity, uploadId: string): CloudUploadRow {
    if (!UPLOAD_ID_RE.test(uploadId)) throw appError('NOT_FOUND', '上传任务不存在');
    const row = this.handle.sqlite
      .prepare(
        `SELECT id, thread_id AS threadId, user_id AS userId, name, type,
                size, sha256, received, status, created_at AS createdAt, updated_at AS updatedAt
           FROM chat_cloud_uploads WHERE id = ?`,
      )
      .get(uploadId) as CloudUploadRow | undefined;
    if (!row || row.userId !== identity.userId) {
      throw appError('NOT_FOUND', '上传任务不存在或无权访问');
    }
    return row;
  }

  async init(
    identity: CloudChatIdentity,
    threadId: string,
    input: { name: string; type: string; size: number; sha256: string },
  ): Promise<{
    upload: {
      id: string;
      threadId: string;
      name: string;
      type: string;
      size: number;
      sha256: string;
      received: number;
      complete: boolean;
    };
    chunkSize: number;
  }> {
    const name = sanitizeName(input.name);
    const type = (input.type.trim() || 'application/octet-stream').slice(0, 160);
    const size = Math.floor(input.size);
    const sha256 = input.sha256.trim().toLowerCase();
    if (!Number.isFinite(size) || size <= 0 || size > CLOUD_UPLOAD_MAX_BYTES) {
      throw appError('VALIDATION_ERROR', '单个附件大小需在 1 B 到 20 MB 之间');
    }
    if (!SHA256_RE.test(sha256)) {
      throw appError('VALIDATION_ERROR', '附件 sha256 校验值格式无效');
    }

    const id = `upl_${randomUUID()}`;
    const nowIso = new Date(this.now()).toISOString();
    await mkdir(join(this.root, id), { recursive: true });
    const fh = await open(this.payloadPath(id), 'w');
    await fh.close();

    this.handle.sqlite
      .prepare(
        `INSERT INTO chat_cloud_uploads
           (id, thread_id, user_id, name, type, size, sha256, received, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'uploading', ?, ?)`,
      )
      .run(id, threadId, identity.userId, name, type, size, sha256, nowIso, nowIso);

    return {
      upload: {
        id,
        threadId,
        name,
        type,
        size,
        sha256,
        received: 0,
        complete: false,
      },
      chunkSize: CLOUD_UPLOAD_CHUNK_SIZE,
    };
  }

  async appendChunk(
    identity: CloudChatIdentity,
    uploadId: string,
    input: { offset: number; data: string },
  ): Promise<{ upload: { id: string; received: number; size: number; complete: boolean } }> {
    const row = this.requireOwnedRow(identity, uploadId);
    if (row.status === 'complete') {
      return {
        upload: { id: row.id, received: row.size, size: row.size, complete: true },
      };
    }
    const offset = Math.floor(input.offset);
    if (!Number.isFinite(offset) || offset < 0 || offset > row.received) {
      throw appError('CONFLICT', '分片偏移量不连续，请重新上传');
    }
    const bytes = Buffer.from(input.data, 'base64');
    if (bytes.length === 0 || offset + bytes.length > row.size) {
      throw appError('VALIDATION_ERROR', '分片数据无效或超出声明大小');
    }
    const path = this.payloadPath(row.id);
    const fh = await open(path, 'r+');
    try {
      await fh.write(bytes, 0, bytes.length, offset);
    } finally {
      await fh.close();
    }
    const received = Math.max(row.received, offset + bytes.length);
    const nowIso = new Date(this.now()).toISOString();
    this.handle.sqlite
      .prepare('UPDATE chat_cloud_uploads SET received = ?, updated_at = ? WHERE id = ?')
      .run(received, nowIso, row.id);
    return {
      upload: {
        id: row.id,
        received,
        size: row.size,
        complete: received >= row.size,
      },
    };
  }

  async complete(
    identity: CloudChatIdentity,
    uploadId: string,
  ): Promise<{ file: CloudAttachmentMeta }> {
    const row = this.requireOwnedRow(identity, uploadId);
    if (row.status === 'complete') {
      return {
        file: {
          id: row.id,
          name: row.name,
          type: row.type,
          size: row.size,
          sha256: row.sha256,
        },
      };
    }
    if (row.received !== row.size) {
      throw appError('CONFLICT', '附件尚未上传完整，请重试');
    }
    const path = this.payloadPath(row.id);
    let data: Buffer;
    try {
      const info = await stat(path);
      if (info.size !== row.size) throw new Error('size mismatch');
      data = await readFile(path);
    } catch {
      throw appError('CONFLICT', '附件临时文件丢失或大小不匹配，请重新上传');
    }
    const actualHash = createHash('sha256').update(data).digest('hex');
    if (actualHash !== row.sha256) {
      throw appError('VALIDATION_ERROR', '附件校验失败，请重新上传');
    }
    const nowIso = new Date(this.now()).toISOString();
    this.handle.sqlite
      .prepare("UPDATE chat_cloud_uploads SET status = 'complete', updated_at = ? WHERE id = ?")
      .run(nowIso, row.id);
    return {
      file: {
        id: row.id,
        name: row.name,
        type: row.type,
        size: row.size,
        sha256: row.sha256,
      },
    };
  }

  async remove(identity: CloudChatIdentity, uploadId: string): Promise<void> {
    const row = this.requireOwnedRow(identity, uploadId);
    this.handle.sqlite.prepare('DELETE FROM chat_cloud_uploads WHERE id = ?').run(row.id);
    await rm(join(this.root, row.id), { recursive: true, force: true }).catch(() => undefined);
  }

  resolveForTurn(
    identity: CloudChatIdentity,
    threadId: string,
    attachmentIds: readonly string[],
  ): CloudAttachmentMeta[] {
    if (attachmentIds.length === 0) return [];
    if (attachmentIds.length > CLOUD_UPLOAD_MAX_PER_TURN) {
      throw appError('VALIDATION_ERROR', `单次最多附带 ${CLOUD_UPLOAD_MAX_PER_TURN} 个附件`);
    }
    const unique = [...new Set(attachmentIds)];
    return unique.map((uploadId) => {
      const row = this.requireOwnedRow(identity, uploadId);
      if (row.threadId !== threadId) {
        throw appError('FORBIDDEN', '附件不属于当前会话');
      }
      if (row.status !== 'complete') {
        throw appError('CONFLICT', '附件尚未上传完成，请稍后重试');
      }
      return {
        id: row.id,
        name: row.name,
        type: row.type,
        size: row.size,
        sha256: row.sha256,
      };
    });
  }

  async readForBridge(
    deviceId: string,
    threadId: string,
    uploadId: string,
  ): Promise<{ file: CloudAttachmentMeta & { dataBase64: string } }> {
    if (!UPLOAD_ID_RE.test(uploadId)) throw appError('NOT_FOUND', '附件不存在');
    const row = this.handle.sqlite
      .prepare(
        `SELECT u.id, u.thread_id AS threadId, u.user_id AS userId, u.name, u.type,
                u.size, u.sha256, u.received, u.status, u.created_at AS createdAt, u.updated_at AS updatedAt
           FROM chat_cloud_uploads u
           JOIN chat_cloud_threads t ON t.id = u.thread_id
          WHERE u.id = ? AND u.thread_id = ? AND t.target_device_id = ?`,
      )
      .get(uploadId, threadId, deviceId) as CloudUploadRow | undefined;
    if (!row || row.status !== 'complete') {
      throw appError('NOT_FOUND', '附件不存在或未就绪');
    }
    let data: Buffer;
    try {
      data = await readFile(this.payloadPath(row.id));
    } catch {
      throw appError('NOT_FOUND', '附件文件已过期或丢失');
    }
    return {
      file: {
        id: row.id,
        name: row.name,
        type: row.type,
        size: row.size,
        sha256: row.sha256,
        dataBase64: data.toString('base64'),
      },
    };
  }

  async readForUser(
    identity: CloudChatIdentity,
    uploadId: string,
  ): Promise<{ file: CloudAttachmentMeta; threadId: string; bytes: Buffer }> {
    const row = this.requireOwnedRow(identity, uploadId);
    if (row.status !== 'complete') {
      throw appError('NOT_FOUND', '附件尚未上传完成');
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(this.payloadPath(row.id));
    } catch {
      throw appError('NOT_FOUND', '附件文件已过期或丢失');
    }
    return {
      threadId: row.threadId,
      file: {
        id: row.id,
        name: row.name,
        type: row.type,
        size: row.size,
        sha256: row.sha256,
      },
      bytes,
    };
  }
}
