import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement, type ComponentProps } from 'react';
import { SmartPatrol } from '../src/features/issues/SmartPatrol.tsx';

test('智能建单只在确认后启动本批轮巡，可调整模型与并发，重试保留同一批次', async t => {
  const dom = new JSDOM('<main></main>', { url: 'http://localhost/' });
  const { window } = dom;
  for (const [key, value] of Object.entries({ window, document: window.document, CustomEvent: window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else Reflect.deleteProperty(globalThis, key); });
  }
  const { createRoot } = await import('react-dom/client');
  const host = window.document.querySelector('main')!;
  const root = createRoot(host);
  type Props = ComponentProps<typeof SmartPatrol>;
  const received: Parameters<Props['launch']>[0][] = [];
  const planner = { agentId: 'a', model: 'm1' };
  const props: Props = {
    projectId: 'project', projectName: '测试', teamId: 'team', requestId: 'batch', planner,
    agents: ['a','b'].map(id => ({ id, name: id, enabled: true, status: 'idle', source: 'team' })),
    items: [{ id: 'i', identifier: 'T-1', title: '第一项', ...planner },
      { id: 'j', identifier: 'T-2', title: '第二项', agentId: 'b', model: 'm3' }],
    catalogs: { a: { models: ['m1','m2'].map(id => ({ id, label: id, efforts: [] })) },
      b: { models: [{ id: 'm3', label: 'M3', efforts: [] }] } },
    loadRepositories: async () => ({ candidates: ['https://gitee.com/example/android.git', 'https://gitee.com/example/desktop.git'],
      preferred: ['https://gitee.com/example/android.git', 'https://gitee.com/example/desktop.git'], source: 'project' }),
    launch: async input => {
      received.push(input);
      if (received.length === 1) throw new Error('网络异常');
      return { id: 'created', name: input.name, settings: input.settings };
    }, onContinue() {},
  };
  const click = async (label: string) => act(async () => {
    Array.from(host.querySelectorAll('button')).find(b => b.textContent === label)!.click();
  });
  try {
    await act(async () => root.render(createElement(SmartPatrol, props)));
    await click('一键开启自动轮巡');
    await click('取消');
    assert.equal(received.length, 0);
    await click('一键开启自动轮巡');
    const selectors = host.querySelectorAll<HTMLSelectElement>('.si-pool select');
    assert.deepEqual(Array.from(selectors, s => JSON.parse(s.value)), [['a','m1'],['b','m3']]);
    assert.equal(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
    await click('确认并开启轮巡');
    assert.equal(received.length, 0);
    await act(async () => {
      selectors[1]!.value = JSON.stringify(['a','m2']);
      selectors[1]!.dispatchEvent(new window.Event('change', { bubbles: true }));
      const repo = host.querySelector<HTMLSelectElement>('select[aria-label="选择仓库地址"]')!;
      repo.value = 'https://gitee.com/example/android.git';
      repo.dispatchEvent(new window.Event('change', { bubbles: true }));
      const reviewer = host.querySelector<HTMLSelectElement>('select[aria-label="审核智能体与模型"]')!;
      reviewer.value = JSON.stringify(['b', 'm3']);
      reviewer.dispatchEvent(new window.Event('change', { bubbles: true }));
      const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      Array.from(host.querySelectorAll<HTMLInputElement>('input[type=number]')).forEach((input, i) => {
        set.call(input, i ? '10' : '99');
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
      });
    });
    await click('确认并开启轮巡');
    assert.match(host.textContent!, /网络异常/);
    await click('确认并开启轮巡');
    assert.equal(received.length, 2);
    assert.deepEqual(received[0], received[1]);
    const { settings, requestId } = received[0]!;
    assert.equal(requestId, 'batch');
    assert.deepEqual(settings.issueIds, ['i','j']);
    assert.deepEqual(settings.projects, ['project']);
    assert.deepEqual(settings.repositories, [{ projectId: 'project', address: 'https://gitee.com/example/android.git' }]);
    assert.deepEqual(settings.reviewer, { agentId: 'b', model: 'm3', permission: 'read-only' });
    assert.deepEqual(settings.issueRoutes, [{ issueId: 'i', ...planner }, { issueId: 'j', agentId: 'a', model: 'm2' }]);
    assert.deepEqual(settings.capacity, { automatic: false, teamLimit: 99, devices: { local: 10 } });
    assert.deepEqual(settings.executor.agents?.map(a => a.models), [['m1','m2']]);
    assert.match(host.textContent!, /已启用/);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});
