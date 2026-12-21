import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactElement } from 'react';
import { createApiClient, toast } from '../../lib/api.ts';
import { copyToClipboard } from '../../lib/clipboard.ts';
import { renderMarkdown } from './markdown.ts';
import { ToolCard } from './ToolCard.tsx';
import type { ChatMessage, ChatTraceStep } from './chatStore.ts';
import { AttachmentContextMenu, ChatAttachmentView, copyImageSrcToClipboard, type ContextMenuItem } from './ChatAttachments.tsx';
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
                    <span style={{ color: 'var(--subtle)', fontWeight: 500 }}>思考 · </span>
                    {step.detail || step.label}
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
  const [filePreview, setFilePreview] = useState<{
    href: string;
    loading: boolean;
    error?: string;
    path?: string;
    name?: string;
    content?: string;
    startLine?: number | null;
    endLine?: number | null;
    truncated?: boolean;
  } | null>(null);
  const previewApi = useMemo(() => createApiClient({ onError: () => {} }), []);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);

  const openFilePreview = useCallback((fileHref: string) => {
    setFilePreview({ href: fileHref, loading: true });
    void previewApi
      .post<{ ok: boolean; path: string; name: string; content: string; startLine?: number | null; endLine?: number | null; truncated?: boolean }>(
        '/api/chat/file-preview',
        { href: fileHref },
      )
      .then((res) => {
        setFilePreview({
          href: fileHref,
          loading: false,
          path: res.path,
          name: res.name,
          content: res.content,
          startLine: res.startLine,
          endLine: res.endLine,
          truncated: res.truncated,
        });
      })
      .catch((err) => {
        setFilePreview({
          href: fileHref,
          loading: false,
          error: err instanceof Error ? err.message : '无法预览该文件',
        });
      });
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
    if (!target || target.closest('.chat-attachment')) return;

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

    const anchor = target.closest('a');
    if (anchor) {
      const fileHref = anchor.getAttribute('data-file-href') || (anchor.getAttribute('href')?.startsWith('file:') ? anchor.getAttribute('href') : null);
      if (!fileHref) return;
      event.preventDefault();
      const decodedPath = (() => {
        let raw = fileHref.split('#')[0] ?? fileHref;
        raw = raw.replace(/^file:\/\//i, '');
        try { raw = decodeURIComponent(raw); } catch { /* keep raw */ }
        return /^\/[a-zA-Z]:\//.test(raw) ? raw.slice(1) : raw;
      })();
      setContextMenu({
        x: event.clientX,
        y: event.clientY,
        items: [
          {
            label: '复制文件内容',
            onSelect: () => {
              void previewApi
                .post<{ ok: boolean; path?: string; isDirectory?: boolean; content?: string }>('/api/chat/file-preview', { href: fileHref })
                .then(async (res) => {
                  if (res.isDirectory || typeof res.content !== 'string') {
                    const ok = await copyToClipboard(res.path || decodedPath);
                    if (ok) toast('目标是目录，已复制路径', 'info');
                    return;
                  }
                  const ok = await copyToClipboard(res.content);
                  toast(ok ? '已复制文件内容' : '复制文件内容失败', ok ? 'info' : 'error');
                })
                .catch((err) => toast(err instanceof Error ? err.message : '读取文件失败', 'error'));
            },
          },
          {
            label: '复制文件路径',
            onSelect: () => {
              void copyToClipboard(decodedPath).then((ok) => {
                if (ok) toast('已复制文件路径', 'info');
              });
            },
          },
          {
            label: '预览文件',
            onSelect: () => openFilePreview(fileHref),
          },
        ],
      });
    }
  }, [openFilePreview, previewApi]);

  const openPreviewInSystem = useCallback(() => {
    if (!filePreview?.href) return;
    void previewApi
      .post('/api/chat/file-preview', { href: filePreview.href, openInSystem: true })
      .then(() => toast('已用系统默认程序打开文件', 'info'))
      .catch((err) => toast(err instanceof Error ? err.message : '打开失败', 'error'));
  }, [filePreview?.href, previewApi]);

  const revealPreviewInFolder = useCallback(() => {
    if (!filePreview?.href) return;
    void previewApi
      .post('/api/chat/file-preview', { href: filePreview.href, revealInFolder: true })
      .then(() => toast('已在文件夹中定位该文件', 'info'))
      .catch((err) => toast(err instanceof Error ? err.message : '打开文件夹失败', 'error'));
  }, [filePreview?.href, previewApi]);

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
        background: 'var(--surface, #ffffff)',
        color: 'var(--text-primary, #0f172a)',
        border: useSidePane ? undefined : '1px solid var(--border, #e2e8f0)',
        borderLeft: useSidePane ? '1px solid var(--border, #e2e8f0)' : undefined,
        boxShadow: useSidePane ? undefined : '0 24px 60px rgba(0, 0, 0, 0.25)',
        overflow: 'hidden',
      }}
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          padding: '10px 14px',
          borderBottom: '1px solid var(--border, #e2e8f0)',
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
            <small style={{ color: 'var(--text-muted, #64748b)', display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={filePreview.path}>
              {filePreview.path}
            </small>
          )}
        </div>
        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
          {filePreview.path && (
            <button
              type="button"
              className="lw-secondary"
              style={{ padding: '3px 8px', fontSize: 12 }}
              onClick={() => {
                void copyToClipboard(filePreview.path!).then((ok) => {
                  if (ok) toast('已复制文件路径', 'info');
                });
              }}
            >
              复制
            </button>
          )}
          <button type="button" className="lw-secondary" style={{ padding: '3px 8px', fontSize: 12 }} onClick={revealPreviewInFolder}>
            在文件夹中打开
          </button>
          <button type="button" className="lw-primary" style={{ padding: '3px 8px', fontSize: 12 }} onClick={openPreviewInSystem}>
            本地打开
          </button>
          <button type="button" className="lw-secondary" style={{ padding: '3px 8px', fontSize: 12 }} onClick={() => setFilePreview(null)}>
            ×
          </button>
        </div>
      </header>
      <div style={{ flex: 1, overflow: 'auto', padding: 12, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 12, lineHeight: 1.55 }}>
        {filePreview.loading && <p>正在读取文件内容…</p>}
        {filePreview.error && <p style={{ color: '#dc2626' }}>{filePreview.error}</p>}
        {!filePreview.loading && !filePreview.error && (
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
                    borderLeft: highlighted ? '3px solid #2563eb' : '3px solid transparent',
                  }}
                >
                  <span style={{ minWidth: 34, textAlign: 'right', color: '#94a3b8', userSelect: 'none' }}>{lineNo}</span>
                  <span style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{line || ' '}</span>
                </div>
              );
            })}
            {filePreview.truncated && (
              <p style={{ marginTop: 10, color: '#64748b' }}>（文件超过 64 KB，已截断预览；可点击「本地打开」查看完整内容）</p>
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
