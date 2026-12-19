/**
 * 设备反向隧道（M8-1）：设备主动外连 WSS，服务端不开放入向端口。
 *
 * 凭证（服务端不把 device token 放 URL，避免访问日志/代理缓存泄漏）：
 * - Node 设备端：`Sec-WebSocket-Protocol: daex.device.<token>`（device-agent 默认）；
 * - 浏览器 ws：先 `POST /api/devices/tunnel-ticket`（Authorization: Bearer <deviceToken>）
 *   换 30s 一次性 ticket，再 `?ticket=` 连接；
 * - 服务端也接受 `Authorization: Bearer <deviceToken>`（非浏览器客户端）。
 *
 * 协议（JSON 文本帧）：
 * - 服务端 → 设备：`{"type":"connected",...}` / `{"type":"heartbeat.ack",...}`
 * - 设备 → 服务端：`{"type":"heartbeat","latencyMs":12,"version":"0.1.0"}`
 * - 吊销：服务端 4001 关闭；断网重连由设备端退避重试。
 */

import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import '@fastify/websocket';
import type { WebSocket } from 'ws';
import type { DeviceService, DeviceView } from './service.ts';
import { getActiveMcpPatrol } from '../agent-connections/mcp-patrol.ts';

/** 浏览器 ws 不能设置 header：用设备 token 换 30s 一次性 ticket。 */
export class TunnelTicketStore {
  private readonly tickets = new Map<string, { deviceId: string; expiresAt: number }>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  issue(deviceId: string, ttlMs = 30_000): { ticket: string; expiresAt: string } {
    // 用 CSPRNG 生成一次性 ticket（30s 有效，仍不应依赖 Math.random）。
    const ticket = `tk_${randomBytes(24).toString('base64url')}`;
    const expiresAt = this.now() + ttlMs;
    this.tickets.set(ticket, { deviceId, expiresAt });
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** 一次性消费；过期/不存在返回 null。 */
  consume(ticket: string): string | null {
    const entry = this.tickets.get(ticket);
    if (!entry) return null;
    this.tickets.delete(ticket);
    if (entry.expiresAt <= this.now()) return null;
    return entry.deviceId;
  }
}

export interface TunnelConnection {
  socket: Pick<WebSocket, 'send' | 'close'>;
  deviceId: string;
  connectedAt: number;
  /** AND-4：当前租约的连接标识；旧连接的心跳/断开不得覆盖新连接。 */
  connectionId?: string;
}

/** 服务端隧道注册表：按设备 id 保存当前连接，吊销时立即断开。 */
interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class TunnelRegistry {
  private readonly connections = new Map<string, TunnelConnection>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly messageListeners = new Set<
    (deviceId: string, message: Record<string, unknown>) => void
  >();
  private readonly onlineListeners = new Set<(deviceId: string) => void>();

  add(connection: TunnelConnection): void {
    const previous = this.connections.get(connection.deviceId);
    if (previous && previous.socket !== connection.socket) {
      try {
        // 与新配对一致使用 4001：旧连接必须停止重连，否则会和“最新连接优先”互相踢成重连风暴。
        previous.socket.close(4001, 'replaced by new connection');
      } catch {
        // 已断开
      }
    }
    this.connections.set(connection.deviceId, connection);
  }

  remove(deviceId: string, socket?: TunnelConnection['socket']): void {
    const current = this.connections.get(deviceId);
    if (!current) return;
    if (socket && current.socket !== socket) return;
    this.connections.delete(deviceId);
  }

  /** 立即断开（吊销）。返回是否确有连接。 */
  close(deviceId: string, code = 4001, reason = 'device revoked'): boolean {
    const current = this.connections.get(deviceId);
    if (!current) return false;
    this.connections.delete(deviceId);
    try {
      current.socket.close(code, reason);
    } catch {
      // 已断开
    }
    return true;
  }

  /** 向设备发起一次请求并等待 `<type>.result`（如 probe.request → probe.result）。 */
  async request(deviceId: string, payload: Record<string, unknown>, timeoutMs = 4_500): Promise<unknown> {
    const connection = this.connections.get(deviceId);
    if (!connection) throw new Error('设备离线');
    const requestId = `rq_${Math.random().toString(36).slice(2)}`;
    const response = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('设备探测超时'));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
    });
    connection.socket.send(JSON.stringify({ ...payload, requestId }));
    return response;
  }

  /** 设备返回的 result 帧：按 requestId 唤醒等待方。 */
  resolveResult(message: { requestId?: string; items?: unknown; error?: string }): boolean {
    if (!message.requestId) return false;
    const entry = this.pending.get(message.requestId);
    if (!entry) return false;
    this.pending.delete(message.requestId);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error));
    else entry.resolve(message.items ?? []);
    return true;
  }

  /**
   * TAN-11053 返修：经设备隧道请求设备本机上游，返回标准 Response（含流式 body）。
   *
   * 服务端绝不直接访问连接里的回环地址；地址只在设备端 fetch。这样云 Worker 的
   * localhost 不会被当成另一台 Daxe 服务/服务端自己的 localhost。
   */
  async proxy(
    deviceId: string,
    init: {
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<Response> {
    if (!this.isOnline(deviceId)) throw new Error('设备离线');
    const requestId = `rq_${randomUUID()}`;
    const timeoutMs = Math.max(1000, init.timeoutMs ?? 120_000);

    let resolveHead!: (value: { status: number; headers: Record<string, string> }) => void;
    let rejectHead!: (error: Error) => void;
    const head = new Promise<{ status: number; headers: Record<string, string> }>((resolve, reject) => {
      resolveHead = resolve;
      rejectHead = reject;
    });

    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const early: Uint8Array[] = [];
    let headReady = false;
    let closed = false;
    /** 小响应可能在 Response/ReadableStream 构造前就发完，结束时必须补关流。 */
    let endBeforeStream: Error | null | undefined;
    const state: { timer?: ReturnType<typeof setTimeout> } = {};
    const onAbort = (): void => {
      this.send(deviceId, { type: 'model.cancel', requestId });
      finish(new Error('请求已取消'));
    };

    const cleanup = (): void => {
      if (state.timer) clearTimeout(state.timer);
      init.signal?.removeEventListener('abort', onAbort);
      unsubscribe();
    };
    const finish = (error?: Error): void => {
      if (closed) return;
      closed = true;
      cleanup();
      if (!headReady) rejectHead(error ?? new Error('设备未返回响应头'));
      if (controller) {
        if (error) controller.error(error);
        else controller.close();
      } else {
        endBeforeStream = error ?? null;
      }
    };

    const listener = (fromDevice: string, message: Record<string, unknown>): void => {
      if (fromDevice !== deviceId || message['requestId'] !== requestId) return;
      const type = message['type'];
      if (type === 'model.response') {
        if (headReady) return;
        headReady = true;
        resolveHead({
          status: typeof message['status'] === 'number' ? message['status'] : 200,
          headers:
            message['headers'] && typeof message['headers'] === 'object'
              ? (message['headers'] as Record<string, string>)
              : {},
        });
        for (const chunk of early.splice(0)) controller?.enqueue(chunk);
        if (message['done'] === true) finish();
        return;
      }
      if (type === 'model.chunk') {
        if (closed) return;
        const data = message['data'];
        if (typeof data !== 'string') return;
        let bytes: Uint8Array;
        try {
          bytes = Uint8Array.from(Buffer.from(data, 'base64'));
        } catch {
          return;
        }
        if (controller) controller.enqueue(bytes);
        else early.push(bytes);
        return;
      }
      if (type === 'model.end') {
        finish(typeof message['error'] === 'string' ? new Error(message['error']) : undefined);
      }
    };
    const unsubscribe = this.onMessage(listener);
    init.signal?.addEventListener('abort', onAbort, { once: true });
    state.timer = setTimeout(() => finish(new Error(`设备上游超时（${timeoutMs}ms）`)), timeoutMs);

    const sent = this.send(deviceId, {
      type: 'model.request',
      requestId,
      method: init.method,
      url: init.url,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: init.body }),
    });
    if (!sent) {
      finish(new Error('设备离线'));
      throw new Error('设备离线');
    }

    const responseHead = await head.catch((error: unknown) => {
      finish(error instanceof Error ? error : new Error(String(error)));
      throw error;
    });
    const emptyBody = responseHead.status === 204 || responseHead.status === 304;
    if (emptyBody) {
      finish();
      return new Response(null, { status: responseHead.status, headers: responseHead.headers });
    }
    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        controller = ctl;
        for (const chunk of early.splice(0)) ctl.enqueue(chunk);
        if (endBeforeStream !== undefined) {
          if (endBeforeStream) ctl.error(endBeforeStream);
          else ctl.close();
        }
      },
      cancel() {
        finish(new Error('客户端已取消'));
      },
    });
    return new Response(body, { status: responseHead.status, headers: responseHead.headers });
  }

  isOnline(deviceId: string): boolean {
    return this.connections.has(deviceId);
  }

  /** 向设备发送一条 JSON 消息；不在线/写失败返回 false。 */
  send(deviceId: string, payload: object): boolean {
    const connection = this.connections.get(deviceId);
    if (!connection) return false;
    try {
      connection.socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  onMessage(listener: (deviceId: string, message: Record<string, unknown>) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onOnline(listener: (deviceId: string) => void): () => void {
    this.onlineListeners.add(listener);
    return () => this.onlineListeners.delete(listener);
  }

  notifyMessage(deviceId: string, message: Record<string, unknown>): void {
    for (const listener of this.messageListeners) {
      try {
        listener(deviceId, message);
      } catch {
        // 单个订阅者失败不影响隧道
      }
    }
  }

  notifyOnline(deviceId: string): void {
    for (const listener of this.onlineListeners) {
      try {
        listener(deviceId);
      } catch {
        // ignore
      }
    }
  }

  size(): number {
    return this.connections.size;
  }
}

export interface DeviceTunnelOptions {
  service: () => DeviceService;
  registry: TunnelRegistry;
  tickets: TunnelTicketStore;
  now?: () => number;
}

export function registerDeviceTunnelRoutes(app: FastifyInstance, options: DeviceTunnelOptions): void {
  const now = options.now ?? (() => Date.now());

  // 注意：调用方必须先注册 @fastify/websocket（app.register(websocket)），再注册本插件。
  app.get('/api/devices/tunnel', { websocket: true }, (socket, request) => {
    const query = request.query as { token?: string; ticket?: string };
    // 明确拒绝把长期 device token 放在 URL（会进访问日志/代理缓存）。
    if (query.token) {
      try {
        socket.close(4001, 'device token in query is not allowed; use Authorization or ticket');
      } catch {
        // ignore
      }
      return;
    }

    let device: DeviceView | null = null;
    const header = request.headers.authorization;
    if (typeof header === 'string' && /^Bearer\s+\S+$/i.test(header)) {
      device = options.service().authenticate(header.replace(/^Bearer\s+/i, ''));
    }

    if (!device) {
      const protocols = String(request.headers['sec-websocket-protocol'] ?? '');
      const tokenProto = protocols
        .split(',')
        .map((item) => item.trim())
        .find((item) => item.startsWith('daex.device.'));
      if (tokenProto) device = options.service().authenticate(tokenProto.slice('daex.device.'.length));
    }

    if (!device && query.ticket) {
      const deviceId = options.tickets.consume(query.ticket);
      if (deviceId) {
        const candidate = options.service().get(deviceId);
        if (candidate && candidate.status !== 'revoked') device = candidate;
      }
    }

    if (!device) {
      try {
        socket.close(4001, 'invalid or revoked device credentials');
      } catch {
        // ignore
      }
      return;
    }
    attachTunnel(socket, device, options.service(), options.registry, now);
  });
}

export function attachTunnel(
  socket: WebSocket,
  device: DeviceView,
  service: DeviceService,
  registry: TunnelRegistry,
  now: () => number = () => Date.now(),
): void {
  // 新连接先拿到独立的 connectionId 和租约；旧连接之后即使收到 close/heartbeat 也无法覆盖它。
  const connectionId = `cn_${randomUUID()}`;
  try {
    service.connect(device.id, connectionId);
  } catch {
    try {
      socket.close(4001, 'device revoked');
    } catch {
      // ignore
    }
    return;
  }
  registry.add({ socket, deviceId: device.id, connectedAt: now(), connectionId });
  registry.notifyOnline(device.id);
  socket.send(
    JSON.stringify({ type: 'connected', deviceId: device.id, serverTime: new Date(now()).toISOString() }),
  );

  socket.on('message', (raw: unknown) => {
    let message: {
      type?: string;
      latencyMs?: number;
      resources?: unknown;
      version?: string;
      agents?: unknown[];
      localAgents?: unknown[];
      requestId?: string;
      items?: unknown;
      error?: string;
    };
    try {
      message = JSON.parse(String(raw)) as typeof message;
    } catch {
      return;
    }
    if (message.type === 'probe.result') {
      // 远程探测结果同时作为能力快照落库；本地配置智能体条目会转交 localAgents 同步。
      if (Array.isArray(message.items)) {
        try {
          service.recordAgentReport(device.id, message.items);
        } catch {
          // 设备可能刚被吊销/转移；探测结果不阻塞隧道。
        }
      }
      registry.resolveResult(message as { requestId?: string; items?: unknown; error?: string });
      return;
    }
    // 心跳在隧道层处理；其余消息（run.*）交给订阅者（远程执行 hub）。
    if (message.type !== 'heartbeat') {
      registry.notifyMessage(device.id, message);
      return;
    }
    try {
      const latency = typeof message.latencyMs === 'number' ? message.latencyMs : undefined;
      const beat = service.heartbeat(device.id, {
        resources: message.resources,
        connectionId,
        ...(latency === undefined ? {} : { latencyMs: latency }),
        ...(typeof message.version === 'string' ? { version: message.version } : {}),
      });
      // 旧连接的迟到心跳不能刷新新租约，也不能收到 ack。
      if (!beat) return;
      if (Array.isArray(message.agents)) {
        try {
          service.recordAgentReport(device.id, message.agents);
        } catch {
          // 快照失败不影响设备心跳。
        }
      }
      if (Array.isArray(message.localAgents)) {
        try {
          const capabilities = service.recordLocalAgentReport(device.id, message.localAgents);
          // M02：新工具证据到达后立刻复查远程 Agent，不必等下一轮 5 分钟巡检。
          const patrol = getActiveMcpPatrol();
          const reported = capabilities
            .filter((item) => item.mcp && item.agentId)
            .map((item) => item.agentId!)
            .slice(0, 50);
          if (patrol && reported.length > 0) {
            void Promise.all(reported.map((agentId) => patrol.checkAfterReport(agentId)))
              .catch(() => undefined);
          }
        } catch {
          // 本地 Agent 快照非法（如跨团队）时整批拒绝，但设备心跳继续。
        }
      }
      socket.send(JSON.stringify({ type: 'heartbeat.ack', serverTime: new Date(now()).toISOString() }));
    } catch {
      // 吊销竞态：忽略心跳失败
    }
  });

  const cleanup = (code = 0, reason = ''): void => {
    registry.remove(device.id, socket);
    // 只有当前 connectionId 能结束租约；旧连接 close 不会把新连接标离线。
    try {
      service.disconnect(device.id, connectionId, code, reason);
    } catch {
      // 服务已关闭/数据库已释放时不阻塞 socket 清理。
    }
  };
  socket.on('close', (code: number, reason: Buffer) =>
    cleanup(code, reason?.toString() ?? ''));
  socket.on('error', () => cleanup(1006, 'socket_error'));
}
