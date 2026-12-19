import { useEffect, useRef, useState } from 'react';

export type SseStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'paused' | 'closed';

export interface SseEvent {
  /** 服务端的 Last-Event-ID；数字 seq 或 UUID 都按不透明字符串处理。 */
  id: string;
  event: string;
  data: string;
  receivedAt: number;
}

export interface UseSseOptions {
  enabled?: boolean;
  /** 初始 Last-Event-ID；数字/字符串都转成字符串，绝不 parseInt UUID。 */
  initialLastEventId?: string | number;
  onEvent?: (event: SseEvent) => void;
  onStatus?: (status: SseStatus) => void;
  /** 命名的 SSE event（如 agents、run），默认只监听 message。 */
  events?: string[];
  /** 注入 EventSource，测试可替换。 */
  eventSourceFactory?: (url: string) => EventSource;
  /** 最大重连等待，默认 2000ms（验收要求 2s 内）。 */
  maxRetryMs?: number;
}

export interface UseSseResult {
  status: SseStatus;
  lastEventId: string;
  error: string | null;
}

const INITIAL_RETRY_MS = 250;

/** 指数退避：250 → 500 → 1000 → 2000（封顶），保证 2s 内重连。 */
export function nextRetryDelay(attempt: number, maxMs = 2_000): number {
  return Math.min(INITIAL_RETRY_MS * 2 ** Math.max(0, attempt), maxMs);
}

/** 只接受与上次不同的 id；相同 id 的重放直接丢弃。 */
export function acceptEventId(lastEventId: string, rawId: string | undefined): string | null {
  if (!rawId) return lastEventId;
  if (rawId === lastEventId) return null;
  // 数字 seq 可以判断“更旧/乱序”；UUID/字符串只做相等去重，绝不 parseInt 后丢弃。
  const previous = Number(lastEventId);
  const next = Number(rawId);
  if (Number.isFinite(previous) && Number.isFinite(next) && next <= previous) return null;
  return rawId;
}

/** 重连 URL 带 lastEventId；生产 SseHub 已支持该 query。 */
export function buildSseUrl(url: string, lastEventId: string | number): string {
  const id = String(lastEventId);
  if (!id || id === '0') return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}lastEventId=${encodeURIComponent(id)}`;
}

export interface SseConnectionOptions {
  initialLastEventId?: string | number;
  events?: string[];
  maxRetryMs?: number;
  eventSourceFactory?: (url: string) => EventSource;
  onEvent?: (event: SseEvent) => void;
  onStatus?: (status: SseStatus) => void;
}

/**
 * 可独立测试的 SSE 连接（不依赖 React）：
 * - 250ms 起指数退避，封顶 2s；
 * - 用不透明字符串 id 去重，兼容 seq 与 UUID；
 * - 页面隐藏时 pause，回前台 resume 并带 lastEventId。
 */
export class SseConnection {
  private readonly url: string;
  private readonly options: SseConnectionOptions;
  private source: EventSource | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private paused = false;
  private attempt = 0;
  private last: string;

  constructor(url: string, options: SseConnectionOptions = {}) {
    this.url = url;
    this.options = options;
    this.last = options.initialLastEventId === undefined ? '' : String(options.initialLastEventId);
  }

  get lastEventId(): string {
    return this.last;
  }

  start(): void {
    if (this.closed) return;
    this.connect();
  }

  stop(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.source?.close();
    this.source = null;
    this.status('closed');
  }

  pause(): void {
    if (this.closed || this.paused) return;
    this.paused = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.source?.close();
    this.source = null;
    this.status('paused');
  }

  resume(): void {
    if (this.closed || !this.paused) return;
    this.paused = false;
    this.attempt = 0;
    this.connect();
  }

  private connect(): void {
    if (this.closed || this.paused) return;
    this.status(this.attempt === 0 ? 'connecting' : 'reconnecting');
    const factory =
      this.options.eventSourceFactory ??
      ((target: string) => {
        if (typeof EventSource === 'undefined') throw new Error('EventSource 不可用');
        return new EventSource(target);
      });
    try {
      this.source = factory(buildSseUrl(this.url, this.last));
    } catch {
      this.scheduleRetry();
      return;
    }

    const source = this.source;
    source.onopen = () => {
      this.attempt = 0;
      this.status('open');
    };
    const handle = (name: string) => (message: MessageEvent<string>) => {
      const next = acceptEventId(this.last, message.lastEventId);
      if (next === null) return;
      this.last = next;
      this.options.onEvent?.({
        id: message.lastEventId || next,
        event: name,
        data: message.data,
        receivedAt: Date.now(),
      });
    };
    source.onmessage = handle('message');
    for (const name of this.options.events ?? []) {
      if (name !== 'message') source.addEventListener(name, handle(name) as EventListener);
    }
    source.onerror = () => {
      source.close();
      if (this.source === source) this.source = null;
      if (this.closed || this.paused) return;
      this.scheduleRetry();
    };
  }

  private scheduleRetry(): void {
    const wait = nextRetryDelay(this.attempt, this.options.maxRetryMs);
    this.attempt += 1;
    this.status('reconnecting');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), wait);
  }

  private status(status: SseStatus): void {
    this.options.onStatus?.(status);
  }
}

/**
 * SSE 订阅 Hook：
 * - 底层用 SseConnection，便于 fake EventSource 真实重连测试；
 * - hidden 暂停，回前台从 lastEventId 继续；
 * - unmount/禁用时 stop，不再重连。
 */
export function useSse(url: string, options: UseSseOptions = {}): UseSseResult {
  const [status, setStatus] = useState<SseStatus>(options.enabled === false ? 'idle' : 'connecting');
  const [lastEventId, setLastEventId] = useState(
    options.initialLastEventId === undefined ? '' : String(options.initialLastEventId),
  );
  const [error, setError] = useState<string | null>(null);
  const onEvent = useRef(options.onEvent);
  const onStatus = useRef(options.onStatus);
  onEvent.current = options.onEvent;
  onStatus.current = options.onStatus;

  useEffect(() => {
    if (options.enabled === false) {
      setStatus('idle');
      return;
    }
    const connection = new SseConnection(url, {
      ...(options.initialLastEventId === undefined
        ? {}
        : { initialLastEventId: options.initialLastEventId }),
      ...(options.events ? { events: options.events } : {}),
      ...(options.maxRetryMs === undefined ? {} : { maxRetryMs: options.maxRetryMs }),
      ...(options.eventSourceFactory ? { eventSourceFactory: options.eventSourceFactory } : {}),
      onEvent: (event) => {
        setLastEventId(event.id);
        setError(null);
        onEvent.current?.(event);
      },
      onStatus: (next) => {
        setStatus(next);
        onStatus.current?.(next);
      },
    });
    const visibility = () => {
      if (typeof document === 'undefined') return;
      if (document.hidden) connection.pause();
      else connection.resume();
    };
    document.addEventListener('visibilitychange', visibility);
    connection.start();
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      connection.stop();
    };
  }, [
    url,
    options.enabled,
    options.initialLastEventId,
    options.eventSourceFactory,
    options.maxRetryMs,
    options.events?.join('\u0000'),
  ]);

  return { status, lastEventId, error };
}
