import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { prepareManagedCodexMcp } from './managed-codex-mcp.ts';

async function start(handler: RequestListener): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test('Codex MCP retains its stdio session through a Daxe restart and never replays a lost write receipt', {
  timeout: 10_000,
}, async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'daxe-mcp-restart-test-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const bridge = fileURLToPath(new URL('./codex-mcp-stdio.ts', import.meta.url));
  const setup = () => prepareManagedCodexMcp(profile, process.execPath, bridge);
  const first = await setup();
  const second = await setup();
  assert.ok(first && second);
  let writes = 0;
  const upstream = (token: string, generation: number) => start(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { id: number; method: string };
    if (body.method === 'tools/call') {
      writes++;
      response.destroy();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { generation } }));
  });
  const old = await upstream(first.env.DAEX_DESKTOP_CODEX_MCP_TOKEN, 1);
  const restored = await upstream(second.env.DAEX_DESKTOP_CODEX_MCP_TOKEN, 2);
  t.after(() => { restored.server.close(); old.server.close(); });
  await first.publish(old.origin);

  const child = spawn(process.execPath, [bridge, join(profile, 'connections', 'codex-local.json')], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); });
  const call = async (id: number, method: string) => {
    const read = once(lines, 'line');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method }) + '\n');
    const [line] = await read;
    return JSON.parse(String(line)) as { id: number; result?: { generation: number }; error?: { message: string } };
  };
  assert.equal((await call(1, 'initialize')).result?.generation, 1);
  const closed = once(old.server, 'close');
  old.server.close();
  await closed;

  const waiting = call(2, 'tools/list');
  await delay(400);
  await second.publish(restored.origin);
  assert.equal((await waiting).result?.generation, 2);
  assert.match((await call(3, 'tools/call')).error?.message ?? '', /未收到/);
  assert.equal(writes, 1);
});
