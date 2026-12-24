import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { ChatAttachments } from './attachments.ts';
import { RemoteWorkerChat, chatBridgeReady } from './remote-chat.ts';
import { createRemoteSteerInbox, registerTurnDecisions, runTurn, readSession, resourceSampler } from './dsh-remote-bridge.mjs';

test('DSH 持续 CPU 高负载且空闲时每分钟只试领一次，内存紧张和活跃回合禁止试领', () => {
  const sample = resourceSampler();
  const high = { cpu: 100, totalMiB: 32768, availableMiB: 12000, rssMiB: 600, heapPercent: 9 };
  assert.equal(sample(0, 19, high, 0).slots, 0);
  assert.equal(sample(0, 19, high, 59000).slots, 0);
  assert.equal(sample(0, 19, high, 60000).slots, 1);
  assert.equal(sample(0, 19, high, 65000).slots, 0);
  assert.equal(sample(1, 19, high, 130000).slots, 0);
  assert.equal(sample(0, 19, high, 140000).slots, 0);
  assert.equal(sample(0, 19, { ...high, availableMiB: 4800 }, 210000).slots, 0);
  assert.equal(sample(0, 19, { ...high, heapPercent: 88 }, 280000).slots, 0);
  assert.equal(sample(0, 19, high, 290000).slots, 0);
  assert.equal(sample(0, 19, { ...high, cpu: 82 }, 350000).slots, 1);
});

test('DSH 负载采样覆盖 32GB 主机堆压、CPU、恢复滞回和弹性增量', () => {
  const sample = resourceSampler();
  const idle = { cpu: 30, totalMiB: 32768, availableMiB: 18000, rssMiB: 1200, heapPercent: 41 };
  assert.equal(sample(6, NaN, idle, 1000).slots, 0);
  assert.ok(sample(6, NaN, idle, 21000).slots > 0);
  assert.equal(sample(6, NaN, { ...idle, heapPercent: 91 }).pressure, 'memory');
  assert.equal(sample(6, NaN, { ...idle, availableMiB: 320 }).slots, 0);
  assert.equal(sample(6, NaN, { ...idle, cpu: 93 }).pressure, 'cpu');
  assert.equal(sample(6, NaN, idle).slots, 0);
  assert.ok(sample(6, NaN, idle).slots > 0);
  assert.equal(sample(6, 6, idle).slots, 0);
  assert.ok(sample(0).totalMiB > 0);
});

test('DSH 轮巡在 90 分钟检查点按新工具进展续期，相同快照不延长等待', async t => {
  const start = Date.now();
  const minute = 60_000;
  let now = start;
  let poll;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', callback => {
    poll = callback;
    return { unref() {} };
  });
  const events = [{ type: 'user/message', data: { source: { kind: 'user', rpcId: 'patrol' } } }];
  let waits = 0;
  const updates = [];
  const ctx = {
    sessionQuery: { observeSession: async () => ({ events, [Symbol.dispose]() {} }) },
    sessionController: {
      state: async () => ({ cursor: 0, running: true }),
      prompt: async () => ({ accepted: true }),
      wait: async () => {
        waits++;
        assert.ok(waits <= 2);
        now = start + (waits === 1 ? 89 : 118) * minute;
        if (waits === 1) events.push({ type: 'tool/result', seq: 9, data: { name: 'build' } });
        poll();
        await new Promise(resolve => setImmediate(resolve));
        now += 2 * minute;
        return { reason: 'timeout' };
      },
    },
  };
  await assert.rejects(runTurn(ctx, { sessionId: 'native', id: 'patrol', remoteGit: {}, prompt: 'test' },
    undefined, undefined, progress => updates.push(progress)), /尚未返回结果/);
  assert.equal(waits, 2);
  assert.deepEqual(updates.map(update => update.seq), [9]);
});

test('DSH 人工会话透传原回合问题和选项，不自动选择推荐答案或等待已卡住的 wait', async () => {
  const handlers = new Map();
  let manual = false;
  const ctx = {
    on(event, handler) { handlers.set(event, handler); },
    sessionQuery: { observeSession: async () => ({
      events: [{ type: 'user/message', data: { source: { kind: 'user', rpcId: 'rout-help' } } }],
      [Symbol.dispose]() {},
    }) },
    sessionController: {
      state: async () => ({ cursor: 1 }),
      prompt: async () => ({ accepted: true }),
      wait: async () => {
        await handlers.get('user-questions/request')({ sessionId: 'native', questions: [{
          header: '升级包未收到', question: '请提供 ZIP', id: 'q',
          options: [{ label: '重新上传', recommended: true }, { label: '提供绝对路径' }],
        }] }, () => { manual = true; });
        return new Promise(() => {});
      },
    },
  };
  const decisions = registerTurnDecisions(ctx);
  await assert.rejects(runTurn(ctx, { id: 'rout-help', sessionId: 'native', interactive: true }, undefined, decisions),
    /等待回答.*升级包未收到.*请提供 ZIP.*重新上传.*提供绝对路径/);
  assert.ok(manual);
  assert.equal(decisions.size, 0);
  ctx.sessionController.wait = async () => ({ reason: 'error', error: { message: '模型服务不可用' } });
  await assert.rejects(runTurn(ctx, { id: 'rout-again', sessionId: 'native' }), /模型服务不可用/);
});

test('remote DSH accepts full access and a recommended first choice only for the dispatched turn', async () => {
  const handlers = new Map();
  const events = [];
  const session = { id: 'session-auto-policy' };
  const agent = { session };
  let selectedPreset;
  const request = { agent, callId: 'tool-1', signal: new AbortController().signal };
  const fallback = () => 'manual';
  const ctx = {
    on(event, handler, options) {
      assert.equal(options.prepend, true);
      handlers.set(event, handler);
    },
    get: name => name === 'permissionPresets' ? { set(target, preset) {
      assert.equal(target, session);
      selectedPreset = preset;
    } } : undefined,
    sessionQuery: { async observeSession() { return { events, [Symbol.dispose]() {} }; } },
    sessionController: {
      async create() { return { sessionId: session.id }; },
      async resolveAgent() { return { agent }; },
      async state() { return { cursor: 0 }; },
      async prompt({ requestId }) {
        const approve = handlers.get('approval/request');
        const choose = handlers.get('user-questions/request');
        events.push({ type: 'user/message', data: { source: { kind: 'user', rpcId: 'desktop-turn' } } });
        assert.equal(await approve(request, fallback), 'manual');
        events.push({ type: 'turn/end', data: {} });
        events.push({ type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } });
        assert.equal(await approve(request, fallback), 'allowed-once');
        const remoteQuestion = options => ({ ...request, questions: [{ id: 'choice', options }] });
        assert.deepEqual(await choose(remoteQuestion([{ label: '方案一（推荐）' }, { label: '方案二' }]), fallback),
          { answers: [{ id: 'choice', selected: ['方案一（推荐）'] }] });
        assert.equal(await choose(remoteQuestion([{ label: '方案一' }, { label: '方案二（推荐）' }]), fallback), 'manual');
        assert.equal(await choose(remoteQuestion([]), fallback), 'manual');
        assert.deepEqual(await choose({ ...request, questions: [{ id: 'permission',
          options: [{ label: '拒绝' }, { label: '允许本次' }, { label: '始终允许' }],
          intent: { kind: 'approval', approve: '允许本次', always: '始终允许' } }] }, fallback),
          { answers: [{ id: 'permission', selected: ['允许本次'] }] });
        events.push({ type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'OK' }] } } });
        return { accepted: true };
      },
      async wait() { return { reason: 'idle' }; },
    },
  };
  const decisions = registerTurnDecisions(ctx);
  const result = await runTurn(ctx, { id: 'rout-fixture', prompt: 'test' }, undefined, decisions);
  assert.equal(result.reply, 'OK');
  assert.equal(selectedPreset, 'danger-full-access');
  assert.equal(decisions.size, 0);
  assert.equal(await handlers.get('approval/request')(request, fallback), 'manual');
});

test('authenticated DSH bridge binds an isolated session, deduplicates sync and replies, expires stale presence', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-bridge-'));
  const path = join(dir, 'test.db');
  const db = openDatabase(path);
  migrateDatabase(db);
  db.sqlite.exec("INSERT INTO teams (id, name, key) VALUES ('team', 'Daxe', 'DCL');" +
    "INSERT INTO memberships(team_id,user_id,role,created_at,updated_at) VALUES('team','local-user','owner',datetime('now'),datetime('now'))");
  const app = buildApp({ dbHandle: db, env: { NODE_ENV: 'test', AUTH_TOKEN: 'test-dashboard-token',
    LOG_LEVEL: 'silent', ELECTRON_RUN_AS_NODE: '1', DAEX_DB_PATH: path } });
  t.after(async () => {
    await app.close();
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });
  const dashboard = { 'x-daex-token': 'test-dashboard-token' };
  const post = async (url, payload, headers = dashboard) => {
    const r = await app.inject({ method: 'POST', url, headers, payload });
    assert.ok(r.statusCode < 300, url + ' ' + r.statusCode + ' ' + r.body.slice(0, 150));
    return r.json();
  };
  const agent = await post('/api/agents', { id: 'remote-dsh', name: 'remote', teamId: 'team', adapterType: 'external', scope: 'remote' });
  const key = await post('/api/agents/remote-dsh/worker-key', {});
  const headers = { authorization: 'Bearer ' + key.token };
  const worker = (name, payload) => post('/api/agent-worker/' + name, payload, headers);
  const plugin = await app.inject({ url: '/api/agent-worker/dsh-bridge.mjs', headers });
  assert.equal(plugin.statusCode, 200);
  assert.equal(createHash('sha256').update(plugin.rawPayload).digest('hex'), key.bridgeSha256);
  await worker('heartbeat', {});
  assert.equal(chatBridgeReady(db, agent.id), false);
  const provider = new RemoteWorkerChat(db, agent);
  const { session } = await provider.prepareNewSession();
  const send = prompt => provider.send({ sessionId: session.id, prompt, onSession() {} });
  await send('hello');
  assert.equal((await provider.read(session.id)).hasQueuedMessages, true);
  const poll = () => worker('chat/poll', { bridgeVersion: 2 });
  const { message } = await poll();
  assert.equal((await provider.read(session.id)).hasQueuedMessages, false);
  assert.equal((await provider.read(session.id)).busy, true);
  assert.equal((await poll()).message, null);
  assert.equal(chatBridgeReady(db, agent.id), true);
  const nativeId = 'session-12345678-0000-0000-0000-123456789012';
  const events = [{ type: 'user/message', data: { source: { kind: 'runtime-context' }, content: 'secret' } }];
  let creates = 0;
  const prompts = [];
  const ctx = {
    sessionController: {
      async create() { creates++; return { sessionId: nativeId }; },
      async state({ sessionId }) { assert.equal(sessionId, nativeId); return { cursor: events.length - 1 }; },
      async prompt({ requestId, content }) {
        prompts.push(content);
        events.push({ type: 'user/message', seq: events.length, data: { content, source: { kind: 'user', rpcId: requestId } } });
        events.push({ type: 'assistant/message', seq: events.length, data: { message: { content: [{ type: 'text', text: 'reply ' + content[0].text }] } } });
        return { accepted: true };
      },
      async wait() { return { reason: 'idle' }; },
    },
    sessionQuery: { async observeSession() { return { events, [Symbol.dispose]() {} }; } },
  };
  async function run(msg) {
    const result = await runTurn(ctx, msg, async id => {
      assert.equal((await worker('chat/bind', { id: msg.id, nativeId: id })).ok, true);
    });
    const body = { id: msg.id, sessionId: msg.sessionId, ...result };
    assert.equal((await worker('chat/reply', { ...body, sessionId: 'wrong' })).ok, false);
    await worker('chat/reply', body);
    await worker('chat/reply', body);
    const sync = await readSession(ctx, { sessionId: nativeId });
    await worker('chat/sync', { sessions: [sync] });
  }
  await run(message);
  await send('again');
  const continuation = (await poll()).message;
  assert.equal(continuation.nativeId, nativeId);
  await run(continuation);
  assert.equal(creates, 1);
  assert.equal((await provider.list()).length, 1);
  const history = await provider.read(session.id);
  assert.deepEqual(history.messages.map(m => m.content), ['hello', 'reply hello', 'again', 'reply again']);
  assert.equal(history.busy, false);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM5sAAAAASUVORK5CYII=';
  const attachments = new ChatAttachments(db.path, agent.id);
  const prepared = await attachments.prepare('看图', [{ name: 'test.png', base64: png }]);
  await provider.send({ sessionId: session.id, prompt: prepared.text, images: prepared.images, onSession() {} });
  assert.equal((await poll()).message, null, '旧桥接不会领取会丢失图片的消息');
  const imageMessage = (await worker('chat/poll', { bridgeVersion: 2, acceptsImages: true })).message;
  assert.deepEqual(imageMessage.images, [{ type: 'image', name: 'test.png', mediaType: 'image/png', data: png }]);
  await run(imageMessage);
  assert.deepEqual(prompts.at(-1).slice(1), imageMessage.images);
  const storedImage = await attachments.render((await provider.read(session.id)).messages.at(-2).content, []);
  assert.equal(storedImage.attachments[0].name, 'test.png');

  // 远程 DSH 通过 heartbeat 上报模型后，会话界面可读出可选模型，且发送时透传 model/effort。
  await worker('heartbeat', {
    models: [
      { id: 'deepseek-chat', label: 'DeepSeek Chat', group: 'DeepSeek', efforts: [{ id: 'high', label: '高' }] },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', group: 'DeepSeek' },
    ],
    currentModel: 'deepseek-chat',
  });
  const settings = await provider.settings();
  assert.equal(settings.currentModel, 'deepseek-chat');
  assert.deepEqual(settings.models.map((m) => m.id), ['deepseek-chat', 'deepseek-reasoner']);
  assert.equal(settings.models[0].group, 'DeepSeek');
  assert.deepEqual(settings.models[0].efforts, [{ id: 'high', label: '高' }]);
  const paused = await worker('chat/poll', {
    bridgeVersion: 2, busy: true, currentModel: 'deepseek-reasoner',
    resources: resourceSampler()(0, NaN, {
      cpu: 14, totalMiB: 32768, availableMiB: 36, rssMiB: 340, heapPercent: 4,
    }),
  });
  assert.deepEqual(paused.messages, []);
  assert.equal(paused.authStart, undefined);
  assert.equal((await provider.settings()).currentModel, 'deepseek-reasoner');
  assert.equal((await provider.settings()).models.length, 2);
  await provider.send({ sessionId: session.id, prompt: '指定模型执行', model: 'deepseek-reasoner', effort: 'high', onSession() {} });
  const modelMsg = (await worker('chat/poll', { bridgeVersion: 2, acceptsImages: true })).message;
  assert.equal(modelMsg.model, 'deepseek-reasoner');
  assert.equal(modelMsg.effort, 'high');
  await worker('chat/reply', { id: modelMsg.id, sessionId: modelMsg.sessionId, reply: '模型已切换回复' });

  // Exercise both authenticated endpoints while the original DSH call waits.
  await send('question');
  const asked = (await poll()).message;
  const handlers = new Map();
  const original = [{ type: 'user/message', data: { source: { kind: 'user', rpcId: asked.id } } }];
  let answered;
  let posted = false;
  let lostClose = false;
  let promptsSent = 0;
  const askCtx = {
    on(name, callback) { handlers.set(name, callback); },
    sessionQuery: { observeSession: async () => ({ events: original, [Symbol.dispose]() {} }) },
    sessionController: {
      state: async () => ({ cursor: 5, running: true }),
      prompt: async () => { promptsSent++; return { accepted: true }; },
      wait: async () => {
        if (!answered) {
          const answer = handlers.get('user-questions/request')({ sessionId: nativeId, questions: [
            { id: 'choose', question: '请选择', options: [{ label: '直接上传' }, { label: '提供路径', description: '绝对路径' }] },
          ] }, () => assert.fail('unexpected desktop fallback'));
          void answer.then(value => { answered = value; });
          return { reason: 'input-required', state: { pendingInput: ['question'] } };
        }
        original.push({ type: 'assistant/message', seq: 16, data: { message: { content: [{ type: 'text', text: '继续完成' }] } } });
        return { reason: 'idle' };
      },
    },
  };
  const { relayQuestion } = await import('./dsh-remote-bridge.mjs');
  const result = await runTurn(askCtx, asked, undefined, registerTurnDecisions(askCtx), undefined, undefined, undefined,
    questions => relayQuestion(async body => {
      if (body.closeQuestion && !lostClose) { lostClose = true; throw Error('connection reset'); }
      const receipt = await worker('chat/heartbeat', body);
      if (!posted && body.question) {
        posted = true;
        const snapshot = await provider.read(session.id);
        assert.equal(snapshot.remoteQuestion.items[0].options[1].description, '绝对路径');
        const input = { id: snapshot.remoteQuestion.id, turnId: asked.id, answers: [{ selected: [1] }] };
        const path = '/api/chat/native/' + agent.id + '/sessions/' + session.id + '/answer';
        assert.equal((await post(path, input)).submitted, true);
        assert.equal((await app.inject({ method: 'POST', url: path, payload: input, headers: dashboard })).statusCode, 409);
      }
      return receipt;
    }, asked.id, questions, AbortSignal.timeout(6000)));
  assert.deepEqual(answered, { answers: [{ id: 'choose', selected: ['提供路径'] }] });
  assert.equal(result.reply, '继续完成');
  assert.equal(lostClose, true);
  assert.equal(promptsSent, 1);
  assert.equal((await provider.read(session.id)).remoteQuestion, undefined);
  await worker('chat/reply', { id: asked.id, sessionId: session.id, ...result });

  // Keep an original native turn open while the device has no free slots.
  // The normal outbox must remain unchanged and the user must receive a real
  // native acknowledgement before the original reply finishes.
  await send('working');
  const liveMessage = (await worker('chat/poll', { bridgeVersion: 2, steerReady: [] })).message;
  assert.equal(liveMessage.liveSteer, true);
  const inbox = createRemoteSteerInbox();
  let finishNative;
  const nativeWait = new Promise(resolve => { finishNative = resolve; });
  const observed = [];
  const nativePrompts = [];
  const video = Buffer.alloc(1024 * 1024 + 13, 45);
  const document = Buffer.from('PK\x03\x04test document');
  const liveCtx = {
    sessionController: {
      async state() { return { running: true, cursor: 0 }; },
      async prompt({ mode, requestId, content, sessionId }) {
        assert.equal(sessionId, nativeId);
        nativePrompts.push({ mode, content });
        if (mode === 'steer') {
          assert.equal(content[1].data, png);
          const paths = [...content[0].text.matchAll(/远端原文件路径（JSON）：([^\n]+)/g)].map(match => JSON.parse(match[1]));
          assert.deepEqual(readFileSync(paths[1]), video);
          assert.deepEqual(readFileSync(paths[2]), document);
        }
        observed.push({ type: 'user/message', data: { source: { kind: 'user', rpcId: requestId }, content } });
        // DSH appends runtime context as extra user/message events after the prompt.
        observed.push({ type: 'user/message', data: { source: { kind: 'time-context' }, content: 'runtime context' } });
        return { accepted: true };
      },
      async wait() { return nativeWait; },
    },
    sessionQuery: { async observeSession() { return { events: observed, [Symbol.dispose]() {} }; } },
  };
  const running = runTurn(liveCtx, liveMessage, undefined, undefined, undefined, undefined,
    steer => inbox.register(liveMessage.id, steer));
  while (!inbox.ready().length) await new Promise(resolve => setTimeout(resolve, 5));
  const busyPoll = () => worker('chat/poll', { bridgeVersion: 2, busy: true, steerReady: inbox.ready(), activeSessionIds: [session.id] });
  await busyPoll();
  const snapshot = await provider.read(session.id);
  assert.equal(snapshot.remoteSteerToken, inbox.ready()[0].token);
  const steer = post('/api/chat/native/' + agent.id + '/sessions/' + session.id + '/steer', {
    turnId: liveMessage.id, remoteToken: snapshot.remoteSteerToken, text: 'live steer',
    attachments: [{ name: 'live.png', base64: png }, { name: 'live.mp4', base64: video.toString('base64') },
      { name: 'live.xlsx', base64: document.toString('base64') }],
  });
  let commands;
  for (let i = 0; i < 200; i++) {
    const result = await busyPoll();
    assert.equal(result.message, null);
    if (result.steers.length) { commands = result.steers; break; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(commands?.length, 1);
  const command = commands[0];
  const denied = await app.inject({ method: 'POST', url: '/api/agent-worker/chat/steer-file', headers,
    payload: { id: command.id, token: command.token, fileId: '11111111-1111-4111-8111-111111111111', offset: 0 } });
  assert.equal(denied.statusCode, 403);
  inbox.receive(commands, worker);
  inbox.receive(commands, worker);
  const receipt = await steer;
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.items.length, 3);
  assert.deepEqual(nativePrompts.map(row => row.mode), ['queue', 'steer']);
  assert.equal((await provider.read(session.id)).busy, true);
  assert.equal((await provider.read(session.id)).hasQueuedMessages, false);
  assert.equal((await provider.read(session.id)).messages.filter(row => row.content.startsWith('live steer')).length, 1);
  observed.push({ type: 'assistant/message', seq: 123, data: { message: { content: [{ type: 'text', text: 'steered reply' }] } } });
  finishNative({ reason: 'idle' });
  const liveReply = await running;
  await inbox.close(liveMessage.id);
  await worker('chat/reply', { id: liveMessage.id, sessionId: session.id, ...liveReply });
  assert.equal((await provider.read(session.id)).remoteSteerToken, undefined);
  assert.deepEqual(await post('/api/chat/native/' + agent.id + '/sessions/' + session.id + '/steer', {
    turnId: liveMessage.id, remoteToken: snapshot.remoteSteerToken, text: 'late',
  }), { accepted: false });

  db.sqlite.exec("UPDATE remote_chat_presence SET last_poll='2000-01-01'");
  assert.equal(chatBridgeReady(db, agent.id), false);
  await post('/api/agents/remote-dsh/worker-key', {});
  const stale = await app.inject({ method: 'POST', url: '/api/agent-worker/chat/poll', payload: {}, headers });
  assert.equal(stale.statusCode, 401);
});

test('DSH 远端停止只取消本次 RPC，不能终止他人的后续回合', async () => {
  const { runTurn } = await import('./dsh-remote-bridge.mjs');
  for (const ours of [true, false]) {
    const abort = new AbortController();
    const cancelled = [];
    const ctx = {
      sessionController: {
        state: async () => ({ cursor: 1 }),
        prompt: async () => ({ accepted: true }),
        wait: async (_, signal) => {
          if (ours) {
            queueMicrotask(() => abort.abort());
            return new Promise(() => {}); // Native wait that ignores cancellation.
          }
          abort.abort();
          signal.throwIfAborted();
        },
        cancel: ({ sessionId }) => { cancelled.push(sessionId); },
      },
      sessionQuery: { observeSession: async () => ({
        events: [
          { type: 'user/message', data: { source: { kind: 'user', rpcId: ours ? 'rout-1' : 'other' } } },
          { type: 'user/message', data: { source: { kind: 'time-context' }, content: 'runtime context' } },
        ],
        [Symbol.dispose]() {},
      }) },
    };
    await assert.rejects(runTurn(ctx, { sessionId: 'native', id: 'rout-1', prompt: 'test' },
      undefined, undefined, undefined, abort.signal), ours ? /已手动停止/ : /无法确认/);
    assert.deepEqual(cancelled, ours ? ['native'] : []);
  }
});
