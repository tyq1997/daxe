import { createElement as h, useEffect, useRef, useState } from 'react';
import { copyToClipboard } from '../../lib/clipboard.ts';

const PAGE_LINES = 12;

export function ChatCodeBlock({ language, lines }: { language: string; lines: string[] }) {
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<'idle' | 'copied' | 'manual'>('idle');
  const pre = useRef<HTMLPreElement>(null);
  const reset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const count = Math.max(1, Math.ceil(lines.length / PAGE_LINES));
  const index = Math.min(page, count - 1);
  const plain = /^(?:text|txt|plain|plaintext)?$/i.test(language);
  useEffect(() => () => clearTimeout(reset.current), []);
  useEffect(() => {
    if (pre.current) pre.current.scrollTop = pre.current.scrollLeft = 0;
  }, [index]);

  async function copyAll() {
    const ok = await copyToClipboard(lines.join('\n'));
    clearTimeout(reset.current);
    setResult(ok ? 'copied' : 'manual');
    if (ok) reset.current = setTimeout(() => setResult('idle'), 1800);
  }

  return h('div', { className: 'md-code-wrap' },
    h('div', { className: 'md-code-lang' },
      h('span', { className: 'md-code-title' }, plain ? '纯文本' : language),
      count > 1 && h('div', { className: 'md-code-pages' },
        h('button', { type: 'button', disabled: !index, onClick: () => setPage(index - 1) }, '上一页'),
        h('span', { 'aria-live': 'polite' }, `${index + 1} / ${count}`),
        h('button', { type: 'button', disabled: index + 1 === count, onClick: () => setPage(index + 1) }, '下一页')),
      h('button', { type: 'button', className: 'md-copy-all', onClick: copyAll, 'aria-live': 'polite' },
        result === 'copied' ? '已复制' : '复制全文')),
    h('pre', { ref: pre, className: 'md-code', 'data-lang': language, 'data-wrap': plain, tabIndex: 0 },
      h('code', null, lines.slice(index * PAGE_LINES, (index + 1) * PAGE_LINES).join('\n'))),
    result === 'manual' && h('div', { className: 'md-copy-manual' },
      h('label', null, '自动复制失败，已选中全文，请按 Ctrl+C 或 ⌘C',
        h('textarea', { readOnly: true, value: lines.join('\n'), autoFocus: true,
          onFocus: (event: React.FocusEvent<HTMLTextAreaElement>) => event.currentTarget.select() })),
      h('button', { type: 'button', onClick: () => setResult('idle') }, '关闭')));
}
