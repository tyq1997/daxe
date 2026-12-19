import { EventEmitter } from 'node:events';

/**
 * AND-13：进程内通知失效事件。
 *
 * 只广播「某个账号的通知集合变了」这一事实，不携带标题/正文/目标内容。
 * PC 收到后重新走带权限过滤的查询；服务重启后 SSE 客户端按持久化 seq 重放。
 */
export interface NotificationInvalidation {
  userId: string;
  reason: 'created' | 'read' | 'read-all' | 'read-up-to';
  seq?: number;
}

class NotificationBus extends EventEmitter {
  constructor() {
    super();
    // 一个账号可能同时开 PC、手机和多个窗口；不要让 Node 的默认 10 个监听器告警。
    this.setMaxListeners(0);
  }

  publish(event: NotificationInvalidation): void {
    this.emit('invalidate', event);
  }

  subscribe(listener: (event: NotificationInvalidation) => void): () => void {
    this.on('invalidate', listener);
    return () => this.off('invalidate', listener);
  }
}

export const notificationBus = new NotificationBus();
