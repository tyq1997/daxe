import { createElement, type ReactElement } from 'react';

export interface ChatSessionItem {
  id: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  messageCount: number;
  updatedAt: string;
}

export interface SessionListProps {
  sessions: ChatSessionItem[];
  activeId?: string | null;
  showArchived?: boolean;
  busy?: boolean;
  notice?: string;
  onToggleArchived?: () => void;
  onSelect?: (id: string) => void;
  onOpenSplit?: (id: string) => void;
  onRename?: (id: string, title: string) => void;
  onPin?: (id: string, pinned: boolean) => void;
  onArchive?: (id: string, archived: boolean) => void;
  onDelete?: (id: string) => void;
  onExport?: (id: string, format: 'md' | 'json') => void;
  onCreate?: () => void;
}

/** 会话侧栏纯展示（.ts + createElement，可在 Node 直接渲染测试）。 */
export function SessionListPanel(props: SessionListProps): ReactElement {
  const { sessions, activeId, showArchived = false, busy = false, notice } = props;
  return createElement(
    'aside',
    { className: 'session-list', 'data-testid': 'session-list' },
    createElement(
      'header',
      { className: 'session-list__head' },
      createElement('h2', null, '会话'),
      createElement(
        'button',
        { type: 'button', onClick: props.onCreate, disabled: busy },
        '新建',
      ),
      createElement(
        'label',
        null,
        createElement('input', {
          type: 'checkbox',
          checked: showArchived,
          onChange: () => props.onToggleArchived?.(),
        }),
        '显示归档',
      ),
    ),
    sessions.length === 0
      ? createElement('p', { className: 'session-list__empty' }, '还没有会话')
      : createElement(
          'ul',
          { className: 'session-list__items' },
          ...sessions.map((session) =>
            createElement(
              'li',
              {
                key: session.id,
                className: [
                  'session-item',
                  session.id === activeId ? 'is-active' : '',
                  session.pinned ? 'is-pinned' : '',
                  session.archived ? 'is-archived' : '',
                ]
                  .filter(Boolean)
                  .join(' '),
                'data-session-id': session.id,
                draggable: Boolean(props.onOpenSplit),
                onDragStart: props.onOpenSplit
                  ? (event: { dataTransfer?: { setData: (type: string, value: string) => void; effectAllowed: string } }) => {
                      event.dataTransfer?.setData('application/x-daex-session', JSON.stringify({ sessionId: session.id }));
                      event.dataTransfer?.setData('text/plain', session.id);
                      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copyMove';
                    }
                  : undefined,
              },
              createElement(
                'button',
                { type: 'button', className: 'session-item__title', onClick: () => props.onSelect?.(session.id) },
                session.pinned ? '📌 ' : '',
                session.title,
                createElement('span', { className: 'session-item__count' }, ` (${session.messageCount})`),
              ),
              createElement(
                'div',
                { className: 'session-item__actions' },
                props.onOpenSplit
                  ? createElement(
                      'button',
                      {
                        type: 'button',
                        title: '在分屏中打开',
                        onClick: (event: { stopPropagation?: () => void }) => {
                          event.stopPropagation?.();
                          props.onOpenSplit?.(session.id);
                        },
                      },
                      '分屏打开',
                    )
                  : null,
                createElement(
                  'button',
                  {
                    type: 'button',
                    title: '重命名',
                    onClick: () => {
                      const title = globalThis.prompt?.('重命名会话', session.title);
                      if (title) props.onRename?.(session.id, title);
                    },
                  },
                  '改名',
                ),
                createElement(
                  'button',
                  { type: 'button', onClick: () => props.onPin?.(session.id, !session.pinned) },
                  session.pinned ? '取消置顶' : '置顶',
                ),
                createElement(
                  'button',
                  { type: 'button', onClick: () => props.onArchive?.(session.id, !session.archived) },
                  session.archived ? '恢复' : '归档',
                ),
                createElement(
                  'button',
                  { type: 'button', onClick: () => props.onExport?.(session.id, 'md') },
                  'MD',
                ),
                createElement(
                  'button',
                  { type: 'button', onClick: () => props.onExport?.(session.id, 'json') },
                  'JSON',
                ),
                createElement(
                  'button',
                  { type: 'button', onClick: () => props.onDelete?.(session.id) },
                  '删除',
                ),
              ),
            ),
          ),
        ),
    notice ? createElement('p', { className: 'session-list__notice' }, notice) : null,
  );
}