import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { homedir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/**
 * Issue 附件存储（M1-4）。
 *
 * - 根目录：`~/.daex/attachments`（可用 `DAEX_ATTACHMENTS_DIR` 覆盖；测试注入 temp）
 * - 限制：单文件 20 MB（`MAX_ATTACHMENT_BYTES`）
 * - 白名单：图片/PDF/纯文本/Markdown/zip；**扩展名 + MIME 双重校验**
 * - 落盘：`<uuid><ext>` 存字节，`<uuid>.meta.json` 存原始 name/mime/createdAt，
 *   列表与下载都用原始文件名（不再暴露 UUID）
 *
 * 鉴权口径（与项目一致）：上传/删除是写操作，走全局 `x-daex-token`；
 * 列表/下载是 GET，按项目约定不校验 token（同源页面使用）。如需强鉴权，后续加
 * issue 级访问校验或带签名的下载 URL。
 */

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** 扩展名 → 允许的 MIME（客户端给的 type 必须命中其一）。 */
export const ATTACHMENT_WHITELIST: Record<string, readonly string[]> = {
  '.png': ['image/png'],
  '.jpg': ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  '.gif': ['image/gif'],
  '.webp': ['image/webp'],
  '.pdf': ['application/pdf'],
  '.txt': ['text/plain'],
  '.md': ['text/markdown', 'text/plain'],
  '.zip': ['application/zip', 'application/x-zip-compressed'],
};

export interface AttachmentMeta {
  id: string;
  issueId: string;
  name: string;
  ext: string;
  mime: string;
  size: number;
  createdAt: string;
}

export class AttachmentError extends Error {
  readonly code: 'UNSUPPORTED_TYPE' | 'TOO_LARGE' | 'INVALID_NAME' | 'NOT_FOUND';
  constructor(code: AttachmentError['code'], message: string) {
    super(message);
    this.name = 'AttachmentError';
    this.code = code;
  }
}

/** 扩展名白名单校验；返回规范化的 ext（小写）或抛可读错误。 */
export function validateAttachmentName(name: string, mime?: string): string {
  const safe = name.trim();
  if (!safe || safe.includes('\0') || /[\\/]/.test(safe) || safe === '.' || safe === '..') {
    throw new AttachmentError('INVALID_NAME', `文件名不合法：${name}`);
  }
  const ext = extname(safe).toLowerCase();
  const allowed = ATTACHMENT_WHITELIST[ext];
  if (!allowed) {
    throw new AttachmentError(
      'UNSUPPORTED_TYPE',
      `不支持的文件类型 ${ext || '(无扩展名)'}：仅允许 ${Object.keys(ATTACHMENT_WHITELIST).join(' / ')}`,
    );
  }
  if (mime && mime.trim() && !allowed.includes(mime.trim().toLowerCase())) {
    throw new AttachmentError('UNSUPPORTED_TYPE', `文件类型不匹配：${ext} 不接受 ${mime}`);
  }
  return ext;
}

/** 校验大小；超限抛 TOO_LARGE（路由层映射成 413）。 */
export function validateAttachmentSize(size: number): void {
  if (!Number.isFinite(size) || size <= 0) {
    throw new AttachmentError('INVALID_NAME', '空文件或大小非法');
  }
  if (size > MAX_ATTACHMENT_BYTES) {
    throw new AttachmentError(
      'TOO_LARGE',
      `附件超过 20 MB 限制（当前 ${(size / 1024 / 1024).toFixed(1)} MB）`,
    );
  }
}

export function attachmentsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env['DAEX_ATTACHMENTS_DIR']?.trim() || join(homedir(), '.daex', 'attachments');
}

/** 单 issue 的目录（issueId 只允许安全字符，避免穿越）。 */
export function issueDir(root: string, issueId: string): string {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(issueId)) {
    throw new AttachmentError('INVALID_NAME', `issueId 不合法：${issueId}`);
  }
  return join(root, issueId);
}

const META_SUFFIX = '.meta.json';

export class AttachmentStore {
  readonly root: string;

  constructor(root: string = attachmentsRoot()) {
    this.root = resolve(root);
  }

  private dir(issueId: string): string {
    const dir = issueDir(this.root, issueId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private readMeta(dir: string, file: string): AttachmentMeta | null {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')) as AttachmentMeta;
      if (!parsed?.id || !parsed?.name) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /** 写入流 + 元数据 sidecar；超限时删除半成品并抛 TOO_LARGE。 */
  async save(
    issueId: string,
    name: string,
    mime: string,
    data: NodeJS.ReadableStream,
    declaredSize = 0,
  ): Promise<AttachmentMeta> {
    validateAttachmentSize(declaredSize || 1);
    const ext = validateAttachmentName(name, mime);
    const dir = this.dir(issueId);
    const id = randomUUID();
    const blob = join(dir, `${id}${ext}`);
    const metaFile = join(dir, `${id}${META_SUFFIX}`);
    let size = 0;

    const counter = new Transform({
      transform(chunk: Buffer, _enc: string, cb: (error?: Error | null, data?: Buffer) => void) {
        size += chunk.length;
        if (size > MAX_ATTACHMENT_BYTES) {
          cb(new AttachmentError('TOO_LARGE', '附件超过 20 MB 限制'));
          return;
        }
        cb(null, chunk);
      },
    });

    const meta: AttachmentMeta = {
      id,
      issueId,
      name,
      ext,
      mime: mime || 'application/octet-stream',
      size: 0,
      createdAt: new Date().toISOString(),
    };

    try {
      await pipeline(data, counter, createWriteStream(blob));
      validateAttachmentSize(size);
      meta.size = size;
      writeFileSync(metaFile, JSON.stringify(meta), 'utf8');
    } catch (error) {
      await rm(blob, { force: true });
      await rm(metaFile, { force: true });
      if (error instanceof AttachmentError) throw error;
      throw new AttachmentError('INVALID_NAME', `写入附件失败：${(error as Error).message}`);
    }
    return meta;
  }

  async list(issueId: string): Promise<AttachmentMeta[]> {
    const dir = issueDir(this.root, issueId);
    if (!existsSync(dir)) return [];
    const out: AttachmentMeta[] = [];
    for (const file of await readdirSync(dir)) {
      if (!file.endsWith(META_SUFFIX)) continue;
      const meta = this.readMeta(dir, file);
      if (!meta) continue;
      const blob = join(dir, `${meta.id}${meta.ext}`);
      if (!existsSync(blob)) continue;
      meta.size = (await stat(blob)).size;
      out.push(meta);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async remove(issueId: string, attachmentId: string): Promise<void> {
    if (!/^[A-Za-z0-9-]{8,64}$/.test(attachmentId)) {
      throw new AttachmentError('INVALID_NAME', 'attachmentId 不合法');
    }
    const dir = issueDir(this.root, issueId);
    if (!existsSync(dir)) return;
    const metaName = `${attachmentId}${META_SUFFIX}`;
    const meta = this.readMeta(dir, metaName);
    if (!meta) throw new AttachmentError('NOT_FOUND', '附件不存在');
    await rm(join(dir, `${meta.id}${meta.ext}`), { force: true });
    await rm(join(dir, metaName), { force: true });
  }

  /** 下载：返回字节路径与原始文件名；拒绝穿越。 */
  lookup(issueId: string, attachmentId: string): { file: string; meta: AttachmentMeta } | null {
    if (!/^[A-Za-z0-9-]{8,64}$/.test(attachmentId)) return null;
    const dir = issueDir(this.root, issueId);
    if (!existsSync(dir)) return null;
    const meta = this.readMeta(dir, `${attachmentId}${META_SUFFIX}`);
    if (!meta) return null;
    const file = resolve(dir, `${meta.id}${meta.ext}`);
    if (!file.startsWith(dir + sep)) return null;
    return { file, meta };
  }
}

/** 路由：POST 上传（application/octet-stream + x-file-name/mime）、GET 列表、GET 下载、DELETE。 */
export function registerAttachmentRoutes(app: FastifyInstance, store: AttachmentStore = new AttachmentStore()): void {

  const fail = (reply: FastifyReply, error: unknown): void => {
    if (!(error instanceof AttachmentError)) {
      reply.status(500).send({ error: { code: 'INTERNAL', message: (error as Error).message } });
      return;
    }
    const status =
      error.code === 'TOO_LARGE'
        ? 413
        : error.code === 'UNSUPPORTED_TYPE'
          ? 415
          : error.code === 'NOT_FOUND'
            ? 404
            : 400;
    reply.status(status).send({ error: { code: error.code, message: error.message } });
  };

  app.post('/api/issues/:id/attachments', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as { id: string };
    const name = String(request.headers['x-file-name'] ?? '').trim();
    const mime = String(request.headers['x-file-mime'] ?? '').trim();
    // 复用全局 octet-stream parser（KB 上传，TAN-9898 注册）解析出的 Buffer；
    // 没有 Buffer 时回退到原始流（兼容未注册 parser 的场景）。
    const parsed = Buffer.isBuffer(request.body) ? request.body : null;
    const length = parsed?.length ?? Number(request.headers['content-length'] ?? 0);
    try {
      if (length > MAX_ATTACHMENT_BYTES) {
        throw new AttachmentError('TOO_LARGE', '附件超过 20 MB 限制');
      }
      const source = parsed ? Readable.from(parsed) : request.raw;
      const meta = await store.save(id, name, mime, source, length);
      return reply.status(201).send(meta);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/issues/:id/attachments', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as { id: string };
    try {
      return reply.send({ items: await store.list(id) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/issues/:id/attachments/:attachmentId', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id, attachmentId } = request.params as { id: string; attachmentId: string };
    const found = store.lookup(id, attachmentId);
    if (!found) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '附件不存在' } });
    const encoded = encodeURIComponent(found.meta.name);
    return reply
      .type(found.meta.mime)
      .header('content-disposition', `attachment; filename*=UTF-8''${encoded}`)
      .send(createReadStream(found.file));
  });

  app.delete('/api/issues/:id/attachments/:attachmentId', async (request, reply) => {
    const { id, attachmentId } = request.params as { id: string; attachmentId: string };
    try {
      await store.remove(id, attachmentId);
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });
}
