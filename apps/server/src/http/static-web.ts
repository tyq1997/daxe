/**
 * 静态托管 web 构建产物（桌面壳用：让页面与 `/api/*` 同源，避免 file:// 下相对请求打不到 server）。
 *
 * 仅在显式提供 root 且存在 index.html 时启用；不拦截 `/api`、`/v1`、`/health`、`/ready`。
 * 文本类静态资源按 Accept-Encoding 协商 brotli/gzip，并按「文件 mtime + size + 编码」缓存压缩结果，
 * 避免每次刷新重复压缩大文件；带内容哈希的分片允许 immutable，入口与无 hash 文件保持 no-cache。
 */

import { createReadStream, existsSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, extname, join, normalize, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const RESERVED_PREFIXES = ['/api', '/v1', '/health', '/ready'];

/** 需要压缩的文本类静态资源（图片、字体等已压缩格式跳过）。 */
const COMPRESSIBLE_EXTENSIONS = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.map',
  '.svg',
  '.txt',
]);

/** 压缩结果缓存上限，避免开发期频繁改文件导致内存无限增长。 */
const MAX_COMPRESSION_CACHE_BYTES = 64 * 1024 * 1024;

export type StaticEncoding = 'br' | 'gzip';

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/**
 * 按 Accept-Encoding 协商压缩编码，支持 q 值；同权时优先 brotli。
 * 返回 null 表示客户端不接受 br/gzip，应发送原始字节。
 */
export function negotiateEncoding(
  acceptEncoding: string | string[] | undefined,
): StaticEncoding | null {
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : (acceptEncoding ?? '');
  const qualities = new Map<string, number>();
  for (const entry of raw.split(',')) {
    const [codingRaw, ...params] = entry.split(';');
    const coding = codingRaw?.trim().toLowerCase();
    if (!coding) continue;
    let quality = 1;
    for (const param of params) {
      const [key, value] = param.split('=');
      if (key?.trim().toLowerCase() !== 'q') continue;
      const parsed = Number(value?.trim());
      if (Number.isFinite(parsed)) quality = Math.min(1, Math.max(0, parsed));
    }
    qualities.set(coding, quality);
  }
  const wildcard = qualities.get('*') ?? 0;
  const br = qualities.has('br') ? qualities.get('br')! : wildcard;
  const gzipQuality = qualities.has('gzip') ? qualities.get('gzip')! : wildcard;
  if (br <= 0 && gzipQuality <= 0) return null;
  return br > 0 && br >= gzipQuality ? 'br' : 'gzip';
}

/**
 * 判断是否为带内容哈希的 JS/CSS 分片。
 * esbuild 的分片 hash 是 base32（大写字母+数字），兼容 Vite 风格的混合大小写 hash；
 * 同时要求 hash 至少 8 位且含数字、为纯大写或纯十六进制，避免把 `my-component.js` 误判为哈希文件。
 */
export function isHashedAsset(relativePath: string): boolean {
  const name = basename(relativePath);
  if (!/\.(?:js|mjs|css)$/i.test(name)) return false;
  const match = /-([A-Za-z0-9_-]{8,})\.[^.]+$/.exec(name);
  if (!match) return false;
  const hash = match[1] ?? '';
  // 纯大写字母（esbuild base32 可能不含数字）与纯十六进制（Vite 常见）也算内容哈希。
  return /[0-9]/.test(hash) || /^[A-Z]+$/.test(hash) || /^[0-9a-f]+$/i.test(hash);
}

async function compressBody(encoding: StaticEncoding, source: Buffer): Promise<Buffer> {
  if (encoding === 'br') {
    return brotliCompressAsync(source, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: source.length,
      },
    });
  }
  return gzipAsync(source, { level: 6 });
}

export interface StaticWebOptions {
  /** web 构建目录（含 index.html）。 */
  root?: string;
  /** 是否为 SPA 回退到 index.html（默认 true）。 */
  spaFallback?: boolean;
}

/** 返回是否启用（目录不存在时不注册，避免影响纯 API 场景）。 */
export function registerStaticWeb(app: FastifyInstance, options: StaticWebOptions): boolean {
  const root = options.root?.trim();
  if (!root) return false;
  const rootDir = resolve(root);
  const indexFile = join(rootDir, 'index.html');
  if (!existsSync(indexFile)) return false;

  // 按文件版本（mtime + ctime + size）+ 编码缓存压缩结果：内容变化即失效，重复请求直接命中内存。
  const compressionCache = new Map<string, Buffer>();
  let compressionCacheBytes = 0;

  const rememberCompressed = (key: string, body: Buffer): void => {
    if (body.length >= MAX_COMPRESSION_CACHE_BYTES / 2) return;
    while (
      compressionCache.size > 0 &&
      compressionCacheBytes + body.length > MAX_COMPRESSION_CACHE_BYTES
    ) {
      const oldestKey = compressionCache.keys().next().value;
      if (oldestKey === undefined) break;
      compressionCacheBytes -= compressionCache.get(oldestKey)?.length ?? 0;
      compressionCache.delete(oldestKey);
    }
    compressionCache.set(key, body);
    compressionCacheBytes += body.length;
  };

  const readCompressed = async (
    filePath: string,
    version: { mtimeMs: number; ctimeMs: number; size: number },
    encoding: StaticEncoding,
  ): Promise<Buffer> => {
    const key = `${filePath}\u0000${version.mtimeMs}\u0000${version.ctimeMs}\u0000${version.size}\u0000${encoding}`;
    const cached = compressionCache.get(key);
    if (cached) {
      // Map 按插入顺序淘汰：命中后移到末尾作为最近使用项。
      compressionCache.delete(key);
      compressionCache.set(key, cached);
      return cached;
    }
    const body = await compressBody(encoding, await readFile(filePath));
    rememberCompressed(key, body);
    return body;
  };

  const sendFile = async (
    request: FastifyRequest,
    reply: FastifyReply,
    filePath: string,
  ): Promise<FastifyReply> => {
    const ext = extname(filePath).toLowerCase();
    const type = MIME[ext] ?? 'application/octet-stream';
    const info = await stat(filePath);
    void reply.header('content-type', type);
    // main.js / styles.css 无文件名 hash，不能设为 immutable，否则热更新/升级后仍读旧缓存。
    // 仅带内容哈希的 JS/CSS 分片（如 chunks/[name]-[hash].js）才允许长期强缓存。
    const rel = relative(rootDir, filePath).split(sep).join('/');
    const hasHash = isHashedAsset(rel);
    void reply.header(
      'cache-control',
      filePath === indexFile || !hasHash ? 'no-cache' : 'public, max-age=31536000, immutable',
    );

    if (!COMPRESSIBLE_EXTENSIONS.has(ext)) {
      void reply.header('content-length', String(info.size));
      return reply.send(createReadStream(filePath));
    }

    // 同一 URL 随 Accept-Encoding 返回不同字节，共享缓存必须按此区分（不压缩时也要带 Vary）。
    void reply.header('vary', 'Accept-Encoding');
    const encoding = negotiateEncoding(request.headers['accept-encoding']);
    if (!encoding) {
      void reply.header('content-length', String(info.size));
      return reply.send(createReadStream(filePath));
    }
    const body = await readCompressed(filePath, info, encoding);
    void reply.header('content-encoding', encoding);
    void reply.header('content-length', String(body.length));
    return reply.send(body);
  };

  app.get('*', async (request: FastifyRequest, reply: FastifyReply) => {
    let rawPath = request.url.split('?')[0] ?? '/';
    // 桌面壳直接加载 `http://127.0.0.1:<port>/`：根路径与 SPA 深链都回 index.html，
    // 否则首页 404（发布验收时实测到）。
    if (rawPath === '/' || rawPath === '') rawPath = '/index.html';
    if (
      RESERVED_PREFIXES.some((prefix) => rawPath === prefix || rawPath.startsWith(`${prefix}/`))
    ) {
      return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '接口不存在' } });
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: '非法路径' } });
    }

    const relativePath = normalize(decoded).replace(/^([/\\])+/, '');
    const candidate = resolve(rootDir, relativePath);
    // 防目录穿越：解析后的路径必须仍在 root 内。
    if (candidate !== rootDir && !candidate.startsWith(rootDir + sep)) {
      return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '路径越界' } });
    }

    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return sendFile(request, reply, candidate);
    }

    // SPA：未知路径且接受 HTML 时回退 index.html；其余 404。
    const wantsHtml = (request.headers.accept ?? '').includes('text/html');
    if ((options.spaFallback ?? true) && wantsHtml && !extname(decoded)) {
      return sendFile(request, reply, indexFile);
    }
    return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '资源不存在' } });
  });

  return true;
}
