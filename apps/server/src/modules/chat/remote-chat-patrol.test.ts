import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import {
  completeRemoteChatOutbox,
  pollRemoteChatOutboxBatch,
  RemoteWorkerChat,
  renewRemoteChatOutbox,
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
