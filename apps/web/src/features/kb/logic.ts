/** K3 纯逻辑：上传校验、状态标签、索引进度、引用片段。 */
import type { KbSource, SourceStatus } from './api.ts';

/** 与服务端 kb 提取器一致的可用类型（其余会被标 unsupported）。 */
export const ACCEPTED_EXTENSIONS = ['.md', '.markdown', '.txt', '.pdf', '.docx', '.html', '.htm', '.csv', '.json'] as const;

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

/** 上传前校验：扩展名 + 20MB；返回可读错误或 null。 */
export function validateUpload(file: { name: string; size: number }): string | null {
  const ext = extensionOf(file.name);
  if (!(ACCEPTED_EXTENSIONS as readonly string[]).includes(ext)) {
    return `不支持的文件类型 ${ext || '(无扩展名)'}：仅允许 ${ACCEPTED_EXTENSIONS.join(' / ')}`;
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return `文件超过 20 MB 限制（当前 ${(file.size / 1024 / 1024).toFixed(1)} MB）`;
  }
  return null;
}

export const STATUS_LABEL: Record<SourceStatus, string> = {
  pending: '待索引',
  indexing: '索引中',
  indexed: '已索引',
  failed: '失败',
  unsupported: '不支持',
  deleted: '已删除',
};

export function isRetryable(source: Pick<KbSource, 'status'>): boolean {
  return source.status === 'failed';
}

/** 索引进度：已索引 + 不支持 视为“已处理”，失败与待处理计入未完成。 */
export function indexProgress(sources: Array<Pick<KbSource, 'status'>>): { done: number; total: number; percent: number } {
  const total = sources.filter((source) => source.status !== 'deleted').length;
  const done = sources.filter((source) => source.status === 'indexed' || source.status === 'unsupported').length;
  return { done, total, percent: total === 0 ? 0 : Math.round((done / total) * 100) };
}

/** 引用片段：优先高亮命中词，最多 240 字符；用于右侧引用预览。 */
export function citationSnippet(body: string, query: string, maxLength = 240): string {
  const text = body.replace(/\s+/g, ' ').trim();
  if (text.length <= maxLength) return text;
  const index = query.trim() ? text.toLowerCase().indexOf(query.trim().toLowerCase()) : -1;
  const start = index > 40 ? index - 40 : 0;
  return `${start > 0 ? '…' : ''}${text.slice(start, start + maxLength)}…`;
}

/** 源文件名（服务端存的是完整路径）。 */
export function sourceName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts.at(-1) ?? path;
}

/** 上传队列聚合：成功/失败/进行中数量，用于顶部提示。 */
export function uploadSummary(results: Array<{ ok: boolean }>): { ok: number; failed: number } {
  return results.reduce(
    (acc, item) => ({ ok: acc.ok + (item.ok ? 1 : 0), failed: acc.failed + (item.ok ? 0 : 1) }),
    { ok: 0, failed: 0 },
  );
}

/** 只在有权限的集合里选 active；active 不可见时退回第一个可见集合。 */
export function pickVisibleActive<T extends { id: string }>(
  visible: T[],
  activeId: string | null,
): { active: T | null; nextActiveId: string | null } {
  const matched = visible.find((item) => item.id === activeId) ?? null;
  if (matched) return { active: matched, nextActiveId: matched.id };
  const fallback = visible[0] ?? null;
  return { active: fallback, nextActiveId: fallback?.id ?? null };
}

export interface CitationLocation {
  sourcePath?: string;
  page?: number;
  charOffset?: number;
}

/** 引用定位文案：文件 · 第 N 页 · 偏移 M（缺省项省略）。 */
export function citationLocation(
  hit: CitationLocation & { title?: string },
): string {
  const parts: string[] = [];
  if (hit.sourcePath) parts.push(sourceName(hit.sourcePath));
  else if (hit.title) parts.push(hit.title);
  if (typeof hit.page === 'number') parts.push(`第 ${hit.page} 页`);
  if (typeof hit.charOffset === 'number') parts.push(`偏移 ${hit.charOffset}`);
  return parts.join(' · ');
}
