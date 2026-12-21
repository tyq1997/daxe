import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { CloudTokenManager } from '../auth/cloud-session.ts';
import { base } from './relay-hub.ts';
import { forward, startMcpProxy, seal, openPacket } from '../chat/dsh-remote-bridge.mjs';
import { RemoteWorkerChat } from '../chat/remote-chat.ts';

test('DSH bridge: encrypted LAN → HTTPS relay → LAN, lost reply, MCP, chat and revocation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-relay-'));
  const path = join(dir, 'test.db');
  const db = openDatabase(path);
  migrateDatabase(db);
  db.sqlite.exec("INSERT INTO teams (id, name, key) VALUES ('team', 'Daxe', 'DCL');" +
    "INSERT INTO memberships(team_id,user_id,role,created_at,updated_at) VALUES('team','local-user','owner',datetime('now'),datetime('now'))");
  let code;
  const hub = buildApp({
    env: { NODE_ENV: 'test', AUTH_TOKEN: 'test-hub-auth', DAEX_AUTH_SECRET: 'test-auth-secret-0123456789abcdef',
      DAEX_DB_PATH: join(dir, 'cloud.db'), DAEX_ENABLE_LOCAL_MCP: '1', LOG_LEVEL: 'silent' },
    auth: { mailer: { async sendPasswordReset() {}, async sendEmailVerification(mail) { code = mail.token; } } },
  });
  const credentials = { email: 'test@example.com', password: 'Password123!' };
  const auth = (route, payload) => hub.inject({ method: 'POST', url: '/api/auth/' + route, payload });
  assert.equal((await auth('register', { ...credentials, name: 'Test' })).statusCode, 201);
  assert.equal((await auth('email/verify', { email: credentials.email, code })).statusCode, 200);
  const login = (await auth('login', credentials)).json();
  assert.ok(login.tokens.accessToken);
  const url = await hub.listen({ host: '127.0.0.1', port: 0 });
  let connections = 0;
  let dropCloud = false;
  const session = new CloudTokenManager({ centralBase: url, fetchImpl: (target, options) => {
    if (String(target).endsWith('/listen') && (++connections === 1 || dropCloud)) throw Error('cloud temporarily offline');
    return fetch(target, options);
  } });
  session.getAccessToken = async () => login.tokens.accessToken;
  const app = buildApp({ dbHandle: db, auth: { cloudSession: session }, env: {
    NODE_ENV: 'test', AUTH_TOKEN: 'test-dashboard-token', LOG_LEVEL: 'silent',
    ELECTRON_RUN_AS_NODE: '1', DAEX_DB_PATH: path, DAEX_AUTO_SYNC: '0', DAEX_AUTH_API_BASE_URL: 'https://example.test',
  } });
  let proxy;
  t.after(async () => {
    proxy?.close();
    await app.close();
    await hub.close();
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });
  const dashboard = { 'x-daex-token': 'test-dashboard-token' };
  const api = async (path, payload) => {
    const r = await app.inject({ method: 'POST', url: path, headers: dashboard, payload });
    assert.ok(r.statusCode < 300, path + ' ' + r.statusCode);
    return r.json();
  };
  const agent = await api('/api/agents', { id: 'remote-dsh', name: 'remote', teamId: 'team', adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned' });
  const keyPath = '/api/agents/remote-dsh/worker-key';
  const key = await api(keyPath, { relay: true });
  assert.equal(key.token, undefined);
  const config = { ...key.relay, agentId: agent.id, lan: ['http://192.168.1.9:5181'] };
  assert.equal(config.cloud, 'https://example.test');
  const endpoint = base + '/exchange';
  const exchange = packet => fetch(url + endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channel: config.channel, packet }) });
  let source;
  for (let i = 0; i < 40; i++) {
    const plugin = await exchange('bridge');
    if (plugin.ok) { source = await plugin.text(); break; }
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(source, 'desktop registered');
  assert.ok(connections >= 2);
  assert.equal(createHash('sha256').update(source).digest('hex'), key.bridgeSha256);
  assert.equal((await hub.inject({ method: 'POST', url: base + '/listen', payload: {} })).statusCode, 401);
  let network = 'lan', lan = 0, cloud = 0;
  const wire = async (target, options) => {
    assert.ok(!options.body.includes(config.key) && !options.body.includes('hello-secret'));
    assert.equal(options.headers.authorization, undefined);
    if (target.startsWith(config.cloud)) {
      cloud++;
      return fetch(url + endpoint, options);
    }
    lan++;
    if (network === 'down') throw Error('LAN disconnected');
    const r = await app.inject({ method: 'POST', url: base + '/direct', headers: options.headers, payload: options.body });
    if (network === 'lost') throw Error('LAN response dropped');
    return new Response(r.body, { status: r.statusCode });
  };
  const request = async (method, body = {}) => {
    const r = await forward(config, method, body, wire);
    assert.equal(r.status, 200, method + ' ' + r.status + ' ' + r.data.slice(0, 100));
    return JSON.parse(r.data);
  };
  assert.equal((await request('heartbeat')).agentId, agent.id);
  assert.deepEqual([lan, cloud], [1, 0]);
  const provider = new RemoteWorkerChat(db, agent);
  const { session: chat } = await provider.prepareNewSession();
  await provider.send({ sessionId: chat.id, prompt: 'hello-secret', onSession() {} });
  network = 'lost';
  const { message } = await request('chat/poll', { bridgeVersion: 2 });
  assert.equal(message.prompt, 'hello-secret');
  assert.deepEqual([lan, cloud], [2, 1]);
  network = 'down';
  assert.equal((await request('chat/poll', { bridgeVersion: 2 })).message, null);
  assert.equal(lan, 2);
  // Legacy paired DSH had no explicit platform marker.
  const update = await request('bridge/update', { platform: 'dsh', revision: 1, sha256: '0'.repeat(64) });
  assert.equal(update.sha256, key.bridgeSha256);
  const nativeId = 'session-' + randomUUID();
  await request('chat/bind', { id: message.id, nativeId });
  const receipt = await request('chat/reply', { id: message.id, sessionId: message.sessionId, reply: 'ok', replyId: 'event-4' });
  assert.equal(receipt.ok, true);
  await provider.send({ sessionId: chat.id, prompt: 'stop only this turn', onSession() {} });
  const running = (await request('chat/poll', { bridgeVersion: 2 })).message;
  const stop = await api('/api/chat/native/' + agent.id + '/sessions/' + chat.id + '/stop', { turnId: running.id });
  assert.equal(stop.ok, true);
  const directives = await request('chat/poll', { bridgeVersion: 2, busy: true, activeSessionIds: [chat.id] });
  assert.deepEqual(directives.cancelMessageIds, [running.id]);
  await request('chat/reply', { id: running.id, sessionId: chat.id, error: '已手动停止' });
  assert.equal((await provider.read(chat.id)).busy, false);
  await request('chat/sync', { sessions: [{ sessionId: nativeId, title: 'test', messages: [] }] });
  assert.equal((await request('claim')).task, null);
  db.sqlite.prepare(`INSERT INTO issues (id,identifier,title,description,state,creator_type,creator_id,team_id)
    VALUES ('test-issue','DCL-1','test task','test','todo','user','local-user','team')`).run();
  const assigned = await app.inject({ method: 'PATCH', url: '/api/issues/test-issue', headers: dashboard,
    payload: { version: 1, assigneeId: agent.id, assigneeType: 'agent' } });
  assert.equal(assigned.statusCode, 200);
  const dropCloudReply = async (...args) => {
    const res = await wire(...args);
    assert.equal(res.status, 200);
    await res.text();
    throw Error('response lost after claim');
  };
  await assert.rejects(forward(config, 'claim', {}, dropCloudReply), /response lost after claim/);
  const { task } = await request('claim');
  assert.ok(task?.runId);
  await request('heartbeat', { runId: task.runId });
  await request('report', { runId: task.runId, outcome: 'succeeded', summary: 'task complete' });
  assert.equal((await request('claim')).task, null);
  // Simulate mid-session cloud outage and verify automatic reconnect succeeds.
  network = 'down';
  dropCloud = true;
  await new Promise(r => setTimeout(r, 150));
  dropCloud = false;
  assert.equal((await request('heartbeat')).agentId, agent.id);

  // A fresh config emulates the next LAN probe without a real 30s delay.
  network = 'lan';
  assert.equal((await forward({ ...config }, 'heartbeat', {}, wire)).status, 200);
  assert.equal(lan, 5);
  // Ask the OS for a bindable loopback port, avoiding Windows excluded ranges.
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  config.mcpPort = probe.address().port;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  proxy = startMcpProxy(config, (c, path, body) => forward(c, path, body, wire));
  await once(proxy, 'listening');
  const mcp = (token, method) => fetch('http://127.0.0.1:' + config.mcpPort + '/mcp', { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }) });
  assert.equal((await mcp('wrong', 'tools/list')).status, 403);
  const tools = await mcp(config.mcpKey, 'tools/list');
  assert.equal(tools.status, 200);
  assert.match(await tools.text(), /claim_issue/);
  const direct = packet => app.inject({ method: 'POST', url: base + '/direct', payload: { channel: config.channel, packet } });
  const frame = { id: randomUUID(), path: 'heartbeat', at: Date.now(), agentId: agent.id, body: {} };
  const pack = x => seal(config.key, 'request', { ...frame, ...x });
  for (const packet of [pack({ path: '../admin/users' }), pack({ agentId: 'other' }), pack({ at: 1 }), 'corrupted']) {
    assert.equal((await direct(packet)).statusCode, 403);
  }
  const answer = await direct(pack({}));
  assert.equal(openPacket(config.key, 'response', answer.body).id, frame.id);
  const rotated = await api(keyPath, { relay: true });
  assert.notEqual(rotated.relay.channel, config.channel);
  assert.equal((await direct(pack({}))).statusCode, 403);
  const revoked = await app.inject({ method: 'DELETE', url: keyPath, headers: dashboard });
  assert.equal(revoked.statusCode, 204);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM local_worker_relays').get().n, 0);
});
