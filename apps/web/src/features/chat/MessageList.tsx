import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactElement } from 'react';
import { createApiClient, toast } from '../../lib/api.ts';
import { copyToClipboard } from '../../lib/clipboard.ts';
import { localFilePath } from './file-links.ts';
import { renderMarkdown } from './markdown.ts';
import { ToolCard } from './ToolCard.tsx';
import type { ChatMessage, ChatTraceStep } from './chatStore.ts';
import { AttachmentContextMenu, ChatAttachmentView, copyImageSrcToClipboard, type ContextMenuItem } from './ChatAttachments.tsx';
import { writeChatDraft } from './native-state.ts';

interface FilePreview {
  href: string;
  loading: boolean;
  error?: string;
  path?: string;
  name?: string;
  content?: string;
  isDirectory?: boolean;
  binary?: boolean;
  startLine?: number | null;
  endLine?: number | null;
  truncated?: boolean;
}

async function copyWithNotice(value: string, label: string) {
  const ok = await copyToClipboard(value);
  toast(ok ? '已复制' + label : '复制失败，请选中文字后按 Ctrl+C 或 ⌘C', ok ? 'info' : 'error');
}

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
  /** 当前窗格分屏模式：'1' 单屏默认右侧展开文件预览，'2'/'4' 多屏默认弹窗预览。 */
  splitMode?: '1' | '2' | '4';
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

function traceIcon(step: ChatTraceStep): string {
  if (step.kind === 'thinking') return '💭';
  if (step.toolName === 'read_file') return '📄';
  if (step.toolName === 'edit_file' || step.toolName === 'write_file') return '✏️';
  if (step.toolName === 'run_command') return '⚡';
  if (step.toolName === 'search_files') return '🔎';
  if (step.toolName === 'search_web') return '🌐';
  if (step.toolName === 'call_mcp_tool') return '🔌';
  return '🔧';
}

function summarizeTraceHeadline(trace: readonly ChatTraceStep[], streaming: boolean): string {
  const actions: string[] = [];
  const pushUnique = (label: string) => {
    if (!actions.includes(label)) actions.push(label);
  };
  for (const step of trace) {
    if (step.kind !== 'tool') continue;
    if (step.toolName === 'run_command') pushUnique('执行了命令');
    else if (step.toolName === 'search_files') pushUnique('已搜索代码');
    else if (step.toolName === 'read_file') pushUnique('已读取文件');
    else if (step.toolName === 'edit_file' || step.toolName === 'write_file') pushUnique('已修改文件');
    else if (step.toolName === 'search_web') pushUnique('已搜索网页');
    else if (step.toolName === 'call_mcp_tool') pushUnique('已调用工具');
    else pushUnique('已调用工具');
  }
  const activeStep = [...trace].reverse().find((step) => step.status === 'running');
  if (streaming) {
    if (activeStep?.kind === 'tool') {
      return actions.length ? `${actions.slice(0, 3).join('，')}，正在${activeStep.label}` : `正在${activeStep.label}`;
    }
    if (activeStep?.kind === 'thinking') {
      return actions.length ? `${actions.slice(0, 3).join('，')}，正在思考下一步` : '正在思考中…';
    }
    return actions.length ? `${actions.slice(0, 3).join('，')}，执行中…` : '⚡ 正在执行';
  }
  return actions.length ? actions.slice(0, 4).join('，') : '思考与执行过程';
}

function AssistantTraceBlock({ trace, streaming }: { trace: readonly ChatTraceStep[]; streaming: boolean }): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const lastStep = trace[trace.length - 1];
  const traceSignature = `${trace.length}:${lastStep?.id ?? ''}:${lastStep?.status ?? ''}:${lastStep?.detail?.length ?? 0}`;
  useEffect(() => {
    if (!expanded || !streaming || !stickToBottomRef.current) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [expanded, streaming, traceSignature]);

  const thinkCount = trace.filter((s) => s.kind === 'thinking').length;
  const toolCount = trace.filter((s) => s.kind === 'tool').length;
  const summaryParts = [
    thinkCount > 0 ? `${thinkCount} 次思考` : '',
    toolCount > 0 ? `${toolCount} 项操作` : '',
  ].filter(Boolean);
  const headline = summarizeTraceHeadline(trace, streaming);

  return (
    <div
      className="chat-trace"
      style={{
        marginBottom: 8,
        borderRadius: 9,
        border: '1px solid var(--border)',
        background: 'color-mix(in srgb, var(--bg) 70%, var(--panel))',
        overflow: 'hidden',
        width: '100%',
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          width: '100%',
          padding: '6px 10px',
          border: 0,
          background: 'transparent',
          color: 'var(--muted)',
          fontSize: 12,
          fontWeight: 500,
          textAlign: 'left',
          cursor: 'pointer',
        }}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{headline}</span>
        {summaryParts.length > 0 && (
          <span style={{ color: 'var(--subtle)', fontWeight: 400, flexShrink: 0 }}>· {summaryParts.join(' · ')}</span>
        )}
        <span style={{ marginLeft: 'auto', fontSize: 11, flexShrink: 0 }}>{expanded ? '▾' : '▸'}</span>
      </button>
      {expanded && (
        <div
          ref={bodyRef}
          className="chat-trace__body"
          onScroll={(event) => {
            const el = event.currentTarget;
            stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
          }}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: '4px 10px 8px',
            borderTop: '1px solid color-mix(in srgb, var(--border) 65%, transparent)',
            fontSize: 12,
            maxHeight: 'min(280px, 40vh)',
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            scrollbarWidth: 'thin',
          }}
        >
          {trace.map((step, i) => (
            <div key={step.id ?? i} style={{ display: 'flex', alignItems: 'flex-start', gap: 6, lineHeight: 1.5 }}>
              <span style={{ flex: 'none', fontSize: 12 }}>{traceIcon(step)}</span>
              <div style={{ minWidth: 0, flex: 1 }}>
                {step.kind === 'thinking' ? (
                  <div style={{ color: 'var(--muted)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                    {step.detail?.trim() || (step.label && step.label !== '思考') ? (
                      <>
                        <span style={{ color: 'var(--subtle)', fontWeight: 500 }}>思考 · </span>
                        {step.detail?.trim() || step.label}
                      </>
                    ) : streaming && step.status === 'running' ? '正在思考…' : '未收到思考摘要'}
                  </div>
                ) : (
                  <>
                    <div style={{ color: step.status === 'error' ? '#dc2626' : 'var(--text)', fontWeight: 500, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span>{step.label}</span>
                      {step.status === 'running' && (
                        <span style={{ fontSize: 11, color: '#2563eb', fontWeight: 400 }}>运行中…</span>
                      )}
                      {step.status === 'error' && (
                        <span style={{ fontSize: 11, color: '#dc2626', fontWeight: 400 }}>失败</span>
                      )}
                    </div>
                    {step.detail && (
                      <div
                        style={{
                          color: 'var(--subtle)',
                          fontSize: 11,
                          fontFamily: 'var(--font-mono)',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-all',
                          marginTop: 1,
                        }}
                      >
                        {step.detail}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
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
            {message.role === 'assistant' && message.trace && message.trace.length > 0 && (
              <AssistantTraceBlock trace={message.trace} streaming={message.status === 'streaming'} />
            )}
            {(message.content || message.status !== 'streaming' || !message.trace?.length) && (
              <div className="chat-message__body">
                {renderedBody}
                {message.status === 'streaming' && !message.content && !message.trace?.length && (
                  <span className="chat-message__thinking-inline" role="status">
                    正在思考中…
                  </span>
                )}
                {message.status === 'streaming' && (
                  <span className="streaming-cursor" aria-label="生成中">
                    ▍
                  </span>
                )}
              </div>
            )}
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
              <p className="chat-message__notice">{message.error || '已停止生成'}</p>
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
export const MessageList = memo(function MessageList({ messages, beforeMessages, onRetry, references, scrollKey, hasOlder, loadingOlder, onLoadOlder, splitMode = '1' }: MessageListProps): ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [follow, setFollow] = useState(true);
  const followRef = useRef(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [filePreview, setFilePreview] = useState<FilePreview | null>(null);
  const previewApi = useMemo(() => createApiClient({ onError: () => {} }), []);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);

  const openFilePreview = useCallback((href: string) => {
    const loading = { href, loading: true };
    setFilePreview(loading);
    void previewApi.post<FilePreview>('/api/chat/file-preview', { href })
      .then(res => setFilePreview(current => current === loading ? { ...res, href, loading: false } : current))
      .catch(err => setFilePreview(current => current === loading ? {
        href, loading: false, error: err instanceof Error ? err.message : '无法预览该文件',
      } : current));
  }, [previewApi]);

  const fileAction = useCallback((href: string, action: 'openInSystem' | 'revealInFolder') => {
    void previewApi.post('/api/chat/file-preview', { href, [action]: true })
      .catch(err => toast(err instanceof Error ? err.message : '打开失败', 'error'));
  }, [previewApi]);

  const handleLinkClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as HTMLElement | null)?.closest('a');
    if (!anchor) return;
    const fileHref = anchor.getAttribute('data-file-href') || (anchor.getAttribute('href')?.startsWith('file:') ? anchor.getAttribute('href') : null);
    if (fileHref) {
      event.preventDefault();
      event.stopPropagation();
      openFilePreview(fileHref);
      return;
    }
    const href = anchor.getAttribute('href');
    if (href && /^https?:\/\//i.test(href)) {
      event.preventDefault();
      window.open(href, '_blank', 'noopener,noreferrer');
    }
  }, [openFilePreview]);

  const handleContextMenu = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (event.defaultPrevented || !target || target.closest('.chat-attachment, textarea, input, [contenteditable]')) return;

    const img = target.closest('img');
    if (img && target.closest('.chat-message__body')) {
      const src = img.currentSrc || img.src;
      if (!src) return;
      event.preventDefault();
      setContextMenu({
        x: event.clientX,
        y: event.clientY,
        items: [
          {
            label: '复制图片',
            onSelect: () => {
              void copyImageSrcToClipboard(src)
                .then((ok) => toast(ok ? '已复制图片' : '复制图片失败', ok ? 'info' : 'error'))
                .catch(() => toast('复制图片失败', 'error'));
            },
          },
          {
            label: '复制图片链接',
            onSelect: () => {
              void copyToClipboard(src).then((ok) => {
                if (ok) toast('已复制图片链接', 'info');
              });
            },
          },
        ],
      });
      return;
    }

    const selection = window.getSelection();
    const selected = selection?.anchorNode && event.currentTarget.contains(selection.anchorNode)
      ? selection.toString() : '';
    const items: ContextMenuItem[] = [];
    if (selected) items.push({ label: '复制选中文字', onSelect: () => void copyWithNotice(selected, '选中文字') });
    const anchor = target.closest('a');
    const href = anchor?.getAttribute('data-file-href');
    if (href) {
      items.push(
        { label: '预览文件', onSelect: () => openFilePreview(href) },
        { label: '本地打开', onSelect: () => fileAction(href, 'openInSystem') },
        { label: '在文件夹中显示', onSelect: () => fileAction(href, 'revealInFolder') },
        { label: '复制文件路径', onSelect: () => void copyWithNotice(localFilePath(href), '文件路径') },
        { label: '复制文件内容', onSelect: () => {
          void previewApi.post<FilePreview>('/api/chat/file-preview', { href })
            .then(res => {
              if (res.isDirectory || res.binary || typeof res.content !== 'string') {
                toast('仅支持复制文本文件的内容，请使用「复制文件路径」');
              } else if (res.truncated) {
                toast('预览不完整，请在本地打开文件后复制全文');
              } else {
                void copyWithNotice(res.content, '文件内容');
              }
            })
            .catch(err => toast(err instanceof Error ? err.message : '读取文件失败'));
        } },
      );
    } else {
      if (anchor?.href) items.push({ label: '复制链接', onSelect: () => void copyWithNotice(anchor.href, '链接') });
      const block = target.closest('.md-code-wrap')?.querySelector<HTMLButtonElement>('.md-copy-all');
      if (block) items.push({ label: '复制整段内容', onSelect: () => block.click() });
      const article = target.closest('[data-message-id]');
      const message = article && messages.find(m => m.id === article.getAttribute('data-message-id'));
      if (message?.content) {
        items.push({ label: '复制整条消息', onSelect: () => void copyWithNotice(message.content, '整条消息') });
      }
      const body = target.closest('.chat-message__body, .chat-file-preview-content');
      if (body) items.push({ label: '全选当前内容', onSelect: () => window.getSelection()?.selectAllChildren(body) });
    }
    if (!items.length) return;
    event.preventDefault();
    setContextMenu({ x: event.clientX, y: event.clientY, items });
  }, [messages, openFilePreview, fileAction, previewApi]);

  const lastTailIdRef = useRef<string>('');
  const prependAnchor = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const scrollSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingScrollTop = useRef<string | null>(null);

  const contentRef = useRef<HTMLDivElement>(null);
  const restored = useRef(false);
  useLayoutEffect(() => {
    restored.current = false;
    lastTailIdRef.current = '';
    followRef.current = true;
    setFollow(true);
    prependAnchor.current = null;
    setFilePreview(null);
    setContextMenu(null);
    if (scrollKey) writeChatDraft(scrollKey, '');
  }, [scrollKey]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const element = scrollRef.current;
      if (!element || prependAnchor.current) return;
      if (followRef.current) {
        element.scrollTop = element.scrollHeight;
      }
    });
    observer.observe(content);
    return () => observer.disconnect();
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
      lastTailIdRef.current = messages.at(-1)?.id ?? '';
      followRef.current = true;
      setFollow(true);
      element.scrollTop = element.scrollHeight;
      const raf = window.requestAnimationFrame(() => {
        if (followRef.current && scrollRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
      });
      const settle = setTimeout(() => {
        if (followRef.current && scrollRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
      }, 120);
      return () => {
        window.cancelAnimationFrame(raf);
        clearTimeout(settle);
      };
    }
    const tail = messages.at(-1);
    const tailId = tail?.id ?? '';
    const isNewSendAtTail = Boolean(
      tailId &&
      tailId !== lastTailIdRef.current &&
      (tail?.role === 'user' || tail?.status === 'streaming'),
    );
    lastTailIdRef.current = tailId;
    if (isNewSendAtTail) {
      followRef.current = true;
      setFollow(true);
      element.scrollTop = element.scrollHeight;
      return;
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
    if (await copyToClipboard(message.content)) {
      setCopiedId(message.id);
      setTimeout(() => setCopiedId((current) => (current === message.id ? null : current)), 1200);
    } else {
      toast('复制失败，请选中文字后按 Ctrl+C 或 ⌘C');
    }
  }, []);

  const days = useMemo(
    () => messages.map((message) => new Date(message.createdAt).toLocaleDateString('zh-CN')),
    [messages],
  );

  const previewMode = (() => {
    try { return localStorage.getItem('daex.chat.filePreviewMode') || 'auto'; } catch { return 'auto'; }
  })();
  const useSidePane = previewMode === 'side' || (previewMode === 'auto' && splitMode === '1');

  const previewCard = filePreview ? (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: useSidePane ? '44%' : 'min(880px, 94vw)',
        minWidth: useSidePane ? 320 : undefined,
        maxWidth: useSidePane ? 620 : undefined,
        height: useSidePane ? '100%' : undefined,
        maxHeight: useSidePane ? '100%' : '84vh',
        flexShrink: 0,
        borderRadius: useSidePane ? 0 : 12,
        background: 'var(--panel)',
        color: 'var(--text)',
        border: useSidePane ? undefined : '1px solid var(--border)',
        borderLeft: useSidePane ? '1px solid var(--border)' : undefined,
        boxShadow: useSidePane ? undefined : 'var(--shadow-pop)',
        overflow: 'hidden',
      }}
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 10,
          padding: '10px 14px',
          background: 'var(--panel-2)',
          borderBottom: '1px solid var(--border)',
        }}
      >
        <div style={{ minWidth: 0 }}>
          <strong style={{ display: 'block', fontSize: 13.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            📄 {filePreview.name || '文件预览'}
            {filePreview.startLine
              ? ` (L${filePreview.startLine}${filePreview.endLine && filePreview.endLine !== filePreview.startLine ? `-L${filePreview.endLine}` : ''})`
              : ''}
          </strong>
          {filePreview.path && (
            <small style={{ color: 'var(--muted)', display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={filePreview.path}>
              {filePreview.path}
            </small>
          )}
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {filePreview.path && (
            <button
              type="button"
              className="lw-secondary"
              style={{ padding: '3px 8px', fontSize: 12 }}
              onClick={() => void copyWithNotice(filePreview.path!, '文件路径')}
            >
              复制路径
            </button>
          )}
          <button type="button" className="lw-secondary" style={{ padding: '3px 8px', fontSize: 12 }} onClick={() => fileAction(filePreview.href, 'revealInFolder')}>
            在文件夹中打开
          </button>
          <button type="button" className="lw-primary" style={{ padding: '3px 8px', fontSize: 12 }} onClick={() => fileAction(filePreview.href, 'openInSystem')}>
            本地打开
          </button>
          <button type="button" className="lw-secondary" style={{ padding: '3px 8px', fontSize: 12 }} onClick={() => setFilePreview(null)}>
            ×
          </button>
        </div>
      </header>
      <div key={filePreview.href} className="chat-file-preview-content" style={{ flex: 1, overflow: 'auto', padding: 12, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 12, lineHeight: 1.55 }}>
        {filePreview.loading && <p>正在读取文件内容…</p>}
        {filePreview.error && <p style={{ color: 'var(--danger)' }}>{filePreview.error}</p>}
        {filePreview.binary && <p>此文件无法以纯文本预览，请选择「本地打开」或「在文件夹中打开」。</p>}
        {filePreview.isDirectory && <p>这是一个文件夹，请选择「本地打开」。</p>}
        {!filePreview.loading && !filePreview.error && !filePreview.binary && !filePreview.isDirectory && (
          <>
            {(filePreview.content ?? '').split(/\r?\n/).map((line, idx) => {
              const lineNo = idx + 1;
              const highlighted = Boolean(
                filePreview.startLine &&
                  lineNo >= filePreview.startLine &&
                  lineNo <= (filePreview.endLine ?? filePreview.startLine),
              );
              return (
                <div
                  key={lineNo}
                  style={{
                    display: 'flex',
                    gap: 10,
                    padding: '0 6px',
                    background: highlighted ? 'rgba(59, 130, 246, 0.14)' : undefined,
                    borderLeft: highlighted ? '3px solid var(--focus-ring)' : '3px solid transparent',
                  }}
                >
                  <span style={{ minWidth: 34, textAlign: 'right', color: 'var(--subtle)', userSelect: 'none' }}>{lineNo}</span>
                  <span style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{line || ' '}</span>
                </div>
              );
            })}
            {filePreview.truncated && (
              <p style={{ marginTop: 10, color: 'var(--muted)' }}>（文件超过 64 KB，已截断预览；可点击「本地打开」查看完整内容）</p>
            )}
          </>
        )}
      </div>
    </div>
  ) : null;

  return (
    <div
      className="message-list"
      onClick={handleLinkClick}
      onContextMenu={handleContextMenu}
      style={useSidePane && filePreview ? { display: 'flex', flexDirection: 'row', minHeight: 0 } : undefined}
    >
      <div
        style={useSidePane && filePreview ? { position: 'relative', flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 } : { display: 'contents' }}
      >
        <div
          className="message-list__scroll"
          ref={scrollRef}
          onScroll={handleScroll}
          data-follow={follow}
          role="log"
          aria-live="polite"
        >
          <div ref={contentRef} className="message-list__content">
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
      {useSidePane && previewCard}
      {!useSidePane && previewCard && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="文件预览"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            background: 'rgba(15, 23, 42, 0.45)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 20,
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setFilePreview(null);
          }}
        >
          {previewCard}
        </div>
      )}
      {contextMenu && (
        <AttachmentContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenu.items}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
});
