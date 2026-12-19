import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';

const CLI = join(import.meta.dirname, 'cli.ts');

function waitFor<T>(predicate: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const value = predicate();
      if (value !== undefined) {
        clearInterval(timer);
        resolve(value);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('等待超时'));
      }
    }, 50);
  });
}

test('真实 CLI + 隧道：收到 run.start 执行命令并回传 run.event/run.done（含产物）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-cli-tunnel-'));
  const messages: Array<Record<string, unknown>> = [];
  const server = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    handleProtocols: (protocols) => protocols.values().next().value ?? false,
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const child = spawn(
    process.execPath,
    [
      CLI,
      'tunnel',
      '--server',
      `ws://127.0.0.1:${address.port}`,
      '--token',
      'cli-test-token',
      '--command',
      process.execPath,
      '--args',
      JSON.stringify(['-e', 'console.log("fallback")']),
    ],
    { stdio: 'inherit' },
  );

  t.after(() => {
    child.kill();
    server.close();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟
    }
  });

  const socket = await waitFor(() =>
    server.clients.size > 0 ? [...server.clients][0] : undefined,
  );
  socket.on('message', (raw: unknown) => {
    messages.push(JSON.parse(String(raw)) as Record<string, unknown>);
  });
  socket.send(
    JSON.stringify({
      type: 'run.start',
      runId: 'run-cli-1',
      agentId: 'agent-cli',
      adapterType: 'codex',
      command: process.execPath,
      args: ['-e', 'console.log("remote-ok")'],
      prompt: 'x',
      workdir: dir,
      timeoutMs: 20_000,
    }),
  );

  const done = await waitFor(() =>
    messages.find((message) => message['type'] === 'run.done' || message['type'] === 'run.error'),
  );
  if (done['type'] === 'run.error' && /spawn EPERM/.test(String(done['error']))) {
    // Windows 沙箱禁止带管道 spawn 子进程；CI/Linux 上该用例真实执行并通过。
    t.skip('当前沙箱禁止带管道 spawn（spawn EPERM），在 CI/Linux 运行');
    return;
  }
  assert.equal(done['status'], 'succeeded');
  assert.equal(done['exitCode'], 0);
  const events = messages.filter((message) => message['type'] === 'run.event');
  assert.ok(events.some((message) => JSON.stringify(message).includes('remote-ok')), '应有 stdout 事件');
  const artifacts = done['artifacts'] as Array<{ kind: string; content?: string }>;
  assert.ok(artifacts.some((artifact) => artifact.kind === 'log' && artifact.content));
});