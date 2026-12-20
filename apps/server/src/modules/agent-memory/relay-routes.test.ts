import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, closeDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import {
  registerLocalMemoryRelay,
  registerMemoryRelayRoutes,
  syncLocalMemoryRelaysOnce,
} from './relay-routes.ts';
import type { MemoryBackend } from './backend.ts';

test('云端记忆中转：外网推送 → 本机定时拉取写入 Daxe Memory → ACK 自动清理', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-relay-'));
  const cloudDb = openDatabase(join(dir, 'cloud.db'));
  const localDb = openDatabase(join(dir, 'local.db'));
  migrateDatabase(cloudDb);
  migrateDatabase(localDb);

  const cloudApp = Fastify();
  registerMemoryRelayRoutes(cloudApp, { db: () => cloudDb });
  await cloudApp.listen({ host: '127.0.0.1', port: 0 });
  const address = cloudApp.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await cloudApp.close();
    closeDatabase(cloudDb);
    closeDatabase(localDb);
    rmSync(dir, { recursive: true, force: true });
  });

  const now = new Date().toISOString();
  localDb.sqlite.prepare(
    `INSERT INTO agents (id, name, adapter_type, scope, enabled, team_id, created_at, updated_at)
     VALUES ('agent-remote-1', '远程 DSH', 'external', 'remote', 1, 'team-1', ?, ?)`,
  ).run(now, now);

  const relayToken = 'daxe_agent_test_relay_token_1234567890abcdef';
  registerLocalMemoryRelay(localDb, {
    agentId: 'agent-remote-1',
    teamId: 'team-1',
    relayOrigin: origin,
    relayToken,
  });

  const pushed = await fetch(`${origin}/api/memory-relay/push`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${relayToken}`,
    },
    body: JSON.stringify({
      agentName: '远程 DSH',
      sessionId: 'sess-99',
      messages: [
        { role: 'user', content: '帮我查一下接口延迟原因' },
        { role: 'assistant', content: '已定位为慢查询，建议加索引。' },
      ],
    }),
  });
  assert.equal(pushed.status, 200);
  const pushJson = (await pushed.json()) as { ok: boolean; queued: number };
  assert.equal(pushJson.queued, 2);

  const remembered: Array<{ teamId: string; content: string }> = [];
  const fakeMemory = {
    status: () => ({ configured: true }),
    remember: async (teamId: string, _author: string, content: string) => {
      remembered.push({ teamId, content });
    },
  } as unknown as MemoryBackend;

  const synced = await syncLocalMemoryRelaysOnce({
    db: () => localDb,
    memory: () => fakeMemory,
  });
  assert.equal(synced, 2);
  assert.equal(remembered.length, 2);
  assert.match(remembered[0]!.content, /远程 DSH/);
  assert.match(remembered[1]!.content, /慢查询/);

  const afterPull = await fetch(`${origin}/api/memory-relay/pull`, {
    headers: { Authorization: `Bearer ${relayToken}` },
  });
  const afterJson = (await afterPull.json()) as { items: unknown[] };
  assert.equal(afterJson.items.length, 0);
});
