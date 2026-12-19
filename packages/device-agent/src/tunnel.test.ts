import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceTunnel, type TunnelSocket, type TunnelStatus } from './tunnel.ts';

interface FakeSocket extends TunnelSocket {
  sent: string[];
  closed: Array<{ code?: number; reason?: string }>;
  emit(type: 'open' | 'close' | 'error' | 'message', event?: unknown): void;
}

function fakeFactory(): {
  sockets: FakeSocket[];
  factory: (url: string, protocols?: string[]) => TunnelSocket;
  urls: string[];
  protocols: string[][];
} {
  const sockets: FakeSocket[] = [];
  const urls: string[] = [];
  const protocols: string[][] = [];
  const factory = (url: string, list?: string[]): TunnelSocket => {
    urls.push(url);
    protocols.push(list ?? []);
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const socket: FakeSocket = {
      sent: [],
      closed: [],
      send(data) {
        socket.sent.push(data);
      },
      close(code, reason) {
        socket.closed.push({
          ...(code === undefined ? {} : { code }),
          ...(reason ? { reason } : {}),
        });
        socket.emit('close', { code });
      },
      addEventListener(type, listener) {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
      emit(type, event) {
        for (const listener of listeners.get(type) ?? []) listener(event);
      },
    };
    sockets.push(socket);
    return socket;
  };
  return { sockets, factory, urls, protocols };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('连接：open 后 online 并立即发心跳（带 version），ack 计算延迟', () => {
  const { sockets, factory, urls, protocols } = fakeFactory();
  let now = 1_000;
  const statuses: TunnelStatus[] = [];
  const tunnel = new DeviceTunnel({
    serverUrl: 'wss://daex.example.com/',
    token: 'token-1',
    version: '0.1.0',
    socketFactory: factory,
    now: () => now,
    heartbeatMs: 60_000,
    onStatus: (status) => statuses.push(status),
  });
  tunnel.connect();
  // 安全要求：device token 不得出现在 URL；凭证走 Sec-WebSocket-Protocol
  assert.equal(urls[0], 'wss://daex.example.com/api/devices/tunnel');
  assert.equal(urls[0]!.includes('token'), false);
  assert.deepEqual(protocols[0], ['daex.device.token-1']);
  assert.equal(sockets.length, 1);

  sockets[0]!.emit('open');
  assert.equal(tunnel.currentStatus(), 'online');
  assert.deepEqual(JSON.parse(sockets[0]!.sent[0]!), { type: 'heartbeat', version: '0.1.0' });

  now += 25;
  sockets[0]!.emit('message', { data: JSON.stringify({ type: 'heartbeat.ack' }) });
  assert.equal(tunnel.currentLatency(), 25);
  assert.ok(statuses.includes('connecting'));
  assert.ok(statuses.includes('online'));
  tunnel.stop();
});

test('断网（1006）：offline 后按退避自动重连并恢复 online', async () => {
  const { sockets, factory } = fakeFactory();
  const statuses: TunnelStatus[] = [];
  const tunnel = new DeviceTunnel({
    serverUrl: 'ws://127.0.0.1:5181',
    token: 'token-2',
    socketFactory: factory,
    heartbeatMs: 60_000,
    reconnectBaseMs: 5,
    reconnectMaxMs: 20,
    onStatus: (status) => statuses.push(status),
  });
  tunnel.connect();
  sockets[0]!.emit('open');
  sockets[0]!.emit('close', { code: 1006 });
  assert.equal(tunnel.currentStatus(), 'offline');

  await sleep(25);
  assert.equal(sockets.length, 2, '应自动重连');
  sockets[1]!.emit('open');
  assert.equal(tunnel.currentStatus(), 'online');
  assert.ok(statuses.filter((status) => status === 'online').length >= 2);
  tunnel.stop();
});

test('吊销（4001）：revoked 且不再重连', async () => {
  const { sockets, factory } = fakeFactory();
  const tunnel = new DeviceTunnel({
    serverUrl: 'ws://127.0.0.1:5181',
    token: 'token-3',
    socketFactory: factory,
    heartbeatMs: 60_000,
    reconnectBaseMs: 5,
  });
  tunnel.connect();
  sockets[0]!.emit('open');
  sockets[0]!.emit('close', { code: 4001 });
  assert.equal(tunnel.currentStatus(), 'revoked');

  await sleep(30);
  assert.equal(sockets.length, 1, '吊销后不得重连');
});

test('stop：主动关闭后不再重连', async () => {
  const { sockets, factory } = fakeFactory();
  const tunnel = new DeviceTunnel({
    serverUrl: 'ws://127.0.0.1:5181',
    token: 'token-4',
    socketFactory: factory,
    heartbeatMs: 60_000,
    reconnectBaseMs: 5,
  });
  tunnel.connect();
  sockets[0]!.emit('open');
  tunnel.stop();
  assert.equal(tunnel.currentStatus(), 'idle');
  await sleep(20);
  assert.equal(sockets.length, 1);
});

test('AND-4：PC 心跳上报本机 Agent 快照，掉线 Agent 从后续快照消失', async () => {
  const { sockets, factory } = fakeFactory();
  let now = 10_000;
  let agents = [
    {
      kind: 'dsh' as const,
      installed: true,
      version: '0.9.0',
      login: 'logged-in' as const,
      models: ['deepseek-v4.1'],
      concurrency: 4,
      status: 'ok' as const,
    },
  ];
  const tunnel = new DeviceTunnel({
    serverUrl: 'ws://127.0.0.1:5181',
    token: 'token-agents',
    socketFactory: factory,
    now: () => now,
    heartbeatMs: 60_000,
    agentSnapshot: async () => agents,
    agentSnapshotMs: 1_000,
  });
  tunnel.connect();
  sockets[0]!.emit('open');
  await sleep(20);
  const withAgents = sockets[0]!.sent
    .map((frame) => JSON.parse(frame) as { type: string; agents?: unknown[] })
    .filter((frame) => frame.type === 'heartbeat' && Array.isArray(frame.agents));
  assert.ok(withAgents.length >= 1, '拿到快照后应补发带 agents 的心跳');
  assert.deepEqual(
    (withAgents.at(-1)!.agents as Array<{ kind: string; models: string[] }>)[0]?.models,
    ['deepseek-v4.1'],
  );

  // 智能体掉线：快照变空，下一次心跳必须携带空数组（服务端据此立即降级）。
  agents = [];
  now += 1_001;
  tunnel.sendHeartbeat();
  await sleep(20);
  const heartbeats = sockets[0]!.sent
    .map((frame) => JSON.parse(frame) as { type: string; agents?: unknown[] })
    .filter((frame) => frame.type === 'heartbeat');
  assert.deepEqual(heartbeats.at(-1)?.agents, []);
  tunnel.stop();
});

test('TAN-11181：本机配置智能体清单单独上报 localAgents（名称/类型/启用/模型）', async () => {
  const { sockets, factory } = fakeFactory();
  let now = 20_000;
  let localAgents = [
    {
      localAgentId: 'local-dsh-1',
      name: '远程 DSH',
      adapterType: 'dsh',
      enabled: true,
      status: 'ok',
      models: ['deepseek-v4.1-flash'],
      defaultModel: 'deepseek-v4.1-flash',
      chatBridgeReady: false,
    },
    {
      localAgentId: 'local-ext-1',
      name: '远程 DSH（桥接）',
      adapterType: 'external',
      enabled: true,
      status: 'ok',
      models: ['gpt-5'],
      defaultModel: 'gpt-5',
      chatBridgeReady: true,
    },
  ];
  const tunnel = new DeviceTunnel({
    serverUrl: 'ws://127.0.0.1:5181',
    token: 'token-local-agents',
    socketFactory: factory,
    now: () => now,
    heartbeatMs: 60_000,
    localAgentSnapshot: async () => localAgents,
    localAgentSnapshotMs: 1_000,
  });
  tunnel.connect();
  sockets[0]!.emit('open');
  await sleep(20);
  const withLocal = sockets[0]!.sent
    .map((frame) => JSON.parse(frame) as { type: string; localAgents?: unknown[] })
    .filter((frame) => frame.type === 'heartbeat' && Array.isArray(frame.localAgents));
  assert.ok(withLocal.length >= 1, '拿到桌面库清单后应补发带 localAgents 的心跳');
  const first = withLocal.at(-1)!.localAgents as Array<Record<string, unknown>>;
  assert.equal(first.length, 2);
  assert.equal(first[1]?.adapterType, 'external');
  assert.equal(first[1]?.chatBridgeReady, true);

  // 本机停用/删除：权威快照变短，下一次心跳必须携带新数组。
  localAgents = [localAgents[0]!];
  now += 1_001;
  tunnel.sendHeartbeat();
  await sleep(20);
  const heartbeats = sockets[0]!.sent
    .map((frame) => JSON.parse(frame) as { type: string; localAgents?: unknown[] })
    .filter((frame) => frame.type === 'heartbeat');
  assert.deepEqual(heartbeats.at(-1)?.localAgents, localAgents);
  tunnel.stop();
});
test('模型隧道禁止上游 HTTP 重定向', async (t) => {
  const { sockets, factory } = fakeFactory();
  let requestOptions: RequestInit | undefined;
  const tunnel = new DeviceTunnel({
    serverUrl: 'ws://127.0.0.1:5181',
    token: 'test-token',
    socketFactory: factory,
    heartbeatMs: 60_000,
    modelFetch: async (_input, options) => {
      requestOptions = options;
      return new Response(null, { status: 204 });
    },
  });
  t.after(() => tunnel.stop());
  tunnel.connect();
  const socket = sockets[0]!;
  socket.emit('open');
  socket.emit('message', {
    data: JSON.stringify({
      type: 'model.request',
      requestId: 'test-request',
      url: 'http://127.0.0.1:11434/v1/models',
      method: 'GET',
    }),
  });
  await Promise.resolve();
  assert.equal(requestOptions?.redirect, 'error');
  assert.ok(socket.sent.some((frame) => JSON.parse(frame).type === 'model.end'));
});
