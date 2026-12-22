import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, realpath, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import type { NativeChatImage } from '@daex/adapters';
import { appError } from '../../http/errors.ts';
import { classifyKind, extractText } from '../kb/extract.ts';

const outputSecret = randomBytes(32);
export const outputRevision = createHash('sha256').update(outputSecret).digest('hex');
const MAX_BYTES = 50 * 1024 * 1024;
const IMAGE_TYPES = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'], ['.gif', 'image/gif']]);
const VIDEO_TYPES = new Map([
  ['.mp4', 'video/mp4'], ['.m4v', 'video/mp4'], ['.mov', 'video/quicktime'], ['.webm', 'video/webm'],
  ['.mkv', 'video/x-matroska'], ['.avi', 'video/x-msvideo'], ['.wmv', 'video/x-ms-wmv'], ['.flv', 'video/x-flv'],
  ['.mpg', 'video/mpeg'], ['.mpeg', 'video/mpeg'], ['.3gp', 'video/3gpp'], ['.mts', 'video/mp2t'], ['.m2ts', 'video/mp2t'], ['.ogv', 'video/ogg'],
]);
const TYPE_BY_MAGIC = (bytes: Buffer): string | undefined => {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
};
const attachmentId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sectionStart = '\n\n[Daxe 附件 ';

// eslint-disable-next-line no-control-regex -- filenames must not contain control characters
const FileName = z.string().trim().min(1).max(180).regex(/^[^/\\:\x00-\x1f<>|?*"]+$/);
export const Upload = z.union([
  z.object({
    name: FileName,
    base64: z.string().min(4).max(Math.ceil(MAX_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  }).strict(),
  z.object({ name: FileName, localPath: z.string().min(1).max(32768) }).strict(),
]);
export type Upload = z.infer<typeof Upload>;
type Attachment = { id: string; name: string; type: string; localPath?: string };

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

  async prepare(prompt: string, uploads: Upload[], localVideoAccess = true, allowLocalReferences = false, remoteFileTransfer = false) {
    const files = await Promise.all(uploads.map(async upload => {
      const { name } = upload;
      const ext = extname(name).toLowerCase();
      if ('localPath' in upload) {
        const type = VIDEO_TYPES.get(ext);
        if (!allowLocalReferences || !localVideoAccess) throw appError('FORBIDDEN', '仅本机桌面智能体支持视频文件路径');
        if (!type || !isAbsolute(upload.localPath) || basename(upload.localPath) !== name) {
          throw appError('VALIDATION_ERROR', '本机视频文件路径无效');
        }
        try {
          const path = await realpath(upload.localPath);
          const file = await stat(path);
          if (!file.isFile() || file.size === 0) throw new Error('无有效文件');
          return { name, localPath: path, type, bytes: null };
        } catch { throw appError('VALIDATION_ERROR', '无法读取本机视频，请重新选择原文件'); }
      }
      const bytes = Buffer.from(upload.base64, 'base64');
      if (!bytes.length || bytes.length > MAX_BYTES || bytes.toString('base64') !== upload.base64) {
        throw appError('VALIDATION_ERROR', '单个附件必须为有效文件，且不超过 50 MB');
      }
      const image = IMAGE_TYPES.get(ext);
      if (image && image !== TYPE_BY_MAGIC(bytes)) {
        throw appError('VALIDATION_ERROR', '图片扩展名与实际格式不一致');
      }
      const video = VIDEO_TYPES.get(ext);
      if (!image && !video && classifyKind(name) === 'unsupported' && !localVideoAccess && !remoteFileTransfer) throw appError('VALIDATION_ERROR', `暂不支持读取 ${name}`);
      return { name, bytes, localPath: undefined, type: image ?? video ?? 'application/octet-stream' };
    }));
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
      if (file.bytes) await writeFile(path, file.bytes, { flag: 'wx' });
      let content = '';
      if (file.localPath) {
        content = '本机视频文件路径（JSON 字符串）：' + JSON.stringify(file.localPath) + '\n请直接使用此路径读取或处理原文件。';
      } else if (file.bytes && file.type.startsWith('image/')) {
        imagePaths.push(path);
        images.push({ id, name: file.name, mimeType: file.type, data: file.bytes.toString('base64') });
        if (localVideoAccess) content = '本机图片文件路径（JSON）：' + JSON.stringify(path);
      } else if (file.type.startsWith('video/')) {
        content = localVideoAccess
          ? '视频文件已保存于本机：' + path + '\n可使用本机文件读取或视频处理工具分析该文件。'
          : remoteFileTransfer ? '视频原文件将随本轮插话传输至远端。' : '视频附件已保存到 Daxe 主机。当前远程智能体尚不支持视频文件传输，请告知用户此限制。';
      } else if (file.bytes) {
        const parsed = await extractText(path).catch(() => undefined);
        const readable = parsed?.text.trim() && !(parsed.kind === 'text' && file.bytes.includes(0));
        if (!readable && !localVideoAccess && !remoteFileTransfer) throw appError('VALIDATION_ERROR', file.name + ' 无法由远程智能体读取');
        if (localVideoAccess) content = '本机附件文件路径（JSON 字符串）：' + JSON.stringify(path) + '\n';
        if (readable && parsed) {
          const excerpt = parsed.text.slice(0, remaining);
          remaining -= excerpt.length;
          content += excerpt;
          if (excerpt.length < parsed.text.length) content += '\n[文件内容达到本轮读取上限，已截断]';
        }

      }
      const meta = { id, name: file.name, type: file.type, ...(file.localPath ? { localPath: file.localPath } : {}) };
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

  /** A rejected steer will be uploaded again only when its queued turn starts. */
  async discard(files: readonly { id: string }[]) {
    for (const { id } of files) {
      const entry = await this.entry(id).catch(() => undefined);
      if (!entry) continue;
      await unlink(entry.path).catch(() => undefined);
      await unlink(join(this.root, id, 'meta.json')).catch(() => undefined);
      await rmdir(join(this.root, id)).catch(() => undefined);
    }
  }

  async render(content: string, imagePaths: string[], codexHome?: string) {
    const attachments: Array<{ name: string; type: string; url: string; localPath?: string }> = [];
    const sections = /\n\n\[Daxe 附件 ([a-f0-9-]{36})\]\n[\s\S]*?\n\[\/Daxe 附件 \1\]/g;
    for (const match of content.matchAll(sections)) {
      const id = match[1]!;
      const entry = await this.entry(id).catch(() => undefined);
      if (!entry) continue;
      const { meta, path } = entry;
      attachments.push({ name: meta.name, type: meta.type, url: `${this.base}/attachments/${id}`, ...(meta.localPath ? { localPath: meta.localPath } : {}) });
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

  /** Assistant output links and structured native artifact events are local desktop capabilities.
   * Sign canonical paths so the download endpoint cannot be used to invent arbitrary file references.
   */
  async outputs(content: string, paths: string[] = []) {
    const candidates = new Set(paths);
    // Ignore fenced example code, preserve the original Markdown link in the answer.
    const prose = content.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '');
    for (const match of prose.matchAll(/!?\[[^\]\n]*\]\((<[^>\n]+>|[^)\n]+)\)/g)) {
      const raw = match[1]!.replace(/^<|>$/g, '');
      if (/#L\d+(?:-L?\d+)?$/i.test(raw)) continue;
      candidates.add(raw);
    }
    for (const match of prose.matchAll(/`([^`\n]+)`/g)) {
      const path = match[1]!;
      const ext = extname(path).toLowerCase();
      if (IMAGE_TYPES.has(ext) || VIDEO_TYPES.has(ext) || /^(?:\.pdf|\.docx?|\.xlsx?|\.pptx?|\.zip|\.7z|\.csv|\.txt|\.md|\.json)$/.test(ext)) candidates.add(path);
    }
    const items: Array<{ name: string; type: string; url: string; output: boolean; size: number; outputPath: string }> = [];
    const seen = new Set<string>();
    for (let raw of [...candidates].slice(0, 40)) {
      raw = raw.replace(/^file:\/\/(?:localhost(?=\/))?/i, '').replace(/^sandbox:/i, '');
      try { raw = decodeURIComponent(raw); } catch { /* literal percent */ }
      if (process.platform === 'win32') raw = raw.replace(/^\/(?=[A-Za-z]:\/)/, '');
      if (!isAbsolute(raw) || /^[\\/]{2}/.test(raw) || raw.includes('\0')) continue;
      try {
        const path = await realpath(raw);
        if (/^[\\/]{2}/.test(path) || seen.has(path)) continue;
        const info = await stat(path);
        if (!info.isFile()) continue;
        const ext = extname(path).toLowerCase();
        if (!ext) continue;
        const type = IMAGE_TYPES.get(ext) ?? VIDEO_TYPES.get(ext) ?? 'application/octet-stream';
        if (type.startsWith('image/')) {
          const handle = await open(path, 'r');
          try {
            const header = Buffer.alloc(12);
            await handle.read(header, 0, header.length, 0);
            if (TYPE_BY_MAGIC(header) !== type) continue;
          } finally { await handle.close(); }
        }
        seen.add(path);
        const signature = this.signOutput(path);
        items.push({ name: basename(path), type, size: info.size, output: true, outputPath: path,
          url: `${this.base}/output-file?path=${encodeURIComponent(path)}&signature=${signature}` });
      } catch { /* Missing or inaccessible output: keep the original message/link. */ }
    }
    return items;
  }

  private signOutput(path: string) {
    return createHmac('sha256', outputSecret).update(this.root).update('\0').update(path).digest('hex');
  }

  async outputFile(path: string, signature: string) {
    if (!/^[a-f0-9]{64}$/.test(signature) ||
        !timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(this.signOutput(path), 'hex'))) {
      throw appError('NOT_FOUND', '文件链接已失效，请刷新会话');
    }
    try {
      const resolved = await realpath(path);
      if (resolved !== path) throw new Error('文件路径已改变');
      const info = await stat(path);
      if (!info.isFile()) throw new Error('文件不存在');
      const ext = extname(path).toLowerCase();
      const type = IMAGE_TYPES.get(ext) ?? VIDEO_TYPES.get(ext) ?? 'application/octet-stream';
      return { path, size: info.size, name: basename(path), type };
    } catch { throw appError('NOT_FOUND', '无法打开智能体生成的文件'); }
  }

  async readPart(id: string, offset: number) {
    const { meta, path } = await this.entry(id);
    if (meta.localPath) throw appError('FORBIDDEN', '本机文件引用无法远程读取');
    const handle = await open(path, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile() || offset > info.size) throw appError('VALIDATION_ERROR', '无效附件偏移');
      const data = Buffer.alloc(Math.min(1024 * 1024, info.size - offset));
      const { bytesRead } = await handle.read(data, 0, data.length, offset);
      return { data: data.subarray(0, bytesRead).toString('base64'), size: info.size, offset, eof: offset + bytesRead === info.size };
    } finally { await handle.close(); }
  }

  async read(id: string) {
    const { meta, path } = await this.entry(id);
    if (meta.localPath) throw appError('NOT_FOUND', '本机引用文件仅可通过原路径访问');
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
