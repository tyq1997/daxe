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
