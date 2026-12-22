import { fetchWithSession } from '../../lib/session-fetch.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createApiClient, defaultToken, toast } from '../../lib/api.ts';
import { copyToClipboard } from '../../lib/clipboard.ts';
import { encodeFile } from '../../lib/encode-file.ts';
import type { ChatAttachment } from './chatStore.ts';

const MAX_BYTES = 50 * 1024 * 1024;
const MAX_ATTACHMENTS = 20;
const IMAGES = /\.(png|jpe?g|gif|webp)$/i;
const VIDEOS = /\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpg|mpeg|3gp|mts|m2ts|ogv)$/i;
const DOCUMENTS = /\.(txt|md|markdown|mdx|pdf|docx|csv|tsv|json|jsonl|ya?ml|toml|ini|log|html?|xml|rst|tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|kts|c|h|cpp|hpp|cs|rb|php|swift|sh|ps1|sql|s?css|vue|svelte)$/i;

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/x-png': 'png',
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/pjpeg': 'jpg',
  'image/gif': 'gif', 'image/webp': 'webp',
};

export function hasTransferredFiles(data: DataTransfer | null | undefined): boolean {
  if (!data) return false;
  if (data.files && data.files.length > 0) return true;
  if (data.types && Array.from(data.types).some(type => type === 'Files' || type === 'application/x-moz-file')) return true;
  return Array.from(data.items ?? []).some(item => item.kind === 'file');
}

export function transferredChatFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const fromFiles = data.files && data.files.length ? Array.from(data.files) : [];
  if (fromFiles.length) return fromFiles;
  return Array.from(data.items ?? []).flatMap(item => {
    const file = item.kind === 'file' ? item.getAsFile() : null;
    return file ? [file] : [];
  });
}

type DesktopAttachmentBridge = {
  localFilePath?: (file: File) => string;
  copyImage?: (bytes: Uint8Array) => Promise<boolean>;
};
function desktopAttachments(): DesktopAttachmentBridge | undefined {
  return typeof window === 'undefined' ? undefined : (window as unknown as { daexDesktop?: DesktopAttachmentBridge }).daexDesktop;
}
function localVideoPath(file: File, allowLocal: boolean): string | undefined {
  if (!allowLocal || !VIDEOS.test(file.name)) return undefined;
  try { return desktopAttachments()?.localFilePath?.(file) || undefined; }
  catch { return undefined; }
}
export async function encodeChatFile(file: File, allowLocal: boolean) {
  const localPath = localVideoPath(file, allowLocal);
  if (localPath) return { name: file.name, localPath };
  if (!file.size || file.size > MAX_BYTES) throw new Error('上传附件不能超过 50 MB；本机视频请选择磁盘上的原文件。');
  return encodeFile(file);
}

export function useChatAttachments(key: string, drafts: Map<string, File[]>, allowLocalVideo = false, allowRemoteFiles = false) {
  const files = drafts.get(key) ?? [];
  const [, refresh] = useState(0);
  const [failure, setFailure] = useState<{ key: string; message: string }>();
  const error = failure?.key === key ? failure.message : '';
  const setError = (message: string) => setFailure(message ? { key, message } : undefined);
  const setFiles = (next: File[]) => {
    if (next.length) drafts.set(key, next);
    else drafts.delete(key);
    refresh(value => value + 1);
  };
  const input = useRef<HTMLInputElement>(null);

  const choose = (incoming: FileList | File[]): boolean => {
    const current = drafts.get(key) ?? [];
    const selected = Array.from(incoming, file => {
      const mime = (file.type || '').split(';')[0]?.trim().toLowerCase() ?? '';
      const extension = IMAGE_EXTENSIONS[mime];
      const normalizedType = extension === 'jpg' ? 'image/jpeg' : extension ? `image/${extension}` : file.type;
      return extension && !IMAGES.test(file.name)
        ? new File([file], '剪贴板图片.' + extension, { type: normalizedType, lastModified: file.lastModified })
        : file;
    });
    if (!selected.length) return false;
    const unsupported = !allowLocalVideo && !allowRemoteFiles && selected.find((file) => !DOCUMENTS.test(file.name) && !IMAGES.test(file.name) && !VIDEOS.test(file.name));
    if (unsupported) {
      setError(`不支持此附件格式：${unsupported.name}`);
      return false;
    }
    if (current.length + selected.length > MAX_ATTACHMENTS || selected.some((file) => file.size === 0 || (file.size > MAX_BYTES && !localVideoPath(file, allowLocalVideo)))) {
      setError(`每条消息最多添加 ${MAX_ATTACHMENTS} 个附件，上传文件不能超过 50 MB；本机视频可直接选择原文件`);
      return false;
    }
    setError('');
    setFiles([...current, ...selected]);
    return true;
  };

  function reset() {
    setFiles([]);
    setError('');
  }

  return {
    files, error, choose, reset, fail: setError,
    picker: <input ref={input} type="file" multiple hidden aria-label="选择图片或文件"
      accept={allowRemoteFiles ? undefined : "image/png,image/jpeg,image/gif,image/webp,video/*,.mp4,.m4v,.mov,.webm,.mkv,.avi,.wmv,.flv,.mpg,.mpeg,.3gp,.mts,.m2ts,.ogv,.pdf,.docx,.txt,.md,.csv,.json" + (allowLocalVideo ? ",.doc,.xlsx,.xls,.pptx,.ppt,.zip,.7z,.tar,.gz" : "")}
      onChange={(event) => {
        const selected = event.currentTarget.files;
        if (selected) choose(selected);
        event.currentTarget.value = '';
      }} />,
    open: () => input.current?.click(),
    remove: (index: number) => { setError(''); setFiles(files.filter((_, position) => position !== index)); },
  };
}

function attachmentRequest(url: string, signal?: AbortSignal): Promise<Response> {
  if (!url.startsWith('/api/chat/native/')) return Promise.reject(new Error('附件地址无效'));
  const token = defaultToken();
  return fetchWithSession(url, {
    signal,
    headers: { ...(token ? { 'x-daex-token': token } : {}), ...agentTeamHeaders(readCurrentTeam(localStorage)) },
  }).then((result) => {
    if (!result.ok) throw new Error('附件无法打开');
    return result;
  });
}

export async function copyImageSrcToClipboard(src: string): Promise<boolean> {
  const nativeCopy = desktopAttachments()?.copyImage;
  const browserCopy = typeof navigator !== 'undefined' && typeof navigator.clipboard?.write === 'function' && typeof ClipboardItem !== 'undefined';
  if (!nativeCopy && !browserCopy) return false;
  if (nativeCopy) {
    try {
      const response = await fetch(src);
      if (response.ok && await nativeCopy(new Uint8Array(await response.arrayBuffer()))) return true;
    } catch { /* Chromium may need to decode the format to PNG first. */ }
  }
  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('图片加载失败'));
    img.src = src;
  });
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  ctx.drawImage(img, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return false;
  if (nativeCopy) {
    try { if (await nativeCopy(new Uint8Array(await blob.arrayBuffer()))) return true; }
    catch { /* Fall back to browser clipboard when available. */ }
  }
  if (!browserCopy) return false;
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  return true;
}

const TEXT_DOCUMENT_EXT = /\.(txt|md|markdown|mdx|csv|tsv|json|jsonl|ya?ml|toml|ini|log|html?|xml|rst|tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|kts|c|h|cpp|hpp|cs|rb|php|swift|sh|ps1|sql|s?css|vue|svelte)$/i;

export async function copyDocumentBlobToClipboard(blob: Blob, name: string): Promise<'content' | 'file' | 'name' | 'failed'> {
  const mime = (blob.type || '').split(';')[0]?.trim().toLowerCase() ?? '';
  const isText = mime.startsWith('text/') ||
    ['application/json', 'application/xml', 'application/javascript', 'application/x-yaml', 'application/yaml'].includes(mime) ||
    TEXT_DOCUMENT_EXT.test(name);
  if (isText) {
    const content = await blob.text();
    return (await copyToClipboard(content)) ? 'content' : 'failed';
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined' && mime) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ [mime]: blob })]);
      return 'file';
    } catch {
      /* 浏览器剪贴板通常不支持任意二进制 MIME，降级复制文件名 */
    }
  }
  return (await copyToClipboard(name)) ? 'name' : 'failed';
}

export interface ContextMenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
}

export function AttachmentContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: readonly ContextMenuItem[];
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (event: Event) => {
      if (event.type === 'mousedown' || event.type === 'contextmenu') {
        const target = event.target as Node | null;
        if (target && menuRef.current?.contains(target)) return;
      }
      onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', close, true);
    window.addEventListener('contextmenu', close, true);
    window.addEventListener('scroll', close, true);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close, true);
      window.removeEventListener('contextmenu', close, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  if (typeof document === 'undefined') return null;
  const estWidth = 168;
  const estHeight = items.length * 32 + 12;
  const left = typeof window !== 'undefined' ? Math.max(8, Math.min(x, window.innerWidth - estWidth - 8)) : x;
  const top = typeof window !== 'undefined' ? Math.max(8, Math.min(y, window.innerHeight - estHeight - 8)) : y;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      className="chat-attachment-menu"
      onContextMenu={(event) => event.preventDefault()}
      style={{
        position: 'fixed',
        left,
        top,
        zIndex: 10050,
        minWidth: 152,
        padding: 4,
        borderRadius: 8,
        border: '1px solid var(--border, #e2e8f0)',
        background: 'var(--panel, #ffffff)',
        boxShadow: '0 10px 30px rgba(15, 23, 42, 0.18)',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
      }}
    >
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          onClick={(event) => {
            event.stopPropagation();
            onClose();
            item.onSelect();
          }}
          style={{
            display: 'flex',
            alignItems: 'center',
            width: '100%',
            padding: '6px 10px',
            border: 0,
            borderRadius: 6,
            background: 'transparent',
            color: item.danger ? '#dc2626' : 'var(--text, #0f172a)',
            fontSize: 12.5,
            textAlign: 'left',
            cursor: 'pointer',
          }}
          onMouseEnter={(event) => {
            event.currentTarget.style.background = 'color-mix(in srgb, var(--border, #e2e8f0) 55%, transparent)';
          }}
          onMouseLeave={(event) => {
            event.currentTarget.style.background = 'transparent';
          }}
        >
          {item.label}
        </button>
      ))}
    </div>,
    document.body,
  );
}

function ImageLightboxModal({ src, name, onClose }: { src: string; name: string; onClose: () => void }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleCopy = (event: React.MouseEvent) => {
    event.stopPropagation();
    void copyImageSrcToClipboard(src)
      .then((ok) => {
        setCopyState(ok ? 'copied' : 'error');
        setTimeout(() => setCopyState('idle'), 1_800);
      })
      .catch(() => {
        setCopyState('error');
        setTimeout(() => setCopyState('idle'), 1_800);
      });
  };

  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`图片预览：${name}`}
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 10000,
        background: 'rgba(15, 23, 42, 0.78)',
        backdropFilter: 'blur(2px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 28,
        cursor: 'zoom-out',
      }}
    >
      <div
        style={{
          position: 'fixed',
          top: 18,
          right: 22,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 8,
        }}
      >
        <button
          type="button"
          onClick={handleCopy}
          style={{
            height: 34,
            padding: '0 12px',
            borderRadius: 999,
            border: '1px solid rgba(255, 255, 255, 0.25)',
            background: 'rgba(15, 23, 42, 0.72)',
            color: '#fff',
            fontSize: 12.5,
            cursor: 'pointer',
          }}
        >
          {copyState === 'copied' ? '已复制图片' : copyState === 'error' ? '复制失败' : '复制图片'}
        </button>
        <button
          type="button"
          aria-label="关闭图片预览"
          onClick={(event) => {
            event.stopPropagation();
            onClose();
          }}
          style={{
            width: 34,
            height: 34,
            borderRadius: '50%',
            border: '1px solid rgba(255, 255, 255, 0.25)',
            background: 'rgba(15, 23, 42, 0.72)',
            color: '#fff',
            fontSize: 20,
            lineHeight: 1,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
          }}
        >
          ×
        </button>
      </div>
      <img
        src={src}
        alt={name}
        onClick={onClose}
        style={{
          maxWidth: '90vw',
          maxHeight: '88vh',
          objectFit: 'contain',
          borderRadius: 10,
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.5)',
          cursor: 'zoom-out',
        }}
      />
    </div>,
    document.body,
  );
}

export function DraftAttachmentItem({ file, onRemove }: { file: File; onRemove: () => void }) {
  const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(file.name);
  const [preview, setPreview] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!isImage) return;
    // A blocked preview must never unmount the pane or interrupt an active stream.
    let url: string;
    try {
      url = URL.createObjectURL(file);
    } catch {
      return;
    }
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file, isImage]);

  const copyDraftDoc = () => {
    void copyDocumentBlobToClipboard(file, file.name)
      .then((result) => {
        if (result === 'content') toast('已复制文档内容', 'info');
        else if (result === 'file') toast('已复制文档', 'info');
        else if (result === 'name') toast('该格式不支持直接复制正文，已复制文件名', 'info');
        else toast('复制失败', 'error');
      })
      .catch(() => toast('复制失败', 'error'));
  };

  if (!isImage || !preview) {
    return (
      <li
        title={`${file.name}（右键可复制）`}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setMenuPos({ x: event.clientX, y: event.clientY });
        }}
      >
        <span>{file.name}</span>
        <button type="button" aria-label={`移除 ${file.name}`} onClick={onRemove}>
          ×
        </button>
        {menuPos && (
          <AttachmentContextMenu
            x={menuPos.x}
            y={menuPos.y}
            onClose={() => setMenuPos(null)}
            items={[
              { label: '复制文档内容', onSelect: copyDraftDoc },
              {
                label: '复制文件名',
                onSelect: () => {
                  void copyToClipboard(file.name).then((ok) => {
                    if (ok) toast('已复制文件名', 'info');
                  });
                },
              },
              { label: '移除附件', onSelect: onRemove, danger: true },
            ]}
          />
        )}
      </li>
    );
  }

  return (
    <li
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setMenuPos({ x: event.clientX, y: event.clientY });
      }}
      style={{
        position: 'relative',
        padding: 0,
        border: '1px solid var(--border)',
        borderRadius: 8,
        overflow: 'hidden',
        width: 56,
        height: 56,
        background: 'var(--panel)',
      }}
    >
      <img
        src={preview}
        alt={file.name}
        title={`${file.name}（点击查看大图，右键可复制）`}
        onClick={() => setExpanded(true)}
        style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', cursor: 'zoom-in' }}
      />
      <button
        type="button"
        aria-label={`移除 ${file.name}`}
        onClick={(event) => {
          event.stopPropagation();
          onRemove();
        }}
        style={{
          position: 'absolute',
          top: 2,
          right: 2,
          width: 18,
          height: 18,
          padding: 0,
          borderRadius: '50%',
          border: 0,
          background: 'rgba(15, 17, 21, 0.72)',
          color: '#fff',
          fontSize: 12,
          lineHeight: '18px',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: 'pointer',
        }}
      >
        ×
      </button>
      {menuPos && (
        <AttachmentContextMenu
          x={menuPos.x}
          y={menuPos.y}
          onClose={() => setMenuPos(null)}
          items={[
            {
              label: '复制图片',
              onSelect: () => {
                void copyImageSrcToClipboard(preview)
                  .then((ok) => toast(ok ? '已复制图片' : '复制图片失败', ok ? 'info' : 'error'))
                  .catch(() => toast('复制图片失败', 'error'));
              },
            },
            {
              label: '复制文件名',
              onSelect: () => {
                void copyToClipboard(file.name).then((ok) => {
                  if (ok) toast('已复制文件名', 'info');
                });
              },
            },
            { label: '查看大图', onSelect: () => setExpanded(true) },
            { label: '移除图片', onSelect: onRemove, danger: true },
          ]}
        />
      )}
      {expanded && <ImageLightboxModal src={preview} name={file.name} onClose={() => setExpanded(false)} />}
    </li>
  );
}

export function ChatAttachmentView({ attachment }: { attachment: ChatAttachment }) {
  const [preview, setPreview] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [copiedImg, setCopiedImg] = useState(false);
  const [error, setError] = useState('');
  const [showImage, setShowImage] = useState(false);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const isImage = attachment.type.startsWith('image/');
  const isVideo = attachment.type.startsWith('video/');
  useEffect(() => {
    if (!isImage || !host.current) return;
    if (typeof IntersectionObserver === 'undefined') { setShowImage(true); return; }
    const watcher = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) { setShowImage(true); watcher.disconnect(); }
    }, { rootMargin: '200px' });
    watcher.observe(host.current);
    return () => watcher.disconnect();
  }, [isImage]);

  useEffect(() => {
    if (!showImage) return;
    setPreview('');
    setError('');
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void attachmentRequest(attachment.url, controller.signal)
      .then((response) => response.blob())
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setPreview(objectUrl);
      }).catch(() => { if (!controller.signal.aborted) setError('附件无法预览'); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [attachment.url, showImage]);

  const download = async () => {
    try {
      const data = await (await attachmentRequest(attachment.url)).blob();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(data);
      link.download = attachment.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
    } catch { setError('附件无法下载'); }
  };

  const copyImage = () => {
    if (!preview) return;
    void copyImageSrcToClipboard(preview)
      .then((ok) => {
        if (!ok) {
          toast('复制图片失败', 'error');
          return;
        }
        setCopiedImg(true);
        toast('已复制图片', 'info');
        setTimeout(() => setCopiedImg(false), 1_600);
      })
      .catch(() => toast('复制图片失败', 'error'));
  };

  const copyDocument = () => {
    void attachmentRequest(attachment.url)
      .then((response) => response.blob())
      .then((blob) => copyDocumentBlobToClipboard(blob, attachment.name))
      .then((result) => {
        if (result === 'content') toast('已复制文档内容', 'info');
        else if (result === 'file') toast('已复制文档', 'info');
        else if (result === 'name') toast('该格式不支持直接复制正文，已复制文件名', 'info');
        else toast('复制文档失败', 'error');
      })
      .catch(() => toast('复制文档失败', 'error'));
  };

  const copyName = () => {
    void copyToClipboard(attachment.name).then((ok) => {
      if (ok) toast('已复制文件名', 'info');
    });
  };

  const openMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setMenuPos({ x: event.clientX, y: event.clientY });
  };

  if (attachment.localPath) return <div className="chat-attachment">
    <span title={attachment.localPath}>{attachment.name} · 本机文件</span>
    <button type="button" onClick={() => void copyToClipboard(attachment.localPath!).then(ok => toast(ok ? '已复制文件路径' : '复制失败', ok ? 'info' : 'error'))}>复制路径</button>
  </div>;
  return <div className={`chat-attachment${isImage ? ' is-image' : ''}`} ref={host}>
    {isImage && preview && (
      <div style={{ position: 'relative', display: 'inline-block' }} onContextMenu={openMenu}>
        <img
          src={preview}
          alt={attachment.name}
          title="点击查看大图，右键可复制"
          onClick={() => setExpanded(true)}
          style={{
            maxWidth: attachment.output ? 'min(100%, 420px)' : 112,
            maxHeight: attachment.output ? 360 : 84,
            objectFit: attachment.output ? 'contain' : 'cover',
            borderRadius: 6,
            cursor: 'zoom-in',
            border: '1px solid var(--border, #e2e8f0)',
            display: 'block',
          }}
        />
        <button
          type="button"
          title="复制图片"
          onClick={(event) => {
            event.stopPropagation();
            copyImage();
          }}
          style={{
            position: 'absolute',
            right: 4,
            bottom: 4,
            padding: '1px 6px',
            borderRadius: 4,
            border: 0,
            background: 'rgba(15, 23, 42, 0.72)',
            color: '#fff',
            fontSize: 10.5,
            lineHeight: '16px',
            cursor: 'pointer',
          }}
        >
          {copiedImg ? '已复制' : '复制'}
        </button>
      </div>
    )}
    {expanded && preview && (
      <ImageLightboxModal src={preview} name={attachment.name} onClose={() => setExpanded(false)} />
    )}
    {isVideo && preview && (
      <video src={preview} controls preload="metadata" onError={() => setError('浏览器无法播放此格式，可使用本机播放器')} style={{ maxWidth: '100%', maxHeight: 360, borderRadius: 6 }} />
    )}
    {isVideo && !preview && !showImage && (
      <button type="button" onClick={() => setShowImage(true)}>播放视频</button>
    )}
    {!isImage && (
      <button
        type="button"
        onClick={() => void download()}
        onContextMenu={openMenu}
        title={`${attachment.name}（点击下载，右键可复制）`}
      >
        {attachment.name}
      </button>
    )}
    {attachment.outputPath && <button type="button" onClick={() => {
      void createApiClient({ onError: () => {} }).post('/api/chat/file-preview', {
        href: attachment.outputPath, ...(isVideo ? { openInSystem: true } : { revealInFolder: true }),
      }).catch(() => toast('无法打开本机文件', 'error'));
    }}>{isVideo ? '本机播放' : '打开文件夹'}</button>}
    {attachment.output && isImage && <button type="button" onClick={() => void download()}>{attachment.name} · 下载</button>}
    {menuPos && (
      <AttachmentContextMenu
        x={menuPos.x}
        y={menuPos.y}
        onClose={() => setMenuPos(null)}
        items={
          isImage
            ? [
                { label: '复制图片', onSelect: copyImage },
                { label: '复制文件名', onSelect: copyName },
                { label: '下载图片', onSelect: () => void download() },
                { label: '查看大图', onSelect: () => setExpanded(true) },
              ]
            : [
                { label: '复制文档内容', onSelect: copyDocument },
                { label: '复制文件名', onSelect: copyName },
                { label: '下载文档', onSelect: () => void download() },
              ]
        }
      />
    )}
    {error && <span role="status">{error}</span>}
  </div>;
}
