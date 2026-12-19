import { fetchWithSession } from '../../lib/session-fetch.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import { useEffect, useRef, useState } from 'react';
import { defaultToken } from '../../lib/api.ts';
import type { ChatAttachment } from './chatStore.ts';

const MAX_BYTES = 5 * 1024 * 1024;
const IMAGES = /\.(png|jpe?g|gif|webp)$/i;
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

export function useChatAttachments(key: string, drafts: Map<string, File[]>) {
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

  const choose = (incoming: FileList | File[]) => {
    const selected = Array.from(incoming, file => {
      const mime = (file.type || '').split(';')[0]?.trim().toLowerCase() ?? '';
      const extension = IMAGE_EXTENSIONS[mime];
      const normalizedType = extension === 'jpg' ? 'image/jpeg' : extension ? `image/${extension}` : file.type;
      return extension && !IMAGES.test(file.name)
        ? new File([file], '剪贴板图片.' + extension, { type: normalizedType, lastModified: file.lastModified })
        : file;
    });
    if (!selected.length) return;
    const unsupported = selected.find((file) => !DOCUMENTS.test(file.name) && !IMAGES.test(file.name));
    if (unsupported) {
      setError(`不支持此附件格式：${unsupported.name}`);
      return;
    }
    if (files.length + selected.length > 4 || selected.some((file) => file.size === 0 || file.size > MAX_BYTES)) {
      setError('每条消息最多添加 4 个附件，单个附件不能超过 5 MB');
      return;
    }
    setError('');
    setFiles([...files, ...selected]);
  };

  function reset() {
    setFiles([]);
    setError('');
  }

  return {
    files, error, choose, reset, fail: setError,
    picker: <input ref={input} type="file" multiple hidden aria-label="选择图片或文件"
      accept="image/png,image/jpeg,image/gif,image/webp,.pdf,.docx,.txt,.md,.csv,.json"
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

export function ChatAttachmentView({ attachment }: { attachment: ChatAttachment }) {
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [showImage, setShowImage] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const isImage = attachment.type.startsWith('image/');
  useEffect(() => {
    if (!isImage || !host.current) return;
    const watcher = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) { setShowImage(true); watcher.disconnect(); }
    }, { rootMargin: '200px' });
    watcher.observe(host.current);
    return () => watcher.disconnect();
  }, [isImage]);

  useEffect(() => {
    if (!showImage) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void attachmentRequest(attachment.url, controller.signal)
      .then((response) => response.blob())
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setPreview(objectUrl);
      }).catch(() => { if (!controller.signal.aborted) setError('图片无法预览'); });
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
  return <div className={`chat-attachment${isImage ? ' is-image' : ''}`} ref={host}>
    {preview && <img src={preview} alt={attachment.name} />}
    <button type="button" onClick={() => void download()} title={attachment.name}>{isImage ? '下载图片' : attachment.name}</button>
    {error && <span role="status">{error}</span>}
  </div>;
}
