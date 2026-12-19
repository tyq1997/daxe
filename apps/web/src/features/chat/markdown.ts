import type { ReactNode } from 'react';
import { sanitizeHtml } from '../../lib/markdown.ts';
import { createElement, Fragment } from 'react';

/**
 * 轻量 Markdown 渲染：标题、段落、列表、表格、围栏代码、行内代码、粗体/斜体。
 *
 * 不引三方库（体积/审计成本），只覆盖对话坞需要的子集；所有文本走 React 文本节点，
 * 天然转义，不做 dangerouslySetInnerHTML。
 */
export function renderMarkdown(source: string): ReactNode[] {
  // TAN-9866：先清洗危险 HTML（script/iframe/onerror/javascript:），其余标签作为文本渲染。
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

    const fence = /^```(\w*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[1] ?? '';
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^```\s*$/.test(lines[index] ?? '')) {
        code.push(lines[index] ?? '');
        index += 1;
      }
      index += 1; // 跳过结束围栏
      blocks.push(
        createElement(
          'pre',
          { key: `code-${key++}`, className: 'md-code', 'data-lang': lang },
          createElement('code', null, code.join('\n')),
        ),
      );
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

    // 表格：表头 + 分隔行
    if (line.includes('|') && /^\s*\|?[\s:-]+\|[\s:|-]*$/.test(lines[index + 1] ?? '')) {
      const header = splitRow(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && (lines[index] ?? '').includes('|')) {
        rows.push(splitRow(lines[index] ?? ''));
        index += 1;
      }
      blocks.push(
        createElement(
          'table',
          { key: `t-${key++}`, className: 'md-table' },
          createElement(
            'thead',
            null,
            createElement(
              'tr',
              null,
              ...header.map((cell, cellIndex) =>
                createElement('th', { key: `th-${cellIndex}` }, ...renderInline(cell)),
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
                  createElement('td', { key: `td-${cellIndex}` }, ...renderInline(cell)),
                ),
              ),
            ),
          ),
        ),
      );
      continue;
    }

    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (index < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[index] ?? '')) {
        const text = (lines[index] ?? '').replace(/^\s*([-*+]|\d+\.)\s+/, '');
        items.push(createElement('li', { key: `li-${items.length}` }, ...renderInline(text)));
        index += 1;
      }
      blocks.push(createElement('ul', { key: `ul-${key++}`, className: 'md-list' }, ...items));
      continue;
    }

    const paragraph: string[] = [];
    while (
      index < lines.length &&
      (lines[index] ?? '').trim() !== '' &&
      !/^```/.test(lines[index] ?? '') &&
      !/^#{1,6}\s+/.test(lines[index] ?? '')
    ) {
      paragraph.push(lines[index] ?? '');
      index += 1;
    }
    blocks.push(
      createElement('p', { key: `p-${key++}`, className: 'md-p' }, ...renderInline(paragraph.join('\n'))),
    );
  }

  return blocks.length > 0 ? blocks : [createElement(Fragment, { key: 'empty' })]; 
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

/** 行内：`code`、**bold**、*italic*；其余按纯文本返回。 */
export function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let lastIndex = 0;
  let key = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));
    const token = match[0];
    if (token.startsWith('`')) {
      nodes.push(createElement('code', { key: `c-${key++}`, className: 'md-inline-code' }, token.slice(1, -1)));
    } else if (token.startsWith('**')) {
      nodes.push(createElement('strong', { key: `b-${key++}` }, token.slice(2, -2)));
    } else {
      nodes.push(createElement('em', { key: `i-${key++}` }, token.slice(1, -1)));
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}
