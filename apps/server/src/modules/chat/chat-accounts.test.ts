import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { SecretVault } from '../secrets/vault.ts';
import { ClaudeChat } from './claude-chat.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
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
import { recordRemoteAccount, remoteAccountSchema } from './remote-account.ts';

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
