/**
 * 静态托管 web 构建产物（桌面壳用：让页面与 `/api/*` 同源，避免 file:// 下相对请求打不到 server）。
 *
 * 仅在显式提供 root 且存在 index.html 时启用；不拦截 `/api`、`/v1`、`/health`、`/ready`。
 */

import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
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

  const sendFile = (reply: FastifyReply, filePath: string): FastifyReply => {
    const type = MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
    void reply.header('content-type', type);
    void reply.header('content-length', String(statSync(filePath).size));
    // main.js / styles.css 无文件名 hash，不能设为 immutable，否则热更新/升级后仍读旧缓存。
    // esbuild 的 chunks/[name]-[hash].js 使用大写 base32 hash，和 Vite 的十六进制 hash 都要识别。
    const hasHash =
      /-[0-9a-f]{8,}\./i.test(filePath) ||
      /[\\/]chunks[\\/][^\\/]+-[A-Z0-9]{8,}\.js$/i.test(filePath);
    void reply.header(
      'cache-control',
      filePath === indexFile || !hasHash ? 'no-cache' : 'public, max-age=31536000, immutable',
    );
    return reply.send(createReadStream(filePath));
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

    const relative = normalize(decoded).replace(/^([/\\])+/, '');
    const candidate = resolve(rootDir, relative);
    // 防目录穿越：解析后的路径必须仍在 root 内。
    if (candidate !== rootDir && !candidate.startsWith(rootDir + sep)) {
      return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '路径越界' } });
    }

    if (existsSync(candidate) && statSync(candidate).isFile()) return sendFile(reply, candidate);

    // SPA：未知路径且接受 HTML 时回退 index.html；其余 404。
    const wantsHtml = (request.headers.accept ?? '').includes('text/html');
    if ((options.spaFallback ?? true) && wantsHtml && !extname(decoded)) {
      return sendFile(reply, indexFile);
    }
    return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '资源不存在' } });
  });

  return true;
}
