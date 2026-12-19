import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { WorkflowSymbol } from '../../components/icons/WorkflowSymbol.ts';
import { searchHitHref } from '../navigation/routes.ts';
import { createInboxApi, type InboxApi, type InboxItem } from './api.ts';

let lastOpenedNotification: string | null = null;
const formatDate = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });
const KIND_LABELS: Record<string, string> = {
  mention: '@ 提及',
  reply: '回复',
  comment: '评论',
  issue_assigned: '事项指派',
  issue_state: '事项状态',
  issue_updated: '事项变更',
  patrol_result: '轮巡结果',
  admin: '系统通知',
};

function kindLabel(kind: string): string {
  if (KIND_LABELS[kind]) return KIND_LABELS[kind]!;
  if (kind.startsWith('triage_')) return '事项分诊';
  return '通知';
}

export function InboxList({ api: apiProp }: { api?: InboxApi }): JSX.Element {
  const api = useMemo(() => apiProp ?? createInboxApi(), [apiProp]);
  const [items, setItems] = useState<InboxItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [serverUnread, setServerUnread] = useState<number | null>(null);
  const issueLinks = useRef(new Map<string, HTMLAnchorElement>());
  const unread = serverUnread ?? items.filter((item) => item.unread === 1).length;

  const reload = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setItems(await api.list());
      if (api.unreadCount) {
        try {
          setServerUnread(await api.unreadCount());
        } catch {
          setServerUnread(null);
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载收件箱失败');
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    const onUpdated = () => { void reload(); };
    window.addEventListener('daex:inbox-updated', onUpdated);
    return () => window.removeEventListener('daex:inbox-updated', onUpdated);
  }, [reload]);
  useEffect(() => {
    if (loading || !lastOpenedNotification) return;
    issueLinks.current.get(lastOpenedNotification)?.focus();
    lastOpenedNotification = null;
  }, [loading, items]);

  const markRead = async (id?: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (id) await api.markRead(id);
      else await api.markAllRead();
      setItems((rows) => rows.map((row) => (!id || row.id === id) ? { ...row, unread: 0 } : row));
      if (api.unreadCount) setServerUnread(await api.unreadCount());
      window.dispatchEvent(new CustomEvent('daex:inbox-updated'));
      setNotice(id ? '通知已标记为已读' : '全部通知已标记为已读');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '标记已读失败，请重试。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="inbox workflow-page" data-testid="inbox">
      <header className="workflow-heading">
        <div><WorkflowSymbol name="inbox" /><h1>收件箱</h1><span className="workflow-count" data-testid="inbox-unread">{unread} 未读</span></div>
        <button type="button" disabled={loading || busy || !unread} onClick={() => void markRead()}>全部已读</button>
      </header>
      {error && <p role="alert" className="workflow-error">{error} <button type="button" onClick={() => void reload()}>重新加载</button></p>}
      {notice && <p className="workflow-notice" role="status">{notice}</p>}
      {loading && <p role="status">正在读取通知…</p>}
      {!loading && !error && items.length === 0 && <div className="workflow-empty"><WorkflowSymbol name="inbox" /><h2>没有消息</h2><p>事项评论与对你的提及会显示在这里。</p></div>}
      {items.length > 0 && <ul className="workflow-list">
        {items.map((item) => {
          const date = new Date(item.createdAt);
          const isAdminMessage = item.kind === 'admin' || !item.issueId;
          const isPatrol = item.targetType === 'patrol';
          const unavailable = item.targetAvailable === false;
          return <li key={item.id} className={item.unread === 1 ? 'inbox__item is-unread' : 'inbox__item'} data-testid={`inbox-item-${item.id}`}>
            <div className="inbox__notification">
              <span className="inbox__kind">{isAdminMessage ? '系统通知' : kindLabel(item.kind)}</span>
              {Number.isFinite(date.getTime()) && <time dateTime={item.createdAt}>{formatDate.format(date)}</time>}
              {isAdminMessage ? (
                <div className="inbox__admin-message">
                  {item.title && <strong>{item.title}</strong>}
                  {item.body && <p style={{ margin: '4px 0 0', whiteSpace: 'pre-wrap' }}>{item.body}</p>}
                </div>
              ) : unavailable ? (
                <span className="inbox__issue">关联目标已删除或不可用</span>
              ) : isPatrol ? (
                <a className="inbox__issue" href="#/automation">查看轮巡记录 <small>{item.targetId ?? item.issueId}</small></a>
              ) : (
                <a className="inbox__issue" href={searchHitHref(item.issueId, item.teamId)}
                  ref={(node) => { if (node) issueLinks.current.set(item.id, node); else issueLinks.current.delete(item.id); }}
                  onClick={(evt) => { if (!evt.ctrlKey && !evt.metaKey && !evt.shiftKey && !evt.altKey) lastOpenedNotification = item.id; }}>
                  查看关联事项 <small>{item.issueId}</small>
                </a>
              )}
            </div>
            {item.unread === 1 ? <button type="button" disabled={busy} onClick={() => void markRead(item.id)}>标记已读</button> : <span className="inbox__read">已读</span>}
          </li>;
        })}
      </ul>}
    </section>
  );
}
