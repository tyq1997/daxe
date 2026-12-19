import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { copyToClipboard } from '../src/lib/clipboard.ts';

test('复制提示词优先使用桌面剪贴板，浏览器被拒绝时回退，全部失败返回 false', async t => {
  const dom = new JSDOM('<button>复制</button>');
  const { window } = dom;
  for (const [key, value] of Object.entries({ window, document: window.document, navigator: window.navigator,
    HTMLElement: window.HTMLElement })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
  }
  t.after(() => window.close());
  let nativeText = '';
  Object.defineProperty(window, 'daexDesktop', { configurable: true, value: { copyText: async (text: string) => {
    nativeText = text;
    return true;
  } } });
  assert.equal(await copyToClipboard('修复提示词'), true);
  assert.equal(nativeText, '修复提示词');

  Object.defineProperty(window, 'daexDesktop', { configurable: true, value: { copyText: async () => false } });
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } });
  Object.defineProperty(window.document, 'execCommand', { configurable: true, value: (command: string) => {
    assert.equal(command, 'copy');
    assert.equal(window.document.querySelector('textarea')?.value, '浏览器回退');
    return true;
  } });
  const button = window.document.querySelector('button')!;
  button.focus();
  assert.equal(await copyToClipboard('浏览器回退'), true);
  assert.equal(window.document.activeElement, button);
  assert.equal(window.document.querySelector('textarea'), null);

  Object.defineProperty(window.document, 'execCommand', { configurable: true, value: () => false });
  assert.equal(await copyToClipboard('无法复制'), false);
  assert.equal(window.document.querySelector('textarea'), null);
});
