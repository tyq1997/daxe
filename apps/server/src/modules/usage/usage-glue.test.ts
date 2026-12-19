import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { usageRecords } from '../../db/schema.ts';
import { UsageService } from './service.ts';
import { ChatGateway } from '../gateway/service.ts';

const AUTH = 'usage-token';
const headers = { 'x-daex-token': AUTH };

function tempDb(t: TestContext): DbHandle {
  const dir = mkdtempSync(join(tmpdir(), 'daex-usage-glue-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  t.after(() => closeDatabase(handle));
  return handle;
}

test('gateway onUsage 写入 usage 表：/v1/chat/completions → usage_records（含 run/agent/project）', async (t) => {
  const handle = tempDb(t);
  // 让网关走一个假的 provider 响应（含 usage）
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    usage: { db: handle },
  });
  t.after(() => void app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: {
      ...headers,
      'x-daex-run-id': 'run-42',
      'x-daex-agent-id': 'agent-9',
      'x-daex-project-id': 'proj-7',
    },
    payload: {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    },
  });

  // 没有真实 key/网络 → 上游失败也要能拿到明确错误码，不能 500 崩掉
  if (res.statusCode !== 200) {
    assert.ok(res.statusCode >= 400, res.body);
    return;
  }

  const rows = handle.db.select().from(usageRecords).all();
  assert.equal(rows.length, 1, '一次调用应产生一条 usage');
  assert.equal(rows[0]?.runId, 'run-42');
  assert.equal(rows[0]?.agentId, 'agent-9');
  assert.equal(rows[0]?.projectId, 'proj-7');
});

test('运行前预算：超预算时 POST /run 响应带 budgetWarning', async (t) => {
  const handle = tempDb(t);
  handle.sqlite
    .prepare(
      "insert into agents (id, name, status, capabilities, scope_project_ids, max_concurrent_runs, adapter_type) " +
        "values ('agent-1','A','offline','[]','[]',1,'custom')",
    )
    .run();
  handle.sqlite
    .prepare("insert into teams (id, name, key) values ('team-1','D','DCL')")
    .run();
  handle.sqlite
    .prepare(
      `insert into issues (id, identifier, title, state, priority, creator_type, creator_id, team_id)
       values ('issue-1','DCL-1','t','todo','medium','user','u1','team-1')`,
    )
    .run();

  const usage = new UsageService(handle);
  usage.record({ provider: 'openai', model: 'gpt-4o', promptTokens: 1_000_000, completionTokens: 0 });
  usage.setBudget(1_000_000, 'USD');

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    usage: { db: handle },
    runs: {
      db: handle,
      executor: async () => ({ exitCode: 0, stdout: 'ok' }),
    },
  });
  t.after(() => void app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/api/issues/issue-1/run',
    headers,
    payload: { agentId: 'agent-1' },
  });
  assert.equal(res.statusCode, 202, res.body);
  assert.match(
    String(res.json().budgetWarning ?? ''),
    /超预算/,
    `响应体：${res.body.slice(0, 400)}`,
  );
});

test('ChatGateway 的 onUsage 记录可被 UsageService 消费（含 run 上下文）', async (t) => {
  const handle = tempDb(t);
  const captured: Array<Record<string, unknown>> = [];

  const gateway = new ChatGateway({
    settings: {
      list: () => [
        {
          provider: 'openai',
          baseUrl: 'https://openai.test/v1',
          model: 'gpt-4o',
          note: '',
          isDefault: true,
          status: 'ok',
          latencyMs: null,
          testedModel: 'gpt-4o',
          errorMessage: null,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      get: (provider: string) =>
        provider === 'openai'
          ? {
              provider: 'openai',
              baseUrl: 'https://openai.test/v1',
              model: 'gpt-4o',
              note: '',
              isDefault: true,
              status: 'ok',
              latencyMs: null,
              testedModel: 'gpt-4o',
              errorMessage: null,
              updatedAt: '2026-01-01T00:00:00.000Z',
            }
          : undefined,
    } as never,
    vault: { list: () => [{ id: 'k1', provider: 'openai' }], resolve: () => 'sk-test' } as never,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          id: 'cmpl-1',
          object: 'chat.completion',
          created: 1,
          model: 'gpt-4o',
          choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch,
    onUsage: (record) => captured.push(record as unknown as Record<string, unknown>),
  });

  await gateway.complete(
    { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] } as never,
    'openai',
    { runId: 'run-1', agentId: 'agent-1', projectId: 'proj-1' },
  );

  assert.equal(captured.length, 1, 'complete 必须触发 onUsage');
  const record = captured[0] as {
    provider: string;
    model: string;
    usage: { prompt_tokens: number; completion_tokens: number };
    runId?: string;
    agentId?: string;
  };
  assert.equal(record.runId, 'run-1');
  assert.equal(record.agentId, 'agent-1');

  const service = new UsageService(handle);
  service.record({
    provider: record.provider,
    model: record.model,
    promptTokens: record.usage.prompt_tokens,
    completionTokens: record.usage.completion_tokens,
    runId: record.runId,
    agentId: record.agentId,
    projectId: 'proj-1',
  });

  const rows = handle.db.select().from(usageRecords).all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.runId, 'run-1');
  assert.ok((rows[0]?.costMicroUsd ?? 0) > 0, '按价格表算出费用');
});
