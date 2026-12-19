import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { createApiClient, type ApiClient } from '../../lib/api.ts';
import { SessionListPanel, type ChatSessionItem } from './SessionListPanel.ts';

export { SessionListPanel };
export type { ChatSessionItem };

/** 会话侧栏容器：持久化会话（置顶/改名/归档/删除/导出）。 */
export function SessionList({
  client: injected,
  activeId,
  onSelect,
  onOpenSplit,
}: {
  client?: ApiClient;
  activeId?: string | null;
  onSelect?: (id: string) => void;
  onOpenSplit?: (id: string) => void;
}): ReactElement {
  const client = useMemo(() => injected ?? createApiClient({ onError: () => {} }), [injected]);
  const [sessions, setSessions] = useState<ChatSessionItem[]>([]);
  const [showArchived, setShowArchived] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const load = useCallback(async (): Promise<void> => {
    try {
      const result = await client.get<{ items: ChatSessionItem[] }>(
        `/api/chat/sessions${showArchived ? '?archived=1' : ''}`,
      );
      setSessions(result.items ?? []);
    } catch {
      setNotice('加载会话失败');
    }
  }, [client, showArchived]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = (action: () => Promise<unknown>, okMessage: string): void => {
    setBusy(true);
    void action()
      .then(() => {
        setNotice(okMessage);
        return load();
      })
      .catch(() => setNotice('操作失败'))
      .finally(() => setBusy(false));
  };

  return (
    <SessionListPanel
      sessions={sessions}
      activeId={activeId}
      showArchived={showArchived}
      busy={busy}
      notice={notice}
      onToggleArchived={() => setShowArchived((value) => !value)}
      onCreate={() => run(() => client.post('/api/chat/sessions', { title: '新会话' }), '已新建会话')}
      onSelect={(id) => onSelect?.(id)}
      onOpenSplit={onOpenSplit}
      onRename={(id, title) => run(() => client.patch(`/api/chat/sessions/${id}`, { title }), '已重命名')}
      onPin={(id, pinned) => run(() => client.patch(`/api/chat/sessions/${id}`, { pinned }), pinned ? '已置顶' : '已取消置顶')}
      onArchive={(id, archived) =>
        run(() => client.patch(`/api/chat/sessions/${id}`, { archived }), archived ? '已归档' : '已恢复')
      }
      onDelete={(id) => run(() => client.delete(`/api/chat/sessions/${id}`), '已删除')}
      onExport={(id, format) => {
        const token = globalThis.localStorage?.getItem('daex.token') ?? '';
        const url = `/api/chat/sessions/${id}/export?format=${format}`;
        if (globalThis.document) {
          const link = globalThis.document.createElement('a');
          link.href = url;
          link.download = '';
          if (token) link.dataset['token'] = token;
          link.rel = 'noopener';
          globalThis.document.body.append(link);
          link.click();
          link.remove();
        }
        setNotice(format === 'json' ? '已导出 JSON' : '已导出 Markdown');
      }}
    />
  );
}