import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import type { RunEventInput } from '@daex/protocol';
import {
  CodexAppServerAdapter,
  CodexAppServerChannel,
  CodexAppServerIdentityError,
  CodexAppServerSessionStore,
  CodexAppServerStateError,
  collectCodexAppServerTurnText,
  isCodexAppServerTurnTerminal,
  mapAppServerNotification,
  notificationDedupeKey,
  parseJsonRpcLine,
  splitJsonRpcLines,
  type CodexAppServerMessage,
  type CodexAppServerSessionRecord,
} from '../src/codex-app-server.ts';
import type { AgentRunInput } from '../src/types.ts';
import { payloadOf } from './helpers.ts';

function stateDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-appserver-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

class FakeAppServerChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly pid = 5150;
  readonly written: CodexAppServerMessage[] = [];
  private responder: (message: CodexAppServerMessage) => void = () => undefined;
  private buffer = '';

  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      const { lines, rest } = splitJsonRpcLines(this.buffer, chunk.toString());
      this.buffer = rest;
      for (const line of lines) {
        const message = parseJsonRpcLine(line);
        if (!message) continue;
        this.written.push(message);
        this.responder(message);
      }
    });
  }

  setResponder(responder: (message: CodexAppServerMessage) => void): void {
    this.responder = responder;
  }

  send(message: CodexAppServerMessage): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  exit(code: number | null): void {
    this.stdout.end();
    this.stderr.end();
    queueMicrotask(() => this.emit('close', code, null));
  }

  request(method: string): CodexAppServerMessage | undefined {
    return this.written.find((message) => message.method === method);
  }
}

function collector(): { events: RunEventInput[]; input: (runId: string) => AgentRunInput } {
  const events: RunEventInput[] = [];
  const controller = new AbortController();
  return {
    events,
    input: (runId: string) => ({
      runId,
      prompt: '只读回答一句话',
      signal: controller.signal,
      emit: (event) => events.push(event),
      heartbeat: () => undefined,
    }),
  };
}

function standardResponder(child: FakeAppServerChild, threadId = 'thr_11057'): void {
  child.setResponder((message) => {
    const id = message.id;
    if (message.method === 'initialize') {
      child.send({ id, result: { userAgent: 'codex/0.174.0' } });
      return;
    }
    if (message.method === 'thread/start' || message.method === 'thread/resume') {
      child.send({ id, result: { thread: { id: threadId } } });
      child.send({ method: 'thread/started', params: { thread: { id: threadId } } });
      return;
    }
    if (message.method === 'turn/start') {
      child.send({ id, result: { turn: { id: 'turn_1' } } });
      child.send({ method: 'turn/started', params: { threadId, turn: { id: 'turn_1' } } });
      child.send({
        method: 'item/started',
        params: {
          threadId,
          item: { id: 'item_1', type: 'commandExecution', command: 'echo tool-output' },
        },
      });
      child.send({
        method: 'item/completed',
        params: {
          threadId,
          item: {
            id: 'item_1',
            type: 'commandExecution',
            command: 'echo tool-output',
            aggregatedOutput: 'tool-output',
            exitCode: 0,
          },
        },
      });
      child.send({
        method: 'item/completed',
        params: { threadId, item: { id: 'item_2', type: 'agentMessage', text: 'READBACK-11057' } },
      });
      child.send({
        method: 'turn/completed',
        params: { threadId, turn: { id: 'turn_1', status: 'completed' } },
      });
      queueMicrotask(() => child.exit(0));
      return;
    }
    if (message.method === 'turn/interrupt') {
      child.send({ id, result: {} });
    }
  });
}

test('JSONL 拆包：半行跨 chunk、CRLF、空行与坏行', () => {
  const first = splitJsonRpcLines('', '{"method":"a",');
  assert.deepEqual(first.lines, []);
  const second = splitJsonRpcLines(first.rest, '\r\n{"method":"b"}\r\n');
  assert.deepEqual(second.lines, ['{"method":"a",', '{"method":"b"}']);
  assert.equal(second.rest, '');
  assert.equal(parseJsonRpcLine('{"method":"b"}')?.method, 'b');
  assert.equal(parseJsonRpcLine('not-json'), null);
});

test('重复通知按 item/turn id 去重，delta 不去重', () => {
  const first = {
    method: 'item/completed',
    params: { item: { id: 'item_9', type: 'agentMessage', text: 'x' } },
  } as CodexAppServerMessage;
  const reordered = {
    params: { item: { type: 'agentMessage', text: 'x', id: 'item_9' } },
    method: 'item/completed',
  } as CodexAppServerMessage;
  assert.equal(notificationDedupeKey(first), notificationDedupeKey(reordered));
  const delta = {
    method: 'item/agentMessage/delta',
    params: { item: { id: 'item_9' }, delta: 'a' },
  } as CodexAppServerMessage;
  assert.equal(notificationDedupeKey(delta), null);
});

test('相同流式片段与空格按原顺序投影到 Daxe，完成通知不会重复正文', () => {
  const events: string[] = [];
  const context = { streamedItems: new Set<string>() };
  const channel = new CodexAppServerChannel({
    write: () => undefined,
    onNotification: (message) => {
      for (const event of mapAppServerNotification(message, context).events) {
        if (event.type === 'text') events.push(event.payload.text);
      }
    },
  });
  const feed = (message: CodexAppServerMessage) => channel.feed(`${JSON.stringify(message)}\n`);
  for (const delta of ['TAN', '110', '99', ' ', 'TAN', '110', '80']) {
    feed({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta } });
  }
  const completed = {
    method: 'item/completed',
    params: { item: { id: 'm1', type: 'agentMessage', text: 'TAN11099 TAN11080' } },
  };
  feed(completed);
  feed(completed);
  assert.deepEqual(events, ['TAN', '110', '99', ' ', 'TAN', '110', '80']);
  channel.close();
});

test('通道跨片段接收大型历史消息，同一片段内的下一条消息仍能正确解析', async () => {
  const channel = new CodexAppServerChannel({ write: () => {} });
  const first = channel.request('thread/turns/list');
  const second = channel.request('thread/list');
  const payload = '长会话'.repeat(100_000);
  const line = JSON.stringify({ id: 0, result: { payload } });
  for (let offset = 0; offset < line.length; offset += 512) channel.feed(line.slice(offset, offset + 512));
  channel.feed('\r\n{"id":1,"result":{"data":[]}}\n');
  assert.deepEqual((await first).result, { payload });
  assert.deepEqual((await second).result, { data: [] });
  channel.close();
});

test('通道：请求按 id 关联，通知去重，服务端审批请求可回复', async () => {
  const written: string[] = [];
  const notifications: string[] = [];
  const replies: Array<{ id?: number | string; result?: unknown }> = [];
  const channel = new CodexAppServerChannel({
    write: (line) => written.push(line),
    onNotification: (message) => notifications.push(message.method ?? ''),
    onServerRequest: (message) => {
      replies.push({ id: message.id, result: { decision: 'accept' } });
      return { decision: 'accept' };
    },
  });

  const initialize = channel.request('initialize', { clientInfo: { name: 'daex' } });
  const threadStart = channel.request('thread/start', { cwd: '/repo' });
  channel.feed('{"id":1,"result":{"thread":{"id":"thr_x"}}}\n');
  channel.feed('{"id":0,"result":{"userAgent":"codex"}}\n');
  assert.equal(JSON.stringify((await initialize).result), '{"userAgent":"codex"}');
  assert.deepEqual((await threadStart).result, { thread: { id: 'thr_x' } });

  const notice = '{"method":"turn/started","params":{"turn":{"id":"t1"}}}\n';
  channel.feed(notice + notice);
  assert.deepEqual(notifications, ['turn/started']);

  channel.feed('{"id":77,"method":"item/commandExecution/requestApproval","params":{}}\n');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(JSON.parse(written.at(-1) ?? '{}'), { id: 77, result: { decision: 'accept' } });
  assert.equal(replies.length, 1);
  channel.close();
});

test('事件映射：工具输出、文本、错误终态与中断', () => {
  const toolCall = mapAppServerNotification({
    method: 'item/started',
    params: { item: { id: 'i1', type: 'commandExecution', command: 'ls' } },
  }).events;
  assert.equal(toolCall[0]?.type, 'tool_call');
  assert.equal(payloadOf(toolCall[0], 'tool_call').callId, 'i1');

  const toolResult = mapAppServerNotification({
    method: 'item/completed',
    params: {
      item: { id: 'i1', type: 'commandExecution', aggregatedOutput: 'a.txt', exitCode: 0 },
    },
  }).events;
  assert.equal(toolResult[0]?.type, 'tool_result');
  assert.equal(payloadOf(toolResult[0], 'tool_result').ok, true);

  const failed = mapAppServerNotification({
    method: 'turn/completed',
    params: { turn: { id: 't1', status: 'failed', error: { message: 'not logged in' } } },
  });
  assert.equal(failed.terminal, 'failed');
  assert.equal(failed.events.at(-2)?.type, 'error');
  assert.equal(payloadOf(failed.events.at(-2), 'error').code, 'AUTH');
  assert.equal(failed.events.at(-1)?.type, 'done');
  assert.equal(payloadOf(failed.events.at(-1), 'done').status, 'failed');

  const interrupted = mapAppServerNotification({
    method: 'turn/completed',
    params: { turn: { id: 't1', status: 'interrupted' } },
  });
  assert.equal(interrupted.terminal, 'interrupted');
  assert.equal(payloadOf(interrupted.events.at(-1), 'done').status, 'canceled');
});

test('事件映射：无关 thread/turn 的通知被忽略', () => {
  const result = mapAppServerNotification(
    { method: 'turn/completed', params: { threadId: 'other', turn: { id: 'other-turn' } } },
    { threadId: 'thr_11057', turnId: 'turn_1' },
  );
  assert.deepEqual(result.events, []);
});

test('回读收集：按 thread+turn 汇总 delta/completed，去重且排除 reasoning/工具', () => {
  const ref = { threadId: 'thr_read', turnId: 'turn_read' };
  const messages: CodexAppServerMessage[] = [
    { method: 'turn/started', params: { threadId: ref.threadId, turn: { id: ref.turnId } } },
    {
      method: 'item/agentMessage/delta',
      params: { threadId: ref.threadId, turnId: ref.turnId, itemId: 'm1', delta: 'READBACK-' },
    },
    {
      method: 'item/agentMessage/delta',
      params: { threadId: ref.threadId, turnId: ref.turnId, itemId: 'm1', delta: 'READBACK-' },
    },
    {
      method: 'item/agentMessage/delta',
      params: { threadId: ref.threadId, turnId: ref.turnId, itemId: 'm1', delta: 'TAN-11057' },
    },
    {
      method: 'item/reasoning/delta',
      params: { threadId: ref.threadId, turnId: ref.turnId, itemId: 'r1', delta: 'SECRET-REASONING' },
    },
    {
      method: 'item/completed',
      params: {
        threadId: ref.threadId,
        turnId: ref.turnId,
        item: { id: 'm1', type: 'agentMessage', text: 'READBACK-READBACK-TAN-11057' },
      },
    },
    {
      method: 'item/completed',
      params: {
        threadId: ref.threadId,
        turnId: ref.turnId,
        item: { id: 'm1', type: 'agentMessage', text: 'READBACK-READBACK-TAN-11057' },
      },
    },
    {
      method: 'item/completed',
      params: {
        threadId: ref.threadId,
        turnId: ref.turnId,
        item: { id: 't1', type: 'commandExecution', aggregatedOutput: 'TOOL-OUTPUT' },
      },
    },
    {
      method: 'item/completed',
      params: {
        threadId: ref.threadId,
        turnId: ref.turnId,
        item: { id: 'r1', type: 'reasoning', text: 'REASONING-TEXT' },
      },
    },
    {
      method: 'item/agentMessage/delta',
      params: { threadId: ref.threadId, turnId: 'turn_old', itemId: 'm2', delta: 'LATE' },
    },
  ];
  assert.equal(collectCodexAppServerTurnText(messages, ref), 'READBACK-READBACK-TAN-11057');
});

test('终态判定：只接受当前 thread+turn，迟到的上一轮终态不结束当前轮', () => {
  const ref = { threadId: 'thr_read', turnId: 'turn_read' };
  assert.equal(
    isCodexAppServerTurnTerminal(
      { method: 'turn/completed', params: { threadId: ref.threadId, turn: { id: 'turn_old' } } },
      ref,
    ),
    false,
  );
  assert.equal(
    isCodexAppServerTurnTerminal(
      { method: 'turn/completed', params: { threadId: ref.threadId } },
      ref,
    ),
    false,
  );
  assert.equal(
    isCodexAppServerTurnTerminal(
      { method: 'turn/completed', params: { threadId: 'thr_other', turn: { id: ref.turnId } } },
      ref,
    ),
    false,
  );
  assert.equal(
    isCodexAppServerTurnTerminal(
      { method: 'turn/completed', params: { threadId: ref.threadId, turn: { id: ref.turnId } } },
      ref,
    ),
    true,
  );
  const missingTurnId = mapAppServerNotification(
    { method: 'turn/completed', params: { threadId: ref.threadId } },
    ref,
  );
  assert.deepEqual(missingTurnId.events, []);
  assert.equal(missingTurnId.terminal, undefined);
});

test('start：initialize → thread/start → turn/start → 结果回读与工具输出', async (t) => {
  const child = new FakeAppServerChild();
  standardResponder(child);
  const { events, input } = collector();
  const adapter = new CodexAppServerAdapter({
    spawnImpl: () => child as never,
    detectImpl: () => ({ ok: true, version: 'codex-cli 0.174.0' }),
    stateDir: stateDir(t),
    cwd: 'C:/work/allowed',
    identity: { deviceId: 'dev-1', teamId: 'team-1', accountRef: 'key-1', sessionKey: 'TAN-11057' },
  });

  const result = await adapter.start(input('run-create'));
  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(
    events.map((event) => event.type),
    [
      'status',
      'status',
      'status',
      'tool_call',
      'tool_result',
      'text',
      'done',
    ],
  );
  assert.equal(payloadOf(events[2], 'status').upstreamSessionId, 'thr_11057');
  assert.equal(payloadOf(events[5], 'text').text, 'READBACK-11057');

  const writtenMethods = child.written.map((message) => message.method);
  assert.deepEqual(writtenMethods.slice(0, 4), [
    'initialize',
    'initialized',
    'thread/start',
    'turn/start',
  ]);
  assert.deepEqual(child.request('thread/start')?.params?.['cwd'], 'C:/work/allowed');
});

test('工具策略拦截直接返回给运行器，不被后续完成通知覆盖', async (t) => {
  const child = new FakeAppServerChild();
  standardResponder(child);
  const { events, input } = collector();
  const denied = new Error('fixture denied tool call');
  const adapter = new CodexAppServerAdapter({
    spawnImpl: () => child as never,
    killImpl: () => undefined,
    stateDir: stateDir(t),
  });
  await assert.rejects(adapter.start({
    ...input('run-policy'),
    emit(event) {
      if (event.type === 'tool_call') throw denied;
      events.push(event);
    },
  }), (error: unknown) => error === denied);
  assert.ok(!events.some((event) => event.type === 'done'));
});

test('审批：一次 allow 回复 decision=accept，且发出 approval_required 事件', async (t) => {
  const child = new FakeAppServerChild();
  const { events, input } = collector();
  child.setResponder((message) => {
    const id = message.id;
    if (message.method === 'initialize') child.send({ id, result: {} });
    if (message.method === 'thread/start') child.send({ id, result: { thread: { id: 'thr_appr' } } });
    if (message.method === 'turn/start') {
      child.send({ id, result: { turn: { id: 'turn_appr' } } });
      child.send({
        id: 77,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'thr_appr', command: 'echo approve-me' },
      });
      queueMicrotask(() =>
        child.send({
          method: 'turn/completed',
          params: { threadId: 'thr_appr', turn: { id: 'turn_appr', status: 'completed' } },
        }),
      );
    }
    if (message.method === 'turn/interrupt') child.send({ id, result: {} });
  });
  const adapter = new CodexAppServerAdapter({
    spawnImpl: () => child as never,
    stateDir: stateDir(t),
    approvalDecision: 'accept',
  });

  await adapter.start(input('run-approval'));
  const approval = events.find((event) => event.type === 'approval_required');
  assert.equal(payloadOf(approval, 'approval_required').requestId, '77');
  assert.equal(payloadOf(approval, 'approval_required').approvalId, undefined);
  const reply = child.written.find((message) => message.id === 77);
  assert.deepEqual(reply?.result, { decision: 'accept' });
});

test('审批：缺省 fail-closed，回复 decline', async (t) => {
  const child = new FakeAppServerChild();
  const { input } = collector();
  child.setResponder((message) => {
    const id = message.id;
    if (message.method === 'initialize') child.send({ id, result: {} });
    if (message.method === 'thread/start') child.send({ id, result: { thread: { id: 'thr_deny' } } });
    if (message.method === 'turn/start') {
      child.send({ id, result: { turn: { id: 'turn_deny' } } });
      child.send({
        id: 88,
        method: 'item/fileChange/requestApproval',
        params: { threadId: 'thr_deny' },
      });
      queueMicrotask(() =>
        child.send({
          method: 'turn/completed',
          params: { threadId: 'thr_deny', turn: { id: 'turn_deny', status: 'completed' } },
        }),
      );
    }
  });
  const adapter = new CodexAppServerAdapter({ spawnImpl: () => child as never, stateDir: stateDir(t) });
  await adapter.start(input('run-deny'));
  assert.deepEqual(child.written.find((message) => message.id === 88)?.result, {
    decision: 'decline',
  });
});

const APPROVAL_METHOD = 'item/commandExecution/requestApproval';

function approvalFixture(
  t: TestContext,
  requests: Array<{ id: number; params: Record<string, unknown> }>,
  options: ConstructorParameters<typeof CodexAppServerAdapter>[0] = {},
  threadId = 'thr_approval_fixture',
  turnId = 'turn_approval_fixture',
) {
  const child = new FakeAppServerChild();
  const { events, input } = collector();
  child.setResponder((message) => {
    const id = message.id;
    if (message.method === 'initialize') child.send({ id, result: {} });
    if (message.method === 'thread/start') {
      child.send({ id, result: { thread: { id: threadId } } });
    }
    if (message.method === 'turn/start') {
      child.send({ id, result: { turn: { id: turnId } } });
      for (const request of requests) {
        child.send({ id: request.id, method: APPROVAL_METHOD, params: request.params });
      }
      queueMicrotask(() =>
        child.send({
          method: 'turn/completed',
          params: {
            threadId,
            turn: { id: turnId, status: 'completed' },
          },
        }),
      );
    }
  });
  const adapter = new CodexAppServerAdapter({
    spawnImpl: () => child as never,
    stateDir: stateDir(t),
    ...options,
  });
  return { child, events, input, adapter };
}

function approvalReply(child: FakeAppServerChild, id: number): unknown[] {
  return child.written
    .filter((message) => message.id === id && message.result !== undefined)
    .map((message) => message.result);
}

test('审批幂等：同 ID 重复请求返回同一决定，只发一次 approval_required', async (t) => {
  const params = {
    threadId: 'thr_approval_fixture',
    turnId: 'turn_approval_fixture',
    itemId: 'item_same',
    approvalId: '91',
    command: 'echo same-request',
  };
  const { child, events, adapter, input } = approvalFixture(
    t,
    [{ id: 91, params }, { id: 91, params }],
    { approvalDecision: 'accept' },
  );
  await adapter.start(input('run-same-id'));
  assert.deepEqual(approvalReply(child, 91), [{ decision: 'accept' }, { decision: 'accept' }]);
  assert.equal(events.filter((event) => event.type === 'approval_required').length, 1);
});

test('同 ID 复用不同参数不继承授权', async (t) => {
  const { child, adapter, input } = approvalFixture(
    t,
    [
      { id: 98, params: { threadId: 'thr_approval_fixture', itemId: 'i98', approvalId: '98', command: 'echo allowed' } },
      { id: 98, params: { threadId: 'thr_approval_fixture', itemId: 'i98', approvalId: '98', command: 'echo different' } },
    ],
    { approvalDecision: 'accept' },
  );
  await adapter.start(input('run-id-reuse'));
  assert.deepEqual(approvalReply(child, 98), [{ decision: 'accept' }, { decision: 'decline' }]);
});

test('一次 allow 不会自动授权下一项：两个独立 ID 第二个拒绝', async (t) => {
  const { child, events, adapter, input } = approvalFixture(
    t,
    [
      { id: 92, params: { threadId: 'thr_approval_fixture', itemId: 'i92', approvalId: '92', command: 'echo first' } },
      { id: 93, params: { threadId: 'thr_approval_fixture', itemId: 'i93', approvalId: '93', command: 'echo second' } },
    ],
    { approvalDecision: 'accept' },
  );
  await adapter.start(input('run-two-ids'));
  assert.deepEqual(approvalReply(child, 92), [{ decision: 'accept' }]);
  assert.deepEqual(approvalReply(child, 93), [{ decision: 'decline' }]);
  assert.deepEqual(
    events
      .filter((event) => event.type === 'approval_required')
      .map((event) => payloadOf(event, 'approval_required').decision),
    ['accept', 'reject'],
  );
});

test('全程拒绝：两个独立 ID 均 decline', async (t) => {
  const { child, adapter, input } = approvalFixture(t, [
    { id: 94, params: { threadId: 'thr_approval_fixture', itemId: 'i94', approvalId: '94', command: 'echo deny-a' } },
    { id: 95, params: { threadId: 'thr_approval_fixture', itemId: 'i95', approvalId: '95', command: 'echo deny-b' } },
  ]);
  await adapter.start(input('run-deny-all'));
  assert.deepEqual(approvalReply(child, 94), [{ decision: 'decline' }]);
  assert.deepEqual(approvalReply(child, 95), [{ decision: 'decline' }]);
});

test('显式授权绑定运行与请求：只放行指定请求，跨运行不生效', async (t) => {
  const grant = {
    runId: 'run-granted',
    threadId: 'thr_approval_fixture',
    approvalId: '96',
    method: APPROVAL_METHOD,
    commandIncludes: 'echo expected',
    decision: 'accept' as const,
  };
  const requests = [
    { id: 96, params: { threadId: 'thr_approval_fixture', itemId: 'i96', approvalId: '96', command: 'echo expected' } },
    { id: 97, params: { threadId: 'thr_approval_fixture', itemId: 'i97', approvalId: '97', command: 'echo expected' } },
    { id: 96, params: { threadId: 'thr_approval_fixture', itemId: 'i96', approvalId: '96', command: 'echo expected' } },
  ];
  const granted = approvalFixture(t, requests, { approvalGrants: [grant] });
  await granted.adapter.start(granted.input('run-granted'));
  assert.deepEqual(approvalReply(granted.child, 96), [
    { decision: 'accept' },
    { decision: 'accept' },
  ]);
  assert.deepEqual(approvalReply(granted.child, 97), [{ decision: 'decline' }]);
  assert.equal(granted.events.filter((event) => event.type === 'approval_required').length, 2);

  const other = approvalFixture(t, requests, { approvalGrants: [grant] });
  await other.adapter.start(other.input('run-other'));
  assert.deepEqual(approvalReply(other.child, 96), [{ decision: 'decline' }, { decision: 'decline' }]);
  assert.deepEqual(approvalReply(other.child, 97), [{ decision: 'decline' }]);
});

test('同一条目两次审批：wire request id 不同且无 approvalId，第二次默认拒绝', async (t) => {
  const params = {
    threadId: 'thr_approval_fixture',
    turnId: 'turn_approval_fixture',
    itemId: 'item_shared',
  };
  const { child, events, adapter, input } = approvalFixture(
    t,
    [
      { id: 201, params: { ...params, command: 'echo once' } },
      { id: 202, params: { ...params, command: 'echo once' } },
    ],
    { approvalDecision: 'accept' },
  );
  await adapter.start(input('run-wire-ids'));
  assert.deepEqual(approvalReply(child, 201), [{ decision: 'accept' }]);
  assert.deepEqual(approvalReply(child, 202), [{ decision: 'decline' }]);
  assert.deepEqual(
    events
      .filter((event) => event.type === 'approval_required')
      .map((event) => payloadOf(event, 'approval_required').requestId),
    ['201', '202'],
  );
});

test('同一 wire request 重复送达幂等；同 id 语义变化不继承授权', async (t) => {
  const base = {
    threadId: 'thr_approval_fixture',
    turnId: 'turn_approval_fixture',
    itemId: 'item_semantics',
  };
  const { child, adapter, input } = approvalFixture(
    t,
    [
      { id: 203, params: { ...base, command: 'echo original' } },
      { id: 203, params: { ...base, command: 'echo original' } },
      { id: 203, params: { ...base, command: 'echo changed' } },
    ],
    { approvalDecision: 'accept' },
  );
  await adapter.start(input('run-semantics'));
  assert.deepEqual(approvalReply(child, 203), [
    { decision: 'accept' },
    { decision: 'accept' },
    { decision: 'decline' },
  ]);
});

test('显式授权绑定 run/thread/requestId，误绑与跨运行均拒绝', async (t) => {
  const grant = {
    runId: 'run-bound',
    threadId: 'thr_bound',
    requestId: 204,
    decision: 'accept' as const,
  };
  const params = {
    threadId: 'thr_bound',
    turnId: 'turn_bound',
    itemId: 'item_bound',
    command: 'echo bound',
  };
  const requests = [
    { id: 204, params },
    { id: 205, params },
    { id: 204, params: { ...params, threadId: 'thr_wrong' } },
  ];
  const bound = approvalFixture(t, requests, { approvalGrants: [grant] }, 'thr_bound', 'turn_bound');
  await bound.adapter.start(bound.input('run-bound'));
  assert.deepEqual(approvalReply(bound.child, 204), [
    { decision: 'accept' },
    { decision: 'decline' },
  ]);
  assert.deepEqual(approvalReply(bound.child, 205), [{ decision: 'decline' }]);

  const other = approvalFixture(t, requests, { approvalGrants: [grant] }, 'thr_bound', 'turn_bound');
  await other.adapter.start(other.input('run-other'));
  assert.deepEqual(approvalReply(other.child, 204), [
    { decision: 'decline' },
    { decision: 'decline' },
  ]);
  assert.deepEqual(approvalReply(other.child, 205), [{ decision: 'decline' }]);
});

test('取消：发送 turn/interrupt 并落 canceled 终态，不等待模型完成', async (t) => {
  const child = new FakeAppServerChild();
  const { events, input } = collector();
  child.setResponder((message) => {
    const id = message.id;
    if (message.method === 'initialize') child.send({ id, result: {} });
    if (message.method === 'thread/start') child.send({ id, result: { thread: { id: 'thr_cancel' } } });
    if (message.method === 'turn/start') {
      child.send({ id, result: { turn: { id: 'turn_cancel' } } });
      child.send({
        method: 'turn/started',
        params: { threadId: 'thr_cancel', turn: { id: 'turn_cancel' } },
      });
    }
    if (message.method === 'turn/interrupt') child.send({ id, result: {} });
  });
  const adapter = new CodexAppServerAdapter({ spawnImpl: () => child as never, stateDir: stateDir(t) });
  const run = adapter.start(input('run-cancel'));
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  await adapter.cancel('run-cancel');
  const result = await run;

  assert.equal(result.exitCode, null);
  assert.equal(events.at(-1)?.type, 'done');
  assert.equal(payloadOf(events.at(-1), 'done').status, 'canceled');
  assert.deepEqual(child.request('turn/interrupt')?.params, {
    threadId: 'thr_cancel',
    turnId: 'turn_cancel',
  });
});

test('错误终态：进程在 turn 完成前退出 → AUTH/NOT-LOGGED-IN + done=failed', async (t) => {
  const child = new FakeAppServerChild();
  const { events, input } = collector();
  child.setResponder((message) => {
    const id = message.id;
    if (message.method === 'initialize') child.send({ id, result: {} });
    if (message.method === 'thread/start') child.send({ id, result: { thread: { id: 'thr_auth' } } });
    if (message.method === 'turn/start') {
      child.stderr.write('ERROR not logged in; run codex login\n');
      child.exit(1);
    }
  });
  const adapter = new CodexAppServerAdapter({ spawnImpl: () => child as never, stateDir: stateDir(t) });
  const result = await adapter.start(input('run-auth'));
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'AUTH');
  const error = events.find((event) => event.type === 'error');
  assert.equal(payloadOf(error, 'error').code, 'AUTH');
  assert.equal(payloadOf(events.at(-1), 'done').status, 'failed');
});

test('turn/start 响应前后的错轮次终态与回放不会覆盖当前轮结果', async (t) => {
  const child = new FakeAppServerChild();
  const { events, input } = collector();
  child.setResponder((message) => {
    const id = message.id;
    if (message.method === 'initialize') child.send({ id, result: {} });
    if (message.method === 'thread/start') child.send({ id, result: { thread: { id: 'thr_late' } } });
    if (message.method === 'turn/start') {
      child.send({
        method: 'turn/started',
        params: { threadId: 'thr_late', turn: { id: 'turn_old' } },
      });
      child.send({
        method: 'turn/completed',
        params: { threadId: 'thr_late', turn: { id: 'turn_old', status: 'failed' } },
      });
      child.send({ id, result: { turn: { id: 'turn_current' } } });
      child.send({ method: 'turn/completed', params: { threadId: 'thr_late' } });
      setTimeout(() => {
        child.send({
          method: 'item/completed',
          params: {
            threadId: 'thr_late',
            turnId: 'turn_current',
            item: { id: 'm3', type: 'agentMessage', text: 'CURRENT-OK' },
          },
        });
        const completed = {
          method: 'turn/completed',
          params: { threadId: 'thr_late', turn: { id: 'turn_current', status: 'completed' } },
        };
        child.send({
          ...completed,
          params: { ...completed.params, threadId: 'thr_other' },
        });
        child.send({ ...completed, params: { turn: completed.params.turn } });
        child.send({
          ...completed,
          params: { ...completed.params, turn: { id: 'turn_current', status: 'inProgress' } },
        });
        child.send(completed);
        child.send(completed);
        child.exit(0);
      }, 10);
    }
  });
  const adapter = new CodexAppServerAdapter({
    spawnImpl: () => child as never,
    stateDir: stateDir(t),
  });
  const result = await adapter.start(input('run-late'));
  assert.equal(result.exitCode, 0);
  assert.equal(events.filter((event) => event.type === 'done').length, 1);
  assert.equal(payloadOf(events.find((event) => event.type === 'text'), 'text').text, 'CURRENT-OK');
});

test('HTTP 400/401/429 的失败终态保留分类并省略上游正文', async (t) => {
  const dir = stateDir(t);
  const privateValue = 'fixture-private-field-value';
  for (const [status, code] of [[400, 'INVALID_REQUEST'], [401, 'AUTH'], [429, 'QUOTA']] as const) {
    const child = new FakeAppServerChild();
    const threadId = `thread-${status}`;
    const turnId = `turn-${status}`;
    const { events, input } = collector();
    child.setResponder(({ id, method }) => {
      if (method === 'initialize') child.send({ id, result: {} });
      if (method === 'thread/start') child.send({ id, result: { thread: { id: threadId } } });
      if (method !== 'turn/start') return;
      const error = {
        message: `unexpected status ${status}: Bearer ${privateValue}`,
        additionalDetails: JSON.stringify({ client_metadata: privateValue }),
        codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: status } },
      };
      const failed = {
        method: status === 429 ? 'turn/failed' : 'turn/completed',
        params: { threadId, turn: { id: turnId, status: 'failed', ...(status !== 429 ? { error } : {}) } },
      };
      child.send({ method: 'error', params: { threadId, turnId, error, willRetry: false } });
      // 终态可以同批到达并先于 turn/start 的 RPC 响应。
      child.send(failed);
      child.send(failed);
      child.send({ id, result: { turn: { id: turnId } } });
      child.send({
        method: 'turn/completed',
        params: { threadId, turn: { id: turnId, status: 'completed' } },
      });
      child.exit(0);
    });
    const adapter = new CodexAppServerAdapter({ spawnImpl: () => child as never, stateDir: dir });
    const result = await adapter.start(input(`run-${status}`));
    assert.equal(result.status, 'failed');
    assert.equal(result.exitCode, null);
    assert.equal(result.errorCode, code);
    assert.match(result.errorMessage ?? '', new RegExp(`HTTP ${status}`));
    const expectedFault =
      status === 401 ? 'credentials-missing' : status === 429 ? 'rate-limited' : undefined;
    assert.deepEqual(events.filter((event) => event.type === 'done'), [
      {
        type: 'done',
        payload: {
          status: 'failed',
          exitCode: null,
          ...(expectedFault ? { faultCode: expectedFault } : {}),
        },
      },
    ]);
    const errors = events.filter((event) => event.type === 'error');
    assert.equal(errors.length, 1);
    assert.equal(payloadOf(errors[0], 'error').retryable, status === 429);
    assert.equal(payloadOf(errors[0], 'error').faultCode, expectedFault);
    assert.ok(!JSON.stringify({ events, result }).includes(privateValue));
  }
});

test('跨进程续接：同身份 resume 成功，换团队/目录/runId 被拒绝', async (t) => {
  const dir = stateDir(t);
  const identity = {
    deviceId: 'dev-2',
    teamId: 'team-2',
    accountRef: 'key-2',
    sessionKey: 'TAN-11057',
  };
  const firstChild = new FakeAppServerChild();
  standardResponder(firstChild, 'thr_resume');
  const { input } = collector();
  await new CodexAppServerAdapter({
    spawnImpl: () => firstChild as never,
    stateDir: dir,
    cwd: 'C:/work/allowed',
    identity,
  }).start(input('run-first'));

  const saved = new CodexAppServerSessionStore(dir).load('thr_resume');
  assert.equal(saved?.runIds.at(-1), 'run-first', '身份记录必须跨进程保留');

  const secondChild = new FakeAppServerChild();
  standardResponder(secondChild, 'thr_resume');
  const { events: resumedEvents, input: resumedInput } = collector();
  await new CodexAppServerAdapter({
    spawnImpl: () => secondChild as never,
    stateDir: dir,
    cwd: 'C:/work/allowed',
    identity,
    resumeThreadId: 'thr_resume',
  }).resume('run-first', 0, resumedInput('run-second'));
  assert.equal(secondChild.request('thread/resume')?.params?.['threadId'], 'thr_resume');
  assert.equal(resumedEvents.filter((event) => event.type === 'done').length, 1);

  const wrongTeam = new CodexAppServerAdapter({
    spawnImpl: () => new FakeAppServerChild() as never,
    stateDir: dir,
    cwd: 'C:/work/allowed',
    identity: { ...identity, teamId: 'team-other' },
    resumeThreadId: 'thr_resume',
  });
  let wrongTeamError: unknown;
  try {
    wrongTeam.resume('run-first', 0, collector().input('run-wrong-team'));
  } catch (error) {
    wrongTeamError = error;
  }
  assert.ok(wrongTeamError instanceof CodexAppServerIdentityError);
  assert.equal(wrongTeamError.code, 'SESSION_MISMATCH');

  const wrongCwd = new CodexAppServerAdapter({
    spawnImpl: () => new FakeAppServerChild() as never,
    stateDir: dir,
    cwd: 'C:/work/denied',
    identity,
    resumeThreadId: 'thr_resume',
  });
  let wrongCwdError: unknown;
  try {
    wrongCwd.resume('run-first', 0, collector().input('run-wrong-cwd'));
  } catch (error) {
    wrongCwdError = error;
  }
  assert.ok(wrongCwdError instanceof CodexAppServerIdentityError);

  const reusedRun = new CodexAppServerAdapter({
    spawnImpl: () => new FakeAppServerChild() as never,
    stateDir: dir,
    cwd: 'C:/work/allowed',
    identity,
    resumeThreadId: 'thr_resume',
  });
  let reusedRunError: unknown;
  try {
    reusedRun.start(collector().input('run-first'));
  } catch (error) {
    reusedRunError = error;
  }
  assert.ok(reusedRunError instanceof CodexAppServerIdentityError);
});

test('会话存储：直接 bind 保留完整身份，重复 runId 不覆盖', (t) => {
  const dir = stateDir(t);
  const store = new CodexAppServerSessionStore(dir);
  const record: CodexAppServerSessionRecord = {
    threadId: 'thr_store',
    deviceId: 'dev',
    teamId: 'team',
    accountRef: 'key',
    sessionKey: 'TAN-11057',
    cwd: 'C:/work/allowed',
    runIds: ['run-store'],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  store.bind(record);
  assert.equal(store.load('thr_store')?.teamId, 'team');
  assert.throws(() => store.bind(record), CodexAppServerIdentityError);
});

test('会话存储：损坏/不可读可诊断拒绝，并发写入不丢绑定且同轮续接幂等', async (t) => {
  const dir = stateDir(t);
  const store = new CodexAppServerSessionStore(dir);
  const runsPath = join(dir, 'runs.json');
  const identity = {
    deviceId: 'dev',
    teamId: 'team',
    accountRef: 'key',
    sessionKey: 'TAN-11057',
    cwd: 'C:/work/allowed',
  };
  const record = (runId: string, threadId: string): CodexAppServerSessionRecord => ({
    ...identity,
    threadId,
    runIds: [runId],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  writeFileSync(runsPath, '{broken json');
  assert.throws(
    () => store.bind(record('run-corrupt', 'thr-corrupt')),
    (error: unknown) =>
      error instanceof CodexAppServerStateError && error.details.kind === 'state-corrupt',
  );

  rmSync(runsPath, { force: true });
  mkdirSync(runsPath);
  assert.throws(
    () => store.bind(record('run-unreadable', 'thr-unreadable')),
    (error: unknown) =>
      error instanceof CodexAppServerStateError && error.details.kind === 'state-unreadable',
  );

  rmSync(runsPath, { recursive: true, force: true });
  const modulePath = join(dirname(fileURLToPath(import.meta.url)), '../src/codex-app-server.ts');
  const moduleUrl = pathToFileURL(modulePath).href;
  const children = ['run-a', 'run-b'].map((runId) => {
    const script = `
      const { CodexAppServerSessionStore } = await import(${JSON.stringify(moduleUrl)});
      new CodexAppServerSessionStore(${JSON.stringify(dir)}).bind({
        threadId: 'thr-' + ${JSON.stringify(runId)},
        deviceId: 'dev',
        teamId: 'team',
        accountRef: 'key',
        sessionKey: 'TAN-11057',
        cwd: 'C:/work/allowed',
        runIds: [${JSON.stringify(runId)}],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    `;
    return spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  });
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve, reject) => {
          let stderr = '';
          child.stderr?.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          child.once('error', reject);
          child.once('close', (code) =>
            code === 0 ? resolve() : reject(new Error(`并发写入失败：${stderr.slice(-400)}`)),
          );
        }),
    ),
  );

  const runs = JSON.parse(readFileSync(runsPath, 'utf8')) as Record<string, string>;
  assert.equal(runs['run-a'], 'thr-run-a');
  assert.equal(runs['run-b'], 'thr-run-b', '并发 bind 不能丢掉另一进程的绑定');

  const sameResume = store.assertResume('thr-run-a', identity, 'run-a');
  assert.equal(sameResume.runIds.at(-1), 'run-a');
  const afterResume = JSON.parse(readFileSync(runsPath, 'utf8')) as Record<string, string>;
  assert.equal(afterResume['run-a'], 'thr-run-a');
  assert.equal(afterResume['run-b'], 'thr-run-b');

  assert.throws(
    () => store.bind(record('run-a', 'thr-conflict')),
    (error: unknown) => error instanceof CodexAppServerIdentityError,
  );
});

test('Codex completed image generations survive when the final answer contains only text', async () => {
  const { codexSnapshot } = await import('../src/codex-chat.ts');
  const result = codexSnapshot({ id: 'thread', cwd: '/', updatedAt: 1 }, [{ id: 'turn', items: [
    { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'generate two images' }] },
    { type: 'agentMessage', id: 'progress', text: 'Generating' },
    { type: 'imageGeneration', id: 'img1', status: 'completed', savedPath: '/generated_images/thread/a.png' },
    { type: 'imageGeneration', id: 'img2', status: 'completed', savedPath: '/generated_images/thread/b.png' },
    { type: 'imageGeneration', id: 'failed', status: 'failed', savedPath: '/bad.png' },
    { type: 'agentMessage', id: 'final', text: 'Done' },
  ] }]);
  assert.deepEqual(result.messages.at(-1)?.outputPaths, ['/generated_images/thread/a.png', '/generated_images/thread/b.png']);
  assert.equal(result.messages.at(-1)?.content, 'Done');
});
