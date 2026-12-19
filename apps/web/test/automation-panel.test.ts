import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { notifyAgentRegistryWrite } from '../src/lib/agent-registry-events.ts';
import { freshPatrol, newPatrolSettings } from '../src/features/automation/PatrolPanel.tsx';
import { AutomationPanel } from '../src/features/automation/AutomationPanel.ts';

test('新建轮巡换项目并仅选一个执行智能体时不携带上次的隐藏路由、备注和范围', () => {
  const old = { ...freshPatrol(), projects: ['old'], issueIds: ['old-issue'], instructions: '旧指令',
    repositories: [{ projectId: 'old', address: 'old-repo' }], milestoneIds: ['old-milestone'],
    issueRoutes: [{ issueId: 'old-issue', agentId: 'dsh', address: 'old-repo' }] };
  const fresh = freshPatrol(old);
  assert.deepEqual(fresh.projects, []);
  assert.deepEqual(fresh.issueIds, []);
  assert.equal(fresh.instructions, '');
  const payload = newPatrolSettings({ ...old, projects: ['new'], issueIds: ['new-issue'], executor: { agentIds: ['antigravity'] } }, ['new-issue']);
  assert.deepEqual(payload.issueIds, ['new-issue']);
  assert.deepEqual(payload.executor.agentIds, ['antigravity']);
  assert.ok(!('issueRoutes' in payload) && !('milestoneIds' in payload));
  assert.deepEqual(payload.repositories, []);
  assert.equal(old.issueRoutes.length, 1);
});

test('自动化默认打开团队轮巡，切换轮巡视图保留配置草稿且不会请求旧调度接口', async (t) => {
  // 这些用例模拟用户可见的页面；jsdom 默认 visibilityState=prerender，
  // 会让 TAN-11220 的可见性轮询按设计暂停。
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }

  const codex = { id: 'codex', name: 'Codex', adapterType: 'codex', scope: 'local', enabled: true, teamId: 'team-a' };
  const legacy = { ...codex, id: 'legacy', name: 'Codex CLI', teamId: 'team-b' };
  let registry = [codex, legacy];
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    paths.push(url.pathname);
    if (url.pathname === '/api/automation/patrol') {
      const data = { enabled: true, nextAt: 1, issueCount: 1, doneCount: 0, activeCount: 0, blockedCount: 0 };
      return Response.json({ items: [
        { ...data, id: 'team-a', teamId: 'team-a', teamName: 'Daxe', name: '论坛轮巡' },
        { ...data, id: 'team-b', teamId: 'team-b', teamName: '其他团队', name: '文档轮巡' },
      ] });
    }
    if (/\/api\/automation\/patrol\/team-[ab]$/.test(url.pathname)) {
      return Response.json({ settings: { enabled: true, dispatch: { agentId: 'codex' }, executor: {},
        reviewer: 'dispatch', escalation: null, projects: null, repositories: [] },
        nextAt: 1, projects: [{ id: 'p1', name: 'Daxe' }], tasks: [], logs: [] });
    }
    if (url.pathname.endsWith('/scope')) {
      const forum = url.pathname.includes('team-a');
      return Response.json({ items: [{ issueId: forum ? 'i1' : 'i2', identifier: forum ? 'TAN-1' : 'DOC-2',
        title: forum ? '论坛事项' : '文档事项', state: 'todo', projectName: forum ? 'Daxe' : '文档项目' }] });
    }
    if (url.pathname === '/api/agents') {
      return Response.json({ items: registry });
    }
    if (url.pathname === '/api/agents/status') {
      return Response.json({ items: [{ agentId: 'codex', name: 'Codex', status: 'idle' }] });
    }
    if (url.pathname === '/api/automation/patrol/team-a/models/codex') {
      return Response.json({ models: [{ id: 'sol', label: 'Sol', efforts: [{ id: 'high', label: 'High' }] }] });
    }
    if (url.pathname === '/api/automation/patrol/team-a/status') {
      const row = { issueId: 'i1', identifier: 'TAN-1', title: '检查会话', agentId: 'codex', agentName: 'Codex',
        phase: 'working', model: 'sol', effort: 'high', startedAt: new Date().toISOString(), repairs: 1 };
      return Response.json({ items: [{ ...row, active: true, sessionId: 's1' },
        { ...row, issueId: 'i2', identifier: 'TAN-2', active: false, sessionId: 'stale' }] });
    }
    return Response.json({ items: [] });
  });

  const { createRoot } = await import('react-dom/client');
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(AutomationPanel, { teamId: 'team-a' })));
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('nav[aria-label="自动化视图"] button'));
    assert.deepEqual(tabs.map((button) => button.textContent), ['轮巡任务', '新建轮巡']);
    assert.equal(tabs[0]!.getAttribute('aria-pressed'), 'true');
    assert.ok(container.querySelector('.patrol__settings')?.closest('[hidden]'));
    const rows = [...container.querySelectorAll<HTMLButtonElement>('.patrol-task-page__row')];
    assert.equal(rows[0]?.querySelectorAll('.patrol-mini__stats b').length, 6);
    assert.ok(rows[0]?.querySelector('.patrol-mini__meter'));
    assert.equal(rows.length, 2);
    assert.equal(container.querySelector('#patrol-task-details'), null);
    await act(async () => rows[0]!.click());
    assert.equal(rows[0]!.getAttribute('aria-expanded'), 'true');
    assert.match(container.querySelector('#patrol-task-details')?.textContent ?? '', /论坛事项/);
    await act(async () => rows[1]!.click());
    assert.equal(rows[0]!.getAttribute('aria-expanded'), 'false');
    assert.match(container.querySelector('#patrol-task-details')?.textContent ?? '', /文档事项/);
    assert.doesNotMatch(container.querySelector('#patrol-task-details')?.textContent ?? '', /论坛事项/);
    await act(async () => rows[1]!.click());
    assert.equal(container.querySelector('#patrol-task-details'), null);
    assert.ok(paths.includes('/api/automation/patrol/team-a/scope'));
    await act(async () => tabs[1]!.click());
    assert.doesNotMatch(container.textContent ?? '', /旧调度队列与周期同步|立即扫描一次/);

    const dispatcher = container.querySelector<HTMLSelectElement>('select[aria-label="调度智能体"]')!;
    await act(async () => {
      dispatcher.value = 'codex';
      dispatcher.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    await act(async () => tabs[0]!.click());
    assert.equal(tabs[0]!.getAttribute('aria-pressed'), 'true');
    assert.ok(container.querySelector('.patrol__settings')?.closest('[hidden]'));
    assert.equal(container.querySelector('.assignment'), null);
    await act(async () => tabs[1]!.click());
    assert.equal(dispatcher.value, 'codex');
    const pages = container.querySelectorAll<HTMLButtonElement>('nav[aria-label="自动化页面"] button');
    await act(async () => pages[1]!.click());
    const running = container.querySelector('.auto-running')!;
    assert.equal(running.querySelectorAll('article').length, 1);
    assert.equal(running.querySelector('.auto-running__session')?.getAttribute('href'), '#/chat?agent=codex&session=s1');
    assert.match(running.textContent ?? '', /TAN-1/);
    assert.doesNotMatch(running.textContent ?? '', /TAN-2/);
    await act(async () => pages[0]!.click());
    assert.equal(dispatcher.value, 'codex');
    assert.ok(!container.querySelector('.patrol__settings')!.closest('[hidden]'));
    assert.ok(paths.includes('/api/automation/patrol/team-a/models/codex'));
    assert.deepEqual(Array.from(dispatcher.options, ({ value }) => value), ['', 'codex']);
    registry = [...registry, { ...codex, id: 'dsh', name: 'DSH', adapterType: 'dsh' }];
    await act(async () => { notifyAgentRegistryWrite('/api/agents', 'POST'); });
    assert.deepEqual(Array.from(dispatcher.options, ({ value }) => value), ['', 'codex', 'dsh']);
    registry = registry.filter(({ id }) => id !== 'dsh');
    await act(async () => { notifyAgentRegistryWrite('/api/agents/dsh', 'DELETE'); });
    assert.deepEqual(Array.from(dispatcher.options, ({ value }) => value), ['', 'codex']);
    assert.equal(dispatcher.value, 'codex');
    assert.deepEqual(paths.filter((path) => /^\/api\/(dispatch|schedule)\//.test(path)), []);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});

test('TAN-11163：并发与设备负载视图区分有效上限 0 与未知，并展示新鲜度与排队理由', async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }

  const now = Date.UTC(2026, 11, 14, 10, 0, 0);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.pathname === '/api/automation/patrol') {
      return Response.json({
        items: [{ id: 'team-a', teamId: 'team-a', teamName: 'Daxe', name: '并发轮巡', enabled: true, nextAt: now + 60_000,
          issueCount: 1, doneCount: 0, activeCount: 0, blockedCount: 0 }],
      });
    }
    if (url.pathname === '/api/automation/patrol/team-a') {
      return Response.json({
        settings: {
          enabled: true,
          capacity: { automatic: true, teamLimit: 3 },
          dispatch: { agentId: 'codex' },
          executor: { agentIds: ['codex', 'zero-agent', 'remote-agent'] },
          reviewer: null,
          escalation: null,
          projects: null,
          repositories: [],
        },
        nextAt: now + 60_000,
        projects: [{ id: 'p1', name: 'Daxe' }],
        capacity: [
          {
            agentId: 'codex', agentName: 'Codex', device: 'local', automatic: true, used: 1, effectiveLimit: 3,
            adjustedAt: now - 5_000, sampledAt: now - 1_000, fresh: true, freshness: 'fresh',
            dispatch: 1, execute: 2, reason: '按设备配置初始化',
          },
          {
            agentId: 'zero-agent', agentName: '暂停智能体', device: 'local', automatic: false, used: 0, effectiveLimit: 0,
            adjustedAt: now - 5_000, sampledAt: now - 1_000, fresh: true, freshness: 'fresh',
            dispatch: 0, execute: 0, reason: '团队硬上限',
          },
          {
            agentId: 'remote-agent', agentName: '远端智能体', device: 'remote-pc', automatic: true, used: 0, effectiveLimit: null,
            adjustedAt: now - 5_000, sampledAt: now - 45_000, fresh: false, freshness: 'stale',
            dispatch: 0, execute: 0, reason: '远端指标已过期',
          },
        ],
        tasks: [{
          issueId: 'i1', identifier: 'TAN-11163', title: '并发排队事项', projectId: 'p1', projectName: 'Daxe',
          phase: 'ready', repairs: 0, active: false, capacityWait: 'local · codex · 智能体上限 · 1/1',
        }],
        logs: [],
      });
    }
    if (url.pathname === '/api/automation/patrol/team-a/scope') {
      return Response.json({
        items: [{ issueId: 'i1', identifier: 'TAN-11163', title: '并发排队事项', state: 'todo', projectName: 'Daxe' }],
      });
    }
    if (url.pathname === '/api/agents') {
      return Response.json({
        items: [
          { id: 'codex', name: 'Codex', adapterType: 'codex', scope: 'local', enabled: true, teamId: 'team-a' },
          { id: 'zero-agent', name: '暂停智能体', adapterType: 'codex', scope: 'local', enabled: true, teamId: 'team-a' },
          { id: 'remote-agent', name: '远端智能体', adapterType: 'codex', scope: 'remote', enabled: true, teamId: 'team-a' },
        ],
      });
    }
    return Response.json({ items: [] });
  });

  const { createRoot } = await import('react-dom/client');
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(AutomationPanel, { teamId: 'team-a' })));
    // 轮巡任务详情接入 PatrolDashboard：展示设备并发、智能体负载与等待名额，展开行可查看排队理由。
    const row = container.querySelector<HTMLButtonElement>('.patrol-task-page__row')!;
    await act(async () => row.click());
    const details = container.querySelector('#patrol-task-details')!;
    assert.match(details.textContent ?? '', /等待名额/);
    assert.match(details.textContent ?? '', /设备并发 自动 · 本机/);
    assert.match(details.textContent ?? '', /remote-pc.*数据已过期/);
    const issueRow = details.querySelector<HTMLButtonElement>('.pd-row')!;
    await act(async () => issueRow.click());
    assert.match(details.textContent ?? '', /local · codex · 智能体上限 · 1\/1/);

    // 新建表单保留可调参数，运行明细仅在任务详情显示。
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('nav[aria-label="自动化视图"] button'));
    await act(async () => tabs[1]!.click());
    const form = container.querySelector<HTMLElement>('.patrol__settings')!;
    assert.ok(form.querySelector('[aria-label="并发与设备负载"] input[type="number"]'));
    assert.doesNotMatch(form.textContent ?? '', /远端指标已过期|TAN-11163 等待/);
    assert.match(form.textContent ?? '', /0 个项目 · 0 个事项/);
    assert.ok(form.querySelector<HTMLButtonElement>('.patrol__submit button')?.disabled);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});

test('新建轮巡成功后弹出成功反馈并自动跳转到轮巡任务界面', async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }

  let createdPatrol: { id: string; name: string } | null = null;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.pathname === '/api/automation/patrols' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string; settings: Record<string, unknown> };
      createdPatrol = { id: 'patrol-new-1', name: body.name || 'MCP优化' };
      return Response.json({
        id: createdPatrol.id,
        name: createdPatrol.name,
        settings: { ...body.settings, enabled: true },
      });
    }
    if (url.pathname === '/api/automation/patrol') {
      const items = [
        { id: 'patrol-old', teamId: 'team-a', teamName: 'Daxe', name: '旧轮巡', enabled: !createdPatrol, nextAt: 1,
          issueCount: 1, doneCount: 0, activeCount: 0, blockedCount: 0 },
        ...(createdPatrol ? [{
          id: createdPatrol.id, teamId: 'team-a', teamName: 'Daxe', name: createdPatrol.name, enabled: true, nextAt: 2,
          issueCount: 1, doneCount: 0, activeCount: 0, blockedCount: 0,
        }] : []),
      ];
      return Response.json({ items });
    }
    if (url.pathname === '/api/automation/patrol/team-a' || url.pathname === '/api/automation/patrol/patrol-new-1') {
      return Response.json({
        id: url.pathname.endsWith('patrol-new-1') ? 'patrol-new-1' : 'patrol-old',
        settings: { enabled: true, dispatch: { agentId: 'codex' }, executor: {}, reviewer: null, escalation: null, projects: null, repositories: [] },
        nextAt: 2,
        projects: [{ id: 'p1', name: 'daxe' }],
        tasks: [],
        logs: [],
      });
    }
    if (url.pathname.endsWith('/scope')) {
      return Response.json({ items: [{ issueId: 'i1', identifier: 'TAN-1', title: '优化 MCP', state: 'todo', projectName: 'daxe' }] });
    }
    if (url.pathname === '/api/issues') {
      return Response.json({ items: [{ id: 'i1', identifier: 'TAN-1', title: '优化 MCP', state: 'todo', priority: 'medium', projectId: 'p1', teamId: 'team-a' }] });
    }
    if (url.pathname === '/api/projects/p1') {
      return Response.json({ id: 'p1', name: 'daxe', milestones: [] });
    }
    if (url.pathname === '/api/agents') {
      return Response.json({ items: [{ id: 'codex', name: 'Codex', adapterType: 'codex', scope: 'local', enabled: true, teamId: 'team-a' }] });
    }
    if (url.pathname === '/api/agents/status') {
      return Response.json({ items: [{ agentId: 'codex', name: 'Codex', status: 'idle' }] });
    }
    if (url.pathname === '/api/automation/patrol/team-a/models/codex') {
      return Response.json({ models: [{ id: 'sol', label: 'Sol', efforts: [] }] });
    }
    return Response.json({ items: [] });
  });

  const { createRoot } = await import('react-dom/client');
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(AutomationPanel, { teamId: 'team-a' })));
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('nav[aria-label="自动化视图"] button'));
    await act(async () => tabs[1]!.click());

    // 填写轮巡名称并勾选项目
    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="轮巡名称"]')!;
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(nameInput, 'MCP优化');
      nameInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    const selectAllProjects = container.querySelector<HTMLInputElement>('input[aria-label="全选轮巡项目"]')!;
    await act(async () => selectAllProjects.click());
    const issueTrigger = container.querySelector<HTMLButtonElement>('.patrol__issue-trigger')!;
    await act(async () => issueTrigger.click());
    const selectAllIssues = container.querySelector<HTMLInputElement>('input[aria-label="全选轮巡事项"]')!;
    await act(async () => selectAllIssues.click());
    const closeModal = container.querySelector<HTMLButtonElement>('.patrol-issue-modal button[aria-label="关闭"]')!;
    await act(async () => closeModal.click());

    const submit = container.querySelector<HTMLButtonElement>('.patrol__submit button')!;
    assert.equal(submit.disabled, false, '已选项目、事项与调度智能体后应可提交');
    await act(async () => submit.click());

    // 1. 弹出全局 toast 成功反馈
    const toastHost = window.document.getElementById('daex-toast');
    assert.match(toastHost?.textContent ?? '', /新建轮巡成功：「MCP优化」/);

    // 2. 自动跳转到轮巡任务视图，并展示反馈横幅与新建的轮巡任务
    assert.equal(tabs[0]!.getAttribute('aria-pressed'), 'true');
    assert.ok(container.querySelector('.patrol__settings')?.closest('[hidden]'));
    const notice = container.querySelector<HTMLElement>('.patrol-task-page__notice');
    assert.match(notice?.textContent ?? '', /新建轮巡成功：「MCP优化」已启用/);
    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('.patrol-task-page__row'));
    const newRow = rows.find((row) => row.textContent?.includes('MCP优化'));
    assert.ok(newRow, '轮巡任务列表应展示新建的「MCP优化」');
    assert.equal(newRow.getAttribute('aria-expanded'), 'true', '应自动展开刚创建的轮巡任务');

    // 3. 关闭提示横幅
    const closeBtn = notice?.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]');
    assert.ok(closeBtn);
    await act(async () => closeBtn.click());
    assert.equal(container.querySelector('.patrol-task-page__notice'), null);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});
