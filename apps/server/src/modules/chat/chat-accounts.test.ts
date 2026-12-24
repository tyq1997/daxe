import assert from 'node:assert/strict';
import { CodexChat } from '@daex/adapters';
import { spawn } from 'node:child_process';
import { SecretVault } from '../secrets/vault.ts';
import { ClaudeChat } from './claude-chat.ts';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AccountProfileService } from '../agents/account-relay.ts';
import { registerNativeChatRoutes } from './native-routes.ts';
import { requireChatAccount, rememberCodexProfile, historyAgent, profileThreads } from './chat-accounts.ts';
import { pollRemoteChatOutboxBatch, saveRemoteBridgeReport } from './remote-chat.ts';
import { recordRemoteAccount, remoteAccountSchema, remoteAccount, takeRemoteQuotaRequest } from './remote-account.ts';

function setup(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'daxe-chat-gate-'));
  const root = join(base, 'profiles');
  mkdirSync(root);
  const db = openDatabase(join(base, 'test.db'));
  migrateDatabase(db);
  db.sqlite.exec("INSERT INTO teams (id,name,key) VALUES ('team','Team','T')");
  const insert = db.sqlite.prepare('INSERT INTO agents(id,name,team_id,adapter_type,platform_id,adapter_config) VALUES (?,?,?,?,?,?)');
  const agents = ['codex', 'antigravity', 'grok', 'claude', 'remote', 'dsh'];
  for (const id of agents) insert.run(id, id, 'team', id === 'remote' ? 'external' : id === 'grok' ? 'acp' : id,
    id === 'remote' ? null : id, id === 'remote' ? JSON.stringify({ remotePlatform: 'codex' }) : '{}');
  const profiles = new AccountProfileService(db, { profilesRoot: root });
  const vault = new SecretVault(db, { masterKey: Buffer.alloc(32, 7) });
  const deps = { db: () => db, vault: () => vault, env: { DAEX_ACCOUNT_PROFILES_DIR: root }, isDesktopRequest: () => true,
    visibleAgentIds: () => new Set(agents) };
  const app = Fastify();
  registerNativeChatRoutes(app, deps);
  t.after(async () => {
    await app.close();
    closeDatabase(db);
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  return { app, db, deps, profiles, root };
}

test('new session, first send, resume and fork fail closed without a pool login', async (t) => {
  const { app } = setup(t);
  for (const id of ['codex', 'antigravity', 'grok', 'claude', 'remote']) {
    for (const [route, payload] of [['sessions', {}], ['turns', { prompt: 'new' }],
      ['turns', { prompt: 'resume', sessionId: 'existing' }], ['turns', { prompt: 'fork', sessionId: 'existing', fork: true }]] as const) {
      const res = await app.inject({ method: 'POST', url: '/api/chat/native/' + id + '/' + route, payload });
      assert.equal(res.statusCode, 409, id + res.body);
      assert.match(res.body, id === 'remote' ? /远程电脑/ : /账号池/);
    }
  }
});

test('pool ownership, empty keys and credential removal override cached usage', async (t) => {
  const { app, deps, profiles, root } = setup(t);
  const profile = profiles.create({ teamId: 'team', agentId: 'codex', label: 'primary', provider: 'codex', profileDir: 'p1' });
  const grok = profiles.create({ teamId: 'team', agentId: 'grok', label: 'empty', provider: 'api_key', billingType: 'api_key', profileDir: 'p2' });
  const get = async (id: string) => (await app.inject('/api/chat/native/' + id + '/accounts')).json().profiles;
  assert.deepEqual(await get('codex'), []);
  assert.deepEqual(await get('grok'), []);
  deps.vault().create({ provider: 'account-profile', label: grok.id, secret: 'mock-grok-key-for-test' });
  const grokAccounts = await get('grok');
  assert.equal(grokAccounts[0].id, grok.id);
  assert.doesNotMatch(JSON.stringify(grokAccounts), /mock-grok/);
  mkdirSync(join(root, 'p1'), { recursive: true });
  const auth = join(root, 'p1', 'auth.json');
  writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: 'private-test-value' }));
  const choices = await get('codex');
  assert.equal(choices[0].id, profile.id);
  assert.doesNotMatch(JSON.stringify(choices), /private-test-value|profileDir/);
  const agent = { id: 'codex', adapterType: 'codex', adapterConfig: '{}', command: null, cwd: null, args: '[]',
    deviceId: null, env: '{}', enabled: 1, modelRef: null };
  const scoped = await requireChatAccount(deps, agent);
  assert.equal(JSON.parse(scoped.env).CODEX_HOME, join(root, 'p1'));
  rememberCodexProfile(deps.db(), scoped, { id: 'thread', title: 'private', cwd: root, updatedAt: new Date().toISOString() });
  assert.equal(profileThreads(deps.db(), agent)[0]?.accountProfileId, profile.id);
  assert.equal(JSON.parse(historyAgent(deps, agent, 'thread').env).CODEX_HOME, join(root, 'p1'));
  await assert.rejects(requireChatAccount(deps, agent, 'deleted'), /账号池/);
  await assert.rejects(requireChatAccount(deps, { ...agent, id: 'claude', adapterType: 'claude' }, profile.id), /账号池/);
  assert.equal(await requireChatAccount(deps, { ...agent, adapterType: 'dsh' }).then(a => a.env), '{}');
  unlinkSync(auth);
  assert.deepEqual(await get('codex'), []);
  await assert.rejects(requireChatAccount(deps, agent, profile.id), /账号池/);
});

test('remote badge requires fresh polls and remote auth, filters telemetry, clears on logout', async (t) => {
  const { app, db } = setup(t);
  const get = async () => (await app.inject('/api/chat/native/remote/accounts')).json().profiles;
  saveRemoteBridgeReport(db, 'remote', 'codex', { authState: 'signed-in' });
  assert.deepEqual(await get(), []);
  pollRemoteChatOutboxBatch(db, 'remote', true);
  db.sqlite.prepare("UPDATE remote_chat_presence SET first_poll='old' WHERE agent_id='remote'").run();
  const usage = remoteAccountSchema.parse({ accountEmail: 'test@example.org', checkedAt: new Date().toISOString(),
    token: 'secret', primary: { label: '5h', remainingPercent: 78, windowSeconds: 18000, resetAt: null, key: 'secret' } });
  recordRemoteAccount(db, 'remote', 'codex', true, usage);
  const [choice] = await get();
  assert.equal(choice.label, 'test@example.org');
  assert.equal(choice.usage.primary.remainingPercent, 78);
  await app.inject('/api/chat/native/remote/accounts?refresh=1');
  assert.equal(takeRemoteQuotaRequest(db, 'remote'), true);
  assert.equal(takeRemoteQuotaRequest(db, 'remote'), false);
  assert.doesNotMatch(JSON.stringify(choice), /secret/);
  saveRemoteBridgeReport(db, 'remote', 'codex', { authState: 'signed-out' });
  assert.deepEqual(await get(), []);
  recordRemoteAccount(db, 'remote', 'codex', false);
  saveRemoteBridgeReport(db, 'remote', 'codex', { authState: 'signed-in' });
  assert.equal((await get())[0].usage.accountEmail, undefined);
  db.sqlite.prepare("UPDATE remote_chat_models SET auth_updated_at='2000-01-01T00:00:00.000Z'").run();
  assert.deepEqual(await get(), []);
});

test('Claude sends with a pool key and resumes the exact native session', async (t) => {
  const { db, root, deps, profiles } = setup(t);
  const profile = profiles.create({ teamId: 'team', agentId: 'claude', label: 'Claude', provider: 'claude',
    billingType: 'api_key', profileDir: 'claude' });
  deps.vault().create({ provider: 'account-profile', label: profile.id, secret: 'mock-claude-key-for-test' });
  const agent = await requireChatAccount(deps, { id: 'claude', adapterType: 'claude', adapterConfig: '{}',
    command: null, cwd: null, args: '[]', deviceId: null, env: '{}', enabled: 1, modelRef: null });
  const env = JSON.parse(agent.env);
  assert.equal(env.ANTHROPIC_API_KEY, 'mock-claude-key-for-test');
  assert.equal(env.CLAUDE_CONFIG_DIR, join(root, 'claude'));
  const calls: string[][] = [];
  const chat = new ClaudeChat(db, agent.id, root, () => true, {
    spawnImpl: (_, args) => {
      calls.push(args);
      const line = JSON.stringify({ type: 'assistant', session_id: 'test-thread', message: { content: [{ type: 'text', text: 'ok' }] } });
      return spawn(process.execPath, ['-e', 'console.log(' + JSON.stringify(line) + ')']);
    },
  }, true);
  const turn = { prompt: 'hello', signal: new AbortController().signal, onDelta() {}, onSession() {} };
  await chat.send(turn);
  await chat.send({ ...turn, sessionId: 'test-thread' });
  assert.deepEqual(calls[1]?.slice(-2), ['--resume', 'test-thread']);
  assert.deepEqual((await chat.read('test-thread')).messages.map((m) => m.content), ['hello', 'ok', 'hello', 'ok']);
});

test('legacy subscription profiles use the agent platform and preview the selected quota without waiting for slower accounts', async (t) => {
  const { app, deps, profiles, root } = setup(t);
  function add(label: string, provider: 'api_key' | 'claude') {
    const profile = profiles.create({ teamId: 'team', agentId: 'codex', label, provider,
      billingType: 'subscription', profileDir: label });
    mkdirSync(join(root, label), { recursive: true });
    writeFileSync(join(root, label, 'auth.json'), JSON.stringify({ tokens: { access_token: label } }));
    return profile.id;
  }
  const slow = add('slow', 'api_key');
  const fast = add('fast', 'api_key');
  const wrong = add('wrong', 'claude');
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  t.after(() => release());
  let probes = 0;
  t.mock.method(globalThis, 'fetch', async (_: unknown, options: { headers: Record<string, string> }) => {
    probes++;
    if (options.headers['Authorization'] === 'Bearer slow') await wait;
    return Response.json({ rate_limit: { primary_window: { used_percent: 37 } } });
  });
  const agent = { id: 'codex', adapterType: 'codex', adapterConfig: '{}', command: null, cwd: null, args: '[]',
    deviceId: null, env: '{}', enabled: 1, modelRef: null };
  const path = '/api/chat/native/codex/accounts';
  const preview = (await app.inject(path + '?preview=1&preferred=' + fast)).json();
  assert.equal(preview.partial, true);
  assert.equal(preview.profiles[0].id, fast);
  assert.equal(preview.profiles[0].usage.primary.remainingPercent, 63);
  const sending = requireChatAccount(deps, agent, slow);
  release();
  assert.equal((await sending).chatProfileId, slow);
  const full = (await app.inject(path)).json().profiles;
  assert.deepEqual(new Set(full.map((p: { id: string }) => p.id)), new Set([slow, fast]));
  assert.equal(probes, 2);
  await assert.rejects(requireChatAccount(deps, agent, wrong), /账号池/);
  unlinkSync(join(root, 'fast', 'auth.json'));
  await assert.rejects(requireChatAccount(deps, agent, fast), /账号池/);
});

test('remote quota tolerates one invalid window, ignores late polls and never carries over to a different login', (t) => {
  const { db } = setup(t);
  const report = (at: number, email: string, fields = {}) => recordRemoteAccount(db, 'remote', 'codex', true,
    remoteAccountSchema.parse({ checkedAt: new Date(at).toISOString(), accountEmail: email, ...fields }));
  const get = () => remoteAccount(db, 'remote', 'codex');
  report(2, 'user@example.org', { primary: {}, secondary: { label: 'weekly', remainingPercent: 0,
    windowSeconds: 604800, resetAt: null } });
  report(3, 'user@example.org');
  assert.equal(get()?.secondary?.remainingPercent, 0);
  assert.match(get()?.note ?? '', /上次/);
  report(4, 'new@example.org');
  report(2, 'old@example.org');
  assert.equal(get()?.accountEmail, 'new@example.org');
  assert.equal(get()?.secondary, undefined);
});

test('repeated remote heartbeats cannot revive expired quota data', (t) => {
  const { db } = setup(t);
  const now = Date.now();
  const usage = remoteAccountSchema.parse({ checkedAt: new Date(now).toISOString(),
    primary: { label: '5h', remainingPercent: 12, windowSeconds: 18000, resetAt: null } });
  recordRemoteAccount(db, 'remote', 'codex', true, usage);
  t.mock.method(Date, 'now', () => now + 151_000);
  recordRemoteAccount(db, 'remote', 'codex', true, usage);
  assert.equal(remoteAccount(db, 'remote', 'codex'), undefined);
});

test('桌面文件预览支持中文和空格，长文件只读前 64 KiB，二进制不渲染', async t => {
  const { app, root } = setup(t);
  const preview = async (name: string, bytes: Buffer | string) => {
    const path = join(root, name);
    writeFileSync(path, bytes);
    const { pathToFileURL } = await import('node:url');
    const response = await app.inject({ method: 'POST', url: '/api/chat/file-preview',
      payload: { href: pathToFileURL(path).href + '#L2' } });
    assert.equal(response.statusCode, 200, response.body.slice(0, 160));
    return response.json();
  };
  const text = await preview('升级 说明.txt', '第一行\n第二行');
  assert.equal(text.startLine, 2);
  assert.equal(text.content, '第一行\n第二行');
  const big = await preview('large.md', 'x'.repeat(1024 * 1024));
  assert.equal(big.content.length, 65536);
  assert.equal(big.truncated, true);
  const zip = await preview('附件.zip', Buffer.from([0, 1, 2]));
  assert.equal(zip.binary, true);
  assert.equal(zip.content, '');
});

test('Codex 切号按原文件恢复，失败不改绑定，插话只进入指定回合，切回后继续读同一历史', async t => {
  const { app, deps, profiles, root, db } = setup(t);
  const create = (label: string) => {
    const profile = profiles.create({ teamId: 'team', agentId: 'codex', provider: 'codex',
      label, profileDir: label, sessionShareMode: 'isolated' });
    mkdirSync(join(root, label), { recursive: true });
    writeFileSync(join(root, label, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-' + label }));
    return profile.id;
  };
  const a = create('first');
  const b = create('second');
  const agent = { id: 'codex', adapterType: 'codex', adapterConfig: '{}', command: null, cwd: null, args: '[]',
    deviceId: null, env: '{}', enabled: 1, modelRef: null };
  const session = { id: 'thread-1', cwd: root, title: '原会话', updatedAt: new Date().toISOString() };
  const home = join(root, 'first');
  mkdirSync(join(home, 'sessions'));
  const path = join(home, 'sessions', 'rollout-test-thread-1.jsonl');
  writeFileSync(path, '{}\n');
  const thread = { ...session, path, preview: session.title, updatedAt: Date.now() / 1000 };
  rememberCodexProfile(db, { ...agent, chatProfileId: a }, session);
  const calls: string[] = [];
  const turns: unknown[] = [];
  let rejectStart = true;
  let complete: () => void = () => {};
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const proto = CodexChat.prototype as unknown as Record<string, (...args: any[]) => any>;
  const read = async (method: string) => {
    if (method === 'thread/read') return { result: { thread } };
    if (method === 'thread/turns/list') return { result: { data: turns.slice().reverse() } };
    if (method === 'thread/queue/list') return { result: { data: [] } };
    throw Error(method);
  };
  t.mock.method(proto, 'withReader', async function(this: any, run: any) {
    assert.equal(this.options.env.CODEX_HOME, home);
    return run({ request: read });
  });
  t.mock.method(proto, 'withChannel', async function(this: any, run: any, notify: any) {
    const first = this.options.env.CODEX_HOME === home;
    assert.ok(first || this.options.env.CODEX_HOME === join(root, 'second'));
    const turnId = first ? 'back' : 'live';
    const finish = () => notify({ method: 'turn/completed', params: { threadId: session.id,
      turn: { id: turnId, status: 'completed' } } });
    return run({ request: async (method: string, params: any) => {
      calls.push(method);
      assert.equal(params.threadId, session.id);
      if (method === 'thread/resume') {
        assert.equal(params.path, first ? undefined : realpathSync.native(path));
        return { result: { thread } };
      }
      if (method === 'turn/start') {
        if (rejectStart) throw Error('未接受请求');
        turns.push({ id: turnId, status: 'completed', items: [
          { type: 'userMessage', id: turnId + '-u', content: params.input },
          { type: 'agentMessage', id: turnId + '-a', text: first ? 'A 已接续' : 'B 已接续' },
        ] });
        if (first) setImmediate(finish);
        else { complete = finish; setImmediate(ready); }
        return { result: { turn: { id: turnId } } };
      }
      if (method === 'turn/steer') {
        assert.equal(params.expectedTurnId, 'live');
        if (params.input.length > 1) {
          assert.match(params.input[0].text, /document-text/);
          assert.equal(params.input[1].type, 'localImage');
          assert.match(params.input[1].path, /payload.png$/);
        } else assert.equal(params.input[0].text, '再补充一下');
        return { result: { turnId } };
      }
      return read(method);
    } });
  });
  const send = (accountProfileId: string) => app.inject({ method: 'POST', url: '/api/chat/native/codex/turns',
    payload: { sessionId: session.id, prompt: '继续', accountProfileId } });
  const steer = async (turnId: string, id = session.id) => (await app.inject({ method: 'POST',
    url: '/api/chat/native/codex/sessions/' + id + '/steer', payload: { turnId, text: '再补充一下' } })).json();
  assert.match((await send(b)).body, /未接受请求/);
  assert.equal(profileThreads(db, agent)[0]?.accountProfileId, a);
  rejectStart = false;
  const running = send(b).then(r => r.body);
  await Promise.race([started, running.then(body => assert.fail(body))]);
  try {
    assert.equal(profileThreads(db, agent)[0]?.accountProfileId, b);
    assert.equal(JSON.parse(historyAgent(deps, agent, session.id).env).CODEX_HOME, home);
    const active = (await app.inject('/api/chat/native/codex/sessions/thread-1')).json();
    assert.equal(active.serverActive, true);
    assert.equal(active.interrupted, false);
    assert.deepEqual(await steer('old'), { accepted: false });
    assert.deepEqual(await steer('live', 'other'), { accepted: false });
    assert.deepEqual(await steer('live'), { accepted: true });
    const media = await app.inject({ method: 'POST', url: '/api/chat/native/codex/sessions/thread-1/steer',
      payload: { turnId: 'live', text: '', attachments: [
        { name: 'note.txt', base64: Buffer.from('document-text').toString('base64') },
        { name: 'test.png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM5sAAAAASUVORK5CYII=' },
      ] } });
    assert.equal(media.json().accepted, true, media.body);
    assert.deepEqual(media.json().items.map((item: { name: string }) => item.name), ['note.txt', 'test.png']);
  } finally { complete(); }
  assert.match(await running, /steerReady/);
  assert.deepEqual(await steer('live'), { accepted: false });
  assert.match((await send(a)).body, /"type":"done"/);
  const page = await app.inject('/api/chat/native/codex/sessions/thread-1');
  assert.match(page.body, /B 已接续/);
  assert.match(page.body, /A 已接续/);
  assert.deepEqual(profileThreads(db, agent).map(row => [row.id, row.accountProfileId]), [[session.id, a]]);
  assert.equal(calls.filter(m => m === 'turn/steer').length, 2);
  assert.ok(!calls.includes('turn/interrupt') && !calls.includes('thread/start'));
});

test('Codex 达到使用上限时提示中文，回读保留整轮并与原生历史去重', async t => {
  const { app, profiles, root, db } = setup(t);
  const profile = profiles.create({ teamId: 'team', agentId: 'codex', provider: 'codex',
    label: 'test', profileDir: 'test', sessionShareMode: 'isolated' });
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'test', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture' }));
  const session = { id: 'thread', title: 'test', cwd: root, updatedAt: new Date().toISOString() };
  const quota = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 4:34 AM.";
  let native = false;
  t.mock.method(CodexChat.prototype, 'send', async (input: import('@daex/adapters').NativeChatTurn) => {
    input.onSession(session);
    input.onAccepted?.();
    input.onSteerReady?.('turn1', async () => true);
    input.onDelta('检查完成');
    input.onTrace?.({ id: 'cmd', kind: 'tool', label: '检查', status: 'done' });
    const steer = await app.inject({ method: 'POST', url: '/api/chat/native/codex/sessions/thread/steer',
      payload: { turnId: 'turn1', text: '继续' } });
    assert.equal(steer.json().accepted, true);
    input.onDelta('补充说明');
    throw Error(quota);
  });
  // Keep the actual indexed read path so this also exercises persisted failed turns.
  t.mock.method(CodexChat.prototype as any, 'withReader', async (run: any) => run({
    request: async (method: string) => {
      if (method === 'thread/read') return { result: { thread: session } };
      if (method === 'thread/queue/list') return { result: { data: [] } };
      assert.equal(method, 'thread/turns/list');
      const pair = (id: string, text: string) => [
        { type: 'userMessage', id: 'u' + id, content: [{ text: '继续' }] },
        { type: 'agentMessage', id: 'a' + id, text },
      ];
      return { result: { data: [
        ...(native ? [{ id: 'turn1', startedAt: Date.now() / 1000, items: [...pair('1', '检查完成'), ...pair('2', '补充说明')] }] : []),
        { id: 'old', startedAt: 1735689600, items: pair('old', '上一轮') },
      ] } };
    },
  }));
  const send = () => app.inject({ method: 'POST', url: '/api/chat/native/codex/turns',
    payload: { prompt: '继续', accountProfileId: profile.id } });
  const result = await send();
  assert.match(result.body, /使用额度已达上限/);
  assert.match(result.body, /04:34/);
  assert.doesNotMatch(result.body, /Upgrade|usage limit/);
  for (native of [false, true]) {
    if (native) await send(); // invalidate the short-lived read cache
    const page = (await app.inject('/api/chat/native/codex/sessions/thread')).json();
    assert.equal(page.busy, false);
    assert.equal(page.interrupted, true);
    assert.deepEqual(page.messages.map((m: { content: string }) => m.content),
      ['继续', '上一轮', '继续', '检查完成', '继续', '补充说明']);
    assert.equal(page.messages.at(-1).trace[0].id, 'cmd');
    assert.match(page.messages.at(-1).error, /使用额度已达上限/);
    assert.equal(db.sqlite.prepare('SELECT * FROM native_chat_inflight_turns').get(), undefined);
  }
});
