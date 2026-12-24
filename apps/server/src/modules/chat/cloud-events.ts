/**
 * AND-16：云端会话事件信封与线程级订阅广播。
 *
 * 事件持久化在 `chat_cloud_events`，`seq` 由 `chat_cloud_threads.last_seq` 在
 * 同一个 IMMEDIATE 事务内分配，因此同一线程内严格单调。SSE 订阅先按
 * `afterSeq`/`Last-Event-ID` 从数据库重放，再订阅这里的进程内广播接收实时事件；
 * 跨进程写入由订阅循环的定时轮询兜底，数据库始终是唯一事实来源。
 */
import { EventEmitter } from 'node:events';

/** Android 契约 `docs/api/event-types.json` 中 chat 模块的事件类型。 */
export const CLOUD_CHAT_EVENT_TYPES = [
  'turn.accepted',
  'turn.running',
  'turn.delta',
  'turn.final',
  'turn.failed',
  'turn.cancelled',
  'message.created',
] as const;

export type CloudChatEventType = (typeof CLOUD_CHAT_EVENT_TYPES)[number];

/** SSE 的 `data:` 帧；字段名与 Android `DaxeEvent` 信封一致。 */
export interface CloudChatEventView {
  eventId: string;
  scope: string;
  entityId: string;
  version: number;
  seq: number;
  type: CloudChatEventType;
  occurredAt: string;
  payload: Record<string, unknown>;
}

/**
 * 线程级广播：只通知「某线程有新事件」，不携带 payload，避免内存队列与重复投递。
 * 订阅者收到通知后按自己的游标从数据库补齐，慢连接不会丢中间事件。
 */
export class ChatEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  on(threadId: string, listener: () => void): () => void {
    const channel = `thread:${threadId}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }

  /** 单次提交后调用；监听器异常不能影响已经提交的业务事务。 */
  publish(threadId: string): void {
    for (const listener of this.emitter.listeners(`thread:${threadId}`)) {
      try {
        (listener as () => void)();
      } catch {
        // 订阅连接自己会清理；不向发布方传播。
      }
    }
  }

  close(): void {
    this.emitter.removeAllListeners();
  }
}
