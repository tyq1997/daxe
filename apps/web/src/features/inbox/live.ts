import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../../lib/session-storage.ts';

/**
 * AND-13：PC 端订阅账号级通知。
 *
 * EventSource 不能带 Authorization 头，因此订阅入口用 query token；服务端按 JWT
 * 识别账号并只推送该账号的失效提示。事件不携带通知正文，页面收到后重新走权限过滤查询。
 */
let source: EventSource | null = null;
let currentToken = '';

function announce(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('daex:inbox-updated'));
}

export function startInboxLive(): void {
  if (typeof EventSource === 'undefined') return;
  const token = createSharedTokenStorage()?.getItem(ACCESS_TOKEN_KEY) ?? '';
  if (!token) {
    stopInboxLive();
    return;
  }
  if (source && currentToken === token) return;
  stopInboxLive();
  currentToken = token;
  const base = typeof location === 'undefined' ? '' : location.origin;
  const url = `${base}/api/notifications/stream?token=${encodeURIComponent(token)}`;
  source = new EventSource(url);
  source.addEventListener('ready', announce);
  source.addEventListener('notification', announce);
  source.addEventListener('invalidate', announce);
  // 断线由 EventSource 自动重连；服务端按 seq 从 SQLite 补齐。
  source.onerror = () => {};
}

export function stopInboxLive(): void {
  source?.close();
  source = null;
  currentToken = '';
}
