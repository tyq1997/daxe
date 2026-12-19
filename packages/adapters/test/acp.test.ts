import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { RunEventInput } from '@daex/protocol';
import { AcpAdapter, mapAcpUpdate } from '../src/acp.ts';
import type { AgentRunInput } from '../src/types.ts';
import { payloadOf } from './helpers.ts';

interface Rpc {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

/** 独立 fake ACP worker：只按标准 JSON-RPC 方法回包，不启动任何真实 CLI。 */
class FakeAcpChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly requests: Rpc[] = [];
  cancelSent = false;
  private buffer = '';

  constructor(
    options: {
      respond?: boolean;
      respondPrompt?: boolean;
      sessionId?: string;
      permissionDenied?: boolean;
      approvalSession?: string;
      grokAuth?: 'cached' | 'missing';
    } = {},
  ) {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString();
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const message = JSON.parse(line) as Rpc;
        this.requests.push(message);
        if (message.method === 'session/cancel') this.cancelSent = true;
        if (options.respond === false) continue;
        if (options.respondPrompt === false && message.method === 'session/prompt') continue;
        this.reply(message, options);
      }
    });
  }

  private send(message: Rpc): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private reply(
    message: Rpc,
    options: { sessionId?: string; permissionDenied?: boolean; approvalSession?: string; grokAuth?: 'cached' | 'missing' },
  ): void {
    queueMicrotask(() => {
      if (message.method === 'initialize') {
        this.send({ id: message.id, result: { protocolVersion: 1, ...(options.grokAuth && {
          authMethods: options.grokAuth === 'cached' ? [{ id: 'cached_token' }] : [],
        }) } });
        return;
      }
      if (message.method === 'authenticate') {
        this.send({ id: message.id, result: {} });
        return;
      }
      if (message.method === 'session/new' || message.method === 'session/load') {
        this.send({ id: message.id, result: { sessionId: options.sessionId ?? 'session-fake' } });
        return;
      }
      if (message.method === 'session/prompt') {
        if (options.permissionDenied || options.approvalSession) {
          this.send({
            id: 9001,
            method: 'session/request_permission',
            params: { sessionId: options.approvalSession ?? 'session-fake', toolCall: { toolCallId: 'call-1' }, options: options.approvalSession
              ? [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' }] : [] },
          });
        }
        this.send({
          method: 'session/update',
          params: {
            sessionId: 'session-fake',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } },
          },
        });
        this.send({
          method: 'session/update',
          params: {
            sessionId: 'session-fake',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-1',
              title: 'read',
              rawInput: { path: 'a.txt' },
            },
          },
        });
        this.send({
          method: 'session/update',
          params: {
            sessionId: 'session-fake',
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' },
          },
        });
        this.send({ id: message.id, result: { stopReason: 'end_turn' } });
        this.exit(0);
        return;
      }
      if (message.method === 'session/cancel' && message.id !== undefined) {
        this.send({ id: message.id, result: {} });
      }
    });
  }

  exit(code: number | null): void {
    this.stdout.end();
    this.stderr.end();
    queueMicrotask(() => this.emit('close', code, null));
  }
}

function collector(runId = 'run-1'): { events: RunEventInput[]; input: AgentRunInput; controller: AbortController } {
  const events: RunEventInput[] = [];
  const controller = new AbortController();
  return {
    events,
    controller,
    input: {
      runId,
      prompt: '请说明 ACP 接入',
      signal: controller.signal,
      emit: (event) => events.push(event),
      heartbeat: () => undefined,
    },
  };
}

test('mapAcpUpdate：只映射真实 ACP 通知，不臆造事件', () => {
  assert.deepEqual(
    mapAcpUpdate({
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '片段' } },
    }),
    [{ type: 'text', payload: { text: '片段' } }],
  );
  const calls = mapAcpUpdate({
    update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'read', rawInput: { path: 'x' } },
  });
  assert.deepEqual(calls, [
    { type: 'tool_call', payload: { callId: 'c1', name: 'read', arguments: { path: 'x' } } },
  ]);
  assert.deepEqual(
    mapAcpUpdate({ update: { sessionUpdate: 'unknown_kind', content: { type: 'text', text: 'x' } } }),
    [],
  );
});

test('标准 ACP：initialize → session/new → prompt，事件与退出码来自 fake worker', async () => {
  const child = new FakeAcpChild();
  const { events, input } = collector();
  const adapter = new AcpAdapter(
    { id: 'acp-fake', name: 'Fake ACP', command: 'fake-acp', cwd: '/work/acp' },
    { spawnImpl: () => child as never, detectImpl: () => Promise.resolve(true) },
  );

  assert.equal(await adapter.detect(), true);
  const result = await adapter.start(input);

  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    child.requests.map((request) => request.method),
    ['initialize', 'session/new', 'session/prompt'],
  );
  assert.deepEqual(child.requests[0]?.params?.['protocolVersion'], 1);
  assert.equal(child.requests[1]?.params?.['cwd'], '/work/acp');
  assert.deepEqual(child.requests[2]?.params?.['prompt'], [
    { type: 'text', text: '请说明 ACP 接入' },
  ]);
  assert.equal(payloadOf(events.find((event) => event.type === 'text'), 'text').text, '你好');
  assert.deepEqual(
    events.filter((event) => event.type === 'tool_call' || event.type === 'tool_result').map((event) => event.type),
    ['tool_call', 'tool_result'],
  );
  assert.equal(payloadOf(events.at(-1), 'status').status, 'succeeded');
});

test('Grok 连接检查使用缓存登录，且不会创建会话或发送消息', async () => {
  for (const grokAuth of ['cached', 'missing'] as const) {
    const child = new FakeAcpChild({ grokAuth });
    const adapter = new AcpAdapter(
      { id: 'grok', name: 'Grok', command: 'fake-grok', authentication: 'grok' },
      { spawnImpl: () => child as never },
    );
    const result = await adapter.probeAuthentication();
    assert.equal(result.exitCode, grokAuth === 'cached' ? 0 : 1);
    assert.equal(result.errorCode, grokAuth === 'cached' ? undefined : 'AUTH_REQUIRED');
    assert.deepEqual(child.requests.map(({ method }) => method), grokAuth === 'cached'
      ? ['initialize', 'authenticate'] : ['initialize']);
    if (grokAuth === 'cached') assert.deepEqual(child.requests[1]?.params, {
      methodId: 'cached_token', _meta: { headless: true },
    });
  }
});

test('ACP 续接：走 session/load，不伪造新会话', async () => {
  const child = new FakeAcpChild({ sessionId: 'session-resume' });
  const { input } = collector('run-resume');
  const adapter = new AcpAdapter(
    { id: 'acp-fake', name: 'Fake ACP', command: 'fake-acp', sessionId: 'session-resume' },
    { spawnImpl: () => child as never, detectImpl: () => Promise.resolve(true) },
  );
  const result = await adapter.resume('run-resume', 0, input);
  assert.equal(result.exitCode, 0);
  assert.equal(child.requests[1]?.method, 'session/load');
  assert.equal(child.requests[1]?.params?.['sessionId'], 'session-resume');
  assert.equal(child.requests[2]?.params?.['sessionId'], 'session-resume');
});

test('ACP 取消：发送 session/cancel 并终止进程', async () => {
  const child = new FakeAcpChild({ respondPrompt: false });
  const { input } = collector('run-cancel');
  const adapter = new AcpAdapter(
    { id: 'acp-fake', name: 'Fake ACP', command: 'fake-acp' },
    { spawnImpl: () => child as never, detectImpl: () => Promise.resolve(true) },
  );
  const run = adapter.start(input);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await adapter.cancel('run-cancel');
  const result = await run;

  assert.equal(result.signal, 'SIGTERM');
  assert.equal(child.cancelSent, true);
  assert.equal(child.requests.some((request) => request.method === 'session/cancel'), true);
  assert.equal(adapter.pid('run-cancel'), undefined);
});

test('ACP 交互审批请求：明确拒绝并上报，不冒充已批准', async () => {
  const child = new FakeAcpChild({ permissionDenied: true });
  const { events, input } = collector('run-permission');
  const adapter = new AcpAdapter(
    { id: 'acp-fake', name: 'Fake ACP', command: 'fake-acp' },
    { spawnImpl: () => child as never, detectImpl: () => Promise.resolve(true) },
  );
  const result = await adapter.start(input);
  assert.equal(result.errorCode, 'ACP_PERMISSION_REQUIRED');
  const denied = events.find(
    (event) => event.type === 'error' && event.payload.code === 'ACP_PERMISSION_REQUIRED',
  );
  assert.ok(denied, '应上报 ACP_PERMISSION_REQUIRED');
  const reply = child.requests.find((request) => request.result !== undefined);
  assert.deepEqual(reply?.result, { outcome: { outcome: 'cancelled' } });
});

test('ACP 完全权限仅批准当前会话的一次授权', async () => {
  for (const approvalSession of ['session-fake', 'different-session']) {
    const child = new FakeAcpChild({ approvalSession });
    const { input } = collector();
    const adapter = new AcpAdapter({ id: 'acp-fake', name: 'Fake ACP', command: 'fake-acp', autoApprove: true },
      { spawnImpl: () => child as never });
    const result = await adapter.start(input);
    const reply = child.requests.find(request => request.id === 9001);
    if (approvalSession === 'session-fake') {
      assert.equal(result.exitCode, 0);
      assert.deepEqual(reply?.result, { outcome: { outcome: 'selected', optionId: 'once' } });
    } else {
      assert.equal(result.errorCode, 'ACP_PERMISSION_REQUIRED');
      assert.deepEqual(reply?.result, { outcome: { outcome: 'cancelled' } });
    }
  }
});
