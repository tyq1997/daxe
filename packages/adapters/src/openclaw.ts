/**
 * TAN-11065：OpenClaw Gateway 会话/事件/scope 的最小桥接适配器。
 *
 * 边界：
 * - 只按官方文档的握手/请求/事件形状建立契约；真实 Gateway 连通需由使用方注入
 *   已登录的 transport，或提供 socketFactory 的 WebSocket 实现，本文件不伪造连通证据。
 * - 只接收 vault 凭据**引用**（credentialRef），不接收、不记录令牌明文。
 * - 会话作用域由「凭据引用 + 设备 + 会话名 + 归属人 + 团队」哈希派生；
 *   同一把 key 换设备不会命中同一会话。
 */
import { createHash } from 'node:crypto';
import { filterOpenClawGatewayTools } from '@daex/core';

export const OPENCLAW_GATEWAY_DEFAULT_TIMEOUT_MS = 15_000;
export const OPENCLAW_GATEWAY_EVENT_LIMIT = 100;

export type OpenClawGatewayErrorCode =
  'SCOPE_MISMATCH' | 'REVOKED' | 'TIMEOUT' | 'UPSTREAM' | 'NOT_ATTACHED' | 'INVALID_INPUT';

export class OpenClawGatewayError extends Error {
  readonly code: OpenClawGatewayErrorCode;
  constructor(code: OpenClawGatewayErrorCode, message: string) {
    super(message);
    this.name = 'OpenClawGatewayError';
    this.code = code;
  }
}

export interface OpenClawConnectRequest {
  /** 哈希后的作用域标识；写入握手帧，绝不写凭据明文。 */
  scopeKey: string;
  deviceId: string;
  sessionKey: string;
  ownerId: string;
  teamId: string | null;
  scopes: readonly string[];
  /** vault key id，仅作引用；不是令牌。 */
  credentialRef: string;
}

export interface OpenClawHello {
  ok?: boolean;
  scopeKey?: string;
  deviceId?: string;
  sessionKey?: string;
  sessionId?: string;
  /** 上游声明的可用方法/事件，仅供参考；不作为能力已验证的证据。 */
  features?: { methods?: readonly string[]; events?: readonly string[] };
}

export interface OpenClawGatewayEvent {
  event: string;
  seq?: number;
  payload?: Record<string, unknown>;
}

/** 可注入 transport；测试可用内存实现，生产由 WebSocket 实现提供。 */
export interface OpenClawGatewayTransport {
  connect(request: OpenClawConnectRequest, timeoutMs: number): Promise<OpenClawHello>;
  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  subscribe(handler: (event: OpenClawGatewayEvent) => void): () => void;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function trimmed(value: string | undefined | null, field: string, max: number): string {
  const result = (value ?? '').trim();
  if (!result) throw new OpenClawGatewayError('INVALID_INPUT', `${field} 不能为空`);
  if (result.length > max) throw new OpenClawGatewayError('INVALID_INPUT', `${field} 过长`);
  return result;
}

/** 同一 key 不同设备必然不同；不含任何可直接反推凭据的内容。 */
export function buildOpenClawScopeKey(input: {
  credentialRef: string;
  deviceId: string;
  sessionKey: string;
  ownerId?: string;
  teamId?: string | null;
}): string {
  const credentialRef = trimmed(input.credentialRef, 'credentialRef', 128);
  const deviceId = trimmed(input.deviceId, 'deviceId', 128);
  const sessionKey = trimmed(input.sessionKey, 'sessionKey', 200);
  const canonical = [
    credentialRef,
    deviceId,
    sessionKey,
    input.ownerId ?? '',
    input.teamId ?? '',
  ].join('\n');
  return `oc-${createHash('sha256').update(canonical).digest('hex').slice(0, 32)}`;
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new OpenClawGatewayError('TIMEOUT', message)),
          Math.max(1, timeoutMs),
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface OpenClawGatewaySessionInput {
  credentialRef: string;
  deviceId: string;
  sessionKey: string;
  ownerId: string;
  teamId?: string | null;
  scopes: readonly string[];
  transport: OpenClawGatewayTransport;
  timeoutMs?: number;
}

export interface OpenClawWriteback {
  kind: 'message' | 'approval' | 'canceled' | 'result';
  runId?: string;
  jobId?: string;
  sessionId?: string;
  status?: string;
  detail: Record<string, unknown>;
}

const EVENT_KIND: Readonly<Record<string, OpenClawWriteback['kind']>> = {
  'session.message': 'message',
  'session.operation': 'result',
  'session.tool': 'result',
  agent: 'result',
  chat: 'message',
  message: 'message',
  'session.approval': 'approval',
};

/** 只从事件白名单字段提取回执；事件里的任何凭据字段都不复制。 */
export function writebackFromEvent(event: OpenClawGatewayEvent): OpenClawWriteback | null {
  const kind = EVENT_KIND[event.event];
  if (!kind) return null;
  const payload = isRecord(event.payload) ? event.payload : {};
  const pick = (key: string): string | undefined => {
    const value = payload[key];
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, 500) : undefined;
  };
  const status = pick('status');
  const detail: Record<string, unknown> = {
    type: event.event,
    ...(typeof event.seq === 'number' ? { seq: event.seq } : {}),
    ...(status ? { status } : {}),
  };
  return {
    kind: status === 'canceled' ? 'canceled' : kind,
    ...(pick('runId') ? { runId: pick('runId') } : {}),
    ...(pick('jobId') ? { jobId: pick('jobId') } : {}),
    ...(pick('sessionId') ? { sessionId: pick('sessionId') } : {}),
    ...(status ? { status } : {}),
    detail,
  };
}

export class OpenClawGatewaySession {
  readonly scopeKey: string;
  readonly sessionKey: string;
  readonly deviceId: string;
  private readonly transport: OpenClawGatewayTransport;
  private readonly timeoutMs: number;
  private readonly ownerId: string;
  private readonly teamId: string | null;
  private readonly credentialRef: string;
  private readonly scopes: readonly string[];
  private readonly seen = new Set<string>();
  private state: 'new' | 'attached' | 'revoked' = 'new';
  private hello: OpenClawHello | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(input: OpenClawGatewaySessionInput) {
    this.credentialRef = trimmed(input.credentialRef, 'credentialRef', 128);
    this.deviceId = trimmed(input.deviceId, 'deviceId', 128);
    this.sessionKey = trimmed(input.sessionKey, 'sessionKey', 200);
    this.ownerId = trimmed(input.ownerId, 'ownerId', 128);
    this.teamId = input.teamId ?? null;
    this.scopes = input.scopes.filter((scope) => typeof scope === 'string');
    this.transport = input.transport;
    this.timeoutMs = input.timeoutMs ?? OPENCLAW_GATEWAY_DEFAULT_TIMEOUT_MS;
    this.scopeKey = buildOpenClawScopeKey({
      credentialRef: this.credentialRef,
      deviceId: this.deviceId,
      sessionKey: this.sessionKey,
      ownerId: this.ownerId,
      teamId: this.teamId,
    });
  }

  get status(): 'new' | 'attached' | 'revoked' {
    return this.state;
  }

  get upstreamSessionId(): string | null {
    return this.hello?.sessionId?.trim() ?? null;
  }

  private assertActive(): void {
    if (this.state === 'revoked') throw new OpenClawGatewayError('REVOKED', '会话已撤销');
    if (this.state !== 'attached') throw new OpenClawGatewayError('NOT_ATTACHED', '会话尚未附加');
  }

  private matches(event: OpenClawGatewayEvent): boolean {
    const payload = isRecord(event.payload) ? event.payload : {};
    const scopeKey = payload['scopeKey'];
    const sessionKey = payload['sessionKey'];
    if (typeof scopeKey === 'string' && scopeKey !== this.scopeKey) return false;
    if (typeof sessionKey === 'string' && sessionKey !== this.sessionKey) return false;
    // 没有任何归属字段的事件一律丢弃，避免串到其他设备/会话。
    return typeof scopeKey === 'string' || typeof sessionKey === 'string';
  }

  private keyOf(event: OpenClawGatewayEvent): string {
    const payload = isRecord(event.payload) ? event.payload : {};
    const id = payload['eventId'];
    return typeof event.seq === 'number'
      ? `seq:${event.seq}`
      : typeof id === 'string'
        ? `id:${id}`
        : `${event.event}:${JSON.stringify(payload).slice(0, 200)}`;
  }

  async attach(): Promise<OpenClawHello> {
    if (this.state === 'revoked') throw new OpenClawGatewayError('REVOKED', '会话已撤销');
    const hello = await withTimeout(
      this.transport.connect(
        {
          scopeKey: this.scopeKey,
          deviceId: this.deviceId,
          sessionKey: this.sessionKey,
          ownerId: this.ownerId,
          teamId: this.teamId,
          scopes: this.scopes,
          credentialRef: this.credentialRef,
        },
        this.timeoutMs,
      ),
      this.timeoutMs,
      '连接 OpenClaw Gateway 超时',
    );
    if (
      hello.ok === false ||
      hello.scopeKey !== this.scopeKey ||
      hello.deviceId !== this.deviceId ||
      hello.sessionKey !== this.sessionKey
    ) {
      throw new OpenClawGatewayError('SCOPE_MISMATCH', 'Gateway 确认的会话作用域与授权不一致');
    }
    this.hello = hello;
    this.state = 'attached';
    return hello;
  }

  /** 轮询事件；只返回属于本设备/本会话且未重复的条目。 */
  async pollEvents(
    cursor = 0,
    limit = OPENCLAW_GATEWAY_EVENT_LIMIT,
  ): Promise<OpenClawGatewayEvent[]> {
    this.assertActive();
    const response = await withTimeout(
      this.transport.request(
        'events_poll',
        { cursor, limit, scopeKey: this.scopeKey },
        this.timeoutMs,
      ),
      this.timeoutMs,
      '读取 Gateway 事件超时',
    );
    const list = isRecord(response) && Array.isArray(response['events']) ? response['events'] : [];
    const result: OpenClawGatewayEvent[] = [];
    for (const raw of list) {
      if (!isRecord(raw) || typeof raw['event'] !== 'string') continue;
      const event: OpenClawGatewayEvent = {
        event: raw['event'],
        ...(typeof raw['seq'] === 'number' ? { seq: raw['seq'] } : {}),
        ...(isRecord(raw['payload']) ? { payload: raw['payload'] } : {}),
      };
      const key = this.keyOf(event);
      if (this.seen.has(key) || !this.matches(event)) continue;
      this.seen.add(key);
      result.push(event);
    }
    return result;
  }

  /** 等待一个属于本会话的事件；超时返回 null，不抛异常。 */
  async waitForEvent(
    events: readonly string[],
    timeoutMs = this.timeoutMs,
  ): Promise<OpenClawGatewayEvent | null> {
    this.assertActive();
    const wanted = new Set(events);
    return await withTimeout(
      new Promise<OpenClawGatewayEvent | null>((resolve) => {
        let stop: () => void = () => {};
        stop = this.transport.subscribe((event) => {
          if (this.state === 'revoked') {
            stop();
            return;
          }
          if (!wanted.has(event.event) || !this.matches(event)) return;
          const key = this.keyOf(event);
          if (this.seen.has(key)) return;
          this.seen.add(key);
          stop();
          if (this.unsubscribe === stop) this.unsubscribe = null;
          resolve(event);
        });
        this.unsubscribe = stop;
        if (this.state === 'revoked') stop();
      }),
      timeoutMs,
      '等待 Gateway 事件超时',
    ).catch((error: unknown) => {
      if (error instanceof OpenClawGatewayError && error.code === 'TIMEOUT') return null;
      throw error;
    });
  }

  async sendMessage(text: string): Promise<void> {
    this.assertActive();
    if (!text.trim()) throw new OpenClawGatewayError('INVALID_INPUT', '消息不能为空');
    await withTimeout(
      this.transport.request(
        'messages_send',
        { sessionKey: this.sessionKey, scopeKey: this.scopeKey, text: text.slice(0, 8000) },
        this.timeoutMs,
      ),
      this.timeoutMs,
      '发送 Gateway 消息超时',
    );
  }

  /** 工具范围按 E02 scope 表过滤；未知工具不放行。 */
  allowedTools(tools: readonly string[]): string[] {
    this.assertActive();
    return filterOpenClawGatewayTools(tools, this.scopes);
  }

  async revoke(): Promise<void> {
    if (this.state === 'revoked') return;
    this.state = 'revoked';
    try {
      this.unsubscribe?.();
      await this.transport.close();
    } finally {
      this.unsubscribe = null;
    }
  }
}

/**
 * 默认 WebSocket transport：按 OpenClaw 2026.12.1 的 Gateway WS 协议握手、创建会话、
 * 订阅消息事件并发送 chat.send；不使用 mock。`events_poll` 只是把真实事件帧缓冲成
 * Daxe 会话可消费的游标视图，不改变事件来源。
 */
export interface OpenClawWebSocketSocket {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
}

export interface OpenClawWebSocketTransportOptions {
  url: string;
  /** 运行时从保险库/进程环境读取；不得写入仓库、日志或配置快照。 */
  token: string;
  socketFactory?: (url: string) => OpenClawWebSocketSocket;
  requestTimeoutMs?: number;
  now?: () => number;
  /** 连接声明的 operator scopes；缺省按 Daxe scopes 收敛到最小集合。 */
  operatorScopes?: readonly string[];
  /** 真实 Gateway 上创建/续接会话的 agent id。 */
  agentId?: string;
  /** connect.client.id。 */
  clientName?: string;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const GATEWAY_EVENT_NAMES = new Set([
  'chat',
  'agent',
  'session.message',
  'session.operation',
  'session.tool',
  'session.approval',
]);

function deriveOperatorScopes(scopes: readonly string[]): string[] {
  const canWrite = scopes.includes('write') || scopes.some((scope) => scope.startsWith('issue:'));
  return canWrite ? ['operator.read', 'operator.write', 'operator.approvals'] : ['operator.read'];
}

function frameSessionKey(payload: Record<string, unknown>): string | null {
  const direct = payload['sessionKey'] ?? payload['key'];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const session = payload['session'];
  if (isRecord(session) && typeof session['key'] === 'string' && session['key'].trim()) {
    return session['key'].trim();
  }
  return null;
}

/** 把真实 Gateway 事件帧投到 Daxe 会话视图；不生成任何模型/会话内容。 */
function normalizeGatewayEvent(
  frame: Record<string, unknown>,
  sessionKey: string | null,
  gatewaySessionKey: string | null,
  scopeKey: string | null,
): OpenClawGatewayEvent | null {
  const name = typeof frame['event'] === 'string' ? frame['event'] : '';
  if (!GATEWAY_EVENT_NAMES.has(name)) return null;
  const raw = isRecord(frame['payload']) ? { ...frame['payload'] } : {};
  const data = isRecord(raw['data']) ? raw['data'] : {};
  const message = isRecord(raw['message']) ? raw['message'] : {};
  const eventSessionKey = frameSessionKey(raw);
  if (sessionKey && gatewaySessionKey && eventSessionKey && eventSessionKey !== gatewaySessionKey) {
    return null;
  }
  if (typeof raw['deltaText'] === 'string') raw['text'] = raw['deltaText'];
  if (typeof data['text'] === 'string') raw['text'] = data['text'];
  if (typeof data['delta'] === 'string' && typeof raw['text'] !== 'string')
    raw['text'] = data['delta'];
  if (typeof message['content'] === 'string' && typeof raw['text'] !== 'string')
    raw['text'] = message['content'];
  const status = raw['status'] ?? raw['state'] ?? data['status'] ?? data['state'];
  if (typeof status === 'string') raw['status'] = status;
  const runId = raw['runId'] ?? data['runId'] ?? message['runId'];
  if (typeof runId === 'string') raw['runId'] = runId;
  if (sessionKey && eventSessionKey === gatewaySessionKey) {
    raw['sessionKey'] = sessionKey;
    if (scopeKey) raw['scopeKey'] = scopeKey;
  }
  return {
    event: name,
    ...(typeof frame['seq'] === 'number' ? { gatewaySeq: frame['seq'] } : {}),
    payload: raw,
  } as OpenClawGatewayEvent;
}

export function createOpenClawWebSocketTransport(
  options: OpenClawWebSocketTransportOptions,
): OpenClawGatewayTransport {
  const url = trimmed(options.url, 'url', 2000);
  const token = trimmed(options.token, 'token', 4096);
  const agentId = options.agentId?.trim() || 'dev';
  // 本地 CLI 身份 + 共享密钥是 OpenClaw 保留 operator scopes 的握手组合；
  // 自定义 client.id 会被服务端按未绑定设备处理并清空 scopes。
  const clientName = options.clientName?.trim() || 'cli';
  const openSocket = (): OpenClawWebSocketSocket => {
    if (options.socketFactory) return options.socketFactory(url);
    const Ctor = (globalThis as { WebSocket?: new (url: string) => OpenClawWebSocketSocket })
      .WebSocket;
    if (!Ctor)
      throw new OpenClawGatewayError('UPSTREAM', '运行时没有 WebSocket，请注入 socketFactory');
    return new Ctor(url);
  };

  let socket: OpenClawWebSocketSocket | null = null;
  let frameListener: ((message: { data: unknown }) => void) | null = null;
  const pending = new Map<string, Pending>();
  const handlers = new Set<(event: OpenClawGatewayEvent) => void>();
  const buffer: OpenClawGatewayEvent[] = [];
  const MAX_BUFFERED_EVENTS = 500;
  let sequence = 0;
  let eventSeq = 0;
  let sessionKey: string | null = null;
  let gatewaySessionKey: string | null = null;
  let scopeKey: string | null = null;
  const nextId = (): string => `daxe-c10-${++sequence}`;
  const platform = typeof process !== 'undefined' ? process.platform : 'unknown';

  const settle = (id: string, error: Error | null, payload: unknown): void => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (error) entry.reject(error);
    else entry.resolve(payload);
  };

  const emitEvent = (frame: Record<string, unknown>): void => {
    const event = normalizeGatewayEvent(frame, sessionKey, gatewaySessionKey, scopeKey);
    if (!event) return;
    const normalized: OpenClawGatewayEvent = {
      ...event,
      seq: ++eventSeq,
    };
    buffer.push(normalized);
    if (buffer.length > MAX_BUFFERED_EVENTS) buffer.shift();
    for (const handler of handlers) handler(normalized);
  };

  const attachSocket = (): Promise<OpenClawWebSocketSocket> =>
    new Promise((resolve, reject) => {
      const candidate = openSocket();
      const onFrame = (message: { data: unknown }): void => {
        let parsed: unknown;
        try {
          parsed = typeof message.data === 'string' ? JSON.parse(message.data) : message.data;
        } catch {
          return;
        }
        if (!isRecord(parsed)) return;
        if (parsed['type'] === 'event' || typeof parsed['event'] === 'string') emitEvent(parsed);
      };
      frameListener = onFrame;
      candidate.addEventListener('message', onFrame);
      const onOpen = (): void => {
        candidate.removeEventListener('open', onOpen);
        resolve(candidate);
      };
      const onError = (): void => {
        candidate.removeEventListener('error', onError);
        reject(new OpenClawGatewayError('UPSTREAM', '无法连接 OpenClaw Gateway WebSocket'));
      };
      candidate.addEventListener('open', onOpen);
      candidate.addEventListener('error', onError);
    });

  const waitForChallenge = async (
    socketRef: OpenClawWebSocketSocket,
    ms: number,
  ): Promise<Record<string, unknown> | null> =>
    new Promise((resolve) => {
      let done = false;
      const finish = (value: Record<string, unknown> | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socketRef.removeEventListener('message', onMessage);
        resolve(value);
      };
      const onMessage = (message: { data: unknown }): void => {
        let parsed: unknown;
        try {
          parsed = typeof message.data === 'string' ? JSON.parse(message.data) : message.data;
        } catch {
          return;
        }
        if (!isRecord(parsed)) return;
        if (parsed['event'] === 'connect.challenge' && isRecord(parsed['payload'])) {
          finish(parsed['payload']);
        }
      };
      const timer = setTimeout(() => finish(null), Math.max(1, Math.min(ms, 5000)));
      socketRef.addEventListener('message', onMessage);
    });

  const send = (socketRef: OpenClawWebSocketSocket, frame: Record<string, unknown>): void => {
    socketRef.send(JSON.stringify(frame));
  };

  const response = (
    socketRef: OpenClawWebSocketSocket,
    frame: Record<string, unknown>,
    ms: number,
  ): Promise<unknown> => {
    const id = nextId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          socketRef.removeEventListener('message', onMessage);
          settle(id, new OpenClawGatewayError('TIMEOUT', 'Gateway 请求超时'), undefined);
        },
        Math.max(1, ms),
      );
      pending.set(id, { resolve, reject, timer });
      const onMessage = (message: { data: unknown }): void => {
        let parsed: unknown;
        try {
          parsed = typeof message.data === 'string' ? JSON.parse(message.data) : message.data;
        } catch {
          return;
        }
        if (!isRecord(parsed)) return;
        if (parsed['id'] !== id || parsed['type'] !== 'res') return;
        socketRef.removeEventListener('message', onMessage);
        if (parsed['ok'] === false) {
          const error = isRecord(parsed['error']) ? parsed['error'] : {};
          settle(
            id,
            new OpenClawGatewayError(
              'UPSTREAM',
              typeof error['message'] === 'string'
                ? error['message'].slice(0, 500)
                : 'Gateway 返回错误',
            ),
            undefined,
          );
        } else {
          settle(id, null, parsed['payload']);
        }
      };
      socketRef.addEventListener('message', onMessage);
      send(socketRef, { ...frame, id });
    });
  };

  const call = (
    socketRef: OpenClawWebSocketSocket,
    method: string,
    params: Record<string, unknown>,
    ms: number,
  ): Promise<unknown> => response(socketRef, { type: 'req', method, params }, ms);

  return {
    async connect(request, ms) {
      const candidate = await attachSocket();
      socket = candidate;
      sessionKey = request.sessionKey;
      // 同一把 key 的不同设备必须落到不同的真实 Gateway 会话，避免上游串话。
      gatewaySessionKey = `${request.sessionKey.includes(':') ? request.sessionKey : `agent:${agentId}:${request.sessionKey}`}:${request.deviceId}`;
      scopeKey = request.scopeKey;
      buffer.length = 0;
      eventSeq = 0;
      // 等待服务端 challenge 完成后再握手；token 认证不把 nonce 放进 connect.params。
      void (await waitForChallenge(candidate, ms));
      const hello = await call(
        candidate,
        'connect',
        {
          minProtocol: 4,
          maxProtocol: 4,
          client: { id: clientName, version: '1.0.0', platform, mode: 'cli' },
          role: 'operator',
          scopes: [
            ...(options.operatorScopes?.length
              ? options.operatorScopes
              : deriveOperatorScopes(request.scopes)),
          ],
          caps: [],
          auth: { token },
        },
        ms,
      );
      if (!isRecord(hello) || hello['type'] !== 'hello-ok') {
        throw new OpenClawGatewayError('UPSTREAM', 'Gateway 握手未返回 hello-ok');
      }
      try {
        await call(
          candidate,
          'sessions.describe',
          { key: gatewaySessionKey, agentId },
          Math.min(ms, 10_000),
        );
      } catch {
        await call(
          candidate,
          'sessions.create',
          { key: gatewaySessionKey, agentId, label: `daxe-${request.deviceId}` },
          Math.min(ms, 10_000),
        );
      }
      await call(
        candidate,
        'sessions.messages.subscribe',
        { key: gatewaySessionKey, agentId },
        Math.min(ms, 10_000),
      );
      return {
        ok: true,
        scopeKey: request.scopeKey,
        deviceId: request.deviceId,
        sessionKey: request.sessionKey,
        sessionId: gatewaySessionKey,
        ...(isRecord(hello['features'])
          ? { features: hello['features'] as OpenClawHello['features'] }
          : {}),
      };
    },
    async request(method, params, ms) {
      const socketRef = socket;
      if (!socketRef || !gatewaySessionKey) {
        throw new OpenClawGatewayError('NOT_ATTACHED', 'Gateway 尚未握手');
      }
      if (method === 'events_poll') {
        const cursor = typeof params['cursor'] === 'number' ? params['cursor'] : 0;
        const limit = Math.min(
          200,
          Math.max(1, typeof params['limit'] === 'number' ? params['limit'] : 100),
        );
        return {
          events: buffer
            .filter((event) => typeof event.seq === 'number' && event.seq > cursor)
            .slice(0, limit),
        };
      }
      if (method === 'messages_send') {
        const text = typeof params['text'] === 'string' ? params['text'] : '';
        return await call(
          socketRef,
          'chat.send',
          {
            sessionKey: gatewaySessionKey,
            agentId,
            message: text,
            idempotencyKey: `daxe-c10-${++sequence}-${Date.now()}`,
          },
          ms,
        );
      }
      return await call(socketRef, method, params, ms);
    },
    subscribe(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    async close() {
      for (const id of pending.keys())
        settle(id, new OpenClawGatewayError('REVOKED', '会话已关闭'), undefined);
      handlers.clear();
      if (socket && frameListener) socket.removeEventListener('message', frameListener);
      socket?.close();
      socket = null;
      frameListener = null;
      sessionKey = null;
      gatewaySessionKey = null;
      scopeKey = null;
    },
  };
}
