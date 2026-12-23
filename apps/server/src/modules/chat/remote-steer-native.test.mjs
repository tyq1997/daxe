import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runAgyLiveTurn } from './antigravity-remote-bridge.mjs';
import { runCodexLiveTurn } from './codex-remote-bridge.mjs';

const sessionId = '11111111-1111-4111-8111-111111111111';
const turnId = '22222222-2222-4222-8222-222222222222';
const image = { mimeType: 'image/png', data: 'dGVzdA==' };

function channel(receive) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const emit = frame => child.stdout.write(JSON.stringify(frame) + '\n');
  child.stdin.setEncoding('utf8').on('data', line => {
    const request = JSON.parse(line);
    receive(request, result => emit({ id: request.id, result }), emit);
  });
  return child;
}

test('remote Codex steers the existing turn with a native image input', { timeout: 5000 }, async () => {
  let originalStarted = false;
  let emit;
  const spawnImpl = (_binary, args) => {
    assert.deepEqual(args, ['app-server']);
    return channel((request, reply, notify) => {
      emit = notify;
      if (request.method === 'initialize') reply({});
      if (request.method === 'thread/resume') {
        assert.equal(request.params.threadId, sessionId);
        reply({ thread: { id: sessionId } });
      }
      if (request.method === 'turn/start') {
        originalStarted = true;
        reply({ turn: { id: turnId } });
      }
      if (request.method === 'turn/steer') {
        assert.equal(originalStarted, true);
        assert.deepEqual(request.params, { threadId: sessionId, expectedTurnId: turnId,
          input: [{ type: 'text', text: 'attachment paths' }, { type: 'localImage', path: '/remote/image.png' }] });
        reply({ turnId });
      }
    });
  };
  const { promise: ready, resolve } = Promise.withResolvers();
  const running = runCodexLiveTurn({ cwd: process.cwd(), prompt: 'original', threadId: sessionId,
    resolveCommand: () => process.execPath, spawnImpl, onSteerReady: resolve });
  const steer = await ready;
  assert.equal(await steer({ text: 'attachment paths', imagePaths: ['/remote/image.png'] }), true);
  emit({ method: 'item/agentMessage/delta', params: { threadId: sessionId, turnId, itemId: 'reply', delta: 'OK' } });
  emit({ method: 'turn/completed', params: { threadId: sessionId, turn: { id: turnId, status: 'completed' } } });
  assert.equal((await running).reply, 'OK');
});

test('remote Antigravity acknowledges an ACP attachment while the original prompt is open', { timeout: 5000 }, async () => {
  let finish;
  let promptCount = 0;
  const spawnImpl = (_binary, args) => {
    assert.deepEqual(args, ['acp']);
    return channel((request, reply, emit) => {
      if (request.method === 'initialize') reply({ agentCapabilities: { loadSession: true } });
      if (request.method === 'session/load') {
        assert.equal(request.params.sessionId, sessionId);
        reply({});
      }
      if (request.method !== 'session/prompt') return;
      assert.equal(request.params.sessionId, sessionId);
      const update = (sessionUpdate, text) => emit({ method: 'session/update', params: {
        sessionId, update: { sessionUpdate, content: { type: 'text', text } },
      } });
      if (++promptCount === 1) {
        finish = () => { update('agent_message_chunk', 'OK'); reply({ stopReason: 'end_turn' }); };
        return;
      }
      assert.deepEqual(request.params.prompt, [{ type: 'text', text: 'attachment paths' }, { type: 'image', ...image }]);
      update('user_message_chunk', 'attachment paths');
      const originalFinish = finish;
      finish = () => { originalFinish(); reply({ stopReason: 'end_turn' }); };
    });
  };
  const { promise: ready, resolve } = Promise.withResolvers();
  const running = runAgyLiveTurn({ binary: 'agy', cwd: process.cwd(), prompt: 'original', conversationId: sessionId,
    spawnImpl, onSteerReady: resolve });
  const steer = await ready;
  assert.equal(await steer({ text: 'attachment paths', images: [image] }), true);
  finish();
  assert.equal((await running).reply, 'OK');
});

test('Codex forwards choices and free text to the matching request, never a different turn or secret input', { timeout: 5000 }, async () => {
  let cards = 0, closed = 0, starts = 0;
  const got = [];
  const spawnImpl = () => channel((request, reply, emit) => {
    if (request.method === 'initialize') reply({});
    if (request.method === 'thread/resume') reply({ thread: { id: sessionId } });
    if (request.method === 'turn/start') {
      starts++;
      reply({ turn: { id: turnId } });
      const params = { threadId: sessionId, turnId, questions: [
        { id: 'pick', header: '选项', question: '环境', options: [{ label: '开发' }, { label: '测试', description: '预发布' }] },
        { id: 'name', question: '项目名', options: null },
      ] };
      const method = 'item/tool/requestUserInput';
      emit({ id: 100, method, params: { ...params, turnId: 'old' } });
      emit({ id: 101, method, params: { ...params, questions: [{ id: 'secret', question: 'password', isSecret: true }] } });
      emit({ id: 102, method, params });
    }
    if (request.id >= 100) {
      got.push(request);
      if (got.length === 3) {
        emit({ method: 'item/agentMessage/delta', params: { threadId: sessionId, turnId, itemId: 'reply', delta: 'done' } });
        emit({ method: 'turn/completed', params: { threadId: sessionId, turn: { id: turnId, status: 'completed' } } });
      }
    }
  });
  const result = await runCodexLiveTurn({ cwd: process.cwd(), prompt: 'original', threadId: sessionId,
    resolveCommand: () => process.execPath, spawnImpl, async sendQuestion({ question, closeQuestion }) {
      if (closeQuestion) { closed++; return { ok: true }; }
      cards++;
      assert.equal(question.items[0].options[1].description, '预发布');
      assert.equal(question.items[1].allowCustom, true);
      return { ok: true, questionId: question.id, answers: [{ selected: [1] }, { selected: [], custom: 'Daxe' }] };
    } });
  assert.equal(starts, 1);
  assert.equal(cards, 1);
  assert.equal(closed, 1);
  assert.equal(result.reply, 'done');
  const replies = new Map(got.map(r => [r.id, r.result]));
  assert.deepEqual(replies.get(100), { answers: {} });
  assert.deepEqual(replies.get(101), { answers: {} });
  assert.deepEqual(replies.get(102), { answers: { pick: { answers: ['测试'] }, name: { answers: ['Daxe'] } } });
});

test('Antigravity ACP form preserves typed values, choice IDs and explicit one-time permission', { timeout: 5000 }, async () => {
  const replies = new Map();
  let prompts = 0, finish, forms = 0;
  const spawnImpl = () => channel((request, reply, emit) => {
    if (request.method === 'initialize') {
      assert.deepEqual(request.params.clientCapabilities.elicitation, { form: {} });
      reply({ agentCapabilities: { loadSession: true } });
    }
    if (request.method === 'session/load') reply({});
    if (request.method === 'session/prompt') {
      prompts++;
      finish = () => reply({ stopReason: 'end_turn' });
      const params = { sessionId, message: '部署参数', mode: 'form', requestedSchema: {
        type: 'object', required: ['platform','dryRun','count'], properties: {
          platform: { type: 'array', items: { anyOf: [{ const: 'a', title: '安卓' }, { const: 'i', title: '苹果' }] } },
          dryRun: { type: 'boolean' }, count: { type: 'integer', minimum: 1 }, note: { type: 'string' },
        } } };
      emit({ id: 'old', method: 'elicitation/create', params: { ...params, sessionId: 'different' } });
      emit({ id: 'form', method: 'elicitation/create', params });
      emit({ id: 'approval', method: 'session/request_permission', params: { sessionId,
        toolCall: { title: '执行测试' }, options: [{ kind: 'allow_always', optionId: 'all' },
          { kind: 'reject_once', optionId: 'no' }, { kind: 'allow_once', optionId: 'yes' }] } });
    }
    if (!request.method) {
      replies.set(request.id, request.result);
      if (replies.size === 3) finish();
    }
  });
  await runAgyLiveTurn({ binary: 'agy', spawnImpl, conversationId: sessionId, prompt: 'original', cwd: process.cwd(),
    async sendQuestion({ question }) {
      if (!question) return { ok: true };
      forms++;
      if (question.items.length === 1) {
        assert.deepEqual(question.items[0].options.map(o => o.label), ['拒绝本次', '允许本次']);
        return { ok: true, questionId: question.id, answers: [{ selected: [1] }] };
      }
      assert.equal(question.items[0].multiSelect, true);
      assert.equal(question.items[0].options[0].label, '安卓');
      assert.equal(question.items[3].optional, true);
      return { ok: true, questionId: question.id, answers: [
        { selected: [1, 0] }, { selected: [1] }, { selected: [], custom: '3' }, { selected: [] }] };
    } });
  assert.equal(prompts, 1);
  assert.equal(forms, 2);
  assert.deepEqual(replies.get('old'), { action: 'cancel' });
  assert.deepEqual(replies.get('form'), { action: 'accept', content: { platform: ['i', 'a'], dryRun: false, count: 3 } });
  assert.deepEqual(replies.get('approval'), { outcome: { outcome: 'selected', optionId: 'yes' } });
});

test('cancelled native RPC closes its card and cannot consume a delayed answer', async () => {
  const { createQuestionTurn } = await import('./remote-question-shared.mjs');
  const reply = Promise.withResolvers();
  const sent = [];
  const turn = createQuestionTurn(undefined, 1000, async body => {
    sent.push(body);
    return body.question ? reply.promise : { ok: true };
  });
  try {
    turn.cancel(6);
    assert.equal(await turn.ask(6, [{ question: 'stale', allowCustom: true }]), undefined);
    assert.equal(sent.length, 0);
    const pending = turn.ask(7, [{ question: '选择', options: [{ label: '继续', value: 'accept' }] }]);
    turn.cancel(7);
    reply.resolve({ ok: true, questionId: sent[0].question.id, answers: [{ selected: [0] }] });
    assert.equal(await pending, undefined);
    assert.equal(sent[1].closeQuestion, sent[0].question.id);
    assert.equal(turn.signal.aborted, false);
  } finally { turn.close(); }
});

test('waiting for a person suspends the turn deadline, mismatched or forged answers never approve', async () => {
  const { createQuestionTurn } = await import('./remote-question-shared.mjs');
  const turn = createQuestionTurn(undefined, 20, async body => {
    if (body.closeQuestion) return { ok: true };
    await new Promise(resolve => setTimeout(resolve, 60));
    return { ok: true, questionId: body.question.id, answers: [{ selected: [0], custom: 'allow' }] };
  });
  try {
    assert.equal(await turn.ask(8, [{ question: '允许？', options: [{ label: '拒绝', value: 'reject' }] }]), undefined);
    assert.equal(turn.signal.aborted, false);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(turn.signal.aborted, true);
  } finally { turn.close(); }
});
