import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import {
  completeRemoteChatOutbox,
  stopRemoteChat,
  remoteStopDirectives,
  pollRemoteChatOutboxBatch,
  RemoteWorkerChat,
  saveRemoteChatModels,
  renewRemoteChatOutbox,
  syncRemoteChatSessions,
} from './remote-chat.ts';
import type { AgentRecord } from './native-sessions.ts';

function setupDb(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-remote-patrol-'));
  const db = openDatabase(join(dir, 'test.db'));
  migrateDatabase(db);
  t.after(() => {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });
  const agent: AgentRecord = {
    id: 'agent-remote-1',
    adapterType: 'external',
    adapterConfig: '{}',
    command: null,
    args: '[]',
    cwd: null,
    deviceId: null,
    teamId: 'team-1',
    env: '{}',
    enabled: 1,
    modelRef: '["volcengine-ark","deepseek-v4-1-flash-261017"]',
  };
  return { db, agent };
}

test('DSH 心跳缺少已登记的指定模型时保留其完整 ID，不混用同名提供方或恢复历史模型', async t => {
  const { db, agent } = setupDb(t);
  const ark = agent.modelRef!;
  const account = '["deepseek-account","deepseek-flash"]';
  const old = '["deepseek-account","deepseek-v4-pro"]';
  db.sqlite.exec("INSERT INTO teams (id,name,key) VALUES ('team-1','Team','T')");
  db.sqlite.prepare('INSERT INTO agents (id,name,team_id,adapter_type,model_ref,available_models) VALUES (?,?,?,?,?,?)')
    .run(agent.id, 'DSH', agent.teamId, 'external', ark, JSON.stringify([ark, old]));
  const chat = new RemoteWorkerChat(db, agent);
  saveRemoteChatModels(db, agent.id, [account], account);
  for (const config of ['{}', '{"remotePlatform":"dsh"}']) {
    db.sqlite.prepare('UPDATE agents SET adapter_config=? WHERE id=?').run(config, agent.id);
    const settings = await chat.settings();
    assert.equal(settings.currentModel, account);
    assert.deepEqual(settings.models.map(m => m.id), [account, ark]);
    assert.equal(settings.models[1]?.group, '火山方舟');
    assert.deepEqual(settings.models[1]?.efforts, []);
  }
  await chat.send({ model: ark, prompt: 'test', signal: AbortSignal.timeout(5000), onQueued() {}, onSession() {}, onDelta() {} });
  assert.equal(pollRemoteChatOutboxBatch(db, agent.id, true)[0]?.model, ark);
  db.sqlite.prepare('UPDATE agents SET adapter_config=? WHERE id=?').run('{"remotePlatform":"codex"}', agent.id);
  assert.deepEqual((await chat.settings()).models.map(m => m.id), [account]);
  db.sqlite.prepare("UPDATE agents SET adapter_config='{}',available_models='[]' WHERE id=?").run(agent.id);
  assert.deepEqual((await chat.settings()).models.map(m => m.id), [account]);
  saveRemoteChatModels(db, agent.id, [{ id: ark, label: 'Ark', efforts: [{ id: 'high', label: 'High' }] }, account], account);
  const refreshed = await chat.settings();
  assert.deepEqual(refreshed.models.map(m => m.id), [ark, account]);
  assert.equal(refreshed.models[0]?.efforts[0]?.id, 'high');
});

test('DSH 重发相同快照不增加进展序号，相同工具的新调用仍记为进展', async t => {
  const { db, agent } = setupDb(t);
  const chat = new RemoteWorkerChat(db, agent);
  await chat.send({ prompt: 'test', signal: AbortSignal.timeout(5000), onQueued() {}, onSession() {}, onDelta() {} });
  const [msg] = pollRemoteChatOutboxBatch(db, agent.id, true);
  assert.ok(msg);
  const seq = () => db.sqlite.prepare('SELECT progress_seq FROM remote_chat_outbox WHERE id=?').pluck().get(msg.id);
  const sample = { seq: 8, stage: 'tool', summary: 'build', events: [{ kind: 'tool' as const, label: 'build' }] };
  renewRemoteChatOutbox(db, agent.id, msg.id, sample);
  renewRemoteChatOutbox(db, agent.id, msg.id, sample);
  assert.equal(seq(), 1);
  renewRemoteChatOutbox(db, agent.id, msg.id, { ...sample, seq: 9 });
  assert.equal(seq(), 2);
});

test('人工消息显示远端负载，过期后释放排队且不误领，轮巡消息保留', async t => {
  const { db, agent } = setupDb(t);
  const chat = new RemoteWorkerChat(db, agent);
  const send = (sessionId: string) => chat.send({ sessionId, prompt: 'test', signal: new AbortController().signal,
    onQueued() {}, onSession() {}, onDelta() {} });
  await send('manual');
  await send('patrol');
  const { sqlite } = db;
  sqlite.exec("INSERT INTO remote_chat_outbox_options(outbox_id,non_interactive) SELECT id,1 FROM remote_chat_outbox WHERE session_id='patrol'");
  sqlite.exec('CREATE TABLE IF NOT EXISTS remote_bridge_load(agent_id TEXT PRIMARY KEY, sample TEXT NOT NULL)');
  sqlite.prepare('INSERT OR REPLACE INTO remote_bridge_load VALUES (?,?)').run(agent.id,
    JSON.stringify({ slots: 0, pressure: 'cpu', cpu: 100, at: new Date().toISOString() }));
  const queued = await chat.read('manual');
  assert.equal(queued.remotePending, true);
  assert.match(queued.remoteNotice!, /CPU 100%.*名额为 0/);
  sqlite.exec("UPDATE remote_chat_outbox SET created_at='2020-01-01',updated_at='2020-01-01'");
  const claimed = pollRemoteChatOutboxBatch(db, agent.id, true, false, true, { maxMessages: 2 });
  assert.deepEqual(claimed.map(row => row.sessionId), ['patrol']);
  const released = await chat.read('manual');
  assert.equal(released.busy, false);
  assert.equal(released.hasQueuedMessages, false);
  assert.match(released.messages.at(-1)!.content, /已取消排队/);
  assert.equal((await chat.read('manual')).messages.length, 2);
});

test('远端执行中断不会自动重发，迟到的原始回执仍可补收且不会重复', async t => {
  const { db, agent } = setupDb(t);
  const chat = new RemoteWorkerChat(db, agent);
  await chat.send({ sessionId: 'lost', prompt: 'test', signal: new AbortController().signal, onQueued() {}, onSession() {}, onDelta() {} });
  const [msg] = pollRemoteChatOutboxBatch(db, agent.id, true);
  assert.ok(msg);
  renewRemoteChatOutbox(db, agent.id, msg.id, { text: '已有内容' });
  db.sqlite.prepare('UPDATE remote_chat_outbox SET updated_at=?').run(new Date(Date.now() - 100_000).toISOString());
  assert.match((await chat.read('lost')).remoteNotice!, /没有心跳/);
  db.sqlite.exec("UPDATE remote_chat_outbox SET updated_at='2020-01-01'");
  assert.equal(pollRemoteChatOutboxBatch(db, agent.id, true).length, 0);
  const released = await chat.read('lost');
  assert.equal(released.busy, false);
  assert.match(released.messages.at(-1)!.content, /已有内容[\s\S]*远端可能仍在运行/);
  for (let i = 0; i < 2; i++) completeRemoteChatOutbox(db, agent.id, { id: msg.id, reply: '迟到的回复' });
  assert.equal((await chat.read('lost')).messages.filter(row => row.content === '迟到的回复').length, 1);
});

test('超时的复核请求定向停止，执行会话保留', async t => {
  const { db, agent } = setupDb(t);
  const chat = new RemoteWorkerChat(db, agent);
  for (const review of [false, true]) {
    const ctl = new AbortController();
    const pending = chat.send({ prompt: 'test', signal: ctl.signal, waitForReply: true, stopRemoteOnAbort: review,
      onSession() {}, onDelta() {} });
    const [msg] = pollRemoteChatOutboxBatch(db, agent.id, true, false, true);
    assert.ok(msg);
    ctl.abort();
    await assert.rejects(pending);
    assert.deepEqual(remoteStopDirectives(db, agent.id), review ? { cancelMessageIds: [msg.id] } : {});
  }
});

test('RemoteWorkerChat.send 在无 onQueued（轮巡模式）时等待远端心跳并收到完整回复', async (t) => {
  const { db, agent } = setupDb(t);
  const chat = new RemoteWorkerChat(db, agent);
  const events: string[] = [];
  let finalReply = '';
  let sessionId = '';

  const turnPromise = chat.send({
    prompt: '请执行远端调度任务',
    model: '["volcengine-ark","deepseek-v4-1-flash-261017"]',
    remoteGit: {
      remoteUrl: 'https://gitee.com/Tanyongquan/daex.git',
      base: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      branch: 'patrol/tan-11218-test',
    },
    signal: AbortSignal.timeout(10_000),
    timeoutMs: 10_000,
    waitForReply: true,
    onSession: (s) => { sessionId = s.id; events.push('session'); },
    onAccepted: () => { events.push('accepted'); },
    onProgress: (e) => { events.push(`progress:${e.kind}:${e.detail ?? ''}`); },
    onDelta: (text) => { finalReply += text; },
    onFinalText: (text) => { finalReply = text; events.push('final'); },
  });

  // 模拟远端桥接领取消息
  const batch = pollRemoteChatOutboxBatch(db, agent.id, true, false, true, { maxMessages: 15 });
  assert.equal(batch.length, 1);
  assert.equal(batch[0]!.sessionId, sessionId);
  assert.deepEqual(batch[0]!.remoteGit, {
    remoteUrl: 'https://gitee.com/Tanyongquan/daex.git',
    base: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    branch: 'patrol/tan-11218-test',
  });

  // 模拟长任务心跳续期与最终回复
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(renewRemoteChatOutbox(db, agent.id, batch[0]!.id).ok, true);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(completeRemoteChatOutbox(db, agent.id, {
    id: batch[0]!.id,
    sessionId,
    reply: '{"model":"[\\"volcengine-ark\\",\\"deepseek-v4-1-flash-261017\\"]","effort":null}',
  }).ok, true);

  await turnPromise;
  assert.ok(events.includes('session'));
  assert.ok(events.includes('accepted'));
  assert.ok(events.includes('progress:status:remote-accepted'));
  assert.ok(events.includes('progress:status:remote-running'));
  assert.ok(!events.some(event => event.startsWith('progress:tool:')));
  assert.ok(events.includes('final'));
  assert.match(finalReply, /volcengine-ark/);
});

test('pollRemoteChatOutboxBatch 支持跨会话并发领取并保持同会话串行', async (t) => {
  const { db, agent } = setupDb(t);
  const chat = new RemoteWorkerChat(db, agent);
  const noop = () => {};

  // 3 条消息：s1 两条，s2 一条，s3 一条
  await chat.send({ sessionId: 'session-remote-s1', prompt: 's1-msg1', signal: AbortSignal.timeout(5000), onSession: noop, onDelta: noop, onQueued: noop });
  await chat.send({ sessionId: 'session-remote-s1', prompt: 's1-msg2', signal: AbortSignal.timeout(5000), onSession: noop, onDelta: noop, onQueued: noop });
  await chat.send({ sessionId: 'session-remote-s2', prompt: 's2-msg1', signal: AbortSignal.timeout(5000), onSession: noop, onDelta: noop, onQueued: noop });
  await chat.send({ sessionId: 'session-remote-s3', prompt: 's3-msg1', signal: AbortSignal.timeout(5000), onSession: noop, onDelta: noop, onQueued: noop });

  // 模拟 s2 已在远端执行中，本次最多领 15 条：应只领走 s1-msg1 与 s3-msg1
  const claimed = pollRemoteChatOutboxBatch(db, agent.id, true, false, true, {
    maxMessages: 15,
    activeSessionIds: ['session-remote-s2'],
  });
  assert.equal(claimed.length, 2);
  assert.deepEqual(claimed.map((m) => m.prompt), ['s1-msg1', 's3-msg1']);
});

test('远程会话批量同步按小批次提交，并在批次间让出事件循环', async (t) => {
  const { db, agent } = setupDb(t);
  const sessions = [{
    sessionId: 'session-remote-bulk',
    title: '批量同步',
    messages: Array.from({ length: 120 }, (_, index) => ({
      id: `m-${index}`,
      role: index % 2 ? 'assistant' as const : 'user' as const,
      content: `消息 ${index}`,
    })),
  }];
  let yields = 0;
  const result = await syncRemoteChatSessions(db, agent.id, sessions, {
    batchSize: 40,
    yieldFn: async () => {
      yields += 1;
    },
  });
  assert.equal(result.sessions, 1);
  assert.equal(result.messages, 120);
  assert.ok(yields >= 3, `120 条消息与会话 upsert 应拆成多批，实际让出 ${yields} 次`);
  const messages = db.sqlite.prepare('SELECT count(*) AS n FROM remote_chat_messages WHERE agent_id=?')
    .get(agent.id) as { n: number };
  assert.equal(messages.n, 120);
  const stored = db.sqlite.prepare('SELECT count(*) AS n FROM remote_chat_sessions WHERE agent_id=?')
    .get(agent.id) as { n: number };
  assert.equal(stored.n, 1);

  // 重复同步同样数据应幂等，不产生重复消息。
  const again = await syncRemoteChatSessions(db, agent.id, sessions, {
    batchSize: 50,
    yieldFn: async () => {},
  });
  assert.equal(again.messages, 0);
  const after = db.sqlite.prepare('SELECT count(*) AS n FROM remote_chat_messages WHERE agent_id=?')
    .get(agent.id) as { n: number };
  assert.equal(after.n, 120);
});

test('远端长会话可读超过 200 条，同秒追加、跨会话游标不会漏读或串线', async t => {
  const { db, agent } = setupDb(t);
  const chat = new RemoteWorkerChat(db, agent);
  const add = db.sqlite.prepare(`INSERT INTO remote_chat_messages (id, agent_id, session_id, role, content, created_at)
    VALUES (?, ?, ?, 'assistant', ?, '2026-12-20T00:00:00.000Z')`);
  const insert = (i: number) => add.run('m' + i, agent.id, 's', String(i));
  db.sqlite.transaction(() => { for (let i = 0; i < 405; i++) insert(i); })();
  const first = await chat.read('s');
  assert.equal(first.messages.length, 200);
  assert.ok(first.historyCursor);
  insert(405);
  const second = await chat.read('s', first.historyCursor);
  assert.ok(second.historyCursor);
  const third = await chat.read('s', second.historyCursor);
  assert.equal(third.historyCursor, undefined);
  assert.deepEqual([...third.messages, ...second.messages, ...first.messages].map(m => m.content),
    Array.from({ length: 405 }, (_, i) => String(i)));
  await assert.rejects(chat.read('other', first.historyCursor), /游标/);
  await assert.rejects(new RemoteWorkerChat(db, { ...agent, id: 'other' }).read('s', first.historyCursor), /游标/);
});

test('停止远程会话精确匹配智能体、会话及回合，保留进度且不影响下一条', async t => {
  const { db, agent } = setupDb(t);
  const chat = new RemoteWorkerChat(db, agent);
  const send = (prompt: string) => chat.send({ sessionId: 'chat', prompt, signal: AbortSignal.timeout(2000),
    onSession() {}, onDelta() {}, onQueued() {} });
  await send('先执行');
  const [first] = pollRemoteChatOutboxBatch(db, agent.id, true);
  assert.ok(first);
  await send('后执行');
  assert.equal((await chat.read('chat')).remoteTurnId, first.id);
  assert.equal((await chat.list())[0]?.busy, true);
  assert.equal(stopRemoteChat(db, 'other', 'chat', first.id), false);
  assert.equal(stopRemoteChat(db, agent.id, 'other', first.id), false);
  renewRemoteChatOutbox(db, agent.id, first.id, { text: '保留部分回答' });
  assert.ok(stopRemoteChat(db, agent.id, 'chat', first.id));
  assert.equal((await chat.read('chat')).stopping, true);
  assert.deepEqual(remoteStopDirectives(db, agent.id), { cancelMessageIds: [first.id] });
  assert.deepEqual(remoteStopDirectives(db, 'other'), {});
  assert.equal(pollRemoteChatOutboxBatch(db, agent.id, true).length, 0);
  completeRemoteChatOutbox(db, agent.id, { id: first.id, error: '已手动停止' });
  assert.deepEqual(remoteStopDirectives(db, agent.id), {});
  const next = await chat.read('chat');
  assert.match(next.messages.at(-1)!.content, /保留部分回答[\s\S]*已手动停止/);
  assert.ok(next.remoteTurnId && next.remoteTurnId !== first.id);
  assert.equal(stopRemoteChat(db, agent.id, 'chat', first.id), false);
  assert.ok(stopRemoteChat(db, agent.id, 'chat', next.remoteTurnId));
  assert.equal((await chat.read('chat')).busy, false);
  assert.equal(pollRemoteChatOutboxBatch(db, agent.id, true).length, 0);
});
