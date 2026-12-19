import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ONBOARDING_STEPS,
  canAdvance,
  completeState,
  loadOnboardingState,
  nextState,
  prevState,
  shouldAutoOpen,
  skipState,
  type OnboardingStorage,
} from '../src/features/onboarding/steps.ts';
import { OnboardingWizard } from '../src/features/onboarding/OnboardingWizard.ts';
import { EmptyState } from '../src/features/onboarding/EmptyState.ts';

function memoryStorage(): OnboardingStorage & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    dump: () => Object.fromEntries(map),
  };
}

test('三步引导支持前进、后退、完成，并兼容旧进度', () => {
  assert.deepEqual(ONBOARDING_STEPS.map((step) => step.id), ['team', 'agent', 'workspace']);
  const base = loadOnboardingState(null);
  assert.equal(base.step, 0);
  assert.equal(base.completed, false);
  assert.equal(canAdvance(base), true);

  const step2 = nextState(base);
  assert.equal(step2.step, 1);
  assert.equal(prevState(step2).step, 0);

  const last = nextState(nextState(base));
  assert.equal(last.step, 2);
  assert.equal(canAdvance(last), false, '最后一步主按钮应是「完成」');
  const done = completeState(last);
  assert.equal(done.completed, true);

  const skipped = skipState(base);
  assert.equal(skipped.skipped, true);

  const storage = memoryStorage();
  const saved = nextState(base);
  storage.setItem('daex.onboarding.v1', JSON.stringify(saved));
  const restored = loadOnboardingState(storage);
  assert.equal(restored.completed, false);
  assert.equal(restored.step, 1, '重启后应恢复到第 2 步');
  storage.setItem('daex.onboarding.v1', JSON.stringify({ ...base, step: 3 }));
  assert.equal(loadOnboardingState(storage).step, 2, '旧引导的第四步现在直接显示工作目录');

  storage.setItem('daex.onboarding.v1', JSON.stringify(completeState(base)));
  assert.equal(loadOnboardingState(storage).completed, true);

  storage.setItem('daex.onboarding.v1', '{oops');
  assert.equal(loadOnboardingState(storage).step, 0);
});

test('全新数据目录才自动弹引导；有项目/已完成/已跳过都不弹', () => {
  const fresh = loadOnboardingState(null);
  assert.equal(shouldAutoOpen(fresh, 0), true, '验收1：空库应进入向导');
  assert.equal(shouldAutoOpen(fresh, 3), false, '有项目不再打扰');
  assert.equal(shouldAutoOpen(completeState(fresh), 0), false);
  assert.equal(shouldAutoOpen(skipState(fresh), 0), false, '跳过不影响正常使用');
});

test('没有团队时即使旧进度显示完成，也必须创建团队', () => {
  const html = renderToStaticMarkup(
    createElement(OnboardingWizard, { hasTeam: false, initial: { ...loadOnboardingState(null), step: 2, completed: true } }),
  );
  assert.match(html, /1 \/ 3/);
  assert.match(html, /创建你的第一个团队/);
  assert.doesNotMatch(html, /跳过/);
  assert.match(html, /disabled=""[^>]*>继续/);
  assert.match(html, /data-step="team"/);
});

test('EmptyState：首次启动空态有插画与行动按钮', () => {
  const html = renderToStaticMarkup(
    createElement(EmptyState, { kind: 'first-run', onAction: () => undefined }),
  );
  assert.match(html, /empty-state--first-run/);
  assert.match(html, /<svg/);
  assert.match(html, /新建事项/);
  assert.doesNotMatch(html, /载入示例数据/);
});

test('已有团队可以跳过，或走完三步从工作目录完成引导', async () => {
  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = jsdom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const storage = memoryStorage();
  let finished = 0;
  let closed = 0;

  const root = createRoot(container);
  root.render(
    createElement(OnboardingWizard, {
      initial: loadOnboardingState(storage),
      hasTeam: true,
      storage,
      onFinish: () => {
        finished += 1;
      },
      onClose: () => {
        closed += 1;
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 30));

  // 跳过
  const skip = [...window.document.querySelectorAll('button')].find((b) => b.textContent === '跳过');
  assert.ok(skip);
  skip!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(closed, 1);
  assert.match(storage.dump()['daex.onboarding.v1'] ?? '', /"skipped":true/);

  // 重新挂载并完成三个步骤。
  const container2 = window.document.createElement('div');
  window.document.body.append(container2);
  const storage2 = memoryStorage();
  const root2 = createRoot(container2);
  root2.render(
    createElement(OnboardingWizard, {
      initial: loadOnboardingState(storage2),
      hasTeam: true,
      storage: storage2,
      onFinish: () => {
        finished += 1;
      },
      onClose: () => {
        closed += 1;
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 30));

  const primary = () =>
    [...container2.querySelectorAll('button')].find((b) => b.className.includes('onboarding__primary'));
  for (let i = 0; i < ONBOARDING_STEPS.length - 1; i += 1) {
    primary()!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.match(container2.textContent ?? '', /选择工作目录/);
  assert.equal(primary()?.textContent, '完成');
  primary()!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(finished, 1, '最后一步应调用 onFinish');
  assert.match(storage2.dump()['daex.onboarding.v1'] ?? '', /"completed":true/);

  root.unmount();
  root2.unmount();
  jsdom.window.close();
});

test('DOM：workspace 步保存目录到 localStorage；agent/issue 步调用真实 API 适配层；空态有重置入口', async () => {
  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = jsdom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.localStorage = window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const { WorkspaceStep, AgentStep, IssueStep } = await import('../src/features/onboarding/WizardStepForms.ts');

  const mount = (element: ReturnType<typeof createElement>): { container: HTMLElement; unmount(): void } => {
    const container = window.document.createElement('div');
    window.document.body.append(container);
    const root = createRoot(container);
    root.render(element);
    return { container, unmount: () => root.unmount() };
  };
  const setValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
    const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
  };

  // 1) workspace：保存目录
  let savedPath = '';
  const calls: Array<{ url: string; body?: unknown }> = [];
  const fakeClient = {
    post: async (url: string, body?: unknown) => {
      calls.push({ url, body });
      return { path: '/tmp/daex-ws' };
    },
  } as never;
  const ws = mount(createElement(WorkspaceStep, { client: fakeClient, onSave: (path: string) => (savedPath = path) }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const wsInput = ws.container.querySelector<HTMLInputElement>('[data-testid="workspace-input"]')!;
  setValue(wsInput, '/tmp/daex-ws');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, 0, '输入时不自动保存');
  const save = ws.container.querySelector<HTMLButtonElement>('[data-testid="workspace-save"]')!;
  save.click();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(savedPath, '/tmp/daex-ws');
  assert.equal(window.localStorage.getItem('daex.workspace'), '/tmp/daex-ws');
  assert.match(ws.container.textContent ?? '', /已保存：\/tmp\/daex-ws/);
  assert.equal(save.disabled, true);
  ws.unmount();

  let finishDsh!: () => void;
  const dshReady = new Promise<void>((resolve) => { finishDsh = resolve; });
  const presets = [
    { key: 'dsh', name: 'DSH', localCli: true, command: 'dsh' },
    { key: 'codex', name: 'Codex CLI', localCli: true, command: 'codex' },
    { key: 'gemini', name: 'Gemini', localCli: true, command: 'gemini' },
    { key: 'workbuddy', name: 'WorkBuddy', localCli: false, command: null },
    { key: 'custom', name: '自定义', localCli: false, command: null },
  ];
  const probes: string[] = [];
  const connected: Record<string, string>[] = [];
  const agentClient = {
    get: async () => ({ items: presets }),
    post: async (url: string, body: Record<string, string>) => {
      if (url === '/api/agents') { connected.push(body); return { id: 'new-agent' }; }
      assert.equal(url, '/api/agents/detect-installed');
      const key = body.presetKey!;
      const preset = presets.find((entry) => entry.key === key)!;
      probes.push(key);
      if (key === 'dsh') await dshReady;
      return { items: [{ id: key, name: preset.name, status: key === 'gemini' ? 'missing' : 'installed',
        version: '1.2.3', command: preset.command ? '/bin/' + preset.command : null }] };
    },
  };
  let advances = 0;
  const agent = mount(createElement(AgentStep, { client: agentClient as never, teamId: 'team-one',
    navigation: { formId: 'test-agent', advance: () => { advances++; }, setBusy: () => {} } }));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
  await settle();
  const progress = agent.container.querySelector('progress')!;
  assert.equal(progress.max, 4);
  assert.equal(progress.value, 3);
  assert.equal(agent.container.querySelector('select'), null);
  assert.equal(agent.container.querySelector('[data-testid="agent-connect"]'), null);
  finishDsh();
  await settle();
  const select = agent.container.querySelector('select')!;
  assert.equal(select.value, '');
  assert.deepEqual([...select.options].map((option) => option.value), ['', 'dsh', 'codex', 'workbuddy']);
  assert.match(select.options[1]!.textContent ?? '', /1\.2\.3/);
  assert.equal(connected.length, 0);
  for (const key of ['codex', 'workbuddy']) {
    select.value = key;
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await settle();
    agent.container.querySelector<HTMLButtonElement>('[data-testid="agent-connect"]')!.click();
    await settle();
  }
  assert.equal(connected[0]?.command, '/bin/codex');
  assert.equal(connected[0]?.teamId, 'team-one');
  assert.equal(connected[1]?.platformId, 'workbuddy');
  assert.equal(connected[1]?.command, undefined);
  assert.match(agent.container.textContent ?? '', /已添加 WorkBuddy.*授权/);
  select.value = 'dsh';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  await settle();
  const form = agent.container.querySelector('form')!;
  const submitStep = () => form.dispatchEvent(new window.Event('submit', {bubbles:true,cancelable:true}));
  submitStep(); await settle();
  const confirm = agent.container.querySelector('dialog')!;
  assert.equal(confirm.open,true);
  assert.match(confirm.querySelector('h3')?.textContent ?? '', /是否接入 DSH/);
  const action = (text:string) => [...confirm.querySelectorAll('button')].find(b=>b.textContent===text)!;
  action('返回选择').click(); await settle();
  assert.equal(advances,0); assert.equal(connected.length,2);
  submitStep(); await settle();
  action('确认接入并继续').click(); action('确认接入并继续').click(); await settle();
  assert.equal(advances,1); assert.equal(connected.length,3);
  assert.equal(connected[2]?.presetKey,'dsh');
  submitStep(); await settle();
  assert.equal(advances,2); assert.equal(connected.length,3);
  agent.container.querySelector<HTMLButtonElement>('[data-testid="agent-detect"]')!.click();
  await settle();
  assert.equal(probes.length, 8);
  assert.equal(agent.container.querySelector('select')?.value, '');
  agent.unmount();

  // 3) issue：填标题 → 创建（POST /api/onboarding/issue 的适配层）
  const created: Array<{ title: string; description?: string }> = [];
  const issue = mount(
    createElement(IssueStep, {
      api: {
        createIssue: async (input) => {
          created.push(input);
          return { identifier: 'DCL-1' };
        },
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  setValue(issue.container.querySelector<HTMLInputElement>('[data-testid="issue-title"]')!, '接入后第一个任务');
  await new Promise((resolve) => setTimeout(resolve, 20));
  issue.container.querySelector<HTMLButtonElement>('[data-testid="issue-create"]')!.dispatchEvent(
    new window.MouseEvent('click', { bubbles: true }),
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(created, [{ title: '接入后第一个任务' }]);
  assert.match(issue.container.textContent ?? '', /已创建 DCL-1/);
  issue.unmount();
});

test('DOM：空态模块已移除，不再渲染「重置演示数据」也不自动调用 demo/reset', async () => {
  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = jsdom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.localStorage = window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { mountOnboarding } = await import('../src/features/onboarding/mount.ts');

  const calls: Array<{ url: string; method?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method });
    return { ok: true, json: async () => ({}) } as Response;
  }) as typeof fetch;

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const doneStorage = memoryStorage();
  doneStorage.setItem(
    'daex.onboarding.v1',
    JSON.stringify({ completed: true, skipped: false, step: 3, updatedAt: '2026-01-01T00:00:00.000Z' }),
  );
  const mounted = mountOnboarding(container, { fetchProjectCount: async () => 0, storage: doneStorage });
  await new Promise((resolve) => setTimeout(resolve, 40));

  // 当前产品设计已移除空态模块（mount.ts 仅保留 hidden 占位），不再渲染重置入口。
  assert.equal(
    container.querySelector('[data-testid="empty-reset-demo"]'),
    null,
    '空态模块已移除，不应再渲染重置按钮',
  );
  assert.equal(
    calls.some((call) => call.url === '/api/demo/reset'),
    false,
    '挂载/空数据不应自动调用 demo/reset',
  );
  mounted.unmount();
  globalThis.fetch = originalFetch;
});

test('认证：向导 API 经 createApiClient 注入 x-daex-token（真实 client，非注入 adapter）', async () => {
  const { createApiClient } = await import('../src/lib/api.ts');
  const seen: Array<Headers> = [];
  const client = createApiClient({
    getToken: () => 'tok-onboarding',
    fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ path: '/tmp/daex-ws' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch,
  });
  const result = await client.post<{ path: string }>('/api/onboarding/workspace', { path: '/tmp/daex-ws' });
  assert.equal(result.path, '/tmp/daex-ws');
  assert.equal(seen[0]?.get('x-daex-token'), 'tok-onboarding', '必须带 M3 token 头');
});

test('DOM：桌面模式点「选择文件夹」回填路径并保存；取消不报错', async () => {
  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = jsdom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.localStorage = window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  type Chooser = (current?: string) => Promise<string | null>;
  let nextPick: string | null = '/tmp/picked-dir';
  const parents: Array<string | undefined> = [];
  (window as unknown as { daexDesktop: { chooseDirectory: Chooser; createDirectory: Chooser } }).daexDesktop = {
    chooseDirectory: async () => nextPick,
    createDirectory: async (current) => { parents.push(current); return nextPick; },
  };

  const { createRoot } = await import('react-dom/client');
  const { WorkspaceStep } = await import('../src/features/onboarding/WizardStepForms.ts');

  const calls: Array<{ url: string; body?: unknown }> = [];
  const fakeClient = {
    get: async () => ({ path: 'D:\\Daxe工作目录' }),
    post: async (url: string, body?: unknown) => {
      calls.push({ url, body });
      return { path: (body as { path: string }).path };
    },
  } as never;

  const container = window.document.createElement('div');
  window.document.body.append(container);
  const root = createRoot(container);
  const commit = { current: null as (() => Promise<void>) | null };
  root.render(createElement(WorkspaceStep, { client: fakeClient, loadInitial: true, commitRef: commit }));
  await new Promise((resolve) => setTimeout(resolve, 20));

  const chooseButton = container.querySelector<HTMLButtonElement>('[data-testid="workspace-choose"]')!;
  assert.equal(container.querySelector<HTMLInputElement>('[data-testid="workspace-input"]')?.value, 'D:\\Daxe工作目录');
  assert.ok(chooseButton, '桌面模式应显示选择文件夹按钮');
  chooseButton.click();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const input = container.querySelector<HTMLInputElement>('[data-testid="workspace-input"]')!;
  assert.equal(input.value, '/tmp/picked-dir', '选中后路径回填');

  assert.equal(calls.length, 0, '选择文件夹后由用户明确保存');
  container.querySelector<HTMLButtonElement>('[data-testid="workspace-save"]')!.click();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { url: '/api/onboarding/workspace', body: { path: '/tmp/picked-dir' } });
  assert.match(container.textContent ?? '', /已保存：\/tmp\/picked-dir/);

  // 取消（null）不报错，路径不变
  nextPick = null;
  chooseButton.click();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(input.value, '/tmp/picked-dir');
  assert.equal(container.querySelector('[data-testid="workspace-error"]'), null);
  const create = container.querySelector<HTMLButtonElement>('[data-testid="workspace-create"]')!;
  create.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(input.value, '/tmp/picked-dir');
  nextPick = '/tmp/picked-dir/新建';
  create.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(input.value, nextPick);
  assert.deepEqual(parents, ['/tmp/picked-dir', '/tmp/picked-dir']);
  await commit.current!();
  assert.deepEqual(calls.at(-1), { url: '/api/onboarding/workspace', body: { path: nextPick } });

  root.unmount();
  jsdom.window.close();
});

test('引导完成不调用 /api/demo/seed（验收 1：不自动创建示例事项）', async () => {
  const calls: string[] = [];
  const client = {
    get: async () => ({ items: [] }),
    post: async (path: string) => {
      calls.push(path);
      return {};
    },
  };

  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = jsdom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { mountOnboarding } = await import('../src/features/onboarding/mount.ts');
  const host = window.document.querySelector<HTMLElement>('#root')!;
  const mounted = mountOnboarding(host, {
    force: true,
    team: () => ({ id: 'team-one', name: '团队一' }),
    storage: memoryStorage(),
    client: client as never,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));

  const skip = [...window.document.querySelectorAll('button')].find((b) => b.textContent === '跳过');
  assert.ok(skip, '应有跳过按钮');
  skip!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(
    calls.filter((path) => path.includes('/api/demo/seed')).length,
    0,
    '引导不应写示例数据',
  );
  mounted.unmount();
});
