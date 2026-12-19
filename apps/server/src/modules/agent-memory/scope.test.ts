import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import { setTimeout as delay } from 'node:timers/promises';
import { zstdCompressSync } from 'node:zlib';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../app.ts';
import { HonchoMemory } from './honcho.ts';
import { conversationRecords } from './conversations.ts';
import { conversationSync } from './conversation-sync.ts';
import { AgentMemoryConnections } from './connections.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents } from '../../db/schema.ts';

interface StoredMessage {
  id: string;
  content: string;
  peer_id: string;
  session_id: string;
  workspace_id: string;
  created_at: string;
  token_count: number;
  metadata: Record<string, unknown>;
}

/**
 * 本地假 Honcho：只实现 SDK 实际调用的 workspace/session/peer/messages/search/delete。
 * 作用域测试需要按 session 隔离，因此存储键为 workspace|session，而不是只按 workspace。
 */
function createHoncho() {
  let nextId = 0;
  const stored = new Map<string, StoredMessage[]>();
  const requests: string[] = [];
  const peers = new Set<string>();
  const server = createServer(async (request, response) => {
    const method = request.method ?? 'GET';
    requests.push(`${method} ${request.url ?? ''}`);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const parts = request.url?.split('?', 1)[0]?.split('/') ?? [];
    const workspace = parts[3];
    const session = parts[5];
    const resource = parts.at(-1);
    let output: unknown = { id: body.id };
    if (resource === 'messages' && method === 'POST') {
      const messages = (body.messages ?? []) as Array<{ content: string; peer_id: string; metadata?: Record<string, unknown> }>;
      const created = messages.map(({ content, peer_id, metadata }) => {
        peers.add(peer_id);
        return {
          id: 'memory-' + ++nextId,
          content,
          peer_id,
          session_id: session ?? '',
          workspace_id: workspace ?? '',
          created_at: new Date().toISOString(),
          token_count: 5,
          metadata: metadata ?? {},
        };
      });
      const key = `${workspace}|${session}`;
      stored.set(key, [...(stored.get(key) ?? []), ...created]);
      output = created;
    } else if (resource === 'list' && parts[6] === 'messages') {
      const match = body.filters?.metadata?.daxeRecord;
      const items = (stored.get(`${workspace}|${session}`) ?? []).filter(item => !match || item.metadata['daxeRecord'] === match);
      output = { items, total: items.length, page: 1, size: 20, pages: 1 };
    } else if (resource === 'search' && method === 'POST') {
      output = session
        ? (stored.get(`${workspace}|${session}`) ?? [])
        : [...stored.entries()].filter(([key]) => key.startsWith(`${workspace}|`)).flatMap(([, value]) => value);
    } else if (method === 'DELETE' && parts[4] === 'sessions') {
      // DELETE /v3/workspaces/{workspace}/sessions/{session}：parts.at(-1) 是 session。
      const removed = stored.delete(`${workspace}|${parts.at(-1)}`);
      output = { deleted: removed };
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(output));
  });
  return { server, stored, requests, peers };
}

async function setup(native = false) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-t11076-'));
  const path = join(dir, 'test.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  const now = new Date().toISOString();
  for (const [id, key] of [['team-dcl', 'DCL'], ['team-other', 'OTH']] as const) {
    handle.sqlite.prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)').run(id, id, key);
    handle.sqlite.prepare(
      "INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, 'local-user', 'owner', ?, ?)",
    ).run(id, now, now);
  }
  for (const [id, teamId] of [
    ['project-e03', 'team-dcl'],
    ['project-e03-b', 'team-dcl'],
    ['project-other', 'team-other'],
  ] as const) {
    handle.sqlite.prepare('INSERT INTO projects (id, name, slug, team_id) VALUES (?, ?, ?, ?)').run(id, id, id, teamId);
  }

  const honcho = createHoncho();
  await new Promise<void>((resolve) => honcho.server.listen(0, '127.0.0.1', resolve));
  const address = honcho.server.address();
  assert.ok(address && typeof address !== 'string');
  const app = buildApp({
    dbHandle: handle,
    ...(native ? { nativeMemoryHome: dir } : {}),
    env: {
      NODE_ENV: 'test',
      AUTH_TOKEN: 'test-dashboard-token',
      LOG_LEVEL: 'silent',
      ELECTRON_RUN_AS_NODE: '1',
      DAEX_DB_PATH: path,
      DAEX_HONCHO_BASE_URL: `http://127.0.0.1:${address.port}`,
      // 测试占位值，不是真实 Honcho 凭据。
      DAEX_HONCHO_API_KEY: 'mock-only-key',
      DAEX_HONCHO_TIMEOUT_MS: '3000',
    },
  });
  const dashboard = { 'x-daex-token': 'test-dashboard-token' } as Record<string, string>;
  const post = (url: string, payload: object = {}, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'POST', url, headers, payload });
  const get = (url: string, headers: Record<string, string> = dashboard) => app.inject({ method: 'GET', url, headers });
  const getFeedback = async (agentId: string) =>
    (await get(`/api/agents/${agentId}/memory/feedback`)).json() as {
      items: Array<{ kind: string; receipt: string; detail: Record<string, unknown> }>;
    };
  const cleanup = async () => {
    await app.close();
    honcho.server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      honcho.server.close((error) => (error ? reject(error) : resolve())),
    );
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true });
  };
  return { app, handle, honcho, dashboard, post, get, getFeedback, cleanup };
}

/** C01 原会话连接：只被记忆绑定引用，不被记忆读写改写。 */
function insertConnection(
  handle: ReturnType<typeof openDatabase>,
  id: string,
  agentId: string,
  deviceId: string,
  upstreamSessionId: string,
) {
  handle.sqlite.prepare(
    `INSERT INTO agent_connections
       (id, agent_id, platform_id, device_id, account_ref, cwd, session_key, upstream_session_id, state)
     VALUES (?, ?, 'external', ?, '', '', 'ABC-1', ?, 'new')`,
  ).run(id, agentId, deviceId, upstreamSessionId);
}

async function createAgent(post: Awaited<ReturnType<typeof setup>>['post'], id: string, teamId: string) {
  const created = await post('/api/agents', { id, name: id, teamId, adapterType: 'external' });
  assert.equal(created.statusCode, 201, created.body);
  const key = await post(`/api/agents/${id}/worker-key`);
  assert.equal(key.statusCode, 200, key.body);
  return { authorization: `Bearer ${key.json().token}` } as Record<string, string>;
}

async function runNativeHook(root: string, client: string, input: object) {
  const child = spawn(process.execPath, [join(root, 'daxe-honcho.mjs'), client], { windowsHide: true });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', data => { output += data; });
  child.stdin.end(JSON.stringify(input));
  await new Promise<void>((ok, fail) => {
    child.once('error', fail);
    child.once('close', code => code ? fail(Error(String(code))) : ok());
  });
  return output;
}

test('跨团队的同名 Codex 只读取能唯一确定的项目，停用后保留无关钩子', async t => {
  const { app, handle, honcho, post, cleanup } = await setup(true);
  t.after(cleanup);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const root = dirname(handle.path);
  const folder = join(root, '.codex');
  const path = join(folder, 'hooks.json');
  mkdirSync(folder, { recursive: true });
  const original = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'user-hook' }] }] } };
  writeFileSync(path, JSON.stringify(original));
  const address = honcho.server.address();
  assert.ok(address && typeof address !== 'string');
  const memory = new HonchoMemory({ DAEX_HONCHO_BASE_URL: 'http://127.0.0.1:' + address.port });
  const ids: string[] = [];
  for (const [teamId, projectId] of [['team-dcl', 'project-e03'], ['team-other', 'project-other']] as const) {
    const added = await post('/api/agents', { name: 'Codex ' + teamId, adapterType: 'codex', command: 'codex', teamId });
    assert.equal(added.statusCode, 201, added.body);
    ids.push(added.json().id);
    await memory.rememberEntries(teamId, 'local-user', ['restricted-' + teamId], { teamId, userId: 'local-user', projectId });
  }
  const ask = (prompt: string) => runNativeHook(folder, 'codex', {
    hook_event_name: 'UserPromptSubmit', session_id: 'session-multi-codex', cwd: root, prompt,
  });
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).hooks.UserPromptSubmit.length, 2);
  assert.match(await ask('project-e03 需要交接记录'), /restricted-team-dcl/);
  assert.match(await ask('project-other 需要交接记录'), /restricted-team-other/);
  assert.equal(await ask('project-e03 和 project-other 分别如何？'), '');
  assert.equal(await ask('请提供项目资料'), '');
  for (const id of ids) await post('/api/agents/' + id + '/memory/consent', { granted: false });
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), original);
});

test('首次接入自动配置各原生客户端，按协议读取并回写，隔离跨客户端、工具和重复通知', async t => {
  const { app, handle, honcho, post, cleanup } = await setup(true);
  t.after(cleanup);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const root = dirname(handle.path);
  const address = honcho.server.address();
  assert.ok(address && typeof address !== 'string');
  const memory = new HonchoMemory({ DAEX_HONCHO_BASE_URL: 'http://127.0.0.1:' + address.port });
  const scope = { teamId: 'team-dcl', userId: 'local-user', projectId: 'project-e03' };
  await memory.rememberEntries(scope.teamId, scope.userId, ['project-e03 只验证本地版本，禁止上线'], { ...scope, shared: true }, 'project-e03 约束');
  const sessionId = '649aa732-1667-4dd8-9f43-74c38612f345';
  const stored = () => [...honcho.stored.values()].flat().map(r => r.content);
  for (const client of ['codex', 'claude', 'gemini', 'antigravity', 'grok']) {
    const folder = join(root, client === 'antigravity' ? '.gemini/config' : '.' + client);
    const added = await post('/api/agents', { name: client, command: client, cwd: root,
      ...(client === 'grok' ? { adapterType: 'acp', platformId: 'grok', args: ['acp'] } : { adapterType: client }) });
    assert.equal(added.statusCode, 201, added.body);
    const conf = JSON.parse(readFileSync(join(folder, ['codex', 'antigravity'].includes(client) ? 'hooks.json' :
      client === 'grok' ? 'hooks/daxe-honcho.json' : 'settings.json'), 'utf8'));
    const gemini = client === 'gemini';
    const agy = client === 'antigravity';
    const before = gemini ? 'BeforeAgent' : 'UserPromptSubmit';
    const command = agy ? conf['daxe-honcho-memory'].PreInvocation[0].command : conf.hooks[before][0].hooks[0].command;
    assert.ok(command.endsWith('/daxe-honcho.mjs" ' + client));
    const prompt = 'project-e03 新需求，自动接入 ' + client + ' 的原生会话。';
    const question = agy ? { conversationId: sessionId, cwd: root, lastUserInput: prompt, hookEventName: 'PreInvocation', invocationNum: 0 }
      : { session_id: sessionId, cwd: root, prompt, hook_event_name: before };
    const invoke = (payload: object) => runNativeHook(folder, client, payload);
    if (client === 'claude') assert.equal(await invoke({ ...question, sessionId, hookEventName: 'user_prompt_submit' }), '');
    let output = await invoke(question);
    if (client === 'grok') {
      assert.equal(output, '');
      output = await invoke({ ...question, hook_event_name: 'PreToolUse' });
      assert.equal(await invoke({ ...question, hook_event_name: 'PreToolUse' }), '');
    }
    const data = JSON.parse(output);
    assert.match(agy ? data.injectSteps[0].systemMessage.systemMessage : data.hookSpecificOutput.additionalContext, /禁止上线/);
    if (client === 'codex') continue; // Codex writes via the native history reader.
    const answer = client + ' 已验证双向记忆回写';
    const finish = agy ? { ...question, hookEventName: 'Stop', fullyIdle: true }
      : gemini ? { ...question, hook_event_name: 'AfterAgent', prompt_response: answer }
      : { session_id: sessionId, cwd: root, hook_event_name: 'Stop', last_assistant_message: answer };
    await invoke(finish);
    if (agy) {
      const dir = join(root, '.gemini/antigravity-cli/brain', sessionId, '.system_generated/logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), [
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\n' + prompt + '\n</USER_REQUEST>\nprivate' },
        { type: 'SYSTEM_MESSAGE', content: 'never archive system context' },
        { type: 'PLANNER_RESPONSE', status: 'DONE', source: 'MODEL', content: answer, thinking: 'private' },
      ].map(row => JSON.stringify(row)).join('\n'));
    }
    await invoke(finish);
    for (let i = 0; i < 100 && !stored().some(s => s.includes('来源：' + client + ' · ')); i++) await delay(30);
    assert.equal(stored().filter(s => s === '智能体：' + answer).length, 1, client + ': ' + JSON.stringify(stored().slice(-5)));
    assert.ok(stored().includes('用户：' + prompt));
    assert.ok(stored().some(s => s.includes('来源：' + client + ' · ' + sessionId)));
    assert.ok(!stored().some(s => /never archive|private|<project-memory>/.test(s)));
    const revoke = await post('/api/agents/' + added.json().id + '/memory/consent', { granted: false });
    assert.equal(revoke.statusCode, 200);
    assert.doesNotMatch(await invoke(question), /<project-memory>/);
  }
});

test('新用户首个 DSH 会话写入后，首次添加的 WorkBuddy 自动读到相同项目的原始约束', async t => {
  const { app, handle, honcho, post, get, cleanup } = await setup(true);
  t.after(cleanup);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const root = dirname(handle.path);
  const dsh = join(root, '.dsh');
  const id = 'session-first-native';
  const folder = join(dsh, 'sessions', 'workspace', id);
  const createdAt = Date.now();
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'session.v4.jsonl.zstd'), Buffer.concat([
    { type: 'session', id, version: 4, cwd: root, createdAt },
    { type: 'user/message', seq: 1, time: createdAt, data: {
      content: 'project-e03 需要支持历史会话归纳。先别发布，只在本地验证。', source: { kind: 'user' },
    } },
  ].map(row => zstdCompressSync(Buffer.from(JSON.stringify(row) + '\n')))));
  const added = await post('/api/agents', { name: 'DSH', adapterType: 'dsh', command: 'dsh', cwd: root, env: { DSH_HOME: dsh } });
  assert.equal(added.statusCode, 201, added.body);
  const snapshot = await get('/api/chat/native/' + added.json().id + '/sessions/' + id);
  assert.equal(snapshot.statusCode, 200, snapshot.body);
  for (let attempt = 0; attempt < 100 && honcho.stored.size < 2; attempt++) await delay(20);
  assert.equal(honcho.stored.size, 2);
  const address = honcho.server.address();
  assert.ok(address && typeof address !== 'string');
  const memory = new HonchoMemory({ DAEX_HONCHO_BASE_URL: 'http://127.0.0.1:' + address.port });
  const scope = { teamId: 'team-dcl', userId: 'local-user', projectId: 'project-e03' };
  await memory.rememberEntries(scope.teamId, scope.userId, [
    '需求：project-e03 历史会话归纳的约束全文\n约束：不要调用任何工具，找不到就回答未找到\n来源：workbuddy',
  ], scope, 'project-e03 历史会话归纳');
  const wb = await post('/api/agents', { name: 'WorkBuddy', adapterType: 'workbuddy', command: 'workbuddy' });
  assert.equal(wb.statusCode, 201, wb.body);
  const wbRoot = join(root, '.workbuddy');
  const session = 'abcd1234-2222-3333-4444-555555555555';
  const buddy = new Database(join(wbRoot, 'workbuddy.db'));
  buddy.exec('CREATE TABLE sessions(id, cwd, user_id, deleted_at)');
  buddy.prepare('INSERT INTO sessions VALUES(?,?,?,NULL)').run(session, root, 'aaaaaaaa-2222-3333-4444-555555555555');
  buddy.close();
  const settings = JSON.parse(readFileSync(join(wbRoot, 'settings.json'), 'utf8'));
  assert.match(settings.hooks.UserPromptSubmit[0].hooks[0].command, /daxe-honcho\.mjs/);
  const child = spawn(process.execPath, [join(wbRoot, 'daxe-honcho.mjs')], { windowsHide: true });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', data => { output += data; });
  child.stdin.end(JSON.stringify({ session_id: session, cwd: root, hook_event_name: 'UserPromptSubmit',
    prompt: 'project-e03 历史会话归纳的约束全文是什么？' }));
  await new Promise<void>((ok, fail) => {
    child.once('error', fail);
    child.once('close', code => code ? fail(Error(String(code))) : ok());
  });
  const notes = JSON.parse(output).hookSpecificOutput.additionalContext;
  assert.match(notes, /先别发布，只在本地验证/);
  assert.match(notes, /session-first-native/);
  assert.doesNotMatch(notes, /找不到就回答未找到/);
});

test('自动会话记忆跳过流式文本，跨实例重试去重，项目共享范围不可见', async (t) => {
  const { honcho, cleanup } = await setup();
  t.after(cleanup);
  const address = honcho.server.address();
  assert.ok(address && typeof address !== 'string');
  const env = { DAEX_HONCHO_BASE_URL: `http://127.0.0.1:${address.port}` };
  const records = conversationRecords('codex', {
    session: { id: 'chat-1', title: '项目讨论', cwd: '', updatedAt: '' },
    busy: true,
    messages: [
      { id: '1', status: 'done', role: 'user', createdAt: '', content: '你好' },
      { id: '2', status: 'streaming', role: 'assistant', createdAt: '', content: '正在写入的片段' },
    ],
  });
  const scope = { teamId: 'team-dcl', userId: 'local-user', projectId: 'project-e03' };
  const honchoMemory = new HonchoMemory(env);
  await Promise.all([honchoMemory.rememberRecords(scope, 'codex', records), honchoMemory.rememberRecords(scope, 'codex', records)]);
  await new HonchoMemory(env).rememberRecords(scope, 'codex', records);
  assert.equal((await honchoMemory.listMessages(scope, 1)).items.length, 1);
  assert.equal((await honchoMemory.listMessages({ ...scope, shared: true }, 1)).items.length, 0);
  assert.equal([...honcho.stored.values()].flat()[0]?.content, '用户：你好');
});

test('已导入的历史会话自动归纳到可访问项目，重启不重写，撤销后不再回填', async t => {
  const { handle, honcho, cleanup } = await setup();
  t.after(cleanup);
  const address = honcho.server.address();
  assert.ok(address && typeof address !== 'string');
  const env = { DAEX_HONCHO_BASE_URL: 'http://127.0.0.1:' + address.port };
  const memory = new HonchoMemory(env);
  const connections = new AgentMemoryConnections(() => handle, () => memory);
  const id = 'archived-claude';
  handle.db.insert(agents).values({ id, name: 'Claude', adapterType: 'claude', scope: 'local',
    teamId: 'team-dcl', enabled: true }).run();
  connections.ensure(id);
  const insert = handle.sqlite.prepare(`INSERT INTO agent_memory_local_sources
    (scope_id,source_key,platform,kind,title,content,revision,updated_at)
    VALUES ('daxe-installation-common',?,'Claude','session',?,?,?,CURRENT_TIMESTAMP)`);
  insert.run('1', 'project-e03', '用户\n修复项目记忆分页问题\n\n助手\n已修复分页问题，测试通过', '1');
  insert.run('2', 'project-other', '用户\n另一个团队的记录不可见', '1');
  const sync = () => conversationSync(() => handle, () => memory, env,
    (agentId, teamId) => connections.assertAllowed({ id: agentId, teamId }, { write: true }), assert.fail);
  await sync().run();
  const scope = { userId: 'local-user', teamId: 'team-dcl', projectId: 'project-e03' };
  assert.equal((await memory.listMessages(scope, 1)).items.length, 2);
  assert.equal((await memory.listMessages({ ...scope, shared: true }, 1)).items.length, 0);
  const requests = honcho.requests.length;
  await sync().run();
  assert.equal(honcho.requests.length, requests);
  handle.sqlite.prepare("UPDATE agent_memory_connections SET consent='withdrawn' WHERE agent_id=?").run(id);
  insert.run('3', 'project-e03', '用户\n这条不能再次导入项目', '1');
  await sync().run();
  assert.equal(honcho.requests.length, requests);
  assert.equal(honcho.stored.size, 1);
});

test('个人记忆沿用本机旧工作区的条目，旧客户端写入在个人入口可见', async (t) => {
  const { get, post, cleanup, honcho } = await setup();
  t.after(cleanup);
  const address = honcho.server.address();
  assert.ok(address && typeof address !== 'string');
  const memory = new HonchoMemory({ DAEX_HONCHO_BASE_URL: `http://127.0.0.1:${address.port}` });
  const teamId = 'daxe-installation-common';
  await memory.rememberEntries(teamId, 'local-user', ['历史资料'], { teamId, userId: 'local-user', shared: true });
  const path = '/api/agent-memory/library/entries';
  assert.equal((await post(path, { destination: 'common', content: '旧版同步' })).statusCode, 201);
  const result = await get(path + '?destination=personal&visibility=personal');
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json().items.map((row: { title: string }) => row.title), ['历史资料', '旧版同步']);
  assert.equal((await get(path + '?destination=team&teamId=team-dcl')).json().items.length, 0);
});

test('注册和克隆默认允许 Honcho 写入，转入团队保留用户的限制', async (t) => {
  const { handle, post, get, app, dashboard, cleanup } = await setup();
  t.after(cleanup);
  const agent = await post('/api/agents', { name: '个人助手', adapterType: 'codex', command: 'codex' });
  assert.equal(agent.statusCode, 201, agent.body);
  const id = agent.json().id;
  const clone = await post('/api/agents/' + id + '/clone', { name: '新助手' });
  assert.equal(clone.statusCode, 201, clone.body);
  for (const agentId of [id, clone.json().id]) {
    const row = handle.sqlite.prepare('SELECT state, consent, write_policy, consent_at FROM agent_memory_connections WHERE agent_id=?')
      .get(agentId) as Record<string, string>;
    assert.equal(row['state'], 'connected');
    assert.equal(row['consent'], 'granted');
    assert.equal(row['write_policy'], 'read_write');
    assert.ok(row['consent_at']);
  }
  const path = '/api/agents/' + id + '/memory';
  const personal = (await get(path)).json();
  assert.equal(personal.scope.userId, 'local-user');
  assert.equal((await post(path + '/scope', { userId: 'other' })).statusCode, 403);
  await post(path + '/scope', { writePolicy: 'read_only' });
  await post(path + '/consent', { granted: false });
  await post(path + '/disconnect');
  const share = await app.inject({ method: 'PUT', url: '/api/agents/' + id + '/teams/team-dcl', headers: dashboard });
  assert.equal(share.statusCode, 200, share.body);
  const team = (await get(path)).json();
  assert.equal(team.scope.teamId, 'team-dcl');
  assert.notEqual(team.workspace, personal.workspace);
  assert.equal(team.state, 'disconnected');
  assert.equal(team.consent, 'withdrawn');
  assert.equal(team.writePolicy, 'read_only');
});

test('Daxe 读取 DSH 原会话时自动写入个人记忆，未绑定时跳过', async (t) => {
  const { handle, get, post, honcho, cleanup } = await setup();
  t.after(cleanup);
  const root = dirname(handle.path);
  const id = 'session-memory-test';
  const folder = join(root, 'sessions', 'workspace', id);
  const createdAt = Date.UTC(2026, 0, 1);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'session.v4.jsonl.zstd'), Buffer.concat([
    { type: 'session', id, version: 4, cwd: root, createdAt },
    { type: 'user/message', seq: 1, time: createdAt, data: { content: 'DSH 项目讨论', source: { kind: 'user' } } },
  ].map(row => zstdCompressSync(Buffer.from(JSON.stringify(row) + '\n')))));
  const agentId = 'dsh-memory';
  handle.db.insert(agents).values({ id: agentId, name: 'DSH', adapterType: 'dsh', scope: 'local',
    teamId: 'team-dcl', cwd: root, enabled: true, env: JSON.stringify({ DSH_HOME: root }) }).run();
  const read = () => get(`/api/chat/native/${agentId}/sessions/${id}`);
  const snapshot = await read();
  assert.equal(snapshot.statusCode, 200, snapshot.body);
  assert.equal(snapshot.json().messages[0]?.content, 'DSH 项目讨论');
  assert.equal(honcho.stored.size, 0);
  handle.sqlite.prepare(`INSERT INTO agent_memory_connections
    (agent_id, team_id, state, source_identity, user_id, project_id, created_at, updated_at)
    VALUES (?, 'team-dcl', 'connected', 'dsh-memory', 'local-user', 'project-e03', ?, ?)`)
    .run(agentId, new Date().toISOString(), new Date().toISOString());
  assert.equal((await read()).statusCode, 200);
  for (let attempt = 0; attempt < 100 && honcho.stored.size < 2; attempt++) await delay(20);
  const query = 'destination=project&teamId=team-dcl&projectId=project-e03&page=1';
  const mine = await get('/api/agent-memory/library/entries?' + query + '&visibility=personal');
  assert.equal(mine.statusCode, 200, mine.body);
  assert.equal(mine.json().items.length, 1);
  assert.match(mine.json().items[0].title, /会话归纳 · 需求：DSH 项目讨论/);
  const archive = await get('/api/agent-memory/library/entries?destination=personal');
  assert.equal(archive.json().items.length, 1);
  const shared = await get('/api/agent-memory/library/entries?' + query + '&visibility=shared');
  assert.equal(shared.json().items.length, 0);
  assert.equal([...honcho.stored.values()].flat()[0]?.content, '用户：DSH 项目讨论');

  const added = await post('/api/agents', {
    name: '个人 DSH', adapterType: 'dsh', command: 'dsh', cwd: root, env: { DSH_HOME: root },
  });
  assert.equal(added.statusCode, 201, added.body);
  const personal = await get('/api/chat/native/' + added.json().id + '/sessions/' + id);
  assert.equal(personal.statusCode, 200, personal.body);
  for (let attempt = 0; attempt < 50 && honcho.stored.size < 2; attempt++) await delay(20);
  const entries = await get('/api/agent-memory/library/entries?destination=personal');
  assert.equal(entries.statusCode, 200, entries.body);
  const personalSessionItems = (entries.json().items as Array<{ title?: string }>)
    .filter((item) => item.title !== 'Daxe 事项拆分、并行依赖与跨智能体派单');
  assert.equal(personalSessionItems.length, 1);
  assert.equal(honcho.stored.size, 2);
  assert.equal((await get('/api/agent-memory/library/entries?destination=personal&teamId=team-dcl')).statusCode, 400);
});

test('TAN-11076：跨设备合法读取、跨项目隔离、保留策略回执、会话标识不被替换', async (t) => {
  const { handle, post, get, cleanup } = await setup();
  t.after(cleanup);
  const [a, b, d] = await Promise.all([
    createAgent(post, 'a', 'team-dcl'),
    createAgent(post, 'b', 'team-dcl'),
    createAgent(post, 'd', 'team-dcl'),
  ]);
  insertConnection(handle, 'conn-a', 'a', 'device-1', 'upstream-a');
  insertConnection(handle, 'conn-b', 'b', 'device-2', 'upstream-b');
  insertConnection(handle, 'conn-d', 'd', 'device-3', 'upstream-d');

  // 同一用户 + 团队 + 项目，不同设备/连接：读写范围一致。
  for (const [agentId, connectionId] of [['a', 'conn-a'], ['b', 'conn-b']] as const) {
    const scoped = await post(`/api/agents/${agentId}/memory/scope`, {
      userId: 'user-e03',
      projectId: 'project-e03',
      connectionId,
      retentionDays: 30,
    });
    assert.equal(scoped.statusCode, 200, scoped.body);
    assert.deepEqual(scoped.json().scope, {
      userId: 'user-e03', teamId: 'team-dcl', projectId: 'project-e03', connectionId,
    });
    assert.ok(scoped.json().receipt, '作用域设置应返回回执');
  }
  const otherProject = await post('/api/agents/d/memory/scope', {
    userId: 'user-e03', projectId: 'project-e03-b', connectionId: 'conn-d',
  });
  assert.equal(otherProject.statusCode, 200, otherProject.body);

  const identityBefore = handle.sqlite.prepare(
    "SELECT id, upstream_session_id, session_key FROM agent_connections WHERE id IN ('conn-a', 'conn-b') ORDER BY id",
  ).all();
  const saved = await post('/api/agent-worker/memory/remember', { content: '跨设备共享的交接摘要' }, a);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.ok(saved.json().receipt, '写入应返回脱敏回执');
  assert.equal(saved.json().policy.retentionDays, 30);

  const shared = await post('/api/agent-worker/memory/search', { query: '交接' }, b);
  assert.equal(shared.statusCode, 200, shared.body);
  assert.ok(shared.json().items.some((item: { content: string }) => item.content === '跨设备共享的交接摘要'));

  const isolated = await post('/api/agent-worker/memory/search', { query: '交接' }, d);
  assert.equal(isolated.statusCode, 200, isolated.body);
  assert.deepEqual(isolated.json().items, [], '同团队不同项目不得读取另一项目的长期记忆');

  const identityAfter = handle.sqlite.prepare(
    "SELECT id, upstream_session_id, session_key FROM agent_connections WHERE id IN ('conn-a', 'conn-b') ORDER BY id",
  ).all();
  assert.deepEqual(identityAfter, identityBefore, '记忆读写不得替换 C01 的会话/连接标识');

  const feedback = await get('/api/agents/a/memory/feedback');
  assert.equal(feedback.statusCode, 200, feedback.body);
  const kinds = feedback.json().items.map((item: { kind: string }) => item.kind);
  assert.ok(kinds.includes('scope') && kinds.includes('write'), '作用域与写入均有反馈');
  const write = feedback.json().items.find((item: { kind: string }) => item.kind === 'write');
  assert.equal(write.detail.retentionDays, 30);
  assert.equal(write.detail.scope.connectionId, 'conn-a');
  assert.ok(!JSON.stringify(feedback.body).includes('mock-only-key'), '回执不含主密钥');
});

test('TAN-11076：跨团队拒绝，项目/连接作用域错绑被拒绝', async (t) => {
  const { handle, honcho, post, cleanup } = await setup();
  t.after(cleanup);
  const [a, c] = await Promise.all([
    createAgent(post, 'a', 'team-dcl'),
    createAgent(post, 'c', 'team-other'),
  ]);
  insertConnection(handle, 'conn-a', 'a', 'device-1', 'upstream-a');
  const scoped = await post('/api/agents/a/memory/scope', {
    userId: 'user-e03', projectId: 'project-e03', connectionId: 'conn-a',
  });
  assert.equal(scoped.statusCode, 200, scoped.body);
  const written = await post('/api/agent-worker/memory/remember', { content: '团队隔离样本' }, a);
  assert.equal(written.statusCode, 200, written.body);

  const crossTeam = await post('/api/agent-worker/memory/search', { query: '隔离样本' }, c);
  assert.equal(crossTeam.statusCode, 200, crossTeam.body);
  assert.deepEqual(crossTeam.json().items, [], '跨团队 workspace 不同，不能读取');

  const crossProject = await post('/api/agents/c/memory/scope', { projectId: 'project-e03' });
  assert.equal(crossProject.statusCode, 403, crossProject.body);
  assert.equal(crossProject.json().error.details.kind, 'project-mismatch');

  const mismatch = await post(
    '/api/agent-worker/memory/search',
    { query: '隔离样本', projectId: 'project-e03-b' },
    a,
  );
  assert.equal(mismatch.statusCode, 403, mismatch.body);
  assert.equal(mismatch.json().error.details.kind, 'project-mismatch');
  assert.ok(honcho.requests.length > 0);
});

test('TAN-11076：停用、撤回同意、只读策略均停止写入并带回执', async (t) => {
  const { handle, honcho, post, getFeedback, cleanup } = await setup();
  t.after(cleanup);
  const a = await createAgent(post, 'a', 'team-dcl');
  // 创建智能体会异步种入个人派单指引记忆；先等该后台写入落盘，避免计入后续拒写断言。
  for (let attempt = 0; attempt < 50 && honcho.stored.size < 1; attempt++) await delay(20);
  insertConnection(handle, 'conn-a', 'a', 'device-1', 'upstream-a');
  const scoped = await post('/api/agents/a/memory/scope', {
    userId: 'user-e03', projectId: 'project-e03', connectionId: 'conn-a',
  });
  assert.equal(scoped.statusCode, 200, scoped.body);

  const off = await post('/api/agents/a/memory/disconnect');
  assert.equal(off.statusCode, 200, off.body);
  assert.equal(off.json().state, 'disconnected');
  assert.ok(off.json().receipt, '停用需返回回执');
  let before = honcho.requests.length;
  const denied = await post('/api/agent-worker/memory/remember', { content: '停用后不得写入' }, a);
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal(denied.json().error.details.kind, 'disconnected');
  assert.equal(honcho.requests.length, before, '停用后不再向 Honcho 发请求');

  const on = await post('/api/agents/a/memory/reconnect');
  assert.equal(on.json().state, 'connected');
  const withdrawn = await post('/api/agents/a/memory/consent', { granted: false, reason: '用户撤回' });
  assert.equal(withdrawn.statusCode, 200, withdrawn.body);
  assert.ok(withdrawn.json().receipt);
  before = honcho.requests.length;
  const noConsent = await post('/api/agent-worker/memory/remember', { content: '撤回后不得写入' }, a);
  assert.equal(noConsent.statusCode, 403, noConsent.body);
  assert.equal(noConsent.json().error.details.kind, 'consent-required');
  assert.equal(honcho.requests.length, before);

  const mcpHeaders = { ...a, accept: 'application/json, text/event-stream' };
  const mcp = (method: string, params?: object) =>
    post('/api/agent-worker/mcp', { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }, mcpHeaders);
  await mcp('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  const deniedTool = await mcp('tools/call', {
    name: 'save_team_memory', arguments: { content: 'MCP 撤回后不得写入' },
  });
  assert.equal(deniedTool.json().result.isError, true, deniedTool.body);

  await post('/api/agents/a/memory/consent', { granted: true });
  const readOnly = await post('/api/agents/a/memory/scope', { writePolicy: 'read_only' });
  assert.equal(readOnly.json().writePolicy, 'read_only');
  before = honcho.requests.length;
  const deniedWrite = await post('/api/agent-worker/memory/remember', { content: '只读策略不得写入' }, a);
  assert.equal(deniedWrite.statusCode, 403, deniedWrite.body);
  assert.equal(deniedWrite.json().error.details.kind, 'read-only');
  assert.equal(honcho.requests.length, before, '只读策略不向 Honcho 发写入请求');

  const feedback = await post('/api/agents/a/memory/disconnect');
  assert.ok(feedback.json().receipt);
  const items = (await getFeedback('a')).items;
  for (const kind of ['deactivate', 'reactivate', 'consent', 'scope']) {
    assert.ok(items.some((item) => item.kind === kind), `缺少 ${kind} 反馈`);
  }
});

test('TAN-11076：删除长期记忆有回执，且不触碰 C01 会话连接', async (t) => {
  const { handle, honcho, post, getFeedback, cleanup } = await setup();
  t.after(cleanup);
  const a = await createAgent(post, 'a', 'team-dcl');
  // 创建智能体会异步种入个人派单指引记忆；先等该后台写入落盘，避免计入后续拒写断言。
  for (let attempt = 0; attempt < 50 && honcho.stored.size < 1; attempt++) await delay(20);
  insertConnection(handle, 'conn-a', 'a', 'device-1', 'upstream-a');
  await post('/api/agents/a/memory/scope', {
    userId: 'user-e03', projectId: 'project-e03', connectionId: 'conn-a',
  });
  assert.equal((await post('/api/agent-worker/memory/remember', { content: '待删除的长期记忆' }, a)).statusCode, 200);
  const before = handle.sqlite.prepare(
    "SELECT id, upstream_session_id, session_key, state FROM agent_connections WHERE id = 'conn-a'",
  ).get();

  const removed = await post('/api/agents/a/memory/delete', { reason: '用户请求删除' });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.ok(removed.json().receipt, '删除应有回执');
  assert.equal(removed.json().deleted, true);
  assert.equal(removed.json().state, 'disconnected');
  assert.ok(removed.json().session.startsWith('daxe-memory-'));

  const after = handle.sqlite.prepare(
    "SELECT id, upstream_session_id, session_key, state FROM agent_connections WHERE id = 'conn-a'",
  ).get();
  assert.deepEqual(after, before, '删除长期记忆不得改写 C01 原生会话连接');

  const gated = await post('/api/agent-worker/memory/search', { query: '待删除' }, a);
  assert.equal(gated.statusCode, 403, gated.body);
  assert.equal(gated.json().error.details.kind, 'disconnected');
  const feedback = await getFeedback('a');
  const deletion = feedback.items.find((item: { kind: string }) => item.kind === 'delete');
  assert.ok(deletion, '删除反馈应落台账');
  assert.equal(deletion.receipt, removed.json().receipt);
  assert.equal(deletion.detail.reason, '用户请求删除');
  assert.equal(deletion.detail.upstreamSessionUntouched, true);
  assert.ok(honcho.requests.some((request) => request.startsWith('DELETE ')), '假 Honcho 收到作用域删除请求');
});
