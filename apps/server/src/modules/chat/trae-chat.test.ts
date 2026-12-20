import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AgentService } from '../agents/service.ts';
import { AgentStatusService } from '../agents/status.ts';
import { PatrolExecution } from '../automation-patrol/execution.ts';
import { createAgentExecutor } from '../runs/executor.ts';
import { nativeChatProvider, type AgentRecord } from './native-sessions.ts';
import { syncTraeModelCatalog } from './trae-chat.ts';

const MOCK = [
  "const fs = require('node:fs');",
  "const readline = require('node:readline');",
  "const path = require('node:path');",
  "const argv = process.argv.slice(2);",
  "if (argv.includes('--version')) { console.log('trae-cli version 0.121.3 build date: 2026-10-09T09:00:38Z'); process.exit(0); }",
  "if (argv[0] === 'login' && argv[1] === 'status') {",
  "  if (process.env.TRAE_MOCK_SIGNED_IN === '1') { console.log('Logged in as tester'); process.exit(0); }",
  "  console.log('Not logged in'); process.exit(1);",
  "}",
  "const argvPath = process.env.TRAE_MOCK_ARGV || path.join(__dirname, 'argv.json');",
  "fs.writeFileSync(argvPath, JSON.stringify(argv));",
  "const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));",
  "const logPath = process.env.TRAE_MOCK_LOG || path.join(__dirname, 'requests.jsonl');",
  "const record = (message) => fs.appendFileSync(logPath, JSON.stringify(message) + '\\n');",
  "const models = [",
  "  { modelId: 'Doubao-Seed-2.1-Pro', name: 'Doubao Seed', description: '默认模型' },",
  "  { modelId: 'GLM-5.2', name: 'GLM-5.2', description: '' },",
  "];",
  "let current = 'Doubao-Seed-2.1-Pro';",
  "let active = 'ses_chat_new';",
  "const update = (value) => send({ method: 'session/update', params: { sessionId: active, update: value } });",
  "readline.createInterface({ input: process.stdin }).on('line', (line) => {",
  "  const request = JSON.parse(line);",
  "  const params = request.params || {};",
  "  record(request);",
  "  let result;",
  "  switch (request.method) {",
  "    case 'initialize':",
  "      result = { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true } } }; break;",
  "    case 'session/new':",
  "      active = 'ses_chat_new';",
  "      result = { sessionId: active, models: { availableModels: models } }; break;",
  "    case 'session/load':",
  "      active = params.sessionId;",
  "      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'history replay' } });",
  "      result = { models: { availableModels: models } }; break;",
  "    case 'session/set_model':",
  "      current = params.modelId;",
  "      result = { models: { availableModels: models, currentModelId: current } }; break;",
  "    case 'session/prompt':",
  "      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });",
  "      update({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Shell', status: 'pending' });",
  "      update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'Shell', status: 'completed' });",
  "      if (String(params.prompt && params.prompt[0] && params.prompt[0].text).includes('resume')) {",
  "        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'res' } });",
  "        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'umed' } });",
  "      } else {",
  "        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'po' } });",
  "        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ng' } });",
  "      }",
  "      send({ id: request.id, result: { stopReason: 'end_turn' } }); return;",
  "    default:",
  "      send({ id: request.id, error: { code: -32601, message: 'unexpected method' } }); return;",
  "  }",
  "  send({ id: request.id, result });",
  "});",
].join('\n');

function wrapper(dir: string, name: string, script: string): string {
  const scriptPath = join(dir, `${name}.cjs`);
  writeFileSync(scriptPath, script);
  if (process.platform === 'win32') {
    const bin = join(dir, `${name}.cmd`);
    writeFileSync(bin, ['@echo off', `"${process.execPath}" "${scriptPath}" %*`, ''].join('\r\n'));
    return bin;
  }
  const bin = join(dir, name);
  writeFileSync(bin, ['#!/bin/sh', `exec "${process.execPath}" "${scriptPath}" "$@"`, ''].join('\n'), { mode: 0o755 });
  return bin;
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-trae-'));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* Windows WAL 句柄 */ }
  });
  const bin = wrapper(dir, 'traecli', MOCK);
  const cwd = join(dir, 'work');
  mkdirSync(cwd, { recursive: true });
  const log = join(dir, 'requests.jsonl');
  const argv = join(dir, 'argv.json');
  const env: NodeJS.ProcessEnv = { TRAE_MOCK_LOG: log, TRAE_MOCK_ARGV: argv };
  return {
    dir, bin, cwd, log, argv, env,
    requests: () => {
      try {
        return readFileSync(log, 'utf8').trim().split(/\r?\n/).filter(Boolean)
          .map((line) => JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> });
      } catch { return []; }
    },
    args: () => JSON.parse(readFileSync(argv, 'utf8')) as string[],
  };
}

function dbFixture(t: TestContext): DbHandle {
  const f = fixture(t);
  const handle = openDatabase(join(f.dir, 'daex.db'));
  migrateDatabase(handle);
  t.after(() => closeDatabase(handle));
  return handle;
}

function insertTraeAgent(handle: DbHandle, bin: string, cwd: string) {
  handle.sqlite.prepare(`INSERT INTO agents (id,name,adapter_type,platform_id,command,args,adapter_config,cwd,scope,enabled,health,env)
    VALUES ('trae-agent','Trae','acp','trae',?, ?, '{}', ?, 'local', 1, 'connected', '{}')`)
    .run(bin, JSON.stringify(['acp', 'serve']), cwd);
}

test('detectTrae 准确区分已登录/未登录/缺失并写回探测结果', async (t) => {
  const f = fixture(t);
  const handle = dbFixture(t);
  const previous = { TRAECLI_BIN: process.env['TRAECLI_BIN'], TRAE_MOCK_SIGNED_IN: process.env['TRAE_MOCK_SIGNED_IN'] };
  t.after(() => {
    if (previous.TRAECLI_BIN === undefined) delete process.env['TRAECLI_BIN']; else process.env['TRAECLI_BIN'] = previous.TRAECLI_BIN;
    if (previous.TRAE_MOCK_SIGNED_IN === undefined) delete process.env['TRAE_MOCK_SIGNED_IN']; else process.env['TRAE_MOCK_SIGNED_IN'] = previous.TRAE_MOCK_SIGNED_IN;
  });
  process.env['TRAECLI_BIN'] = f.bin;
  process.env['TRAE_MOCK_SIGNED_IN'] = '1';
  const service = new AgentService(handle);

  const signedIn = await service.detectInstalled('trae');
  assert.equal(signedIn.length, 1);
  assert.equal(signedIn[0]?.id, 'trae');
  assert.equal(signedIn[0]?.name, 'Trae');
  assert.equal(signedIn[0]?.status, 'connected');
  assert.equal(signedIn[0]?.version, '0.121.3');
  assert.match(signedIn[0]?.detail ?? '', /已登录/);

  process.env['TRAE_MOCK_SIGNED_IN'] = '0';
  const needsLogin = await service.detectInstalled('trae');
  assert.equal(needsLogin[0]?.status, 'unauthenticated');
  assert.match(needsLogin[0]?.detail ?? '', /traecli login/);

  process.env['TRAECLI_BIN'] = join(f.dir, 'missing-traecli');
  const missing = await service.detectInstalled('trae');
  assert.equal(missing[0]?.status, 'missing');
  assert.equal(missing[0]?.command, null);
  assert.match(missing[0]?.detail ?? '', /traecli/);

  process.env['TRAECLI_BIN'] = f.bin;
  process.env['TRAE_MOCK_SIGNED_IN'] = '1';
  const agent = service.create({ name: 'Trae', platformId: 'trae' });
  assert.equal(agent.adapterType, 'acp');
  assert.equal(agent.command, 'traecli');
  assert.deepEqual(agent.args, ['acp', 'serve']);
  const probed = await service.probe(agent.id);
  assert.equal(probed.health, 'connected');
  assert.equal(probed.installedVersion, '0.121.3');
  assert.match(probed.healthDetail ?? '', /已登录/);

  const loggedOut = service.create({ name: 'Trae 未登录', platformId: 'trae', env: { TRAE_MOCK_SIGNED_IN: '0' } });
  const loggedOutProbed = await service.probe(loggedOut.id);
  assert.equal(loggedOutProbed.health, 'unauthenticated');
  assert.match(loggedOutProbed.healthDetail ?? '', /traecli login/);
});

test('TraeChat 经 nativeChatProvider 提供统一会话、流式工具事件、续接与模型目录同步', async (t) => {
  const f = fixture(t);
  const handle = dbFixture(t);
  insertTraeAgent(handle, f.bin, f.cwd);
  const agent = handle.sqlite.prepare(`SELECT id, platform_id AS platformId, adapter_type AS adapterType,
    adapter_config AS adapterConfig, args, command, cwd, device_id AS deviceId, scope, health,
    last_heartbeat_at AS lastHeartbeatAt, team_id AS teamId, env, enabled, model_ref AS modelRef
    FROM agents WHERE id='trae-agent'`).get() as AgentRecord;
  assert.equal(agent.platformId, 'trae');
  const provider = nativeChatProvider(handle, agent, f.env);
  assert.ok(provider);
  assert.equal(provider.settingsScope, 'agent');
  assert.equal(provider.canCreate, true);
  assert.deepEqual((await provider.list()).map((item) => item.id), []);

  const settings = await provider.settings!();
  assert.deepEqual(settings.models.map(({ id }) => id), ['Doubao-Seed-2.1-Pro', 'GLM-5.2']);
  const stored = handle.sqlite.prepare("SELECT available_models AS models, model_ref AS modelRef FROM agents WHERE id='trae-agent'")
    .get() as { models: string; modelRef: string | null };
  assert.deepEqual(JSON.parse(stored.models), ['Doubao-Seed-2.1-Pro', 'GLM-5.2']);
  assert.equal(stored.modelRef, 'Doubao-Seed-2.1-Pro');

  const deltas: string[] = [];
  const progress: Array<{ kind: string; detail?: string }> = [];
  const sessions: string[] = [];
  let accepted = 0;
  await provider.send({
    prompt: 'hello',
    signal: new AbortController().signal,
    memory: {
      url: 'http://127.0.0.1:5181/api/mcp', token: 'native-trae-token',
      tools: ['search_team_memory'], writable: true, teamMemory: true,
    },
    onSession: (session) => sessions.push(session.id),
    onDelta: (text) => deltas.push(text),
    onProgress: (event) => progress.push(event),
    onAccepted: () => { accepted += 1; },
  });
  assert.deepEqual(deltas, ['po', 'ng']);
  assert.deepEqual([...new Set(sessions)], ['ses_chat_new']);
  assert.ok(accepted >= 1);
  assert.ok(progress.some((event) => event.kind === 'tool' && /Shell/.test(event.detail ?? '')));
  assert.ok(f.args().includes('--yolo'), 'danger-full-access 默认启用 --yolo');
  const first = await provider.read('ses_chat_new');
  assert.deepEqual(first.messages.map(({ role, content }) => [role, content]),
    [['user', 'hello'], ['assistant', 'pong']]);
  assert.equal(first.busy, false);
  assert.deepEqual((await provider.list()).map(({ id }) => id), ['ses_chat_new']);
  const created = f.requests().filter((item) => item.method === 'session/new').at(-1);
  const injected = created?.params?.['mcpServers'] as Array<{
    type?: string; name?: string; url?: string; headers?: Array<{ name?: string; value?: string }>;
  }>;
  assert.equal(injected?.[0]?.type, 'http');
  assert.equal(injected?.[0]?.name, 'daxe_memory');
  assert.equal(injected?.[0]?.url, 'http://127.0.0.1:5181/api/mcp');
  assert.equal(injected?.[0]?.headers?.[0]?.value, 'Bearer native-trae-token');
  const newSessionsBeforeResume = f.requests().filter((item) => item.method === 'session/new').length;
  assert.equal(newSessionsBeforeResume, 2, '一次 settings 发现 + 一次首轮 session/new');

  const resumedDeltas: string[] = [];
  await provider.send({
    sessionId: 'ses_chat_new',
    prompt: 'resume please',
    model: 'GLM-5.2',
    signal: new AbortController().signal,
    onSession() {},
    onDelta: (text) => resumedDeltas.push(text),
  });
  assert.deepEqual(resumedDeltas, ['res', 'umed']);
  const methods = f.requests().filter((item) => item.method).map((item) => item.method);
  assert.equal(methods.filter((method) => method === 'session/new').length, newSessionsBeforeResume);
  const loadIndex = methods.lastIndexOf('session/load');
  assert.ok(loadIndex > methods.indexOf('session/new'));
  assert.ok(methods.slice(loadIndex).includes('session/set_model'));
  const loaded = f.requests().filter((item) => item.method === 'session/load').at(-1);
  assert.equal(loaded?.params?.['sessionId'], 'ses_chat_new');
  const second = await provider.read('ses_chat_new');
  assert.deepEqual(second.messages.map(({ role, content }) => [role, content]),
    [['user', 'hello'], ['assistant', 'pong'], ['user', 'resume please'], ['assistant', 'resumed']]);
  assert.ok(!(await provider.read('ses_chat_new')).busy);
});

test('TraeChat 的模型目录可被自动化轮巡读取，状态服务识别本地 traecli', async (t) => {
  const f = fixture(t);
  const handle = dbFixture(t);
  insertTraeAgent(handle, f.bin, f.cwd);
  const agent = handle.sqlite.prepare(`SELECT id, name, platform_id AS platformId, adapter_type AS adapterType,
    adapter_config AS adapterConfig, args, command, cwd, device_id AS deviceId, scope, health, env, enabled,
    model_ref AS modelRef FROM agents WHERE id='trae-agent'`).get() as AgentRecord & { name: string };
  const execution = new PatrolExecution(handle, f.env);
  const fetched = await execution.models(agent);
  assert.deepEqual(fetched.models.map(({ id }) => id), ['Doubao-Seed-2.1-Pro', 'GLM-5.2']);

  const status = new AgentStatusService(handle, { checkLocalCli: true }).get('trae-agent');
  assert.equal(status.localCliAvailable, true);
  assert.equal(status.status, 'idle');
});

test('Trae 运行执行器按危险权限追加 --yolo，并转发 ACP 流式/工具事件', async (t) => {
  const f = fixture(t);
  const handle = dbFixture(t);
  insertTraeAgent(handle, f.bin, f.cwd);
  const events: Array<{ type: string; payload: unknown }> = [];
  const executor = createAgentExecutor(handle, { env: f.env });
  const result = await executor({
    runId: 'run-trae-1',
    agentId: 'trae-agent',
    prompt: 'say pong',
    workdir: f.cwd,
    signal: new AbortController().signal,
    emit: (type, payload) => events.push({ type, payload }),
  });
  assert.equal(result.exitCode, 0);
  assert.ok(f.args().includes('--yolo'));
  assert.ok(events.some((event) => event.type === 'text' && (event.payload as { text?: string }).text === 'po'));
  assert.ok(events.some((event) => event.type === 'text' && (event.payload as { text?: string }).text === 'ng'));
  assert.ok(events.some((event) => event.type === 'tool_call'));
  assert.ok(events.some((event) => event.type === 'tool_result'));
});

test('syncTraeModelCatalog 保留旧模型并去重写入模型目录', (t) => {
  const handle = dbFixture(t);
  insertTraeAgent(handle, join(tmpdir(), 'does-not-matter'), join(tmpdir(), 'does-not-matter'));
  handle.sqlite.prepare("UPDATE agents SET available_models='[\"custom-model\"]' WHERE id='trae-agent'").run();
  syncTraeModelCatalog(handle, 'trae-agent', {
    models: [{ id: 'new-model', label: 'New', efforts: [] }, { id: 'new-model', label: 'New', efforts: [] }],
    currentModel: 'new-model',
  });
  const row = handle.sqlite.prepare("SELECT available_models AS models, model_ref AS modelRef FROM agents WHERE id='trae-agent'")
    .get() as { models: string; modelRef: string | null };
  assert.deepEqual(JSON.parse(row.models), ['new-model', 'custom-model']);
  assert.equal(row.modelRef, 'new-model');
});
