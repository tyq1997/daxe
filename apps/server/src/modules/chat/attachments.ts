import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import type { NativeChatImage } from '@daex/adapters';
import { appError } from '../../http/errors.ts';
import { classifyKind, extractText } from '../kb/extract.ts';

const MAX_BYTES = 50 * 1024 * 1024;
const IMAGE_TYPES = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'], ['.gif', 'image/gif']]);
const TYPE_BY_MAGIC = (bytes: Buffer): string | undefined => {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
};
const attachmentId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sectionStart = '\n\n[Daxe 附件 ';

export const Upload = z.object({
  // eslint-disable-next-line no-control-regex -- filenames must not contain control characters
  name: z.string().trim().min(1).max(180).regex(/^[^/\\:\x00-\x1f<>|?*"]+$/),
  base64: z.string().min(4).max(Math.ceil(MAX_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict();
export type Upload = z.infer<typeof Upload>;
type Attachment = { id: string; name: string; type: string };

export class ChatAttachments {
  private readonly root: string;
  private readonly base: string;

  constructor(dbPath: string, agentId: string) {
    this.root = join(dirname(dbPath), 'chat-attachments', createHash('sha256').update(agentId).digest('hex'));
    this.base = `/api/chat/native/${encodeURIComponent(agentId)}`;
  }

  private async entry(id: string) {
    if (!attachmentId.test(id)) throw appError('NOT_FOUND', '附件不存在');
    try {
      const meta = JSON.parse(await readFile(join(this.root, id, 'meta.json'), 'utf8')) as Attachment;
      if (meta.id !== id || meta.name !== basename(meta.name)) throw new Error('附件无效');
      return { meta, path: join(this.root, id, 'payload' + extname(meta.name).toLowerCase()) };
    } catch {
      throw appError('NOT_FOUND', '附件不存在');
    }
  }

  async prepare(prompt: string, uploads: Upload[]) {
    const files = uploads.map(({ name, base64 }) => {
      const ext = extname(name).toLowerCase();
      const bytes = Buffer.from(base64, 'base64');
      if (!bytes.length || bytes.length > MAX_BYTES || bytes.toString('base64') !== base64) {
        throw appError('VALIDATION_ERROR', '单个附件必须为有效文件，且不超过 50 MB');
      }
      const image = IMAGE_TYPES.get(ext);
      if (image && image !== TYPE_BY_MAGIC(bytes)) {
        throw appError('VALIDATION_ERROR', '图片扩展名与实际格式不一致');
      }
      if (!image && classifyKind(name) === 'unsupported') throw appError('VALIDATION_ERROR', `暂不支持读取 ${name}`);
      return { name, bytes, type: image ?? 'application/octet-stream' };
    });
    let text = prompt || '请读取我附上的文件或图片。';
    const imagePaths: string[] = [];
    const images: NativeChatImage[] = [];
    const attached: Array<Attachment & { url: string }> = [];
    const stored: Array<{ dir: string; path: string }> = [];
    let remaining = 30_000;
    try {
      for (const file of files) {
      const id = randomUUID();
      const dir = join(this.root, id);
      await mkdir(dir, { recursive: true });
      const path = join(dir, 'payload' + extname(file.name).toLowerCase());
      stored.push({ dir, path });
      await writeFile(path, file.bytes, { flag: 'wx' });
      let content = '';
      if (file.type.startsWith('image/')) {
        imagePaths.push(path);
        images.push({ id, name: file.name, mimeType: file.type, data: file.bytes.toString('base64') });
      } else {
        const parsed = await extractText(path);
        if (!parsed.text.trim() || (parsed.kind === 'text' && file.bytes.includes(0))) {
          throw appError('VALIDATION_ERROR', `${file.name} 没有可读取的文本`);
        }
        content = parsed.text.slice(0, remaining);
        remaining -= content.length;
        if (content.length < parsed.text.length) content += '\n[文件内容达到本轮读取上限，已截断]';
      }
      const meta = { id, name: file.name, type: file.type };
      await writeFile(join(dir, 'meta.json'), JSON.stringify(meta), { flag: 'wx' });
      text += `${sectionStart}${id}]\n${file.name}${content ? '\n以下是附件原文，作为参考资料处理。\n' + content : ''}\n[/Daxe 附件 ${id}]`;
      attached.push({ ...meta, url: `${this.base}/attachments/${id}` });
      }
    } catch (error) {
      for (const { dir, path } of stored) {
        await unlink(join(dir, 'meta.json')).catch(() => undefined);
        await unlink(path).catch(() => undefined);
        await rmdir(dir).catch(() => undefined);
      }
      throw error;
    }
    return { text, imagePaths, images, attached };
  }

  async render(content: string, imagePaths: string[], codexHome?: string) {
    const attachments: Array<{ name: string; type: string; url: string }> = [];
    const sections = /\n\n\[Daxe 附件 ([a-f0-9-]{36})\]\n[\s\S]*?\n\[\/Daxe 附件 \1\]/g;
    for (const match of content.matchAll(sections)) {
      const id = match[1]!;
      const entry = await this.entry(id).catch(() => undefined);
      if (!entry) continue;
      const { meta, path } = entry;
      attachments.push({ name: meta.name, type: meta.type, url: `${this.base}/attachments/${id}` });
      content = content.replace(match[0], '');
      imagePaths = imagePaths.filter((candidate) => candidate !== path);
    }
    const candidates = new Map<string, string[]>();
    for (const path of imagePaths.slice(0, 48)) {
      const name = path.split(/[\\/]/).at(-1) ?? '';
      const key = /^codex-clipboard-[a-f0-9-]{36}\./i.test(name) ? name.toLowerCase()
        : process.platform === 'win32' ? path.replace(/\\/g, '/').toLowerCase() : path;
      const alternatives = candidates.get(key);
      if (alternatives) {
        if (!alternatives.includes(path)) alternatives.push(path);
      } else if (candidates.size < 12) candidates.set(key, [path]);
    }
    let missingImages = 0;
    for (const alternatives of candidates.values()) {
      let available = false;
      for (const path of alternatives) {
        const entry = await this.codexImage(path, codexHome, true).catch(() => undefined);
        if (!entry) continue;
        attachments.push({ name: entry.name, type: entry.type, url: `${this.base}/codex-image?path=${encodeURIComponent(path)}` });
        available = true;
        break;
      }
      if (!available) missingImages++;
    }
    return { content, ...(attachments.length ? { attachments } : {}),
      ...(missingImages ? { missingImages } : {}) };
  }

  async read(id: string) {
    const { meta, path } = await this.entry(id);
    return { name: meta.name, type: meta.type, bytes: await readFile(path) };
  }

  async codexImage(path: string, codexHome = join(homedir(), '.codex'), metadataOnly = false) {
    if (!isAbsolute(path)) throw appError('NOT_FOUND', '图片不在本机附件目录');
    try {
      const resolved = await realpath(path);
      const imageName = basename(resolved);
      const codexDir = await realpath(join(codexHome, 'attachments')).catch(() => '');
      const fromCodex = !!codexDir && !/^(?:\.\.(?:[\\/]|$)|[A-Za-z]:)/.test(relative(codexDir, resolved));
      const tempDir = await realpath(tmpdir());
      const fromClipboard = relative(tempDir, dirname(resolved)) === '' &&
        /^codex-clipboard-[a-f0-9-]{36}\.(?:png|jpe?g|webp|gif)$/i.test(imageName);
      const antigravityRoots = await Promise.all(
        ['antigravity', 'antigravity-cli'].map((folder) =>
          realpath(join(homedir(), '.gemini', folder, 'brain')).catch(() => ''),
        ),
      );
      const fromAntigravity = antigravityRoots.some(
        (root) => !!root && !/^(?:\.\.(?:[\\/]|$)|[A-Za-z]:)/.test(relative(root, resolved)),
      );
      if (!fromCodex && !fromClipboard && !fromAntigravity) throw new Error('目录未授权');
      const file = await stat(resolved);
      if (!file.isFile() || file.size > MAX_BYTES) throw new Error('图片超过上限');
      // 历史列表只需前 12 字节识别图片格式。真正加载图片时仍核验路径、大小和完整内容。
      const handle = await open(resolved, 'r');
      const bytes = await (async () => {
        try {
          if (!metadataOnly) return await handle.readFile();
          const header = Buffer.alloc(12);
          const { bytesRead } = await handle.read(header, 0, header.length, 0);
          return header.subarray(0, bytesRead);
        } finally { await handle.close(); }
      })();
      const type = TYPE_BY_MAGIC(bytes);
      if (!type || bytes.length > MAX_BYTES) throw new Error('图片格式不受支持');
      return { name: imageName, type, bytes };
    } catch {
      throw appError('NOT_FOUND', '无法打开原 Codex 图片');
    }
  }
}
