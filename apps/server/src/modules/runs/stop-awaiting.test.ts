import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

const AUTH = 'agents-stop-token';

test('紧急停止：running + awaiting_approval 同时存在时两条都 canceled，状态回 idle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-stop-'));
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  handle.sqlite.prepare("insert into teams (id, name, key) values ('team-a','A','DCL')").run();
  handle.sqlite
    .prepare(
      "insert into agents (id, name, status, capabilities, scope_project_ids, max_concurrent_runs, adapter_type, health, last_heartbeat_at) values ('agent-1','A1','busy','[]','[]',2,'custom','connected',?)",
    )
    .run(new Date().toISOString());
  const now = new Date().toISOString();
  for (const [id, status] of [
    ['run-running', 'running'],
    ['run-awaiting', 'awaiting_approval'],
  ] as const) {
    handle.sqlite
      .prepare(
        "insert into runs (id, agent_id, status, started_at, created_at, updated_at, version) values (?, 'agent-1', ?, ?, ?, ?, 1)",
      )
      .run(id, status, now, now, now);
  }

  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path } });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/agents/agent-1/stop',
      headers: { 'x-daex-token': AUTH },
    });
    assert.equal(response.statusCode, 200);
    assert.equal((response.json() as { canceled: number }).canceled, 2, '两条活跃 run 都必须被终止');

    const rows = handle.sqlite
      .prepare("select id, status from runs where agent_id = 'agent-1' order by id")
      .all() as Array<{ id: string; status: string }>;
    assert.deepEqual(
      rows.map((row) => [row.id, row.status]),
      [
        ['run-awaiting', 'canceled'],
        ['run-running', 'canceled'],
      ],
    );

    const status = await app.inject({
      method: 'GET',
      url: '/api/agents/status',
      headers: { 'x-daex-token': AUTH },
    });
    assert.equal(status.statusCode, 200);
    const body = status.json() as { items: Array<{ agentId: string; status: string; activeRuns: number }> };
    const agent = body.items.find((item) => item.agentId === 'agent-1')!;
    assert.equal(agent.activeRuns, 0, '不再有活跃 run');
    assert.notEqual(agent.status, 'working', '状态必须回 idle/非 working');
  } finally {
    await app.close();
    closeDatabase(handle);
  }
});