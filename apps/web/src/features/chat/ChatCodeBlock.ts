import { createElement as h, useEffect, useRef, useState } from 'react';
import { copyToClipboard } from '../../lib/clipboard.ts';

export function ChatCodeBlock({ language, lines }: { language: string; lines: string[] }) {
  const text = lines.join('\n');
  const [result, setResult] = useState<'idle' | 'copied' | 'manual'>('idle');
  const reset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const plain = /^(?:text|txt|plain|plaintext)?$/i.test(language);
  useEffect(() => () => clearTimeout(reset.current), []);

  async function copyAll() {
    const ok = await copyToClipboard(text);
    clearTimeout(reset.current);
    setResult(ok ? 'copied' : 'manual');
    if (ok) reset.current = setTimeout(() => setResult('idle'), 1800);
  }

  return h('div', { className: 'md-code-wrap' },
    h('div', { className: 'md-code-lang' },
      h('span', { className: 'md-code-title' }, plain ? '纯文本' : language),
      h('button', { type: 'button', className: 'md-copy-all', onClick: copyAll, 'aria-live': 'polite' },
        result === 'copied' ? '已复制' : '复制全文')),
    h('pre', { className: 'md-code', 'data-lang': language, 'data-wrap': plain, tabIndex: 0 },
      h('code', null, text)),
    result === 'manual' && h('div', { className: 'md-copy-manual' },
      h('label', null, '自动复制失败，已选中全文，请按 Ctrl+C 或 ⌘C',
        h('textarea', { readOnly: true, value: text, autoFocus: true,
          onFocus: (event: React.FocusEvent<HTMLTextAreaElement>) => event.currentTarget.select() })),
      h('button', { type: 'button', onClick: () => setResult('idle') }, '关闭')));
}
