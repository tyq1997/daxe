import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { initLanguage, language, saveLanguage, t } from '../src/lib/language.ts';

test('切换语言持久化并翻译动态 UI，保留原始会话、输入、代码和工单标题', async tctx => {
  const dom = new JSDOM('<body><button>新建事项</button><textarea placeholder="问题描述">新建事项</textarea></body>',
    { url: 'http://localhost' });
  const keys = ['document', 'window', 'localStorage'] as const;
  const previous = keys.map(k => Object.getOwnPropertyDescriptor(globalThis, k));
  keys.forEach(k => Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true }));
  tctx.after(() => {
    dom.window.close();
    keys.forEach((k, i) => {
      if (previous[i]) Object.defineProperty(globalThis, k, previous[i]!);
      else Reflect.deleteProperty(globalThis, k);
    });
  });
  assert.equal(language(), 'zh-CN');
  assert.equal(t('问题反馈'), '问题反馈');
  saveLanguage('en');
  const stop = await initLanguage();
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(document.querySelector('button')!.textContent, 'New issue');
  assert.equal(document.querySelector('textarea')!.placeholder, 'Description');
  assert.equal(document.querySelector('textarea')!.value, '新建事项');
  document.body.insertAdjacentHTML('beforeend', '<h1>执行工作台</h1><code>关闭</code><div class="chat-message__body">项目</div><span class="wb-qitem-title">设置</span>');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(document.querySelector('h1')!.textContent, 'Workbench');
  assert.equal(document.querySelector('code')!.textContent, '关闭');
  assert.equal(document.querySelector('div')!.textContent, '项目');
  assert.equal(document.querySelector('span')!.textContent, '设置');
  stop();
  saveLanguage('zh-CN');
  assert.equal(t('问题反馈'), '问题反馈');
});
