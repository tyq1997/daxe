import { ChatCodeBlock } from './ChatCodeBlock.ts';
import { localFileHref } from './file-links.ts';
import type { ReactNode } from 'react';
import { sanitizeHtml } from '../../lib/markdown.ts';
import { createElement, Fragment } from 'react';

type Align = 'left' | 'center' | 'right' | undefined;

const TABLE_SEP_RE = /^\s*\|?(\s*:?-{1,}:?\s*\|)+\s*:?-{1,}:?\s*\|?\s*$|^\s*\|?\s*:?-{1,}:?\s*\|?\s*$/;
const HR_RE = /^\s{0,3}(?:-\s*){3,}$|^\s{0,3}(?:\*\s*){3,}$|^\s{0,3}(?:_\s*){3,}$/;
const UL_RE = /^(\s*)([-*+])\s+(.*)$/;
const OL_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})([^\s`~]*)\s*$/;

function isTableStart(lines: readonly string[], index: number): boolean {
  const header = lines[index] ?? '';
  const sep = lines[index + 1] ?? '';
  if (!header.includes('|') || !sep.includes('|')) return false;
  if (!TABLE_SEP_RE.test(sep)) return false;
  return splitRow(header).length > 0;
}

function isBlockStart(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? '';
  if (line.trim() === '') return true;
  if (/^#{1,6}\s+/.test(line)) return true;
  if (/^\s*>\s?/.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (UL_RE.test(line) || OL_RE.test(line)) return true;
  if (isTableStart(lines, index)) return true;
  return false;
}

function parseAlignments(sepLine: string): Align[] {
  return splitRow(sepLine).map((cell) => {
    const t = cell.trim();
    const left = t.startsWith(':');
    const right = t.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return undefined;
  });
}

/**
 * 轻量 Markdown 渲染：标题、段落（保留软换行）、有序/无序/任务列表、对齐表格（含横向滚动容器）、
 * 引用块、分隔线、围栏代码（``` / ~~~）、行内代码、粗体/斜体/删除线、可点击链接与自动 URL 识别。
 *
 * 所有文本走 React 文本节点，天然转义，不做 dangerouslySetInnerHTML。
 */
export function renderMarkdown(source: string): ReactNode[] {
  // Keep literal fenced content intact for copying. React escapes it as a text node.
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let from = 0;
  function prose(to: number) {
    if (to > from) blocks.push(createElement(Fragment, { key: `prose-${from}` },
      ...renderProse(lines.slice(from, to).join('\n'))));
  }
  for (let i = 0; i < lines.length; i++) {
    const fence = FENCE_RE.exec(lines[i]!);
    if (!fence) continue;
    prose(i);
    const marker = fence[1]!;
    const close = new RegExp('^\\s*' + marker[0] + '{' + marker.length + ',}\\s*$');
    const first = ++i;
    while (i < lines.length && !close.test(lines[i]!)) i++;
    blocks.push(createElement(ChatCodeBlock, {
      key: `code-${first}`, language: fence[2] ?? '', lines: lines.slice(first, i),
    }));
    from = i + 1;
  }
  prose(lines.length);
  return blocks;
}

function renderProse(source: string): ReactNode[] {
  const safeSource = sanitizeHtml(source);
  const lines = safeSource.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let index = 0;
  let key = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';

    if (line.trim() === '') {
      index += 1;
      continue;
    }

    if (/^#{1,6}\s+/.test(line)) {
      const level = Math.min(6, (line.match(/^#+/) ?? ['#'])[0].length);
      blocks.push(
        createElement(
          `h${level}`,
          { key: `h-${key++}`, className: `md-heading md-h${level}` },
          ...renderInline(line.replace(/^#{1,6}\s+/, '')),
        ),
      );
      index += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push(createElement('hr', { key: `hr-${key++}`, className: 'md-hr' }));
      index += 1;
      continue;
    }

    // 引用块
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index] ?? '')) {
        quoteLines.push((lines[index] ?? '').replace(/^\s*>\s?/, ''));
        index += 1;
      }
      blocks.push(
        createElement(
          'blockquote',
          { key: `bq-${key++}`, className: 'md-blockquote' },
          ...renderMarkdown(quoteLines.join('\n')),
        ),
      );
      continue;
    }

    // 表格：表头 + 分隔行（支持列对齐、列数归一化、横向滚动容器）
    if (isTableStart(lines, index)) {
      const header = splitRow(line);
      const aligns = parseAlignments(lines[index + 1] ?? '');
      const colCount = Math.max(header.length, aligns.length);
      const normalizedHeader = Array.from({ length: colCount }, (_, i) => header[i] ?? '');
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length) {
        const rowLine = lines[index] ?? '';
        if (!rowLine.trim() || !rowLine.includes('|')) break;
        const rawRow = splitRow(rowLine);
        rows.push(Array.from({ length: colCount }, (_, i) => rawRow[i] ?? ''));
        index += 1;
      }
      blocks.push(
        createElement(
          'div',
          { key: `tw-${key++}`, className: 'md-table-wrap' },
          createElement(
            'table',
            { className: 'md-table' },
            createElement(
              'thead',
              null,
              createElement(
                'tr',
                null,
                ...normalizedHeader.map((cell, cellIndex) =>
                  createElement(
                    'th',
                    {
                      key: `th-${cellIndex}`,
                      style: aligns[cellIndex] ? { textAlign: aligns[cellIndex] } : undefined,
                    },
                    ...renderInline(cell),
                  ),
                ),
              ),
            ),
            createElement(
              'tbody',
              null,
              ...rows.map((row, rowIndex) =>
                createElement(
                  'tr',
                  { key: `tr-${rowIndex}` },
                  ...row.map((cell, cellIndex) =>
                    createElement(
                      'td',
                      {
                        key: `td-${cellIndex}`,
                        style: aligns[cellIndex] ? { textAlign: aligns[cellIndex] } : undefined,
                      },
                      ...renderInline(cell),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      continue;
    }

    // 有序/无序列表（区分 <ol> / <ul>，支持任务复选框）
    const ulMatch = UL_RE.exec(line);
    const olMatch = OL_RE.exec(line);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const startNum = ordered ? Number(olMatch![2]) : undefined;
      const itemRe = ordered ? OL_RE : UL_RE;
      const items: ReactNode[] = [];
      while (index < lines.length) {
        const m = itemRe.exec(lines[index] ?? '');
        if (!m) break;
        const rawText = m[3] ?? '';
        const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(rawText);
        if (taskMatch) {
          const checked = taskMatch[1]!.toLowerCase() === 'x';
          items.push(
            createElement(
              'li',
              { key: `li-${items.length}`, className: 'md-task-item' },
              createElement('input', { type: 'checkbox', checked, readOnly: true, tabIndex: -1, className: 'md-task-check' }),
              createElement('span', null, ...renderInline(taskMatch[2] ?? '')),
            ),
          );
        } else {
          items.push(createElement('li', { key: `li-${items.length}` }, ...renderInline(rawText)));
        }
        index += 1;
      }
      blocks.push(
        createElement(
          ordered ? 'ol' : 'ul',
          {
            key: `list-${key++}`,
            className: ordered ? 'md-list md-list--ordered' : 'md-list',
            ...(ordered && startNum && startNum !== 1 ? { start: startNum } : {}),
          },
          ...items,
        ),
      );
      continue;
    }

    // 段落：遇到任意块级结构立即断开，段内多行保留 <br />
    const paragraph: string[] = [];
    while (index < lines.length && (paragraph.length === 0 || !isBlockStart(lines, index))) {
      paragraph.push(lines[index] ?? '');
      index += 1;
    }
    const children: ReactNode[] = [];
    paragraph.forEach((pLine, pIdx) => {
      if (pIdx > 0) children.push(createElement('br', { key: `br-${pIdx}` }));
      children.push(...renderInline(pLine));
    });
    blocks.push(createElement('p', { key: `p-${key++}`, className: 'md-p' }, ...children));
  }

  return blocks.length > 0 ? blocks : [createElement(Fragment, { key: 'empty' })];
}

function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  const cells: string[] = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function safeHref(raw: string): string | null {
  const trimmed = raw.trim();
  const href = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed;
  if (!href) return null;
  if (href.startsWith('#/')) return href;
  if (/^(?:https?|mailto):/i.test(href)) {
    try { new URL(href); return href; } catch { return null; }
  }
  return localFileHref(href);
}

/** 行内：`code`、[label](url)、裸 URL、**bold**、~~del~~、*italic*；其余按纯文本返回。 */
export function renderInline(text: string, depth = 0): ReactNode[] {
  if (!text || depth > 4) return text ? [text] : [];
  const nodes: ReactNode[] = [];
  // 使用线性无回溯的括号匹配，避免未闭合的 [text](... 触发指数级 ReDoS 卡死渲染进程。
  const pattern = /(`[^`]+`|!?\[[^\]\n]*\]\((?:<[^<>\n]+>|(?:[^()\s]|\([^()\n]*\))*|(?:file:\/\/|\/(?!\/)|[a-zA-Z]:[\\/])(?:[^()\n]|\([^()\n]*\))*)\)|https?:\/\/[^\s<>)\]，。；：！？（）【】《》“”‘’\u4e00-\u9fff]+|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let key = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));
    const token = match[0];
    if (token.startsWith('`')) {
      nodes.push(createElement('code', { key: `c-${key++}`, className: 'md-inline-code' }, token.slice(1, -1)));
    } else if (token.startsWith('[') || token.startsWith('![')) {
      const media = token.startsWith('![');
      const m = /^!?\[([^\]]*)\]\((.+)\)$/.exec(token);
      const label = m?.[1] ?? token;
      const href = m?.[2] ? safeHref(m[2]) : null;
      if (media && href && /^https:\/\//i.test(href)) {
        const pathname = new URL(href).pathname;
        const props = { key: `media-${key++}`, src: href,
          style: { maxWidth: '100%', maxHeight: 400, borderRadius: 6 }, referrerPolicy: 'no-referrer' as const };
        nodes.push(/\.(?:mp4|webm|ogv|mov)$/i.test(pathname)
          ? createElement('video', { ...props, controls: true, preload: 'none', 'aria-label': label })
          : createElement('img', { ...props, alt: label, loading: 'lazy' }));
      } else if (href) {
        const isHash = href.startsWith('#/');
        const isFile = /^file:/i.test(href);
        nodes.push(
          createElement(
            'a',
            {
              key: `a-${key++}`,
              className: isFile ? 'md-link md-file-link' : 'md-link',
              href,
              ...(isFile
                ? { 'data-file-href': href, title: '点击预览或打开文件' }
                : isHash
                  ? {}
                  : { target: '_blank', rel: 'noopener noreferrer' }),
            },
            isFile ? createElement('span', { 'aria-hidden': true }, '📄') : null,
            label,
          ),
        );
      } else {
        nodes.push(label);
      }
    } else if (token.startsWith('http://') || token.startsWith('https://')) {
      const cleaned = token.replace(/[.,;:!?。，；：！？）】》'"]+$/, '');
      const trailing = token.slice(cleaned.length);
      const href = safeHref(cleaned);
      if (href) {
        nodes.push(
          createElement(
            'a',
            {
              key: `u-${key++}`,
              className: 'md-link',
              href,
              target: '_blank',
              rel: 'noopener noreferrer',
            },
            cleaned,
          ),
        );
        if (trailing) nodes.push(trailing);
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith('**')) {
      nodes.push(createElement('strong', { key: `b-${key++}` }, ...renderInline(token.slice(2, -2), depth + 1)));
    } else if (token.startsWith('~~')) {
      nodes.push(createElement('del', { key: `d-${key++}` }, ...renderInline(token.slice(2, -2), depth + 1)));
    } else {
      nodes.push(createElement('em', { key: `i-${key++}` }, ...renderInline(token.slice(1, -1), depth + 1)));
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}
