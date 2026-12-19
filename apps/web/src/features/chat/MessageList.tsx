import { Fragment, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { renderMarkdown } from './markdown.ts';
import { ToolCard } from './ToolCard.tsx';
import type { ChatMessage } from './chatStore.ts';
import { ChatAttachmentView } from './ChatAttachments.tsx';
import { readChatDraft, writeChatDraft } from './native-state.ts';

export interface MessageListProps {
  messages: readonly ChatMessage[];
  beforeMessages?: ReactElement;
  scrollKey?: string;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  onRetry?: (messageId: string) => void;
  /** TAN-9899：RAG 引用（[n] 编号渲染在助手回答内）。 */
  references?: ReadonlyArray<{ title: string; citation: string }>;
}

/** 消息列表：Markdown 渲染、工具卡片、流式光标、滚动跟随与「回到底部」。 */
export function MessageList({ messages, beforeMessages, onRetry, references, scrollKey, hasOlder, loadingOlder, onLoadOlder }: MessageListProps): ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [follow, setFollow] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const prependAnchor = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);

  const restored = useRef(false);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || !messages.length) return;
    if (prependAnchor.current) {
      const delta = element.scrollHeight - prependAnchor.current.scrollHeight;
      if (delta > 0) {
        element.scrollTop = prependAnchor.current.scrollTop + delta;
        prependAnchor.current = null;
        return;
      }
    }
    if (!restored.current) {
      restored.current = true;
      const saved = scrollKey ? readChatDraft(scrollKey) : '';
      if (saved) {
        element.scrollTop = Number(saved);
        setFollow(false);
        return;
      }
    }
    if (follow) element.scrollTop = element.scrollHeight;
  }, [messages, follow, scrollKey]);

  const handleScroll = (): void => {
    const element = scrollRef.current;
    if (!element) return;
    const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
    setFollow(atBottom);
    if (scrollKey && restored.current) writeChatDraft(scrollKey, atBottom ? '' : String(element.scrollTop));
    if (restored.current && element.scrollTop <= 80 && hasOlder && !loadingOlder && onLoadOlder) {
      prependAnchor.current = { scrollHeight: element.scrollHeight, scrollTop: element.scrollTop };
      onLoadOlder();
    }
  };

  const copy = async (message: ChatMessage): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(message.content);
      setCopiedId(message.id);
      setTimeout(() => setCopiedId((current) => (current === message.id ? null : current)), 1200);
    } catch {
      /* 剪贴板不可用时静默 */
    }
  };

  return (
    <div className="message-list">
      <div
        className="message-list__scroll"
        ref={scrollRef}
        onScroll={handleScroll}
        data-follow={follow}
        role="log"
        aria-live="polite"
      >
        {beforeMessages}
        {messages.map((message, index) => {
          const day = new Date(message.createdAt).toLocaleDateString('zh-CN');
          const previous = index > 0 ? new Date(messages[index - 1]!.createdAt).toLocaleDateString('zh-CN') : null;
          const showDate = day !== previous;
          return (
          <Fragment key={message.id}>
          {showDate ? <div className="message-date-sep" data-testid="message-date-sep">{day}</div> : null}
          <article
            className={`chat-message chat-message--${message.role} is-${message.status}`}
            data-message-id={message.id}
            data-status={message.status}
          >
            {message.role === 'tool' && message.tool ? (
              <ToolCard tool={message.tool} />
            ) : (
              <>
                {message.attachments?.length ? <div className="chat-message__attachments">
                  {message.attachments.map((attachment) => <ChatAttachmentView key={attachment.url} attachment={attachment} />)}
                </div> : null}
                <div className="chat-message__body">
                  {renderMarkdown(message.content)}
                  {message.status === 'streaming' && (
                    <span className="streaming-cursor" aria-label="生成中">
                      ▍
                    </span>
                  )}
                </div>
                {!!message.missingImages && <p className="chat-message__notice">
                  {message.missingImages === 1 ? '附件图片暂不可用' : `${message.missingImages} 张附件图片暂不可用`}
                </p>}
                {message.role === 'assistant' && references && references.length > 0 && (
                  <div className="chat-message__citations" data-testid="message-citations">
                    {references.map((reference, index) => (
                      <span key={`${reference.title}-${reference.citation}`} className="chat-citation">
                        [{index + 1}] {reference.title}
                        {reference.citation ? <code>{reference.citation}</code> : null}
                      </span>
                    ))}
                  </div>
                )}
                {message.status === 'canceled' && (
                  <p className="chat-message__notice">已停止生成</p>
                )}
                {message.status === 'error' && (
                  <p className="chat-message__error">{message.error ?? '生成失败'}</p>
                )}
                <div className="chat-message__actions">
                  <button type="button" onClick={() => void copy(message)}>
                    {copiedId === message.id ? '已复制' : '复制'}
                  </button>
                  {(message.status === 'error' || message.status === 'canceled') && onRetry && (
                    <button type="button" onClick={() => onRetry(message.id)}>
                      重试
                    </button>
                  )}
                </div>
              </>
            )}
          </article>
          </Fragment>
          );
        })}
      </div>
      {!follow && (
        <button
          type="button"
          className="back-to-bottom"
          onClick={() => {
            if (scrollKey) writeChatDraft(scrollKey, '');
            setFollow(true);
            const element = scrollRef.current;
            if (element) element.scrollTop = element.scrollHeight;
          }}
        >
          回到底部
        </button>
      )}
    </div>
  );
}
