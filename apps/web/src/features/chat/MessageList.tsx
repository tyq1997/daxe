import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { renderMarkdown } from './markdown.ts';
import { ToolCard } from './ToolCard.tsx';
import type { ChatMessage } from './chatStore.ts';
import { ChatAttachmentView } from './ChatAttachments.tsx';
import { writeChatDraft } from './native-state.ts';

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

interface MessageRowProps {
  message: ChatMessage;
  showDate: boolean;
  day: string;
  copied: boolean;
  onCopy: (message: ChatMessage) => void;
  onRetry?: (messageId: string) => void;
  references?: ReadonlyArray<{ title: string; citation: string }>;
}

const MessageRow = memo(function MessageRow({
  message,
  showDate,
  day,
  copied,
  onCopy,
  onRetry,
  references,
}: MessageRowProps): ReactElement {
  const renderedBody = useMemo(() => renderMarkdown(message.content), [message.content]);
  return (
    <Fragment>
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
              {renderedBody}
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
              <button type="button" onClick={() => onCopy(message)}>
                {copied ? '已复制' : '复制'}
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
});

/** 消息列表：Markdown 渲染（按条缓存）、工具卡片、流式光标、滚动跟随与「回到底部」。 */
export const MessageList = memo(function MessageList({ messages, beforeMessages, onRetry, references, scrollKey, hasOlder, loadingOlder, onLoadOlder }: MessageListProps): ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [follow, setFollow] = useState(true);
  const followRef = useRef(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const prependAnchor = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const scrollSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingScrollTop = useRef<string | null>(null);

  const restored = useRef(false);
  useEffect(() => {
    restored.current = false;
    followRef.current = true;
    setFollow(true);
    prependAnchor.current = null;
    if (scrollKey) writeChatDraft(scrollKey, '');
  }, [scrollKey]);

  useEffect(() => () => {
    if (scrollSaveTimer.current) {
      clearTimeout(scrollSaveTimer.current);
      if (scrollKey && pendingScrollTop.current !== null) writeChatDraft(scrollKey, pendingScrollTop.current);
    }
  }, [scrollKey]);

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
      followRef.current = true;
      setFollow(true);
      element.scrollTop = element.scrollHeight;
      const raf = requestAnimationFrame(() => {
        if (followRef.current && scrollRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
      });
      return () => cancelAnimationFrame(raf);
    }
    if (followRef.current) element.scrollTop = element.scrollHeight;
  }, [messages, follow, scrollKey]);

  const handleScroll = (): void => {
    const element = scrollRef.current;
    if (!element) return;
    const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
    if (atBottom !== followRef.current) {
      followRef.current = atBottom;
      setFollow(atBottom);
    }
    if (scrollKey && restored.current) {
      pendingScrollTop.current = atBottom ? '' : String(element.scrollTop);
      if (scrollSaveTimer.current) clearTimeout(scrollSaveTimer.current);
      scrollSaveTimer.current = setTimeout(() => {
        scrollSaveTimer.current = null;
        if (pendingScrollTop.current !== null) {
          writeChatDraft(scrollKey, pendingScrollTop.current);
          pendingScrollTop.current = null;
        }
      }, 250);
    }
    if (restored.current && element.scrollTop <= 80 && hasOlder && !loadingOlder && onLoadOlder) {
      prependAnchor.current = { scrollHeight: element.scrollHeight, scrollTop: element.scrollTop };
      onLoadOlder();
    }
  };

  const copy = useCallback(async (message: ChatMessage): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(message.content);
      setCopiedId(message.id);
      setTimeout(() => setCopiedId((current) => (current === message.id ? null : current)), 1200);
    } catch {
      /* 剪贴板不可用时静默 */
    }
  }, []);

  const days = useMemo(
    () => messages.map((message) => new Date(message.createdAt).toLocaleDateString('zh-CN')),
    [messages],
  );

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
          const day = days[index] ?? '';
          const previous = index > 0 ? (days[index - 1] ?? null) : null;
          return (
            <div
              key={message.id}
              className={`message-row message-row--${message.role}${message.status === 'streaming' ? ' is-streaming' : ''}`}
              data-message-row={message.id}
              data-role={message.role}
              data-status={message.status}
            >
              <MessageRow
                message={message}
                showDate={day !== previous}
                day={day}
                copied={copiedId === message.id}
                onCopy={copy}
                onRetry={onRetry}
                references={references}
              />
            </div>
          );
        })}
      </div>
      {!follow && (
        <button
          type="button"
          className="back-to-bottom"
          onClick={() => {
            if (scrollKey) writeChatDraft(scrollKey, '');
            followRef.current = true;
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
});
