import type { FastifyReply } from 'fastify';

export interface SseEvent {
  id: number;
  event?: string;
  data: string;
}

/**
 * SSE 基础设施：
 * - 每条事件自增 id；
 * - 15s 心跳注释帧；
 * - 内存重放窗口：客户端带 `Last-Event-ID` 断开重连时补发缺失事件。
 */
export class SseHub {
  private nextId = 1;
  private readonly history: SseEvent[] = [];
  private readonly clients = new Set<(chunk: string) => void>();
  private readonly historyLimit: number;
  private readonly heartbeatMs: number;

  constructor(historyLimit = 200, heartbeatMs = 15_000) {
    this.historyLimit = historyLimit;
    this.heartbeatMs = heartbeatMs;
  }

  publish(data: string, event?: string): SseEvent {
    const message: SseEvent = event ? { id: this.nextId++, event, data } : { id: this.nextId++, data };
    this.history.push(message);
    if (this.history.length > this.historyLimit) this.history.shift();

    const frame = this.frame(message);
    for (const write of this.clients) {
      try {
        write(frame);
      } catch {
        // 单个客户端写失败不影响其他订阅者；close 事件会清理
      }
    }
    return message;
  }

  replayAfter(lastEventId: number): SseEvent[] {
    return this.history.filter((event) => event.id > lastEventId);
  }

  frame(event: SseEvent): string {
    const head = event.event ? `id: ${event.id}\nevent: ${event.event}\n` : `id: ${event.id}\n`;
    return `${head}data: ${event.data}\n\n`;
  }

  /** 接管 reply，返回 cleanup；调用方需先 reply.hijack()。 */
  attach(reply: FastifyReply, lastEventId = 0): () => void {
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');

    for (const event of this.replayAfter(lastEventId)) {
      res.write(this.frame(event));
    }

    const write = (chunk: string) => {
      res.write(chunk);
    };
    this.clients.add(write);

    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, this.heartbeatMs);
    heartbeat.unref?.();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      this.clients.delete(write);
      res.end();
    };
    res.on('close', cleanup);

    return cleanup;
  }

  get clientCount(): number {
    return this.clients.size;
  }
}
