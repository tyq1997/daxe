/**
 * 设备端反向隧道客户端（M8-1 / TAN-9892）。
 *
 * - 主动外连 WSS（服务端无需公网入向）；
 * - 连接后立即 + 周期心跳（latencyMs/version），ack 计算延迟；
 * - 断网/服务端重启：指数退避自动重连；
 * - 吊销（服务端 4001）：停止重连，状态 revoked。
 *
 * 通过 `socketFactory` 注入实现便于单测；默认使用运行时全局 WebSocket（Node 22+/浏览器）。
 */

import type { AgentProbe } from './probe.ts';
import type { HostResources } from './resources.ts';

export type TunnelStatus = 'idle' | 'connecting' | 'online' | 'offline' | 'revoked';

/**
 * TAN-11181：桌面库已配置智能体快照。
 * 与 CLI 探针（AgentProbe）分开上报，保留自定义名称、稳定本地 ID、启用状态与默认模型。
 */
export interface LocalAgentSnapshot {
  localAgentId: string;
  name: string;
  adapterType: string;
  teamId?: string | null;
  enabled?: boolean;
  status?: string;
  models?: string[];
  defaultModel?: string | null;
  version?: string | null;
  installed?: boolean;
  login?: 'logged-in' | 'logged-out' | 'unknown';
  concurrency?: number;
  /** external / 远程类型的真实桥接在线依据。 */
  chatBridgeReady?: boolean;
  error?: string;
}

export interface TunnelSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: 'open' | 'close' | 'error' | 'message',
    listener: (event: unknown) => void,
  ): void;
}

export type TunnelSocketFactory = (url: string, protocols?: string[]) => TunnelSocket;

export interface DeviceTunnelOptions {
  /** 服务端地址，如 wss://daex.example.com 或 ws://127.0.0.1:5181 */
  serverUrl: string;
  /** 配对返回的 device token。 */
  token: string;
  version?: string;
  /** 心跳间隔，默认 3s（服务端 5s 内判定在线）。 */
  heartbeatMs?: number;
  resources?: () => HostResources | undefined;
  /** 重连初始退避，默认 500ms。 */
  reconnectBaseMs?: number;
  /** 重连最大退避，默认 30s。 */
  reconnectMaxMs?: number;
  socketFactory?: TunnelSocketFactory;
  now?: () => number;
  onStatus?: (status: TunnelStatus, detail: { attempt: number; latencyMs: number | null }) => void;
  /** 非心跳消息（run.*）回调，供远程执行器处理。 */
  onMessage?: (message: Record<string, unknown>) => void;
  log?: (message: string) => void;
  /**
   * AND-4：PC 主动上报本机智能体能力快照。服务端用它在心跳之外单独记录智能体连接状态；
   * 快照里消失的 Agent 会被立即置为离线，从而支持“电脑在线但智能体掉线”。
   * 未提供时心跳保持旧格式，不改变既有设备行为。
   */
  agentSnapshot?: () => AgentProbe[] | Promise<AgentProbe[]>;
  /** 能力快照刷新间隔，默认 30s；心跳仍按 heartbeatMs 发送。 */
  agentSnapshotMs?: number;
  /**
   * TAN-11181：桌面库已配置智能体清单（含自定义名称、adapterType、启用状态、模型）。
   * 与 agentSnapshot 分开缓存；数组为权威快照，缺失条目由服务端立即降级。
   */
  localAgentSnapshot?: () => LocalAgentSnapshot[] | Promise<LocalAgentSnapshot[]>;
  /** 本地配置清单刷新间隔，默认 30s。 */
  localAgentSnapshotMs?: number;
  /** 服务端 probe.request 的处理函数；缺省用 packages/device-agent/probe 的真实探测。 */
  probeRunner?: ProbeRunner;
  /**
   * TAN-11053 返修：服务端经隧道访问「设备本机」模型端点时的 fetch 实现。
   * 缺省用运行时 fetch；注入便于单测。
   */
  modelFetch?: (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response>;
  /** 允许代理的非回环主机；缺省只放行回环地址。 */
  modelProxyHosts?: string[];
}

interface HeartbeatAck {
  type?: string;
  serverTime?: string;
}

interface ProbeRequest {
  type: 'probe.request';
  requestId: string;
}

interface ModelProxyRequest {
  type: 'model.request';
  requestId: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** Node/浏览器通用的 base64 编码，避免依赖 Buffer 破坏浏览器构建。 */
function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  if (typeof btoa === 'function') return btoa(binary);
  return Buffer.from(binary, 'binary').toString('base64');
}

function allowedModelUrl(url: string, extraHosts: readonly string[]): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return LOOPBACK_HOSTS.has(host) || extraHosts.includes(host);
  } catch {
    return false;
  }
}

export interface ProbeRunResult {
  kind: string;
  installed: boolean;
  version: string | null;
  status: string;
  detail?: string;
}

/** 设备侧探测执行器（默认实现调用真实 CLI）。 */
export type ProbeRunner = () => Promise<ProbeRunResult[]>;

const REVOKED_CLOSE_CODE = 4001;

function defaultFactory(url: string, protocols?: string[]): TunnelSocket {
  const Ctor = (
    globalThis as { WebSocket?: new (url: string, protocols?: string[]) => TunnelSocket }
  ).WebSocket;
  if (!Ctor) throw new Error('当前运行时没有 WebSocket；请注入 socketFactory');
  return new Ctor(url, protocols);
}

export class DeviceTunnel {
  private readonly options: Required<
    Pick<DeviceTunnelOptions, 'heartbeatMs' | 'reconnectBaseMs' | 'reconnectMaxMs'>
  > &
    DeviceTunnelOptions;
  private socket: TunnelSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private status: TunnelStatus = 'idle';
  private attempt = 0;
  private latencyMs: number | null = null;
  private lastSentAt: number | null = null;
  private stopped = false;
  private agentCache: AgentProbe[] | null = null;
  private agentFetchedAt = 0;
  private agentRefreshing = false;
  private localAgentCache: LocalAgentSnapshot[] | null = null;
  private localAgentFetchedAt = 0;
  private localAgentRefreshing = false;

  constructor(options: DeviceTunnelOptions) {
    if (!options.serverUrl) throw new Error('缺少 serverUrl');
    if (!options.token) throw new Error('缺少设备 token');
    this.options = {
      ...options,
      heartbeatMs: options.heartbeatMs ?? 3_000,
      reconnectBaseMs: options.reconnectBaseMs ?? 500,
      reconnectMaxMs: options.reconnectMaxMs ?? 30_000,
    };
  }

  currentStatus(): TunnelStatus {
    return this.status;
  }

  currentLatency(): number | null {
    return this.latencyMs;
  }

  /** 建立连接；重复调用是幂等的（已连接则忽略）。 */
  connect(): void {
    if (this.stopped) return;
    if (this.socket) return;
    this.open();
  }

  /** 主动停止：关闭 socket、清理定时器、不再重连。 */
  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close(1000, 'client stopped');
      } catch {
        // 已断开
      }
    }
    this.setStatus('idle');
  }

  private readonly modelAborts = new Map<string, AbortController>();

  /**
   * TAN-11053 返修：在设备本机发起上游请求，把状态头与响应体分帧回传服务端。
   * 只允许回环（或显式放行）目标，避免隧道被当成任意 URL 代理。
   */
  private async runModelRequest(request: ModelProxyRequest): Promise<void> {
    const end = (error?: string): void => {
      this.modelAborts.delete(request.requestId);
      this.send({
        type: 'model.end',
        requestId: request.requestId,
        ...(error ? { error } : {}),
      });
    };
    if (!allowedModelUrl(request.url, this.options.modelProxyHosts ?? [])) {
      end('模型代理目标不是本机回环或放行主机');
      return;
    }
    const controller = new AbortController();
    this.modelAborts.set(request.requestId, controller);
    try {
      const fetchImpl = this.options.modelFetch ?? fetch;
      const response = await fetchImpl(request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.body === undefined ? {} : { body: request.body }),
        signal: controller.signal,
        redirect: 'error',
      });
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });
      this.send({
        type: 'model.response',
        requestId: request.requestId,
        status: response.status,
        headers,
      });
      if (!response.body) {
        end();
        return;
      }
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        this.send({
          type: 'model.chunk',
          requestId: request.requestId,
          data: toBase64(bytes),
        });
      }
      end();
    } catch (error) {
      end(error instanceof Error ? error.message : String(error));
    }
  }

  /** 发送任意 JSON 消息（远程执行器回传事件/终态）。返回是否已连接并写出。 */
  send(message: object): boolean {
    if (!this.socket || this.status !== 'online') return false;
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /** 手动发心跳（测试/上层触发）。 */
  sendHeartbeat(): void {
    if (!this.socket || this.status !== 'online') return;
    // 能力快照按 agentSnapshotMs 缓存，心跳只带缓存，避免每 3s 跑一遍 CLI 探测。
    void this.refreshAgents();
    this.lastSentAt = (this.options.now ?? Date.now)();
    this.socket.send(
      JSON.stringify({
        type: 'heartbeat',
        resources: this.options.resources?.(),
        ...(this.options.version ? { version: this.options.version } : {}),
        ...(this.agentCache ? { agents: this.agentCache } : {}),
        ...(this.localAgentCache ? { localAgents: this.localAgentCache } : {}),
      }),
    );
  }

  /**
   * TAN-11183：本地智能体清单变更后强制刷新并立即补发心跳。
   * 桌面云接入管理器在新增/修改/启停/删除智能体后调用，避免等 30 秒缓存。
   */
  refreshLocalAgentSnapshot(): void {
    void this.refreshLocalAgents(true);
  }

  /** 刷新本机 Agent 能力快照；完成后补发一条携带 agents 的心跳。 */
  private async refreshAgents(force = false): Promise<void> {
    void this.refreshLocalAgents(force);
    const provider = this.options.agentSnapshot;
    if (!provider || this.agentRefreshing) return;
    const now = (this.options.now ?? Date.now)();
    const ttl = this.options.agentSnapshotMs ?? 30_000;
    if (!force && this.agentCache && now - this.agentFetchedAt < ttl) return;
    this.agentRefreshing = true;
    try {
      const items = await provider();
      if (!Array.isArray(items)) return;
      this.agentCache = items;
      this.agentFetchedAt = (this.options.now ?? Date.now)();
      // 首次拿到快照后立即补发，不必等到下一个心跳周期。
      if (this.socket && this.status === 'online') this.sendHeartbeat();
    } catch (error) {
      this.options.log?.(
        `[device-tunnel] 智能体快照失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.agentRefreshing = false;
    }
  }

  /** 刷新桌面库已配置智能体清单；拿到后立即补发一条心跳。 */
  private async refreshLocalAgents(force = false): Promise<void> {
    const provider = this.options.localAgentSnapshot;
    if (!provider || this.localAgentRefreshing) return;
    const now = (this.options.now ?? Date.now)();
    const ttl = this.options.localAgentSnapshotMs ?? 30_000;
    if (!force && this.localAgentCache && now - this.localAgentFetchedAt < ttl) return;
    this.localAgentRefreshing = true;
    try {
      const items = await provider();
      if (!Array.isArray(items)) return;
      this.localAgentCache = items;
      this.localAgentFetchedAt = (this.options.now ?? Date.now)();
      if (this.socket && this.status === 'online') this.sendHeartbeat();
    } catch (error) {
      this.options.log?.(
        `[device-tunnel] 本机配置智能体快照失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.localAgentRefreshing = false;
    }
  }

  private open(): void {
    this.setStatus('connecting');
    const url = this.tunnelUrl();
    let socket: TunnelSocket;
    try {
      socket = (this.options.socketFactory ?? defaultFactory)(url, [
        `daex.device.${this.options.token}`,
      ]);
    } catch (error) {
      this.options.log?.(
        `[device-tunnel] 连接失败：${error instanceof Error ? error.message : String(error)}`,
      );
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.addEventListener('open', () => {
      this.attempt = 0;
      this.setStatus('online');
      this.sendHeartbeat();
      this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), this.options.heartbeatMs);
    });

    socket.addEventListener('message', (event) => {
      let payload: HeartbeatAck;
      try {
        const data =
          typeof event === 'object' && event !== null && 'data' in event
            ? String((event as { data: unknown }).data)
            : String(event);
        payload = JSON.parse(data) as HeartbeatAck;
      } catch {
        return;
      }
      if ((payload as unknown as ModelProxyRequest).type === 'model.request') {
        void this.runModelRequest(payload as unknown as ModelProxyRequest);
        return;
      }
      if (
        (payload as unknown as { type?: string; requestId?: string }).type === 'model.cancel' &&
        typeof (payload as unknown as { requestId?: string }).requestId === 'string'
      ) {
        const controller = this.modelAborts.get(
          (payload as unknown as { requestId: string }).requestId,
        );
        controller?.abort();
        return;
      }
      if ((payload as unknown as ProbeRequest).type === 'probe.request') {
        const request = payload as unknown as ProbeRequest;
        const run = this.options.probeRunner ?? (() => runDefaultProbe());
        void run()
          .then((items) => {
            this.socket?.send(
              JSON.stringify({ type: 'probe.result', requestId: request.requestId, items }),
            );
          })
          .catch((error: unknown) => {
            this.socket?.send(
              JSON.stringify({
                type: 'probe.result',
                requestId: request.requestId,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          });
        return;
      }
      if (payload.type !== 'heartbeat.ack') {
        this.options.onMessage?.(payload as Record<string, unknown>);
        return;
      }
      const now = (this.options.now ?? Date.now)();
      if (this.lastSentAt !== null) this.latencyMs = Math.max(0, now - this.lastSentAt);
      this.setStatus('online');
    });

    socket.addEventListener('close', (event) => {
      const code =
        typeof event === 'object' && event !== null && 'code' in event
          ? Number((event as { code: unknown }).code)
          : 0;
      this.handleClosed(code);
    });

    socket.addEventListener('error', () => {
      // close 事件随后会到达；这里只记录日志，不重复调度重连。
      this.options.log?.('[device-tunnel] socket error');
    });
  }

  private handleClosed(code: number): void {
    this.clearTimers();
    this.socket = null;
    if (code === REVOKED_CLOSE_CODE) {
      this.stopped = true;
      this.setStatus('revoked');
      this.options.log?.('[device-tunnel] 设备已被吊销，停止重连');
      return;
    }
    if (this.stopped) {
      this.setStatus('idle');
      return;
    }
    this.setStatus('offline');
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.attempt += 1;
    const delay = Math.min(
      this.options.reconnectMaxMs,
      this.options.reconnectBaseMs * 2 ** Math.min(this.attempt - 1, 6),
    );
    this.setStatus('offline');
    this.options.log?.(`[device-tunnel] ${delay}ms 后重连（第 ${this.attempt} 次）`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped && !this.socket) this.open();
    }, delay);
  }

  private tunnelUrl(): string {
    // 绝不把 device token 放 URL（访问日志/代理缓存会泄露）；凭证走 WebSocket 子协议。
    const base = this.options.serverUrl.replace(/\/$/, '');
    return `${base}/api/devices/tunnel`;
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setStatus(status: TunnelStatus): void {
    this.status = status;
    this.options.onStatus?.(status, { attempt: this.attempt, latencyMs: this.latencyMs });
  }
}

/** 默认探测：执行各 CLI 的 --version，4.5s 超时，区分 missing/timeout/error。 */
async function runDefaultProbe(): Promise<ProbeRunResult[]> {
  const { execFile } = await import('node:child_process');
  const { probeAgents } = await import('./probe.ts');
  const exec = (command: string, args: string[]) =>
    new Promise<{ stdout: string; stderr?: string }>((resolve, reject) => {
      execFile(command, args, { timeout: 4_500, windowsHide: true }, (error, stdout, stderr) => {
        if (error)
          reject(
            Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }),
          );
        else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      });
    });
  return probeAgents(exec, { timeoutMs: 4_500 });
}
