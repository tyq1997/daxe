import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents } from '../../db/schema.ts';
import { nativeChatProvider, type AgentRecord } from './native-sessions.ts';
import { collectPatrolSessionIds, isPatrolSessionTitle, recentNativeReply } from './native-routes.ts';

test('自动验证只接受有效期内的真实回复，不凭登录、用户输入、流式片段或旧配置标绿', () => {
  const now = Date.now();
  const createdAt = new Date(now - 1000).toISOString();
  const user = { id: 'u', role: 'user' as const, content: 'hello', status: 'done' as const, createdAt };
  const answer = { ...user, id: 'a', role: 'assistant' as const, content: 'ok' };
  const base = { session: { id: 's', title: 'test', cwd: '/', updatedAt: createdAt }, busy: false };
  assert.equal(recentNativeReply({ ...base, messages: [user] }, 0, now), undefined);
  assert.equal(recentNativeReply({ ...base, messages: [user, { ...answer, status: 'streaming' }] }, 0, now), undefined);
  const complete = { ...base, messages: [user, answer] };
  assert.equal(recentNativeReply(complete, now, now), undefined);
  assert.equal(recentNativeReply(complete, 0, now + 86_400_000), undefined);
  assert.equal(recentNativeReply(complete, 0, now), createdAt);
});

const started = Date.UTC(2026, 0, 1);
const sessionId = (index: number) => `session-test-${String(index).padStart(4, '0')}`;

async function session(home: string, cwd: string, index: number, version: number, time: number, title: string,
  createdAt = started, lineage: { origin?: 'subagent'; parentSession?: string; seedLength?: number } = {}) {
  const id = sessionId(index);
  const dir = join(home, 'sessions', 'workspace', id);
  await mkdir(dir, { recursive: true });
  const events = [
    { type: 'session', id, version, cwd, createdAt, ...lineage },
    { type: 'user/message', seq: 1, time, data: { content: 'fixture', source: { kind: 'user' } } },
    { type: 'session/title', seq: 2, time, data: { title } },
  ];
  const file = join(dir, version === 0 ? 'session.jsonl.zstd' : `session.v${version}.jsonl.zstd`);
  await writeFile(file, Buffer.concat(events.map((row) => zstdCompressSync(Buffer.from(JSON.stringify(row) + '\n')))));
  return file;
}

test('DSH 原生会话按有效目录、世代和活动排序，完整返回已授权条目', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daex-dsh-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const allowed = join(root, 'allowed');
  const outside = join(root, 'outside');
  const inherited = join(root, 'inherited');
  const home = join(root, 'explicit');
  const agent: AgentRecord = {
    id: 'agent', adapterType: 'dsh', adapterConfig: JSON.stringify({
      runtime: { accessMode: 'installed-cli', mcpChannel: 'none', allowedDirs: [allowed] },
    }),
    args: '[]', command: process.execPath, cwd: root, deviceId: null, scope: 'local',
    env: JSON.stringify({ [process.platform === 'win32' ? 'dsh_home' : 'DSH_HOME']: home }), enabled: 1, modelRef: null,
  };
  const db = { path: join(root, 'db.sqlite') } as DbHandle;
  await session(inherited, allowed, 999, 4, started + 5000, 'different home');
  await session(home, allowed, 1, 0, started + 200, 'legacy-only', started + 100);
  const older = await session(home, allowed, 2, 0, started + 5000, 'old generation');
  const newest = await session(home, allowed, 2, 4, started + 300, 'current generation', started + 200);
  await utimes(older, started / 1000 + 10, started / 1000 + 10);
  await utimes(newest, started / 1000, started / 1000);
  const cache = join(home, 'storages', 'session_projcache', 'sessions');
  await mkdir(cache, { recursive: true });
  await writeFile(join(cache, sessionId(2) + '.json'), JSON.stringify({ version: 7, record: {
    identity: { formatVersion: 4, createdAt: started, cwd: outside },
    rows: { title: { ver: 1, seq: 1, val: 'unrelated cache' },
      sessionListMetadata: { ver: 1, seq: 1, val: { blank: false, lastPromptAt: started - 1 } } },
  } }));
  await Promise.all(Array.from({ length: 45 }, (_, i) => session(home, allowed, i + 3, 4, started + i, 'allowed')));
  await Promise.all(Array.from({ length: 75 }, (_, i) => session(home, outside, i + 100, 4, started + 6000 + i, 'outside')));
  const provider = nativeChatProvider(db, agent, { DSH_HOME: inherited });
  assert.ok(provider);
  const items = await provider.list();
  assert.equal(items.length, 47);
  assert.deepEqual(items.slice(0, 2).map(({ id, title }) => [id, title]), [
    [sessionId(2), 'current generation'], [sessionId(1), 'legacy-only'],
  ]);
  assert.equal((await provider.read(sessionId(1))).messages[0]?.content, 'fixture');
  await assert.rejects(() => provider.read(sessionId(100)), /授权/);
  await assert.rejects(() => provider.read(sessionId(999)), /授权/);
  const inheritedProvider = nativeChatProvider(db, { ...agent, env: '{}' }, { DSH_HOME: inherited });
  assert.deepEqual((await inheritedProvider?.list())?.map(({ id }) => id), [sessionId(999)]);
  const unauthenticated = nativeChatProvider(db, { ...agent, health: 'unauthenticated' }, {});
  assert.equal(unauthenticated?.canCreate, false);
  assert.equal((await unauthenticated?.list())?.length, 47);
  assert.equal(nativeChatProvider(db, { ...agent, scope: 'remote' }, {}), null);
});

test('DSH 按桌面顺序展开可见子代理、保留独立分叉，并处理孤儿和环', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daex-dsh-lineage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'allowed');
  const add = (index: number, parent?: number, subagent = true, directory = cwd, version = 4) =>
    session(root, directory, index, version, started + index, 'fixture', started + index,
      parent === undefined ? {} : { parentSession: sessionId(parent),
        ...(subagent ? { origin: 'subagent' as const } : { seedLength: 0 }) });
  await add(1);           // Parent.
  await add(2, 1);
  await add(3, 1);
  await add(4, 1, false, cwd, 0); // Ordinary fork remains a root.
  await add(5, 2);        // Grandchild follows its own parent.
  await add(6, 7);        // Orphan because parent is outside the authorization boundary.
  await add(7, undefined, true, root);
  await add(8, 9);
  await add(9, 8);
  await add(10, 1, false, cwd, 1);
  const provider = nativeChatProvider({ path: join(root, 'db.sqlite') } as DbHandle, {
    id: 'fixture', command: null, args: '[]', adapterType: 'dsh', adapterConfig: '{}', cwd,
    deviceId: null, env: JSON.stringify({ DSH_HOME: root }), enabled: 0, modelRef: null,
  }, {})!;
  const cache = join(root, 'storages', 'session_projcache', 'sessions');
  await mkdir(cache, { recursive: true });
  // A v0 or v1 fork with a zero-length inherited prefix still has a seeded lifecycle.
  for (const index of [4, 10]) {
    await writeFile(join(cache, sessionId(index) + '.json'), JSON.stringify({ version: 5, record: {
      identity: { createdAt: started + index, cwd, isSeeded: true },
      rows: { title: { ver: 1, seq: 1, val: 'projected fork title' } },
    } }));
  }
  assert.deepEqual((await provider.list()).map(row => row.id), [10, 4, 1].map(sessionId));
  const items = await provider.list(true);
  assert.deepEqual(items.map(row => row.id), [10, 6, 4, 1, 3, 2, 5, 9, 8].map(sessionId));
  for (const index of [4, 10]) {
    assert.equal(items.find(row => row.id === sessionId(index))?.title, 'projected fork title');
    assert.equal((await provider.read(sessionId(index))).session.title, 'projected fork title');
  }
});

test('DSH 默认侧栏按当前空白、置顶和最近活动排列，归档和子代理不占侧栏位置', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daex-dsh-sidebar-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'explicit-home');
  const allowed = join(root, 'allowed');
  const cache = join(home, 'storages', 'session_projcache', 'sessions');
  await mkdir(cache, { recursive: true });
  const state = join(home, 'storages', 'workspace.json');
  const configure = (archived: number[], pinned: number[]) => writeFile(state, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { archivedSessionIds: archived.map(sessionId), pinnedSessionIds: pinned.map(sessionId) },
  }));
  for (let index = 1; index <= 9; index++) {
    const cwd = index === 8 ? root : allowed;
    const createdAt = started + index;
    await session(home, cwd, index, 4, createdAt, 'fixture', createdAt, index === 5 ? { origin: 'subagent' } : {});
    await writeFile(join(cache, sessionId(index) + '.json'), JSON.stringify({ version: 7, record: {
      identity: { formatVersion: index === 9 ? 3 : 4, cwd, createdAt },
      rows: {
        title: { ver: 1, seq: 1, val: index === 1 ? null : 'fixture' },
        sessionListMetadata: { ver: 1, seq: 1, val: { blank: index >= 6, lastPromptAt: null } },
      },
    } }));
  }
  await configure([4], [2, 3, 4, 5, 8]);
  const dbPath = join(root, 'db.sqlite');
  const db = openDatabase(dbPath);
  const auth = 'fixture-token';
  const app = buildApp({ env: { DAEX_DB_PATH: dbPath, ELECTRON_RUN_AS_NODE: '1', AUTH_TOKEN: auth, LOG_LEVEL: 'silent' } });
  try {
    migrateDatabase(db);
    db.db.insert(agents).values({ id: 'sidebar', name: 'fixture', adapterType: 'dsh', cwd: allowed,
      scope: 'local', enabled: false, env: JSON.stringify({ DSH_HOME: home }) }).run();
    const list = async (current?: number) => {
      const query = current ? '?currentSessionId=' + sessionId(current) : '';
      const response = await app.inject({ url: '/api/chat/native/sidebar/sessions' + query, headers: { 'x-daex-token': auth } });
      assert.equal(response.statusCode, 200);
      return response.json().items as Array<{ id: string; title: string }>;
    };
    const ids = async (current?: number) => (await list(current)).map(item => item.id);
    const read = (revision?: string) => app.inject({
      url: '/api/chat/native/sidebar/sessions/' + sessionId(2) + (revision ? '?revision=' + revision : ''),
      headers: { 'x-daex-token': auth },
    });
    const latest = await read();
    assert.equal(latest.statusCode, 200);
    const { revision } = latest.json();
    assert.match(revision, /^[a-f0-9]{64}$/);
    assert.equal((await read(revision)).statusCode, 204);
    assert.equal((await read('0'.repeat(64))).statusCode, 200);
    const visible = [9, 3, 2, 1].map(sessionId);
    assert.deepEqual(await ids(), visible);
    assert.equal((await list()).at(-1)?.title, '未命名');
    assert.deepEqual(await ids(7), [9, 7, 3, 2, 1].map(sessionId));
    assert.equal((await list(7)).find((item) => item.id === sessionId(7))?.title, '新会话');
    for (const hidden of [4, 5, 8]) assert.deepEqual(await ids(hidden), visible);
    await configure([], [2]);
    assert.deepEqual(await ids(), [9, 4, 3, 2, 1].map(sessionId));

    // These sessions share a cwd. The desktop assigns membership independently.
    await writeFile(state, JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { workspaceIds: ['second', 'first', 'outside'], pinnedSessionIds: [sessionId(2)] },
      tables: { workspaces: {
        first: { path: allowed, title: 'First', sessionIds: [1, 2, 8].map(sessionId) },
        second: { path: allowed, title: 'Second', sessionIds: [3, 4, 7].map(sessionId) },
        outside: { path: root, title: 'private', sessionIds: [sessionId(8)] },
      } },
    }));
    const view = async (query = '') => {
      const response = await app.inject({ url: '/api/chat/native/sidebar/sessions' + query, headers: { 'x-daex-token': auth } });
      assert.equal(response.statusCode, 200);
      const { groupId, groups, items } = response.json();
      assert.equal(groups, undefined);
      assert.equal(groupId, undefined);
      return (items as { id: string }[]).map(item => item.id);
    };
    assert.deepEqual(await view(), [9, 4, 3, 2, 1].map(sessionId));
    assert.deepEqual(await view('?currentSessionId=' + sessionId(1)), [9, 4, 3, 2, 1].map(sessionId));
    assert.deepEqual(await view('?currentSessionId=' + sessionId(7)), [9, 7, 4, 3, 2, 1].map(sessionId));
    const verify = () => app.inject({ method: 'POST', url: '/api/chat/native/sidebar/verify-session',
      headers: { 'x-daex-token': auth }, payload: {} });
    assert.deepEqual((await verify()).json(), { verified: false });
    db.sqlite.prepare("UPDATE agents SET enabled=1,health='connected' WHERE id='sidebar'").run();
    const at = Date.now() - 1000;
    const file = await session(home, allowed, 12, 4, at, 'recent', at);
    await appendFile(file, zstdCompressSync(Buffer.from(JSON.stringify({
      type: 'assistant/message', seq: 3, time: at, data: { message: { content: 'real reply' } },
    }) + '\n')));
    assert.deepEqual((await verify()).json(), { verified: true });
    assert.ok(db.sqlite.prepare("SELECT 1 FROM agent_native_replies WHERE agent_id='sidebar'").get());
  } finally {
    await app.close();
    closeDatabase(db);
  }
});

test('桌面投影即使早于原生日志，也会随新增、覆盖和删除更新列表', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daex-dsh-projection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = await session(root, root, 1, 4, started + 1, 'original title');
  await session(root, root, 2, 4, started + 3, 'other session', started + 3);
  await utimes(file, started / 1000 + 100, started / 1000 + 100);
  const cache = join(root, 'storages', 'session_projcache', 'sessions');
  await mkdir(cache, { recursive: true });
  const projection = join(cache, sessionId(1) + '.json');
  const project = (title: string, lastPromptAt: number) =>
    writeFile(projection, JSON.stringify({ version: 7, record: {
      identity: { formatVersion: 4, createdAt: started, cwd: root },
      rows: { title: { ver: 1, seq: 1, val: title }, sessionListMetadata: { ver: 1, seq: 1, val: { blank: false, lastPromptAt } } },
    } }));
  const agent: AgentRecord = {
    id: 'agent', adapterType: 'dsh', adapterConfig: '{}', args: '[]', command: process.execPath,
    cwd: root, deviceId: null, env: JSON.stringify({ DSH_HOME: root }), enabled: 1, modelRef: null,
  };
  const db = { path: join(root, 'db.sqlite') } as DbHandle;
  const list = () => nativeChatProvider(db, agent, {})!.list();
  assert.equal((await list())[0]?.id, sessionId(2));
  await project('from cache A', started + 5);
  await utimes(projection, started / 1000 + 1, started / 1000 + 1);
  assert.deepEqual((await list())[0], {
    id: sessionId(1), cwd: root, title: 'from cache A', updatedAt: new Date(started + 5).toISOString(),
  });
  assert.equal((await nativeChatProvider(db, agent, {})!.read(sessionId(1))).session.title, 'from cache A');
  await project('from cache B', started + 2);
  await utimes(projection, started / 1000 + 1, started / 1000 + 1);
  assert.equal((await list())[0]?.id, sessionId(2));
  assert.equal((await list())[1]?.title, 'from cache B');
  assert.equal((await list())[1]?.updatedAt, new Date(started + 2).toISOString());
  await rm(projection);
  assert.equal((await list())[1]?.title, 'original title');
});

test('原生聊天保留历史，DSH 启动验证失败时关闭创建、设置与发送', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daex-dsh-capability-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, 'db.sqlite');
  const db = openDatabase(dbPath);
  const auth = 'native-dsh-test-token';
  const headers = { 'x-daex-token': auth };
  const app = buildApp({ env: {
    DAEX_DB_PATH: dbPath, ELECTRON_RUN_AS_NODE: '1', AUTH_TOKEN: auth, LOG_LEVEL: 'silent',
  } });
  try {
    migrateDatabase(db);
    await session(root, root, 1, 4, started + 1, 'fixture');
    db.db.insert(agents).values({
      id: 'fixture-dsh', name: 'DSH fixture', adapterType: 'dsh', scope: 'local',
      command: process.execPath, cwd: root, health: 'connected', enabled: true,
      env: JSON.stringify({ DSH_HOME: root }),
    }).run();

    const base = '/api/chat/native/fixture-dsh';
    const capabilities = async () => {
      const response = await app.inject({ url: base + '/sessions', headers });
      assert.equal(response.statusCode, 200);
      return response.json();
    };
    const postTurn = () => app.inject({
      method: 'POST', url: base + '/turns', headers, payload: { sessionId: sessionId(1), prompt: 'fixture' },
    });
    const unavailable = await capabilities();
    assert.deepEqual(unavailable.items.map(({ id }: { id: string }) => id), [sessionId(1)]);
    assert.equal(unavailable.canCreate, false);
    assert.equal(unavailable.canSend, false);
    assert.equal(unavailable.preparesNewSession, false);
    assert.equal(unavailable.settingsScope, undefined);
    assert.equal((await app.inject({ url: base + '/sessions/' + sessionId(1), headers })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: base + '/sessions', headers })).statusCode, 409);
    assert.equal((await app.inject({ url: base + '/settings?sessionId=' + sessionId(1), headers })).statusCode, 409);
    assert.equal((await postTurn()).statusCode, 409);

    const windows = process.platform === 'win32';
    const launcher = join(root, windows ? 'fixture.cmd' : 'fixture');
    const ready = join(root, 'runtime-ready');
    await writeFile(ready, '');
    await writeFile(launcher, windows
      ? '@echo off\r\nif not exist "%~dp0runtime-ready" exit /b 17\r\n' +
        'if "%~1"=="--version" echo 0.2.2-rc.5\r\nif "%~1"=="--help" echo Usage: dsh --profile NAME\r\n'
      : '#!/bin/sh\n[ -f "${0%/*}/runtime-ready" ] || exit 17\n' +
        'case "$1" in --version) echo 0.2.2-rc.5;; --help) echo "Usage: dsh --profile NAME";; esac\n',
    { mode: 0o755 });
    db.db.update(agents).set({ command: launcher }).run();
    for (const health of ['missing', 'unauthenticated']) {
      db.db.update(agents).set({ health }).run();
      assert.equal((await capabilities()).canSend, false);
    }
    db.db.update(agents).set({ health: 'connected', enabled: false }).run();
    assert.equal((await capabilities()).canCreate, false);
    db.db.update(agents).set({ enabled: true }).run();
    assert.equal((await capabilities()).canSend, true);
    await rm(ready);
    assert.equal((await postTurn()).statusCode, 409);
    assert.equal((await capabilities()).canSend, false);
  } finally {
    await app.close();
    closeDatabase(db);
  }
});

test('DSH 保留占用原因，并在写入权释放后续接同一会话', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daex-dsh-writer-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const id = sessionId(1);
  await session(root, root, 1, 4, started, 'fixture');
  const script = join(root, 'acp.cjs');
  const launcher = join(root, process.platform === 'win32' ? 'fixture.cmd' : 'fixture');
  const held = join(root, 'session-held');
  await writeFile(held, '');
  await writeFile(script, `
    const fs = require('node:fs');
    const held = ${JSON.stringify(held)};
    require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
      const { id, method, params } = JSON.parse(line);
      const send = body => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
      if (method === 'initialize') return send({ result: { agentCapabilities: { sessionCapabilities: { resume: {} } } } });
      if (method === 'session/resume') {
        try {
          fs.closeSync(fs.openSync(held, 'wx'));
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          return send({ error: { code: -32603, message: 'Internal error',
            data: { details: 'session already owned by an active write handle' } } });
        }
        await new Promise(resolve => setTimeout(resolve, 100));
        return send({ result: { sessionId: params.sessionId, configOptions: [] } });
      }
      if (method === 'session/prompt') {
        const image = params.prompt.find(part => part.type === 'image');
        if (image?.mimeType !== 'image/png' || !image.data.startsWith('iVBOR')) {
          return send({ error: { code: -32602, message: 'Missing image payload' } });
        }
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'first-tool', title: 'Inspect worktree', status: 'in_progress' } } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'resumed' } } } }));
        return send({ result: { stopReason: 'end_turn' } });
      }
      if (method === 'session/close') fs.unlinkSync(held);
      send({ result: {} });
    });
  `);
  await writeFile(launcher, process.platform === 'win32'
    ? `@echo off\r\nif "%~1"=="--version" (echo 0.2.2-rc.5& exit /b 0)\r\nif "%~1"=="--help" (echo Usage: dsh --profile NAME& exit /b 0)\r\n"${process.execPath}" "%~dp0acp.cjs"\r\n`
    : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.2.2-rc.5; exit 0; fi\nif [ "$1" = "--help" ]; then echo "Usage: dsh --profile NAME"; exit 0; fi\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
  const dbPath = join(root, 'db.sqlite');
  const db = openDatabase(dbPath);
  const auth = 'dsh-writer-test-token';
  const headers = { 'x-daex-token': auth };
  migrateDatabase(db);
  const app = buildApp({ dbHandle: db, env: { NODE_ENV: 'test', DAEX_DB_PATH: dbPath,
    ELECTRON_RUN_AS_NODE: '1', AUTH_TOKEN: auth, LOG_LEVEL: 'silent' } });
  try {
    db.db.insert(agents).values({ id: 'writer', name: 'DSH', adapterType: 'dsh', scope: 'local',
      command: launcher, cwd: root, health: 'connected', enabled: true, env: JSON.stringify({ DSH_HOME: root }) }).run();
    const base = '/api/chat/native/writer';
    const settings = () => app.inject({ url: base + '/settings?sessionId=' + id, headers });
    const send = () => app.inject({ method: 'POST', url: base + '/turns', headers, payload: {
      sessionId: id, prompt: 'fixture', attachments: [{ name: 'test.png',
        base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM5sAAAAASUVORK5CYII=' }],
    } });
    const locked = await settings();
    assert.equal(locked.statusCode, 409);
    assert.equal(locked.json().error.code, 'DSH_WRITER_LOCKED', locked.body);
    const rejected = await send();
    assert.match(rejected.body, /DSH_WRITER_LOCKED/);
    assert.doesNotMatch(rejected.body, /Internal error|"type":"accepted"/);
    const replyEvidence = () => db.sqlite.prepare("SELECT replied_at FROM agent_native_replies WHERE agent_id='writer'").get();
    assert.equal(replyEvidence(), undefined);
    await rm(held);
    const [read, sent] = await Promise.all([settings(), send()]);
    assert.equal(read.statusCode, 200);
    assert.match(sent.body, /"text":"resumed"/);
    assert.ok(replyEvidence());
    const accepted = sent.body.indexOf('"type":"accepted"');
    assert.ok(accepted >= 0 && accepted < sent.body.indexOf('"text":"resumed"'));
    assert.equal(sent.body.match(/"type":"accepted"/g)?.length, 1);
    assert.match(sent.body, /"type":"done"/);
    assert.ok(sent.body.includes(id));
    assert.doesNotMatch(sent.body, /DSH_WRITER_LOCKED/);
  } finally {
    await app.close();
    closeDatabase(db);
  }
});

test('DSH 只沿用同一会话旧世代的兼容标题，活动排序仍来自当前世代', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daex-dsh-predecessor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await session(root, root, 1, 4, started + 1, 'log title');
  await session(root, root, 2, 4, started + 2, 'later session', started + 2);
  const cache = join(root, 'storages', 'session_projcache', 'sessions');
  await mkdir(cache, { recursive: true });
  const provider = nativeChatProvider({ path: join(root, 'db.sqlite') } as DbHandle, {
    id: 'fixture', command: null, args: '[]', adapterType: 'dsh', adapterConfig: '{}',
    cwd: root, deviceId: null, env: JSON.stringify({ DSH_HOME: root }), enabled: 0, modelRef: null,
  }, {})!;
  async function check(identity: Record<string, unknown>, ver: number, expected: string) {
    await writeFile(join(cache, sessionId(1) + '.json'), JSON.stringify({ version: 5, record: {
      identity: { createdAt: started, cwd: root, ...identity },
      rows: { title: { ver, seq: 1, val: 'desktop title' },
        sessionListMetadata: { ver: 1, seq: 1, val: { blank: false, lastPromptAt: started + 100 } } },
    } }));
    const items = await provider.list();
    assert.deepEqual(items.map(item => item.id), [sessionId(2), sessionId(1)]);
    assert.equal(items[1]?.title, expected);
    assert.equal(items[1]?.updatedAt, new Date(started).toISOString());
    assert.deepEqual((await provider.read(sessionId(1))).session, items[1]);
  }
  await check({}, 1, 'desktop title');
  await check({ formatVersion: 3 }, 1, 'desktop title');
  await check({ formatVersion: 5 }, 1, 'log title');
  await check({ isSeeded: true }, 1, 'log title');
  await check({ cwd: dirname(root) }, 1, 'log title');
  await check({ createdAt: started - 1 }, 1, 'log title');
  await check({}, 2, 'log title');
});

test('DSH 缺少活动投影时按创建时间排序，并保留投影标题', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daex-dsh-activity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const older = await session(root, root, 1, 4, started + 100, 'older log title');
  const newer = await session(root, root, 2, 4, started + 10, 'newer log title', started + 10);
  await utimes(older, started / 1000 + 1, started / 1000 + 1);
  await utimes(newer, started / 1000, started / 1000);
  const cache = join(root, 'storages', 'session_projcache', 'sessions');
  await mkdir(cache, { recursive: true });
  const projection = join(cache, sessionId(1) + '.json');
  const project = (lastPromptAt?: number) => writeFile(projection, JSON.stringify({ version: 7, record: {
    identity: { formatVersion: 4, createdAt: started, cwd: root },
    rows: {
      title: { ver: 1, seq: 1, val: 'desktop title' },
      ...(lastPromptAt === undefined ? {} : { sessionListMetadata: { ver: 1, seq: 1, val: { blank: false, lastPromptAt } } }),
    },
  } }));
  await project();
  const agent: AgentRecord = {
    id: 'agent', adapterType: 'dsh', adapterConfig: '{}', args: '[]', command: process.execPath,
    cwd: root, deviceId: null, env: JSON.stringify({ DSH_HOME: root }), enabled: 1, modelRef: null,
  };
  const provider = nativeChatProvider({ path: join(root, 'db.sqlite') } as DbHandle, agent, {})!;
  const items = await provider.list();
  assert.deepEqual(items.map(({ id, title, updatedAt }) => [id, title, updatedAt]), [
    [sessionId(2), 'newer log title', new Date(started + 10).toISOString()],
    [sessionId(1), 'desktop title', new Date(started).toISOString()],
  ]);
  const snapshot = await provider.read(sessionId(1));
  assert.deepEqual(snapshot.session, items[1]);
  assert.equal(snapshot.messages[0]?.createdAt, new Date(started + 100).toISOString());
  await project(started + 10);
  assert.deepEqual((await provider.list()).map(({ id }) => id), [sessionId(1), sessionId(2)]);
});

test('DSH 会话把注入的项目记忆从用户消息和标题里剥掉', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daex-dsh-memory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, 'db.sqlite');
  const db = openDatabase(dbPath);
  const auth = 'native-dsh-memory-token';
  const headers = { 'x-daex-token': auth };
  const app = buildApp({ env: {
    DAEX_DB_PATH: dbPath, ELECTRON_RUN_AS_NODE: '1', AUTH_TOKEN: auth, LOG_LEVEL: 'silent',
  } });
  try {
    migrateDatabase(db);
    const id = sessionId(1);
    const dir = join(root, 'sessions', 'workspace', id);
    await mkdir(dir, { recursive: true });
    const memory = '\n\n<project-memory>\n用户要求让其他智能体执行事项时，可以通过 Daxe MCP 派单。\n</project-memory>';
    const events = [
      { type: 'session', id, version: 4, cwd: root, createdAt: started },
      { type: 'user/message', seq: 1, time: started + 1,
        data: { content: [{ type: 'text', text: '你好' + memory }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, time: started + 2,
        data: { message: { content: [{ type: 'text', text: '在' }] } } },
      { type: 'session/title', seq: 3, time: started + 3, data: { title: '你好 <proje' } },
    ];
    await writeFile(join(dir, 'session.v4.jsonl.zstd'),
      Buffer.concat(events.map((row) => zstdCompressSync(Buffer.from(JSON.stringify(row) + '\n')))));
    db.db.insert(agents).values({
      id: 'fixture-dsh', name: 'DSH fixture', adapterType: 'dsh', scope: 'local',
      command: process.execPath, cwd: root, health: 'connected', enabled: true,
      env: JSON.stringify({ DSH_HOME: root }),
    }).run();

    const base = '/api/chat/native/fixture-dsh';
    const listed = await app.inject({ url: base + '/sessions', headers });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().items[0]?.title, '你好');

    const response = await app.inject({ url: base + '/sessions/' + id, headers });
    assert.equal(response.statusCode, 200);
    const snapshot = response.json();
    assert.equal(snapshot.messages.filter((message: { role: string }) => message.role === 'user').length, 1);
    assert.equal(snapshot.messages[0]?.content, '你好');
    assert.equal(snapshot.session.title, '你好');
  } finally {
    await app.close();
    closeDatabase(db);
  }
});

test('轮巡会话分类：识别轮巡任务登记的各类会话 ID 以及历史轮巡标题兜底', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daex-patrol-cat-'));
  const db = openDatabase(join(root, 'db.sqlite'));
  t.after(async () => {
    closeDatabase(db);
    await rm(root, { recursive: true, force: true });
  });
  migrateDatabase(db);
  db.sqlite.pragma('foreign_keys = OFF');
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS automation_patrol_tasks (
    issue_id TEXT NOT NULL,
    team_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    phase TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (team_id, issue_id)
  )`);
  db.sqlite
    .prepare('INSERT INTO automation_patrol_tasks(issue_id, team_id, project_id, phase, data) VALUES (?, ?, ?, ?, ?)')
    .run(
      'issue-1',
      'team-1',
      'proj-1',
      'working',
      JSON.stringify({
        session: { id: 'sess-main', agentId: 'agent-dsh' },
        activity: { sessionId: 'sess-repair', runner: { agentId: 'agent-dsh' } },
        pastSessions: [{ id: 'sess-past', agentId: 'agent-dsh' }, { id: 'sess-other-agent', agentId: 'agent-codex' }],
        resolutionSession: { id: 'sess-resolve', agentId: 'agent-dsh' },
        planning: { session: { id: 'sess-plan', agentId: 'agent-dsh' } },
        archived: ['sess-archived'],
        pendingArchive: 'sess-pending',
      }),
    );

  const dshIds = collectPatrolSessionIds(db.sqlite, 'agent-dsh');
  assert.ok(dshIds.has('sess-main'));
  assert.ok(dshIds.has('sess-repair'));
  assert.ok(dshIds.has('sess-past'));
  assert.ok(dshIds.has('sess-resolve'));
  assert.ok(dshIds.has('sess-plan'));
  assert.ok(dshIds.has('sess-archived'));
  assert.ok(dshIds.has('sess-pending'));
  assert.equal(dshIds.has('sess-other-agent'), false, '属于其他智能体的历史会话不应误标到当前智能体');

  assert.equal(isPatrolSessionTitle('Daxe 事项 TAN-11171 · 修复连通性'), true);
  assert.equal(isPatrolSessionTitle('Daxe 自动解阻塞（第 1 次）'), true);
  assert.equal(isPatrolSessionTitle('按事项难度选择合适的模型和推理档位'), true);
  assert.equal(isPatrolSessionTitle('复核 Daxe 阻塞恢复。'), true);
  assert.equal(isPatrolSessionTitle('审核 Daxe 事项 TAN-11180'), true);
  assert.equal(isPatrolSessionTitle('仓库当前 dev 基线（abc123）自身验证未通过'), true);
  assert.equal(isPatrolSessionTitle('检查电脑网络连接'), false);
  assert.equal(isPatrolSessionTitle('你知道远程 dsh 这个吗'), false);
});
