#!/usr/bin/env node
// 5180 静态站点：服务 apps/web/dist，/health 反代到 5181 的 server。
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', 'dist');
const port = Number(process.env.WEB_PORT ?? process.env.PORT ?? 5180);
const host = process.env.WEB_HOST ?? process.env.HOST ?? '127.0.0.1';
const apiTarget = process.env.API_TARGET ?? 'http://127.0.0.1:5181';

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const server = createServer(async (req, res) => {
  // /health 与 /api/* 一并反代到 Fastify（默认 5181，也支持 https:// 远端 API_TARGET）；页面只走同源，避免 CORS 与跨域 Key。
  if (req.url === '/health' || (req.url ?? '').startsWith('/api/')) {
    const targetUrl = new URL(req.url, apiTarget);
    const requester = targetUrl.protocol === 'https:' ? httpsRequest : httpRequest;
    const upstream = requester(
      targetUrl,
      {
        method: req.method ?? 'GET',
        headers: {
          host: targetUrl.host,
          accept: req.headers.accept ?? 'application/json',
          ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
          ...(req.headers['x-daex-token'] ? { 'x-daex-token': req.headers['x-daex-token'] } : {}),
          ...(req.headers['x-daex-team'] ? { 'x-daex-team': req.headers['x-daex-team'] } : {}),
          ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}),
          ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {}),
        },
      },
      (upstreamRes) => {
        const resHeaders = {
          'content-type': upstreamRes.headers['content-type'] ?? 'application/json',
          ...(upstreamRes.headers['cache-control'] ? { 'cache-control': upstreamRes.headers['cache-control'] } : {}),
        };
        res.writeHead(upstreamRes.statusCode ?? 502, resHeaders);
        upstreamRes.pipe(res);
      },
    );
    upstream.on('error', () => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'server_unreachable' }));
    });
    // 转发请求体（POST/PATCH 的 JSON）。
    if (req.method === 'GET' || req.method === 'HEAD') {
      upstream.end();
    } else {
      req.pipe(upstream);
    }
    return;
  }

  const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
  const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = normalize(join(root, relative));
  if (!filePath.startsWith(root)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }

  try {
    const body = await readFile(filePath);
    res.writeHead(200, { 'content-type': contentTypes[extname(filePath)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
});

server.listen(port, host, () => {
  console.log(`[daex-web] http://${host}:${port} (api -> ${apiTarget})`);
});
