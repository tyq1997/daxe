import { randomBytes, timingSafeEqual } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, normalize } from 'node:path';

export const name = 'daxe-desktop-bridge';
export const inject = ['agents', 'sessionController'];

const sessionPattern = /^(?:session-)?[0-9a-z-]{8,160}$/i;
const requestPattern = /^[0-9a-f-]{36}$/i;
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const maxImageData = Math.ceil(5 * 1024 * 1024 / 3) * 4;

function send(response, status, body) {
  if (response.destroyed) return;
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

function pathKey(path) {
  const normalized = normalize(path);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

async function readBody(request, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) throw Error('invalid-body');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function apply(ctx, config = {}) {
  if (typeof config.descriptorPath !== 'string' || !isAbsolute(config.descriptorPath)) return;
  const token = randomBytes(32).toString('hex');
  const authorization = Buffer.from('Bearer ' + token);
  let ready = false;

  async function handle(request, response) {
    const supplied = Buffer.from(request.headers.authorization ?? '');
    if (request.headers.origin || request.headers['sec-fetch-site'] || supplied.length !== authorization.length ||
        !timingSafeEqual(supplied, authorization)) return send(response, 403, { code: 'forbidden' });
    if (!ready || request.method !== 'POST' || !['/state', '/prompt', '/steer'].includes(request.url)) {
      return send(response, 404, { code: 'unavailable' });
    }
    let body;
    try { body = await readBody(request, request.url !== '/state' ? 29 * 1024 * 1024 : 256 * 1024); } catch { return send(response, 400, { code: 'invalid-body' }); }
    if (typeof body?.sessionId !== 'string' || !sessionPattern.test(body.sessionId) ||
        typeof body.cwd !== 'string' || !isAbsolute(body.cwd)) return send(response, 400, { code: 'invalid-session' });

    const agent = ctx.agents.get(body.sessionId);
    const header = agent?.session?.header;
    if (!header?.cwd || header.origin === 'subagent' || pathKey(body.cwd) !== pathKey(header.cwd)) {
      return send(response, 404, { code: 'session-not-open' });
    }
    const signal = AbortSignal.timeout(12_000);
    if (request.url === '/state') {
      const state = await ctx.sessionController.state({ sessionId: body.sessionId }, signal);
      return send(response, 200, { sessionId: body.sessionId, running: state.running === true,
        queued: Array.isArray(state.queue) && state.queue.length > 0 });
    }
    if (typeof body.requestId !== 'string' || !requestPattern.test(body.requestId) ||
        typeof body.text !== 'string' || !body.text.trim() || body.text.length > 100_000) {
      return send(response, 400, { code: 'invalid-prompt' });
    }
    const images = body.images ?? [];
    if (!Array.isArray(images) || images.length > 4 || images.some(part =>
      !part || !imageTypes.has(part.mediaType) || typeof part.data !== 'string' || !part.data.length ||
      part.data.length > maxImageData || typeof part.name !== 'string' || part.name.length > 180)) {
      return send(response, 400, { code: 'invalid-image' });
    }
    if (request.url === '/steer') {
      const state = await ctx.sessionController.state({ sessionId: body.sessionId }, signal);
      if (state.running !== true) return send(response, 409, { code: 'not-running' });
    }
    const result = await ctx.sessionController.prompt({
      sessionId: body.sessionId, requestId: body.requestId,
      content: [{ type: 'text', text: body.text }, ...images.map(({ mediaType, data, name }) => ({ type: 'image', mediaType, data, name }))],
      mode: request.url === '/steer' ? 'steer' : 'queue',
    }, signal);
    return result.accepted === true
      ? send(response, 200, { sessionId: body.sessionId, accepted: true })
      : send(response, 409, { code: 'prompt-rejected' });
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, (request, response) => {
    void handle(request, response).catch(() => send(response, 409, { code: 'desktop-request-failed' }));
  });
  server.on('error', () => { ready = false; });
  ctx.effect(() => () => { ready = false; server.close(); });
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') return;
    const pending = config.descriptorPath + '.' + process.pid + '.tmp';
    try {
      writeFileSync(pending, JSON.stringify({ version: 1, imagePrompts: true, steerPrompts: true, port: address.port, token }), { mode: 0o600 });
      renameSync(pending, config.descriptorPath);
      ready = true;
    } catch { server.close(); }
  });
}
