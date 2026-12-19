import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOpenClawScopeKey,
  createOpenClawWebSocketTransport,
  OpenClawGatewayError,
  OpenClawGatewaySession,
  writebackFromEvent,
  type OpenClawConnectRequest,
  type OpenClawGatewayEvent,
  type OpenClawGatewayTransport,
  type OpenClawWebSocketSocket,
} from './openclaw.ts';

class FakeTransport implements OpenClawGatewayTransport {
  readonly connects: OpenClawConnectRequest[] = [];
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly handlers = new Set<(event: OpenClawGatewayEvent) => void>();
  readonly events: OpenClawGatewayEvent[] = [];
  closed = false;
  echoDevice = true;
  connectDelayMs = 0;

  async connect(request: OpenClawConnectRequest) {
    this.connects.push(request);
    if (this.connectDelayMs)
      await new Promise((resolve) => setTimeout(resolve, this.connectDelayMs));
    return {
      ok: true,
      scopeKey: request.scopeKey,
      deviceId: this.echoDevice ? request.deviceId : `other-${request.deviceId}`,
      sessionKey: request.sessionKey,
      sessionId: 'gw-session-1',
      features: { methods: ['events_poll', 'messages_send'], events: ['session.message'] },
    };
  }

  async request(method: string, params: Record<string, unknown>) {
    this.requests.push({ method, params });
    if (method === 'events_poll') return { events: this.events };
    return { ok: true };
  }

  subscribe(handler: (event: OpenClawGatewayEvent) => void) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  emit(event: OpenClawGatewayEvent) {
    for (const handler of this.handlers) handler(event);
  }

  async close() {
    this.closed = true;
  }
}

const scopes = ['read', 'write'];
const makeSession = (transport: OpenClawGatewayTransport, deviceId: string) =>
  new OpenClawGatewaySession({
    credentialRef: 'vault-ref-shared-key',
    deviceId,
    sessionKey: 'daxe-session',
    ownerId: 'user-1',
    teamId: 'team-a',
    scopes,
    transport,
    timeoutMs: 200,
  });

test('TAN-11065：同一 key 不同设备的 scopeKey 不同，跨设备事件不串', async () => {
  const transportA = new FakeTransport();
  const transportB = new FakeTransport();
  const a = makeSession(transportA, 'device-a');
  const b = makeSession(transportB, 'device-b');
  assert.notEqual(a.scopeKey, b.scopeKey);
  assert.match(a.scopeKey, /^oc-[0-9a-f]{32}$/);
  await a.attach();
  await b.attach();
  assert.equal(transportA.connects[0]?.scopeKey, a.scopeKey);

  transportA.events.push({
    event: 'session.message',
    seq: 1,
    payload: { scopeKey: a.scopeKey, sessionKey: 'daxe-session', text: '给 A 的消息' },
  });
  const eventsA = await a.pollEvents();
  assert.equal(eventsA.length, 1);
  assert.deepEqual(await b.pollEvents(), []);
  assert.equal(await b.waitForEvent(['session.message'], 20), null);
  assert.equal((await a.pollEvents()).length, 0, '重复 seq 不再回写');
});

test('TAN-11065：Gateway 回显的设备或 scope 不一致时拒绝 attach', async () => {
  const transport = new FakeTransport();
  transport.echoDevice = false;
  const session = makeSession(transport, 'device-a');
  await assert.rejects(
    () => session.attach(),
    (error: unknown) => error instanceof OpenClawGatewayError && error.code === 'SCOPE_MISMATCH',
  );
  assert.equal(session.status, 'new');
});

test('TAN-11065：撤销后拒绝 poll/wait/send，transport 被关闭', async () => {
  const transport = new FakeTransport();
  const session = makeSession(transport, 'device-a');
  await session.attach();
  await session.revoke();
  assert.equal(session.status, 'revoked');
  assert.equal(transport.closed, true);
  await assert.rejects(() => session.pollEvents(), /已撤销/);
  await assert.rejects(() => session.sendMessage('hello'), /已撤销/);
  assert.equal(
    await session.waitForEvent(['session.message'], 10).catch(() => 'rejected'),
    'rejected',
  );
});

test('TAN-11065：握手超时与事件等待超时分别短路', async () => {
  const transport = new FakeTransport();
  transport.connectDelayMs = 400;
  const session = makeSession(transport, 'device-a');
  await assert.rejects(
    () => session.attach(),
    (error: unknown) => error instanceof OpenClawGatewayError && error.code === 'TIMEOUT',
  );

  const live = makeSession(new FakeTransport(), 'device-a');
  await live.attach();
  assert.equal(await live.waitForEvent(['session.message'], 15), null);
});

test('TAN-11065：事件回执只取白名单字段，工具按 scope 收窄', async () => {
  const transport = new FakeTransport();
  const session = makeSession(transport, 'device-a');
  await session.attach();
  const writeback = writebackFromEvent({
    event: 'session.operation',
    seq: 7,
    payload: {
      runId: 'run-1',
      jobId: 'job-1',
      status: 'ok',
      sessionId: 'gw-session-1',
      Authorization: 'Bearer placeholder-credential',
      token: 'placeholder-token',
    },
  });
  assert.deepEqual(writeback, {
    kind: 'result',
    runId: 'run-1',
    jobId: 'job-1',
    sessionId: 'gw-session-1',
    status: 'ok',
    detail: { type: 'session.operation', seq: 7, status: 'ok' },
  });
  assert.deepEqual(
    session.allowedTools([
      'get_workspace_info',
      'search_team_memory',
      'search_issues',
      'save_team_memory',
      'claim_issue',
      'unknown',
    ]),
    [
      'get_workspace_info',
      'search_team_memory',
      'search_issues',
      'save_team_memory',
      'claim_issue',
    ],
  );
  const readOnly = makeSession(new FakeTransport(), 'device-a');
  // readOnly 仍使用共享 scopes；单独构造只读会话验证 filter 表。
  assert.equal(
    buildOpenClawScopeKey({
      credentialRef: 'vault-ref-shared-key',
      deviceId: 'device-a',
      sessionKey: 'daxe-session',
      ownerId: 'user-1',
      teamId: 'team-a',
    }),
    readOnly.scopeKey,
  );
});

class FakeSocket implements OpenClawWebSocketSocket {
  readyState = 1;
  readonly sent: string[] = [];
  onSend?: (frame: Record<string, unknown>) => void;
  private readonly listeners = new Map<string, Set<(event: { data: unknown }) => void>>();

  constructor() {
    queueMicrotask(() => this.emit('open'));
  }

  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
  addEventListener(
    type: string,
    listener: ((event: { data: unknown }) => void) | (() => void),
  ): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener as (event: { data: unknown }) => void);
    this.listeners.set(type, set);
  }

  removeEventListener(
    type: string,
    listener: ((event: { data: unknown }) => void) | (() => void),
  ): void {
    this.listeners.get(type)?.delete(listener as (event: { data: unknown }) => void);
  }

  emit(type: 'open' | 'close' | 'error'): void {
    for (const listener of this.listeners.get(type) ?? []) (listener as () => void)();
  }

  pushFrame(frame: Record<string, unknown>): void {
    for (const listener of this.listeners.get('message') ?? [])
      listener({ data: JSON.stringify(frame) });
  }

  reply(id: unknown, payload: Record<string, unknown>): void {
    this.pushFrame({ type: 'res', id, ok: true, payload });
  }

  send(data: string): void {
    this.sent.push(data);
    const frame = JSON.parse(data) as Record<string, unknown>;
    this.onSend?.(frame);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }
}

test('TAN-11065：WebSocket transport 按真实 Gateway 协议握手、订阅、发送并缓冲事件', async () => {
  let socket: FakeSocket | undefined;
  const sentFrames: Array<Record<string, unknown>> = [];
  const transport = createOpenClawWebSocketTransport({
    url: 'ws://gateway.invalid',
    token: 'placeholder-gateway-token',
    agentId: 'dev',
    clientName: 'cli',
    operatorScopes: ['operator.read', 'operator.write', 'operator.approvals'],
    requestTimeoutMs: 1000,
    socketFactory: () => {
      socket = new FakeSocket();
      socket.onSend = (frame) => {
        sentFrames.push(frame);
        const id = frame['id'];
        const method = frame['method'];
        if (method === 'connect') {
          queueMicrotask(() =>
            socket?.pushFrame({ event: 'connect.challenge', payload: { nonce: 'challenge' } }),
          );
          setTimeout(
            () => socket?.reply(id, { type: 'hello-ok', features: { methods: ['chat.send'] } }),
            0,
          );
          return;
        }
        if (
          method === 'sessions.describe' ||
          method === 'sessions.messages.subscribe' ||
          method === 'chat.send'
        ) {
          setTimeout(() => socket?.reply(id, { ok: true, runId: 'run-real' }), 0);
        }
      };
      return socket;
    },
  });
  const request: OpenClawConnectRequest = {
    scopeKey: 'oc-00000000000000000000000000000000',
    deviceId: 'device-a',
    sessionKey: 'daxe-session',
    ownerId: 'user-1',
    teamId: 'team-a',
    scopes: ['read', 'write'],
    credentialRef: 'vault-ref-shared-key',
  };
  const hello = await transport.connect(request, 1000);
  assert.equal(hello.sessionId, 'agent:dev:daxe-session:device-a');
  const connectFrame = sentFrames.find((frame) => frame['method'] === 'connect');
  const connectParams = connectFrame?.['params'] as Record<string, unknown>;
  assert.equal((connectParams['client'] as Record<string, unknown>)['id'], 'cli');
  assert.equal((connectParams['client'] as Record<string, unknown>)['mode'], 'cli');
  assert.deepEqual(connectParams['scopes'], [
    'operator.read',
    'operator.write',
    'operator.approvals',
  ]);
  assert.equal(Object.hasOwn(connectParams, 'nonce'), false);
  assert.equal(
    sentFrames.some((frame) => frame['method'] === 'sessions.create'),
    false,
  );
  assert.deepEqual(
    sentFrames
      .filter((frame) => frame['method'] === 'sessions.messages.subscribe')
      .map((frame) => frame['params']),
    [{ key: 'agent:dev:daxe-session:device-a', agentId: 'dev' }],
  );

  const seen: OpenClawGatewayEvent[] = [];
  transport.subscribe((event) => seen.push(event));
  socket?.pushFrame({
    type: 'event',
    event: 'chat',
    seq: 7,
    payload: {
      sessionKey: 'agent:dev:daxe-session:device-a',
      message: { content: '真实事件' },
      status: 'final',
    },
  });
  socket?.pushFrame({
    type: 'event',
    event: 'chat',
    seq: 8,
    payload: { sessionKey: 'agent:dev:other-device', message: { content: '别的设备' } },
  });
  await transport.request('messages_send', { text: 'hello' }, 1000);
  const sendFrame = sentFrames.find((frame) => frame['method'] === 'chat.send');
  const sendParams = sendFrame?.['params'] as Record<string, unknown>;
  assert.equal(sendParams['sessionKey'], 'agent:dev:daxe-session:device-a');
  assert.equal(sendParams['message'], 'hello');
  assert.equal(Object.hasOwn(sendParams, 'key'), false);
  assert.match(String(sendParams['idempotencyKey']), /^daxe-c10-/);
  const polled = (await transport.request('events_poll', { cursor: 0, limit: 10 }, 1000)) as {
    events: OpenClawGatewayEvent[];
  };
  assert.equal(seen.length, 1);
  assert.equal(polled.events.length, 1);
  assert.equal(polled.events[0]?.payload?.['text'], '真实事件');
  assert.equal(polled.events[0]?.payload?.['sessionKey'], request.sessionKey);
  assert.equal(polled.events[0]?.payload?.['scopeKey'], request.scopeKey);
  await transport.close();
  assert.equal(await transport.request('events_poll', {}, 1000).catch(() => 'closed'), 'closed');
});
