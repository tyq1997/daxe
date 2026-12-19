import { emitWeb } from './emit-web.ts';
/**
 * AssigneePicker（M1-10）DOM 测试：分组、状态点、禁用/离线不可选、搜索、选择/取消指派。
 */

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import {
  avatarColor,
  initials,
  isAgentUnavailable,
  statusLabel,
} from '../src/features/issues/assignee-model.ts';

let compiled: Promise<string> | null = null;
async function ensureCompiled(): Promise<string> {
  compiled ??= (async () => {
    const ts = await import('typescript');
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-assignee-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(
      configFile.config,
      ts.sys,
      join(process.cwd(), 'apps/web'),
    );
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return compiled;
}

async function setup(t: TestContext) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = dom.window;
  g['document'] = dom.window.document;
  g['HTMLElement'] = dom.window.HTMLElement;
  g['Event'] = dom.window.Event;
  g['MouseEvent'] = dom.window.MouseEvent;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
  });

  const outDir = await ensureCompiled();
  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const { AssigneePicker } = await import(
    pathToFileURL(join(outDir, 'features/issues/AssigneePicker.js')).href
  );
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  t.after(() => {
    try {
      root.unmount();
      dom.window.close();
    } catch {
      // 已卸载
    }
  });
  return { dom, container, root, act, createElement, AssigneePicker };
}

test('纯函数：头像/状态文案/不可选判定', () => {
  assert.equal(initials('Ada Lovelace'), 'AL');
  assert.equal(initials('云猫'), '云猫');
  assert.match(avatarColor('agent-1'), /^#[0-9A-F]{6}$/i);
  assert.equal(statusLabel('working'), '工作中');
  assert.equal(statusLabel('paused'), '禁用');
  assert.equal(isAgentUnavailable({ id: 'a', name: 'a', status: 'offline', enabled: true }), true);
  assert.equal(isAgentUnavailable({ id: 'a', name: 'a', status: 'idle', enabled: false }), true);
  assert.equal(isAgentUnavailable({ id: 'a', name: 'a', status: 'idle', enabled: true }), false);
});

test('DOM：People/Agents 分组、状态点、离线/禁用不可选、搜索、选择与取消', async (t) => {
  const { dom, container, root, act, createElement, AssigneePicker } = await setup(t);
  const decisions: Array<unknown> = [];
  const agents = [
    { id: 'agent-idle', name: 'Idle Agent', status: 'idle', enabled: true, source: 'team' },
    { id: 'agent-busy', name: 'Busy Agent', status: 'working', enabled: true, source: 'remote' },
    {
      id: 'agent-offline',
      name: 'Offline Agent',
      status: 'offline',
      enabled: true,
      source: 'team',
    },
    {
      id: 'agent-disabled',
      name: 'Disabled Agent',
      status: 'paused',
      enabled: false,
      source: 'team',
    },
  ];
  const people = [{ id: 'user-1', name: 'Ada Lovelace' }];

  await act(async () => {
    root.render(
      createElement(AssigneePicker, {
        agents,
        people,
        onChange: (next: unknown) => decisions.push(next),
      }),
    );
  });

  assert.ok(container.querySelector('[aria-label="成员"]'), '应有成员分组');
  assert.ok(container.querySelector('[aria-label="智能体"]'), '应有智能体分组');
  assert.match(container.textContent ?? '', /空闲/);
  assert.match(container.textContent ?? '', /工作中/);
  assert.match(container.textContent ?? '', /离线/);
  assert.match(container.textContent ?? '', /禁用/);
  assert.match(container.textContent ?? '', /远程/);

  const offline = container.querySelector('[data-testid="assignee-option-agent-offline"]');
  const disabled = container.querySelector('[data-testid="assignee-option-agent-disabled"]');
  const idle = container.querySelector('[data-testid="assignee-option-agent-idle"]');
  assert.equal(offline?.hasAttribute('disabled'), true, '离线不可选');
  assert.equal(disabled?.hasAttribute('disabled'), true, '禁用不可选');
  assert.equal(idle?.hasAttribute('disabled'), false);

  await act(async () => {
    offline!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    disabled!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
  assert.deepEqual(decisions, [], '不可用项点击不应触发变更');

  await act(async () => {
    idle!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
  assert.deepEqual(decisions, [{ type: 'agent', id: 'agent-idle' }]);

  // 搜索过滤
  const search = container.querySelector<HTMLInputElement>('.assignee-picker__search')!;
  const valueSetter = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    'value',
  )!.set!;
  await act(async () => {
    valueSetter.call(search, 'busy');
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  assert.equal(container.querySelectorAll('[data-testid^="assignee-option-agent-"]').length, 1);
  assert.ok(container.querySelector('[data-testid="assignee-option-agent-busy"]'));

  // 当前选中 + 取消指派
  await act(async () => {
    root.render(
      createElement(AssigneePicker, {
        agents,
        people,
        value: { type: 'agent', id: 'agent-idle' },
        onChange: (next: unknown) => decisions.push(next),
      }),
    );
  });
  assert.match(container.textContent ?? '', /当前：Idle Agent/);
  const clear = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === '取消指派',
  );
  assert.ok(clear);
  await act(async () => {
    clear!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
  assert.equal(decisions[decisions.length - 1], null);
});
