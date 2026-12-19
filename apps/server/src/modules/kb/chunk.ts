import { createHash } from 'node:crypto';
import type { ChunkOptions } from '@daex/core';

export interface Chunk {
  ordinal: number;
  text: string;
  charCount: number;
  contentHash: string;
}

export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { maxChars: 800, overlapChars: 80 };

export function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 分块：优先在段落边界断开，段落过长再按窗口切，窗口之间保留 overlap。
 *
 * 为什么不用固定窗口：Markdown/文档的语义单位是段落，硬切会把一句话劈成两半，
 * 检索出来读着断头。段落优先能显著提升召回质量，代价是实现复杂一点。
 */
export function chunkText(text: string, options: ChunkOptions = DEFAULT_CHUNK_OPTIONS): Chunk[] {
  const maxChars = Math.max(100, options.maxChars);
  const overlap = Math.max(0, Math.min(options.overlapChars, maxChars - 1));
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (normalized.length === 0) return [];

  const paragraphs = normalized.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: Chunk[] = [];
  let buffer = '';

  const push = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    chunks.push({
      ordinal: chunks.length,
      text: trimmed,
      charCount: trimmed.length,
      contentHash: hashText(trimmed),
    });
  };

  for (const paragraph of paragraphs) {
    // 段落本身超长：先把 buffer 冲掉，再按窗口切这一段落。
    if (paragraph.length > maxChars) {
      if (buffer) {
        push(buffer);
        buffer = '';
      }
      let start = 0;
      while (start < paragraph.length) {
        const end = Math.min(start + maxChars, paragraph.length);
        push(paragraph.slice(start, end));
        if (end >= paragraph.length) break;
        start = end - overlap;
      }
      continue;
    }

    if (buffer.length + paragraph.length + 2 <= maxChars) {
      buffer = buffer ? `${buffer}\n\n${paragraph}` : paragraph;
      continue;
    }

    push(buffer);
    // 段落衔接处带上上一块尾部，避免答案被切断。
    const tail = overlap > 0 ? buffer.slice(Math.max(0, buffer.length - overlap)) : '';
    buffer = tail ? `${tail}\n\n${paragraph}` : paragraph;
  }

  if (buffer) push(buffer);

  // 去重：内容完全相同的块只保留第一个（同一文件里重复段落不必重复入索引）。
  const seen = new Set<string>();
  return chunks.filter((c) => {
    if (seen.has(c.contentHash)) return false;
    seen.add(c.contentHash);
    return true;
  });
}