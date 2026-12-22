import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { NativeChatTurn } from '@daex/adapters';

// DSH's ACP rejects a concurrent session/prompt. A per-process plugin submits
// directly to the running agent's next step; no second writer opens its log.
function plugin(endpoint: string, nonce: string, sessionId: string) {
  return `import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
export const name = 'daxe-steer';
export const inject = ['agents', 'llm'];
export function apply(ctx) {
  let connection;
  const connect = agent => {
    if (connection || !agent || agent.session.id !== ${JSON.stringify(sessionId)} || typeof agent.steer !== 'function') return;
    const socket = connection = createConnection(${JSON.stringify(endpoint)});
    socket.on('error', () => socket.destroy());
    socket.once('close', () => { if (connection === socket) connection = undefined; });
    socket.unref();
    socket.once('connect', () => socket.write(${JSON.stringify(nonce + '\n')}));
    const lines = createInterface({ input: socket });
    lines.on('error', () => socket.destroy());
    lines.on('line', async line => {
      let id;
      let accepted = false;
      try {
        const request = JSON.parse(line);
        id = request.id;
        if (agent.status !== 'running') return;
        const content = [{ type: 'text', text: request.text }];
        if (request.images.length) {
          const store = ctx.get('attachments');
          const model = agent.model?.current?.() ?? agent.session.requestHeader?.()?.config;
          if (!store || !model?.provider || !model.model) return;
          const info = await ctx.get('llm')?.resolveModelInfo(model.provider, model.model, AbortSignal.timeout(5000));
          if (!info || (info.inputModalities && !info.inputModalities.includes('image'))) return;
          if (typeof store.admitPromptContent === 'function') {
            const admitted = await store.admitPromptContent(request.images.map(image => ({
              type: 'image', data: image.data, name: image.name, mediaType: image.mimeType,
            })));
            if (admitted.length !== request.images.length) return;
            content.push(...admitted);
          } else {
            const refs = await store.saveImages(request.images.map(image => ({
              data: Buffer.from(image.data, 'base64'), name: image.name, mediaType: image.mimeType,
            })));
            if (refs.length !== request.images.length) return;
            for (const attachment of refs) content.push({ type: 'image', attachment });
          }
        }
        if (socket.destroyed || agent.status !== 'running') return;
        agent.steer({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content });
        accepted = true;
      } catch { /* Unavailable route: keep the upload queued for ordinary ACP admission. */ }
      finally { if (!socket.destroyed) socket.write(JSON.stringify({ id, accepted }) + '\\n'); }
    });
  };
  // Recent DSH dispatches agent/created against a scope carrier. A root patch
  // may not receive that scoped event, so also attach through the agent registry.
  ctx.on('agent/created', ({ agent }) => connect(agent));
  const agents = ctx.get('agents');
  if (agents) {
    const timer = setInterval(() => connect(agents.get(${JSON.stringify(sessionId)})), 100);
    timer.unref();
    ctx.effect(() => () => { clearInterval(timer); connection?.destroy(); });
  }
}`;
}

export async function withDshSteering(turn: NativeChatTurn, run: (patch?: string) => Promise<void>) {
  if (!turn.sessionId || !turn.onSteerReady) return run();
  const dir = await mkdtemp(join(tmpdir(), 'daxe-steer-'));
  const nonce = randomUUID();
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\daxe-steer-' + randomUUID() : join(dir, 'agent.sock');
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    const lines = createInterface({ input: socket });
    socket.on('error', () => socket.destroy());
    lines.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    lines.once('line', hello => {
      if (hello !== nonce || turn.signal.aborted) return socket.destroy();
      let pending = false;
      turn.onSteerReady?.(randomUUID(), (text, media) => {
        if (socket.destroyed || pending || turn.signal.aborted) return Promise.resolve(false);
        pending = true;
        const id = randomUUID();
        return new Promise<boolean>((resolve, reject) => {
          const finish = (accepted?: boolean) => {
            pending = false;
            clearTimeout(timer);
            lines.off('line', receipt);
            socket.off('close', lost);
            if (accepted === undefined) reject(new Error('未收到 DSH 插话回执'));
            else resolve(accepted);
          };
          const lost = () => finish();
          const receipt = (line: string) => {
            try {
              const result = JSON.parse(line);
              if (result.id === id && typeof result.accepted === 'boolean') finish(result.accepted);
            } catch { lost(); }
          };
          const timer = setTimeout(lost, 15_000);
          socket.once('close', lost);
          lines.on('line', receipt);
          socket.write(JSON.stringify({ id, text, images: media?.images ?? [] }) + '\n');
        });
      });
    });
  });
  try {
    const listening = await new Promise<boolean>(resolve => {
      server.on('error', () => resolve(false));
      server.listen(endpoint, () => resolve(true));
    });
    if (!listening) return await run();
    const file = join(dir, 'steer.mjs');
    const patch = join(dir, 'steer.yml');
    await writeFile(file, plugin(endpoint, nonce, turn.sessionId), { mode: 0o600 });
    await writeFile(patch, JSON.stringify([{ insert: [{ id: 'daxe-steer', name: pathToFileURL(file).href }] }]), { mode: 0o600 });
    await run(patch);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
