import { timingSafeEqual } from 'node:crypto';
import {
  Agent as HttpAgent,
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { connect as netConnect, type Socket } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import {
  parsePreviewToHostMessage,
  type StudioPreviewToHostMessage,
} from '@daex/studio-core';
import {
  renderStudioBridgeScript,
  STUDIO_BRIDGE_REPORT_PATH,
  STUDIO_BRIDGE_SCRIPT_MARKER,
  STUDIO_BRIDGE_SCRIPT_PATH,
  STUDIO_STATIC_RELOAD_PATH,
} from './bridge-script.ts';
import { DEFAULT_LOCAL_HOST } from './ports.ts';

const MAX_HTML_INJECT_BYTES = 16 * 1024 * 1024;
const MAX_REPORT_BODY_BYTES = 256 * 1024;

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * 剥离单条 Content-Security-Policy 头值中的 `frame-ancestors` 指令，保留其余安全指令。
 * 若剥离后无任何剩余指令，返回 `null`（调用方应移除该响应头）。
 */
export function stripCspFrameAncestors(cspValue: string): string | null {
  const remaining = cspValue
    .split(';')
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const lower = part.toLowerCase();
      return lower !== 'frame-ancestors' && !lower.startsWith('frame-ancestors ') && !lower.startsWith('frame-ancestors\t');
    });
  return remaining.length > 0 ? remaining.join('; ') : null;
}

export interface StripHeadersOptions {
  /** 可选：若上游返回 3xx `Location` 指向本机上游端口，自动改写为代理端口，避免跳转逃逸代理。 */
  upstreamOrigin?: string;
  proxyOrigin?: string;
}

/**
 * 自动剥离目标响应中的 `X-Frame-Options` 与 `CSP frame-ancestors`，确保任意前端项目
 * 可稳定嵌入 Daxe 壳内跨源沙箱 iframe，同时剥离泄露或冲突的 hop-by-hop 头。
 */
export function stripFrameBlockingHeaders(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>,
  options: StripHeadersOptions = {},
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};

  for (const [rawName, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const name = rawName.toLowerCase();

    // 剥离 X-Frame-Options（DENY / SAMEORIGIN 等均会阻塞跨源 iframe 嵌入）
    if (name === 'x-frame-options') continue;

    // 剥离 CSP 中的 frame-ancestors 指令
    if (name === 'content-security-policy' || name === 'content-security-policy-report-only') {
      const values = Array.isArray(rawValue) ? rawValue : [rawValue];
      const cleaned = values
        .map((val) => stripCspFrameAncestors(val))
        .filter((val): val is string => val !== null);
      if (cleaned.length === 1) {
        out[name] = cleaned[0]!;
      } else if (cleaned.length > 1) {
        out[name] = cleaned;
      }
      continue;
    }

    // 避免重定向跳回上游端口绕过隔离代理
    if (name === 'location' && options.upstreamOrigin && options.proxyOrigin) {
      const loc = Array.isArray(rawValue) ? rawValue[0] ?? '' : rawValue;
      const rewritten = rewriteUpstreamOrigin(loc, options.upstreamOrigin, options.proxyOrigin);
      out[name] = rewritten;
      continue;
    }

    out[name] = rawValue;
  }

  return out;
}

function rewriteUpstreamOrigin(
  value: string,
  upstreamOrigin: string,
  proxyOrigin: string,
): string {
  if (value.startsWith(upstreamOrigin)) {
    return proxyOrigin + value.slice(upstreamOrigin.length);
  }
  const altLocalhost = upstreamOrigin.replace('://127.0.0.1:', '://localhost:');
  if (altLocalhost !== upstreamOrigin && value.startsWith(altLocalhost)) {
    return proxyOrigin + value.slice(altLocalhost.length);
  }
  return value;
}

/** 构造动态注入的 Bridge `<script>` 标签。 */
export function buildBridgeScriptTag(nonce: string): string {
  return `<script src="${STUDIO_BRIDGE_SCRIPT_PATH}?nonce=${encodeURIComponent(nonce)}" ${STUDIO_BRIDGE_SCRIPT_MARKER}></script>`;
}

/** 判断响应 Content-Type 是否为 HTML。 */
export function isHtmlContentType(contentType: string | string[] | undefined): boolean {
  if (!contentType) return false;
  const first = Array.isArray(contentType) ? contentType[0] ?? '' : contentType;
  return first.toLowerCase().trim().startsWith('text/html');
}

/**
 * 动态向 HTML 响应注入 Studio Bridge 脚本（绝不修改磁盘上的用户 `index.html`）：
 * - 幂等：若已存在注入标记则原样返回；
 * - 优先插入 `<head>` 开标签之后，确保错误/网络/路由/HMR 钩子早于业务脚本执行。
 */
export function injectBridgeIntoHtml(html: string, nonce: string): string {
  if (html.includes(STUDIO_BRIDGE_SCRIPT_MARKER) || html.includes(STUDIO_BRIDGE_SCRIPT_PATH)) {
    return html;
  }
  const tag = buildBridgeScriptTag(nonce);

  const headOpenMatch = /<head(?:\s[^>]*)?>/i.exec(html);
  if (headOpenMatch) {
    const insertAt = headOpenMatch.index + headOpenMatch[0].length;
    return `${html.slice(0, insertAt)}\n  ${tag}${html.slice(insertAt)}`;
  }

  const headCloseMatch = /<\/head>/i.exec(html);
  if (headCloseMatch) {
    return `${html.slice(0, headCloseMatch.index)}${tag}\n${html.slice(headCloseMatch.index)}`;
  }

  const htmlOpenMatch = /<html(?:\s[^>]*)?>/i.exec(html);
  if (htmlOpenMatch) {
    const insertAt = htmlOpenMatch.index + htmlOpenMatch[0].length;
    return `${html.slice(0, insertAt)}\n${tag}${html.slice(insertAt)}`;
  }

  const doctypeMatch = /<!doctype[^>]*>/i.exec(html);
  if (doctypeMatch) {
    const insertAt = doctypeMatch.index + doctypeMatch[0].length;
    return `${html.slice(0, insertAt)}\n${tag}${html.slice(insertAt)}`;
  }

  return `${tag}\n${html}`;
}

function decompressBody(buffer: Buffer, contentEncoding: string | string[] | undefined): Buffer {
  const enc = (Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding)
    ?.toLowerCase()
    .trim();
  if (!enc || enc === 'identity') return buffer;
  if (enc.includes('gzip')) return gunzipSync(buffer);
  if (enc.includes('br')) return brotliDecompressSync(buffer);
  if (enc.includes('deflate')) return inflateSync(buffer);
  return buffer;
}

export interface StudioPreviewProxyOptions {
  sessionId: string;
  upstreamPort: number;
  upstreamHost?: string;
  proxyPort?: number;
  proxyHost?: string;
  sessionNonce: string;
  injectBridge?: boolean;
  /** 是否开启内置静态托管目录的 SSE 自动刷新端点。 */
  staticReloadEnabled?: boolean;
  onBridgeMessage?: (message: StudioPreviewToHostMessage) => void;
  onActivity?: () => void;
}

/**
 * 隔离预览代理服务器（每会话独立本机端口 `http://127.0.0.1:<proxyPort>`）：
 * - HTTP 透明转发 + 剥离 `X-Frame-Options` 与 `CSP frame-ancestors`；
 * - 对 `text/html` 响应动态注入 `/__daxe_studio__/bridge.js?nonce=<sessionNonce>`；
 * - 原始 TCP `upgrade` 隧道透传 WebSocket（确保 Vite HMR 穿透）；
 * - 与 Daxe 主界面分属不同端口（跨源隔离），严禁接触主壳 token 或 preload API。
 */
export class StudioPreviewProxy {
  private readonly sessionId: string;
  private upstreamHost: string;
  private upstreamPort: number;
  private readonly proxyHost: string;
  private requestedProxyPort: number;
  private boundProxyPort: number | null = null;
  private readonly sessionNonce: string;
  private readonly injectBridge: boolean;
  private readonly staticReloadEnabled: boolean;
  private readonly onBridgeMessage?: (message: StudioPreviewToHostMessage) => void;
  private readonly onActivity?: () => void;

  private server: Server | null = null;
  private readonly upstreamAgent = new HttpAgent({ keepAlive: false });
  private readonly openSockets = new Set<Socket>();
  private readonly staticSseClients = new Set<ServerResponse>();
  private closed = false;

  constructor(options: StudioPreviewProxyOptions) {
    this.sessionId = options.sessionId;
    this.upstreamHost = options.upstreamHost ?? DEFAULT_LOCAL_HOST;
    this.upstreamPort = options.upstreamPort;
    this.proxyHost = options.proxyHost ?? DEFAULT_LOCAL_HOST;
    this.requestedProxyPort = options.proxyPort ?? 0;
    this.sessionNonce = options.sessionNonce;
    this.injectBridge = options.injectBridge !== false;
    this.staticReloadEnabled = options.staticReloadEnabled === true;
    this.onBridgeMessage = options.onBridgeMessage;
    this.onActivity = options.onActivity;
  }

  get port(): number | null {
    return this.boundProxyPort;
  }

  get url(): string | null {
    return this.boundProxyPort ? `http://${this.proxyHost}:${this.boundProxyPort}` : null;
  }

  /** 热更新/重启上游服务后无缝切换上游端口，保持壳内 iframe 代理地址不变。 */
  setUpstream(port: number, host: string = this.upstreamHost): void {
    this.upstreamPort = port;
    this.upstreamHost = host;
  }

  /** 通知所有连接的静态 HTML 预览客户端刷新页面。 */
  notifyStaticReload(reason = 'file-change'): void {
    const payload = `event: reload\ndata: ${JSON.stringify({ reason, at: new Date().toISOString() })}\n\n`;
    for (const res of this.staticSseClients) {
      try {
        res.write(payload);
      } catch {
        this.staticSseClients.delete(res);
      }
    }
  }

  start(): Promise<{ proxyPort: number; proxyUrl: string }> {
    if (this.server && this.boundProxyPort) {
      return Promise.resolve({
        proxyPort: this.boundProxyPort,
        proxyUrl: `http://${this.proxyHost}:${this.boundProxyPort}`,
      });
    }
    this.closed = false;

    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        this.handleHttpRequest(req, res);
      });

      server.on('connection', (socket) => {
        this.trackSocket(socket);
      });

      server.on('upgrade', (req, clientSocket, head) => {
        this.handleUpgrade(req, clientSocket as Socket, head);
      });

      server.once('error', (err) => {
        reject(err);
      });

      server.listen({ host: this.proxyHost, port: this.requestedProxyPort, exclusive: true }, () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          server.close();
          reject(new Error(`Preview Proxy 启动失败（会话 ${this.sessionId}）`));
          return;
        }
        this.server = server;
        this.boundProxyPort = address.port;
        resolve({
          proxyPort: address.port,
          proxyUrl: `http://${this.proxyHost}:${address.port}`,
        });
      });
    });
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const res of this.staticSseClients) {
      try {
        res.end();
      } catch {
        // 忽略关闭期错误
      }
    }
    this.staticSseClients.clear();

    for (const socket of this.openSockets) {
      try {
        socket.destroy();
      } catch {
        // 忽略
      }
    }
    this.openSockets.clear();
    this.upstreamAgent.destroy();

    const server = this.server;
    this.server = null;
    this.boundProxyPort = null;
    if (!server) return;

    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }

  private trackSocket(socket: Socket): void {
    this.openSockets.add(socket);
    socket.once('close', () => {
      this.openSockets.delete(socket);
    });
  }

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    this.onActivity?.();
    const parsedUrl = new URL(req.url ?? '/', `http://${this.proxyHost}:${this.boundProxyPort ?? 80}`);

    if (parsedUrl.pathname === STUDIO_BRIDGE_SCRIPT_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
      this.serveBridgeScript(parsedUrl, req.method === 'HEAD', res);
      return;
    }

    if (parsedUrl.pathname === STUDIO_BRIDGE_REPORT_PATH && req.method === 'POST') {
      this.handleBridgeReport(req, res);
      return;
    }

    if (parsedUrl.pathname === STUDIO_STATIC_RELOAD_PATH && req.method === 'GET') {
      this.handleStaticReloadSse(parsedUrl, res);
      return;
    }

    this.proxyHttpToUpstream(req, res);
  }

  private serveBridgeScript(parsedUrl: URL, headOnly: boolean, res: ServerResponse): void {
    const providedNonce = parsedUrl.searchParams.get('nonce') ?? '';
    if (!providedNonce || !constantTimeEquals(providedNonce, this.sessionNonce)) {
      res.writeHead(403, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Invalid bridge nonce' } }));
      return;
    }

    const script = renderStudioBridgeScript({
      nonce: this.sessionNonce,
      reportPath: STUDIO_BRIDGE_REPORT_PATH,
      staticReloadPath: this.staticReloadEnabled ? STUDIO_STATIC_RELOAD_PATH : null,
    });
    const body = Buffer.from(script, 'utf8');
    res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(headOnly ? undefined : body);
  }

  private handleBridgeReport(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_REPORT_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (tooLarge) {
        res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Bridge 事件体过大' } }));
        return;
      }

      let raw: unknown;
      try {
        raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: '非法 JSON' } }));
        return;
      }

      const parsed = parsePreviewToHostMessage(raw, this.sessionNonce);
      if (!parsed.ok) {
        const status = parsed.reason === 'nonce_mismatch' ? 403 : 400;
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: parsed.reason.toUpperCase(), message: parsed.error } }));
        return;
      }

      try {
        this.onBridgeMessage?.(parsed.message);
      } catch {
        // 回调异常不影响响应
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({ ok: true }));
    });
  }

  private handleStaticReloadSse(parsedUrl: URL, res: ServerResponse): void {
    const providedNonce = parsedUrl.searchParams.get('nonce') ?? '';
    if (!providedNonce || !constantTimeEquals(providedNonce, this.sessionNonce)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Invalid reload nonce' } }));
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    this.staticSseClients.add(res);

    const cleanup = () => {
      this.staticSseClients.delete(res);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  private proxyHttpToUpstream(req: IncomingMessage, res: ServerResponse): void {
    const forwardHeaders: Record<string, string | string[]> = {};
    const accept = typeof req.headers.accept === 'string' ? req.headers.accept : '';
    const mayBeHtml = req.method === 'GET' && (accept.includes('text/html') || accept === '*/*' || accept === '');

    for (const [rawKey, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const key = rawKey.toLowerCase();
      // 严禁将 Daxe 主壳令牌转发给用户预览服务
      if (key === 'x-daex-token') continue;
      if (key === 'host') continue;
      // 对可能返回 HTML 的请求禁用条件缓存与压缩，保证 Bridge 注入最新会话 nonce
      if (this.injectBridge && mayBeHtml && (key === 'if-none-match' || key === 'if-modified-since' || key === 'accept-encoding')) {
        continue;
      }
      forwardHeaders[key] = value;
    }

    forwardHeaders['host'] = `${this.upstreamHost}:${this.upstreamPort}`;
    if (this.boundProxyPort) {
      forwardHeaders['x-forwarded-host'] = `${this.proxyHost}:${this.boundProxyPort}`;
      forwardHeaders['x-forwarded-proto'] = 'http';
    }
    if (this.injectBridge && mayBeHtml) {
      forwardHeaders['accept-encoding'] = 'identity';
    }

    const upstreamReq = httpRequest(
      {
        agent: this.upstreamAgent,
        hostname: this.upstreamHost,
        port: this.upstreamPort,
        method: req.method,
        path: req.url ?? '/',
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode ?? 502;
        const upstreamOrigin = `http://${this.upstreamHost}:${this.upstreamPort}`;
        const proxyOrigin = this.boundProxyPort
          ? `http://${this.proxyHost}:${this.boundProxyPort}`
          : undefined;
        const cleanedHeaders = stripFrameBlockingHeaders(upstreamRes.headers, {
          upstreamOrigin,
          proxyOrigin,
        });

        const shouldInjectHtml =
          this.injectBridge &&
          req.method === 'GET' &&
          statusCode >= 200 &&
          statusCode < 300 &&
          isHtmlContentType(upstreamRes.headers['content-type']);

        if (!shouldInjectHtml) {
          delete cleanedHeaders['connection'];
          delete cleanedHeaders['keep-alive'];
          delete cleanedHeaders['transfer-encoding'];
          res.writeHead(statusCode, upstreamRes.statusMessage, cleanedHeaders);
          upstreamRes.pipe(res);
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let overflowed = false;

        upstreamRes.on('data', (chunk: Buffer) => {
          if (overflowed) return;
          totalBytes += chunk.length;
          if (totalBytes > MAX_HTML_INJECT_BYTES) {
            overflowed = true;
            // 超大 HTML 放弃注入并原样流式返回
            res.writeHead(statusCode, upstreamRes.statusMessage, cleanedHeaders);
            for (const prior of chunks) res.write(prior);
            chunks.length = 0;
            res.write(chunk);
            upstreamRes.pipe(res);
            return;
          }
          chunks.push(chunk);
        });

        upstreamRes.on('end', () => {
          if (overflowed || res.writableEnded) return;
          try {
            const rawBuffer = Buffer.concat(chunks);
            const plainBuffer = decompressBody(rawBuffer, upstreamRes.headers['content-encoding']);
            const modifiedHtml = injectBridgeIntoHtml(plainBuffer.toString('utf8'), this.sessionNonce);
            const outBuffer = Buffer.from(modifiedHtml, 'utf8');

            delete cleanedHeaders['content-encoding'];
            delete cleanedHeaders['transfer-encoding'];
            delete cleanedHeaders['etag'];
            cleanedHeaders['content-length'] = String(outBuffer.length);
            cleanedHeaders['cache-control'] = 'no-store';

            res.writeHead(statusCode, upstreamRes.statusMessage, cleanedHeaders);
            res.end(outBuffer);
          } catch {
            // 解压或改写异常时安全降级为原样透传
            res.writeHead(statusCode, upstreamRes.statusMessage, cleanedHeaders);
            res.end(Buffer.concat(chunks));
          }
        });

        upstreamRes.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          }
          res.end('Upstream preview error');
        });
      },
    );

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            error: {
              code: 'PREVIEW_UPSTREAM_UNAVAILABLE',
              message: `无法连接预览上游服务 ${this.upstreamHost}:${this.upstreamPort}：${err.message}`,
            },
          }),
        );
      } else {
        res.end();
      }
    });

    req.on('aborted', () => {
      upstreamReq.destroy();
    });

    req.pipe(upstreamReq);
  }

  private handleUpgrade(req: IncomingMessage, clientSocket: Socket, head: Buffer): void {
    this.onActivity?.();
    this.trackSocket(clientSocket);

    const upstreamSocket = netConnect({
      host: this.upstreamHost,
      port: this.upstreamPort,
    });
    this.trackSocket(upstreamSocket);

    const teardown = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    clientSocket.on('error', teardown);
    upstreamSocket.on('error', () => {
      if (!clientSocket.destroyed) {
        try {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        } catch {
          // 忽略写错误
        }
      }
      teardown();
    });

    upstreamSocket.once('connect', () => {
      const upstreamOrigin = `http://${this.upstreamHost}:${this.upstreamPort}`;
      const proxyOrigin = this.boundProxyPort
        ? `http://${this.proxyHost}:${this.boundProxyPort}`
        : null;

      const lines: string[] = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion || '1.1'}`];
      const rawHeaders = req.rawHeaders;
      let sawHost = false;

      for (let i = 0; i < rawHeaders.length; i += 2) {
        const key = rawHeaders[i];
        const value = rawHeaders[i + 1];
        if (!key || value === undefined) continue;
        const lower = key.toLowerCase();
        if (lower === 'x-daex-token') continue;
        if (lower === 'host') {
          sawHost = true;
          lines.push(`Host: ${this.upstreamHost}:${this.upstreamPort}`);
          continue;
        }
        if (lower === 'origin' && proxyOrigin && value === proxyOrigin) {
          lines.push(`Origin: ${upstreamOrigin}`);
          continue;
        }
        lines.push(`${key}: ${value}`);
      }
      if (!sawHost) {
        lines.push(`Host: ${this.upstreamHost}:${this.upstreamPort}`);
      }

      upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) {
        upstreamSocket.write(head);
      }

      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
  }
}
