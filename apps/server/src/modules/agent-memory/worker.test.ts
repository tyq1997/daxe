import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { RunService } from '../runs/service.ts';
import { DispatcherService } from '../dispatcher/service.ts';

test('外部 Agent 通过 MCP 写共享记忆、通过标签领取同一团队事项并回写审核', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-worker-'));
  const path = join(dir, 'test.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-dcl', 'Daxe', 'DCL')").run();
  handle.sqlite.prepare(
    "INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES ('team-dcl', 'local-user', 'owner', datetime('now'), datetime('now'))",
  ).run();
  const stored = new Map<string, unknown[]>();
  const honcho = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const parts = request.url?.split(/[/?]/) ?? [];
    const resource = parts.at(-1);
    let output: unknown = { id: body.id };
    if (resource === 'messages') {
      output = body.messages.map(({ content, peer_id }: { content: string; peer_id: string }) => ({
        id: 'memory-1', session_id: parts[5], workspace_id: parts[3], content, peer_id,
        created_at: new Date().toISOString(), token_count: 5, metadata: {},
      }));
      stored.set(parts[3]!, output as unknown[]);
    } else if (resource === 'search') {
      output = stored.get(parts[3]!) ?? [];
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(output));
  });
  await new Promise<void>((resolve) => honcho.listen(0, '127.0.0.1', resolve));
  const address = honcho.address();
  assert.ok(address && typeof address !== 'string');
  const app = buildApp({
    dbHandle: handle,
    env: {
      NODE_ENV: 'test', AUTH_TOKEN: 'test-dashboard-token', LOG_LEVEL: 'silent',
      ELECTRON_RUN_AS_NODE: '1', DAEX_DB_PATH: path,
      DAEX_HONCHO_BASE_URL: `http://127.0.0.1:${address.port}`,
    },
  });
  t.after(async () => {
    await app.close();
    await new Promise<void>((resolve, reject) => honcho.close((error) => error ? reject(error) : resolve()));
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true });
  });
  const dashboard = { 'x-daex-token': 'test-dashboard-token' };
  const post = (url: string, payload = {}, headers = dashboard as Record<string, string>) =>
    app.inject({ method: 'POST', url, headers, payload });

  for (const id of ['a', 'b']) {
    const created = await post('/api/agents', {
      id, name: id, teamId: 'team-dcl', adapterType: 'external',
      autoProcessMode: 'labeled', autoProcessLabels: ['label-fix'],
    });
    assert.equal(created.statusCode, 201, created.body);
  }

  const keyA = await post('/api/agents/a/worker-key');
  const keyB = await post('/api/agents/b/worker-key');
  assert.equal(keyA.statusCode, 200, keyA.body);
  assert.equal(keyB.statusCode, 200, keyB.body);
  const a = { authorization: `Bearer ${keyA.json().token}` };
  const b = { authorization: `Bearer ${keyB.json().token}` };
  assert.equal((await post('/api/agent-worker/claim')).statusCode, 401);

  const heartbeatUrl = '/api/agent-worker/heartbeat';
  for (const [agentId, headers] of [['a', a], ['b', b]] as const) {
    for (const payload of [undefined, '{}']) {
      const result = await app.inject({ method: 'POST', url: heartbeatUrl, headers, payload });
      assert.equal(result.statusCode, 200, result.body);
      assert.equal(result.json().mode, 'presence');
      assert.equal(result.json().agentId, agentId);
    }
  }
  const malformedHeartbeat = await app.inject({ method: 'POST', url: heartbeatUrl, headers: a, payload: '{' });
  assert.equal(malformedHeartbeat.statusCode, 400, malformedHeartbeat.body);
  const unsupportedHeartbeat = await app.inject({
    method: 'POST', url: heartbeatUrl, headers: { ...a, 'content-type': 'application/x-www-form-urlencoded' }, payload: '{}',
  });
  assert.equal(unsupportedHeartbeat.statusCode, 415, unsupportedHeartbeat.body);
  const unauthorizedHeartbeat = await app.inject({ method: 'POST', url: heartbeatUrl, payload: '{}' });
  assert.equal(unauthorizedHeartbeat.statusCode, 401, unauthorizedHeartbeat.body);

  handle.sqlite.prepare("INSERT INTO teams(id, name, key) VALUES ('other', 'Other team', 'OTH')").run();
  handle.sqlite.prepare("INSERT INTO labels(id, name) VALUES ('label-fix', 'fix')").run();
  for (const [id, team] of [['match', 'team-dcl'], ['other', 'other'], ['unlabeled', 'team-dcl'], ['manual', 'team-dcl']] as const) {
    handle.sqlite.prepare(
      "INSERT INTO issues(id, identifier, title, description, state, creator_type, creator_id, team_id) VALUES (?, ?, ?, '验收说明', 'todo', 'user', 'test', ?)",
    ).run(id, `ABC-${id}`, id, team);
    if (id === 'match' || id === 'other') {
      handle.sqlite.prepare("INSERT INTO issue_labels (issue_id, label_id) VALUES (?, 'label-fix')").run(id);
    }
  }
  const assigned = await app.inject({
    method: 'PATCH', url: '/api/issues/manual', headers: dashboard,
    payload: { version: 1, assigneeId: 'b', assigneeType: 'agent' },
  });
  assert.equal(assigned.statusCode, 200, assigned.body);

  const mcpHeaders = { ...a, accept: 'application/json, text/event-stream' };
  const mcp = (method: string, params?: object) => post('/api/agent-worker/mcp',
    { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }, mcpHeaders);
  const init = await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.statusCode, 200, init.body);
  assert.equal(init.json().result.serverInfo.name, 'daxe-agent-worker');
  const list = await mcp('tools/list');
  assert.ok(list.json().result.tools.some((tool: { name: string }) => tool.name === 'claim_issue'));

  const saved = await mcp('tools/call', { name: 'save_team_memory', arguments: { content: '共用记忆示例' } });
  assert.equal(saved.json().result.isError, undefined, saved.body);
  const memory = await post('/api/agent-worker/memory/search', { query: '示例' }, b);
  assert.equal(memory.statusCode, 200, memory.body);
  assert.equal(memory.json().items[0].content, '共用记忆示例');
  handle.sqlite.prepare("INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES ('other', 'local-user', 'owner', datetime('now'), datetime('now'))").run();
  assert.equal((await post('/api/agents', { id: 'c', name: 'c', teamId: 'other', adapterType: 'external' })).statusCode, 201);
  const keyC = await post('/api/agents/c/worker-key');
  assert.equal(keyC.statusCode, 200, keyC.body);
  const separate = await post('/api/agent-worker/memory/search', { query: '示例' }, { authorization: `Bearer ${keyC.json().token}` });
  assert.deepEqual(separate.json().items, [], '另一个团队拥有独立的记忆工作区');

  const claim = await mcp('tools/call', { name: 'claim_issue', arguments: {} });
  const task = JSON.parse(claim.json().result.content[0].text).task;
  assert.equal(task.issue.id, 'match');
  assert.equal(task.issue.description, '验收说明');
  const remote = await post('/api/agent-worker/claim', {}, b);
  assert.equal(remote.json().task.issue.id, 'manual');
  assert.equal((await post('/api/agent-worker/claim', {}, a)).json().task, null);
  const summary = { runId: task.runId, outcome: 'succeeded', summary: '修复已完成，提交待审。' };
  assert.equal((await post('/api/agent-worker/report', summary, b)).statusCode, 409);
  const renewed = await app.inject({ method: 'POST', url: heartbeatUrl, headers: a, payload: JSON.stringify({ runId: task.runId }) });
  assert.equal(renewed.statusCode, 200, renewed.body);
  assert.notEqual(renewed.json().mode, 'presence');
  assert.equal((await post('/api/agent-worker/report', summary, a)).statusCode, 200);
  assert.equal((await post('/api/agent-worker/report', summary, a)).statusCode, 200, '网络重试不会重复落库');
  assert.deepEqual(handle.sqlite.prepare('SELECT COUNT(*) AS n FROM comments WHERE issue_id = ?').get('match'), { n: 1 });
  assert.deepEqual(handle.sqlite.prepare('SELECT state, assignee_id FROM issues WHERE id = ?').get('match'),
    { state: 'in_review', assignee_id: 'a' });
  assert.equal((await post('/api/agent-worker/claim', {}, a)).json().task, null, '不领取其他团队或无匹配标签的事项');
  const remoteRun = remote.json().task.runId as string;
  handle.sqlite.prepare("UPDATE dispatch_jobs SET lease_until = '2000-01-01T00:00:00.000Z' WHERE run_id = ?").run(remoteRun);
  assert.equal((await post('/api/agent-worker/heartbeat', { runId: remoteRun }, b)).statusCode, 409);
  await post('/api/agent-worker/claim', {}, b);
  assert.deepEqual(handle.sqlite.prepare('SELECT status FROM runs WHERE id = ?').get(remoteRun), { status: 'failed' });
  assert.equal((await post('/api/agents/a/worker-key')).statusCode, 200);
  assert.equal((await post('/api/agent-worker/claim', {}, a)).statusCode, 401, '轮换后旧密钥不能继续使用');
});

test('本机标签派单用真实 CLI 读取完整事项正文', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-cli-dispatch-'));
  const handle = openDatabase(join(dir, 'test.db'));
  t.after(() => {
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true });
  });
  migrateDatabase(handle);
  const script = join(dir, 'worker.mjs');
  writeFileSync(script, `const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    if (!Buffer.concat(chunks).toString().includes('真实任务正文')) process.exitCode = 1;
  `);
  handle.sqlite.prepare("INSERT INTO teams(id, name, key) VALUES ('team', 'Team', 'CLI')").run();
  handle.sqlite.prepare("INSERT INTO labels(id, name) VALUES ('task-label', 'local')").run();
  handle.sqlite.prepare(`INSERT INTO agents(id, name, adapter_type, command, args, cwd, auto_process_mode, auto_process_labels)
    VALUES ('cli', 'CLI', 'custom', ?, ?, ?, 'labeled', '["task-label"]')`).run(process.execPath, JSON.stringify([script]), dir);
  handle.sqlite.prepare(`INSERT INTO issues(id, identifier, title, description, state, creator_type, creator_id, team_id)
    VALUES ('issue', 'CLI-1', 'CLI test', '真实任务正文', 'todo', 'user', 'test', 'team')`).run();
  handle.sqlite.prepare("INSERT INTO issue_labels(issue_id, label_id) VALUES ('issue', 'task-label')").run();
  const runService = new RunService(handle, { runsDir: join(dir, 'runs') });
  const dispatcher = new DispatcherService(handle, { runService });
  assert.equal(dispatcher.tick().claimed, 1);
  const runId = dispatcher.queue()[0]?.runId;
  assert.ok(runId);
  await new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 3000;
    const timer = setInterval(() => {
      if (['queued', 'running'].includes(runService.get(runId).state) && Date.now() < deadline) return;
      clearInterval(timer);
      if (runService.get(runId).state === 'succeeded') resolve();
      else reject(new Error(JSON.stringify(runService.get(runId))));
    }, 20);
  });
  dispatcher.tick();
  assert.deepEqual(handle.sqlite.prepare('SELECT state, assignee_id FROM issues WHERE id = ?').get('issue'),
    { state: 'in_review', assignee_id: 'cli' });
});
