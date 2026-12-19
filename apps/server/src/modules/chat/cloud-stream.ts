/**
 * AND-16：SSE 订阅的容量/频率限制、背压参数与连接会话。
 *
 * 慢连接不能静默丢事件：回放过大时在建立连接前返回 429，让客户端先用
 * `GET /threads/:id` 重建快照；连接建立后写不动就关闭，客户端按最后 seq 重连。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ChatEventBus, CloudChatEventView } from './cloud-events.ts';
import type { CloudChatService } from './cloud-service.ts';
export interface CloudChatStreamOptions {
  /** 跨进程事件轮询间隔；同进程广播会立即唤醒订阅循环。 */
  pollMs?: number;
  /** 无事件时的心跳注释帧间隔。 */
  heartbeatMs?: number;
  /** 重新校验 JWT/成员/线程权限的间隔。 */
  accessCheckMs?: number;
  /** 单次连接最多回放多少条事件；超过返回 429，要求先拉快照。 */
  maxReplayEvents?: number;
  /** 单账号同时保持的 SSE 连接数。 */
  maxConcurrentPerUser?: number;
  /** 单账号每分钟最多建立的 SSE 连接数；0 表示不限制。 */
  maxConnectsPerMinute?: number;
  /** 下游写不动（等待 drain）超过该时间就关闭连接。 */
  backpressureTimeoutMs?: number;
}

export interface ResolvedCloudChatStreamOptions {
  pollMs: number;
  heartbeatMs: number;
  accessCheckMs: number;
  maxReplayEvents: number;
  maxConcurrentPerUser: number;
  maxConnectsPerMinute: number;
  backpressureTimeoutMs: number;
}

function positive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

export function resolveCloudChatStreamOptions(
  input: CloudChatStreamOptions = {},
): ResolvedCloudChatStreamOptions {
  return {
    pollMs: positive(input.pollMs, 500),
    heartbeatMs: positive(input.heartbeatMs, 15_000),
    accessCheckMs: positive(input.accessCheckMs, 2_000),
    maxReplayEvents: positive(input.maxReplayEvents, 2_000),
    maxConcurrentPerUser: positive(input.maxConcurrentPerUser, 4),
    maxConnectsPerMinute:
      input.maxConnectsPerMinute === 0 ? 0 : positive(input.maxConnectsPerMinute, 30),
    backpressureTimeoutMs: positive(input.backpressureTimeoutMs, 10_000),
  };
}

export type StreamLease =
  | { ok: true; release: () => void }
  | { ok: false; reason: 'concurrent' | 'connect_rate'; retryAfterMs: number };

/**
 * 账号级订阅限额。慢/反复重连的客户端会占满并发或触发连接频率上限，
 * 在建立 SSE 之前拿到 429，而不是建立后被静默踢掉。
 */
export class CloudChatStreamLimiter {
  private readonly active = new Map<string, number>();
  private readonly connects = new Map<string, number[]>();
  private readonly options: ResolvedCloudChatStreamOptions;
  private readonly clock: () => number;

  constructor(options: ResolvedCloudChatStreamOptions, clock: () => number = () => Date.now()) {
    this.options = options;
    this.clock = clock;
  }

  acquire(key: string): StreamLease {
    const now = this.clock();
    const windowStart = now - 60_000;
    const history = (this.connects.get(key) ?? []).filter((at) => at > windowStart);
    const active = this.active.get(key) ?? 0;

    if (active >= this.options.maxConcurrentPerUser) {
      this.connects.set(key, history);
      return { ok: false, reason: 'concurrent', retryAfterMs: 1_000 };
    }
    if (
      this.options.maxConnectsPerMinute > 0 &&
      history.length >= this.options.maxConnectsPerMinute
    ) {
      const oldest = history[0] ?? now;
      return {
        ok: false,
        reason: 'connect_rate',
        retryAfterMs: Math.max(1_000, oldest + 60_000 - now),
      };
    }

    history.push(now);
    this.connects.set(key, history);
    this.active.set(key, active + 1);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        const current = this.active.get(key) ?? 1;
        this.active.set(key, Math.max(0, current - 1));
      },
    };
  }

  get size(): number {
    let total = 0;
    for (const count of this.active.values()) total += count;
    return total;
  }
}

export interface ChatStreamRevocation {
  code: string;
  message: string;
}

export interface ChatStreamSessionOptions {
  raw: ServerResponse;
  request: IncomingMessage;
  threadId: string;
  start: number;
  service: CloudChatService;
  bus: ChatEventBus;
  stream: ResolvedCloudChatStreamOptions;
  /** 定期复验 JWT/成员/线程权限；返回非空表示撤权，必须关闭订阅。 */
  revalidate: () => ChatStreamRevocation | null;
  onClose?: (session: ChatStreamSession) => void;
}

function eventFrame(event: CloudChatEventView): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * 一条线程 SSE 连接。数据库是唯一队列：每次从 cursor 之后按 seq 升序读取，
 * 写不动就等待 drain；超时则关闭，客户端重连后从最后确认的 seq 重放，不丢帧。
 */
export class ChatStreamSession {
  private readonly raw: ServerResponse;
  private readonly request: IncomingMessage;
  private readonly threadId: string;
  private readonly service: CloudChatService;
  private readonly stream: ResolvedCloudChatStreamOptions;
  private readonly revalidate: () => ChatStreamRevocation | null;
  private readonly onClose: ((session: ChatStreamSession) => void) | undefined;
  private readonly unsubscribe: () => void;
  private readonly onRequestClose = (): void => this.close();
  private readonly onResponseError = (): void => this.close();
  private cursor: number;
  private closed = false;
  private wakeVersion = 0;
  private wakeResolver: (() => void) | undefined;
  private abortDrain: (() => void) | undefined;
  private heartbeatAt = Date.now();
  private checkedAt = Date.now();

  constructor(options: ChatStreamSessionOptions) {
    this.raw = options.raw;
    this.request = options.request;
    this.threadId = options.threadId;
    this.cursor = options.start;
    this.service = options.service;
    this.stream = options.stream;
    this.revalidate = options.revalidate;
    this.onClose = options.onClose;
    this.unsubscribe = options.bus.on(this.threadId, () => {
      this.wakeVersion += 1;
      this.wakeResolver?.();
    });
    this.request.once('close', this.onRequestClose);
    this.raw.on('error', this.onResponseError);
  }

  /** 写响应头并开始循环；第一帧同步写出，避免调用方提前结束请求。 */
  async start(): Promise<void> {
    this.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    this.raw.flushHeaders?.();
    await this.run();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.request.off('close', this.onRequestClose);
    this.raw.off('error', this.onResponseError);
    this.wakeResolver?.();
    this.abortDrain?.();
    if (!this.raw.writableEnded && !this.raw.destroyed) this.raw.end();
    this.onClose?.(this);
  }

  private async run(): Promise<void> {
    try {
      if (!(await this.write(': connected\n\n'))) return;
      if (!(await this.drain())) return;
      while (!this.closed) {
        await this.waitForWake(this.stream.pollMs);
        if (this.closed) return;

        const now = Date.now();
        if (now - this.checkedAt >= this.stream.accessCheckMs) {
          this.checkedAt = now;
          const revoked = this.revalidate();
          if (revoked) {
            await this.write(`event: revoked\ndata: ${JSON.stringify(revoked)}\n\n`);
            return;
          }
        }

        if (!(await this.drain())) return;
        if (Date.now() - this.heartbeatAt >= this.stream.heartbeatMs) {
          this.heartbeatAt = Date.now();
          if (!(await this.write(': keepalive\n\n'))) return;
        }
      }
    } finally {
      this.close();
    }
  }

  /** 从 cursor 之后按 seq 升序补齐；返回 false 表示连接已关闭/写不动。 */
  private async drain(): Promise<boolean> {
    while (!this.closed) {
      const events = this.service.listThreadEvents(this.threadId, this.cursor, 200);
      if (events.length === 0) return true;
      // 保留窗口裁剪或数据修复可能让 cursor 与最早可读事件之间出现空洞；
      // 此时不能静默跳到后面，必须让客户端按快照重建。
      if (events[0]!.seq > this.cursor + 1) {
        await this.write(
          `event: cursor_expired\ndata: ${JSON.stringify({
            threadId: this.threadId,
            requestedCursor: this.cursor,
            earliestCursor: events[0]!.seq - 1,
          })}\n\n`,
        );
        return false;
      }
      for (const event of events) {
        if (this.closed) return false;
        if (!(await this.write(eventFrame(event)))) return false;
        this.cursor = event.seq;
      }
      if (events.length < 200) return true;
    }
    return false;
  }

  private waitForWake(ms: number): Promise<void> {
    if (this.closed) return Promise.resolve();
    const version = this.wakeVersion;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.wakeResolver === finish) this.wakeResolver = undefined;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.wakeResolver = finish;
      // 进入等待前已有新事件：立即补齐，不额外等一个轮询周期。
      if (this.wakeVersion !== version) finish();
    });
  }

  private async write(chunk: string): Promise<boolean> {
    if (this.closed || this.raw.destroyed || this.raw.writableEnded) return false;
    const accepted = this.raw.write(chunk);
    if (accepted) return true;

    const drained = await new Promise<boolean>((resolve) => {
      let settled = false;
      const timer: { handle?: ReturnType<typeof setTimeout> } = {};
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer.handle) clearTimeout(timer.handle);
        if (this.abortDrain === abort) this.abortDrain = undefined;
        this.raw.off('drain', onDrain);
        this.raw.off('close', onClose);
        resolve(value);
      };
      const onDrain = (): void => finish(true);
      const onClose = (): void => finish(false);
      const abort = (): void => finish(false);
      this.abortDrain = abort;
      timer.handle = setTimeout(() => finish(false), this.stream.backpressureTimeoutMs);
      this.raw.on('drain', onDrain);
      this.raw.once('close', onClose);
      if (this.raw.destroyed || this.raw.writableEnded) finish(false);
    });
    if (!drained) {
      this.close();
      return false;
    }
    return true;
  }
}
