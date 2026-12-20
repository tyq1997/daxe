import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { PatrolExecution } from '../automation-patrol/execution.ts';
import { nativeChatProvider, type AgentRecord } from './native-sessions.ts';

const SESSION_ID = '00000000-0000-7000-8000-000000000001';
const fakeGrokScript = [
  "import readline from 'node:readline';",
  "import { appendFileSync } from 'node:fs';",
  "const logPath = process.env.FAKE_GROK_LOG;",
  'const sessionId = ' + JSON.stringify(SESSION_ID) + ';',
  'let configOptions = [',
  "  { id: 'model', category: 'model', type: 'select', currentValue: 'grok-4.7', options: [",
  "    { value: 'grok-4.7', name: 'Grok 4.7' }, { value: 'grok-4.6', name: 'Grok 4.6' },",
  "    { value: 'grok-4.5', name: 'Grok 4.5' },",
  '  ] },',
  "  { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: 'high', options: [",
  "    { value: 'low', name: 'Low' }, { value: 'high', name: 'High' },",
  '  ] },',
  "  { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [",
  "    { value: 'plan', name: 'Plan' }, { value: 'acceptEdits', name: 'Accept edits' },",
  "    { value: 'bypassPermissions', name: 'Bypass permissions' },",
  '  ] },',
  '];',
  'function send(message) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n"); }',
  'function log(message) { if (logPath) appendFileSync(logPath, JSON.stringify(message) + "\\n"); }',
  'const lines = readline.createInterface({ input: process.stdin });',
  "lines.on('line', (line) => {",
  '  if (!line.trim()) return;',
  '  const message = JSON.parse(line);',
  '  log(message);',
  '  const { id, method, params } = message;',
  "  if (method === 'initialize') {",
  '    send({ id, result: { protocolVersion: 1, authMethods: [{ id: "cached_token" }],',
  '      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } } });',
  '    return;',
  '  }',
  "  if (method === 'authenticate') { send({ id, result: {} }); return; }",
  "  if (method === 'session/new' || method === 'session/load') {",
  '    const target = params?.sessionId ?? sessionId;',
  '    send({ id, result: { sessionId: target, configOptions } });',
  '    return;',
  '  }',
  "  if (method === 'session/set_config_option') {",
  '    configOptions = configOptions.map((option) => option.id === params.configId ? { ...option, currentValue: params.value } : option);',
  '    send({ id, result: { configOptions } });',
  '    return;',
  '  }',
  "  if (method === 'session/prompt') {",
  '    const target = params.sessionId;',
  '    setTimeout(() => {',
  '      send({ method: "session/update", params: { sessionId: target, update: {',
  "        sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'checking' } } } });",
  '      send({ method: "session/update", params: { sessionId: target, update: {',
  "        sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'read_file', status: 'in_progress' } } });",
  '      send({ method: "session/update", params: { sessionId: target, update: {',
  "        sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' } } });",
  '      send({ method: "session/update", params: { sessionId: target, update: {',
  "        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } } } });",
  '      send({ method: "session/update", params: { sessionId: target, update: {',
  "        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Grok' } } } });",
  "      send({ id, result: { stopReason: 'end_turn' } });",
  '    }, 5);',
  '    return;',
  '  }',
  '  if (id !== undefined) send({ id, error: { code: -32601, message: "unknown method" } });',
  '});',
].join('\n');

function fixture(t: TestContext): {
  db: DbHandle; dir: string; workdir: string; log: string; agent: AgentRecord;
} {
  const dir = mkdtempSync(join(tmpdir(), 'daex-grok-chat-'));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch { /* WAL 句柄 */ }
  });
  const db = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(db);
  t.after(() => closeDatabase(db));
  const workdir = join(dir, 'work');
  mkdirSync(workdir);
  const script = join(dir, 'fake-grok.mjs');
  const log = join(dir, 'requests.log');
  writeFileSync(script, fakeGrokScript);
  db.sqlite.prepare(`INSERT INTO agents
    (id, name, adapter_type, platform_id, command, args, cwd, scope, enabled, health,
     available_models, adapter_config, env, model_ref)
    VALUES (?, ?, 'acp', 'grok', ?, ?, ?, 'local', 1, 'connected', ?, '{}', ?, NULL)`)
    .run(
      'grok-1', 'Grok', process.execPath, JSON.stringify([script]), workdir,
      JSON.stringify(['grok-4.7', 'grok-4.6', 'grok-4.5']),
      JSON.stringify({ FAKE_GROK_LOG: log }),
    );
  const agent = db.sqlite.prepare(`SELECT id, platform_id AS platformId, adapter_type AS adapterType,
    adapter_config AS adapterConfig, args, command, cwd, device_id AS deviceId, scope, health,
    team_id AS teamId, env, enabled, model_ref AS modelRef FROM agents WHERE id='grok-1'`)
    .get() as AgentRecord;
  return { db, dir, workdir, log, agent };
}

function requests(log: string): Array<{ method?: string; params?: Record<string, unknown> }> {
  return readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as {
    method?: string; params?: Record<string, unknown>;
  });
}

test('Grok 原生 ACP：session/new 流式回复、工具进展、mcpServers 注入与 session/load 续接', async (t) => {
  const { db, agent, log, workdir } = fixture(t);
  const provider = nativeChatProvider(db, agent, { ...process.env });
  assert.ok(provider, 'Grok 应提供原生会话');
  assert.equal(provider.mode, 'native');
  assert.equal(provider.canCreate, true);
  assert.equal(provider.supportsNativeMemory, true);

  const sessions: Array<{ id: string; title: string; cwd: string }> = [];
  const deltas: string[] = [];
  const progress: Array<{ kind: string; detail?: string }> = [];
  let accepted = 0;
  await provider.send({
    prompt: '请检查这个仓库',
    model: 'grok-4.6',
    effort: 'low',
    signal: AbortSignal.timeout(20_000),
    memory: { url: 'http://127.0.0.1:5181/api/mcp', token: 'native-test-token',
      tools: ['search_team_memory'], writable: true, teamMemory: true },
    onSession: (session) => { sessions.push(session); },
    onDelta: (text) => { deltas.push(text); },
    onAccepted: () => { accepted += 1; },
    onProgress: (event) => { progress.push(event); },
  });

  assert.equal(deltas.join(''), 'Hello Grok');
  assert.equal(sessions.at(-1)?.id, SESSION_ID);
  assert.ok(accepted > 0, '应在会话被接受时通知调用方');
  assert.ok(progress.some((event) => event.kind === 'tool' && /read_file/.test(event.detail ?? '')),
    '应转发 ACP tool_call/tool_call_update');
  assert.ok(progress.some((event) => event.kind === 'text'));
  const firstRequests = requests(log);
  const methods = firstRequests.map((request) => request.method);
  assert.deepEqual(methods.slice(0, 3), ['initialize', 'authenticate', 'session/new']);
  const created = firstRequests.find((request) => request.method === 'session/new');
  assert.equal(created?.params?.['cwd'], workdir);
  assert.equal((created?.params?.['_meta'] as { yoloMode?: boolean } | undefined)?.yoloMode, true);
  const servers = created?.params?.['mcpServers'] as Array<{
    type?: string; name?: string; url?: string; headers?: Array<{ name?: string; value?: string }>;
  }>;
  assert.equal(servers?.[0]?.type, 'http');
  assert.equal(servers?.[0]?.url, 'http://127.0.0.1:5181/api/mcp');
  assert.equal(servers?.[0]?.headers?.[0]?.name, 'Authorization');
  assert.equal(servers?.[0]?.headers?.[0]?.value, 'Bearer native-test-token');
  assert.ok(firstRequests.some((request) => request.method === 'session/set_config_option' &&
    request.params?.['configId'] === 'model' && request.params?.['value'] === 'grok-4.6'));
  assert.ok(firstRequests.some((request) => request.method === 'session/set_config_option' &&
    request.params?.['configId'] === 'reasoning_effort' && request.params?.['value'] === 'low'));

  const list = await provider.list();
  assert.equal(list.length, 1);
  assert.equal(list[0]?.id, SESSION_ID);
  assert.equal(list[0]?.busy, false);
  const snapshot = await provider.read(SESSION_ID);
  assert.deepEqual(snapshot.messages.map((message) => [message.role, message.content]), [
    ['user', '请检查这个仓库'], ['assistant', 'Hello Grok'],
  ]);

  // 实时模型目录来自 session/new 的 configOptions。
  assert.ok(provider.settings, 'Grok provider 应提供模型设置');
  const settings = await provider.settings();
  assert.deepEqual(settings.models.map((model) => model.id), ['grok-4.7', 'grok-4.6', 'grok-4.5']);
  assert.equal(settings.currentModel, 'grok-4.7');
  assert.deepEqual(settings.models[0]?.efforts.map((effort) => effort.id), ['low', 'high']);

  // 续接必须走 session/load，保持原会话 ID，不伪造新会话。
  writeFileSync(log, '');
  const resumedDeltas: string[] = [];
  await provider.send({
    sessionId: SESSION_ID,
    prompt: '继续',
    model: 'grok-4.5',
    signal: AbortSignal.timeout(20_000),
    onSession: (session) => { sessions.push(session); },
    onDelta: (text) => { resumedDeltas.push(text); },
  });
  assert.equal(resumedDeltas.join(''), 'Hello Grok');
  const resumed = requests(log);
  const load = resumed.find((request) => request.method === 'session/load');
  assert.ok(load, '续接应走 session/load');
  assert.equal(load?.params?.['sessionId'], SESSION_ID);
  assert.equal(resumed.some((request) => request.method === 'session/new'), false);
  assert.ok(Array.isArray(load?.params?.['mcpServers']), '续接也应注入 ACP mcpServers');
  assert.ok(resumed.some((request) => request.method === 'session/set_config_option' &&
    request.params?.['value'] === 'grok-4.5'));
  const after = await provider.read(SESSION_ID);
  assert.equal(after.messages.length, 4);

  const execution = new PatrolExecution(db, { ...process.env });
  const live = await execution.models(execution.agent('grok-1')!);
  assert.deepEqual(live.models.map((model) => model.id), ['grok-4.7', 'grok-4.6', 'grok-4.5']);
});
