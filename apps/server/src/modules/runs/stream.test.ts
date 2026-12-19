import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import type { RunExecutor } from './service.ts';

const AUTH = 'stream-token';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

function setup(): { handle: DbHandle; app: ReturnType<typeof buildApp> } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-stream-'));
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  handle.sqlite
    .prepare("insert into teams (id, name, key) values ('team-dcl','Daex','DCL')")
    .run();
  handle.sqlite
    .prepare(
      "insert into agents (id, name, status, capabilities, scope_project_ids, max_concurrent_runs, adapter_type) " +
        "values ('agent-1','Agent One','offline','[]','[]',1,'custom')",
    )
    .run();
  handle.sqlite
    .prepare(
      "insert into issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, created_at, updated_at, version) " +
        "values ('issue-1','DCL-1','Stream','todo','medium','user','u1','team-dcl','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',1)",
    )
    .run();

  const executor: RunExecutor = async ({ emit }) => {
    emit('text', { text: '第一行日志' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    emit('text', { text: '第二行日志' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    return { exitCode: 0 };
  };

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DB_PATH: path },
    runs: { db: handle, executor, defaultTimeoutMs: 5_000 },
  });
  return { handle, app };
}

async function readSse(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(url, { headers: { 'x-daex-token': AUTH }, signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

test('SSE 路由：实时日志 → done，连接正常关闭（hijack 不被 Fastify 收尾）', async () => {
  const { handle, app } = setup();
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;

    const started = await fetch(`${base}/api/issues/issue-1/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'agent-1' }),
    });
    const startedText = await started.text();
    assert.equal(started.status, 202, startedText);
    const run = JSON.parse(startedText) as { id: string };

    const text = await readSse(`${base}/api/runs/${run.id}/stream?after=0`);
    assert.match(text, /event: hello/);
    assert.match(text, /event: log\n/);
    assert.match(text, /第一行日志/);
    assert.match(text, /第二行日志/);
    assert.match(text, /event: done/, '运行结束必须收到 done 并关闭');
    assert.doesNotMatch(text, /FST_ERR|"statusCode":500/, '不应出现 Fastify 已发送冲突');
  } finally {
    await app.close();
    closeDatabase(handle);
    rmSync(join(handle.path, '..'), { recursive: true, force: true, maxRetries: 5 });
  }
});

test('SSE 路由：运行结束后从 after=0 回放历史再 done', async () => {
  const { handle, app } = setup();
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;

    const started = await fetch(`${base}/api/issues/issue-1/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'agent-1' }),
    });
    const run = (await started.json()) as { id: string };

    // 等运行完成，再从 0 回放
    for (let i = 0; i < 60; i += 1) {
      const detail = await fetch(`${base}/api/runs/${run.id}`, { headers: { 'x-daex-token': AUTH } });
      const body = (await detail.json()) as { state: string };
      if (body.state !== 'running' && body.state !== 'queued') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const text = await readSse(`${base}/api/runs/${run.id}/stream?after=0`);
    assert.match(text, /第一行日志/);
    assert.match(text, /event: done/);
  } finally {
    await app.close();
    closeDatabase(handle);
    rmSync(join(handle.path, '..'), { recursive: true, force: true, maxRetries: 5 });
  }
});
