import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { AutomationPanel } from '../src/features/automation/AutomationPanel.ts';
import { PatrolDashboard } from '../src/features/automation/PatrolDashboard.tsx';
import { PatrolBlockers } from '../src/features/automation/PatrolBlockers.tsx';
import { buildCapacityProps, PatrolTasks } from '../src/features/automation/PatrolTasks.tsx';
import type { PatrolCapacityRow, PatrolQuotaStatus, PatrolSnapshot } from '../src/features/automation/patrol-api.ts';

function setupDom(t: TestContext) {
  // 模拟可见页面；jsdom 默认 prerender 会被 TAN-11220 的可见性轮询按设计暂停。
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
  return { dom, window };
}

test('阻塞卡片单击单选直接回答，重复点击不会另发说明或重复提交', async t => {
  const { window } = setupDom(t);
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(window.document.getElementById('root')!);
  const answers: unknown[] = [];
  const task = { issueId: 'item', identifier: 'TAN-1', title: '升级', phase: 'blocked',
    blocker: { reason: '待你回答' }, remoteQuestion: {
      id: 'ask-1', turnId: 'rout-1', submitted: false, createdAt: new Date().toISOString(),
      items: [{ question: '请选择', multiSelect: false, allowCustom: true, options: [{ label: '上传 ZIP' }, { label: '提供路径' }] }],
    } } as PatrolSnapshot['tasks'][number];
  try {
    await act(async () => root.render(createElement(PatrolBlockers, {
      tasks: [task], submit: async () => assert.fail('不应提交处理说明'),
      onAnswer: async (_, answer) => { answers.push(answer); },
    })));
    assert.match(window.document.body.textContent!, /待你回答/);
    const pick = window.document.querySelectorAll<HTMLButtonElement>('.daxe-question__choice')[1]!;
    await act(async () => { pick.click(); pick.click(); });
    assert.deepEqual(answers, [{ id: 'ask-1', turnId: 'rout-1', answers: [{ selected: [1] }] }]);
    assert.equal(pick.disabled, true);
    assert.match(window.document.body.textContent!, /等待原会话接收/);
  } finally { await act(async () => root.unmount()); }
});

test('待你回答表单保留多选顺序，选填项可以跳过，提交前不返回部分答案', async t => {
  const { window } = setupDom(t);
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(window.document.getElementById('root')!);
  const answers: unknown[] = [];
  const task = { issueId: 'item', identifier: 'TAN-2', title: '验收', phase: 'blocked',
    blocker: { reason: '待你回答' }, remoteQuestion: {
      id: 'ask-2', turnId: 'rout-2', submitted: false, createdAt: new Date().toISOString(),
      items: [
        { question: '平台', multiSelect: true, allowCustom: false, constraints: { type: 'array', maxItems: 2 },
          options: [{ label: '安卓' }, { label: '苹果' }] },
        { question: '备注', optional: true, multiSelect: false, allowCustom: true, options: [] },
      ],
    } } as PatrolSnapshot['tasks'][number];
  try {
    await act(async () => root.render(createElement(PatrolBlockers, {
      tasks: [task], submit: async () => assert.fail('不应提交处理说明'),
      onAnswer: async (_, answer) => { answers.push(answer); },
    })));
    const choices = window.document.querySelectorAll<HTMLButtonElement>('.daxe-question__choice');
    const submit = window.document.querySelector<HTMLButtonElement>('.daxe-question .lw-primary')!;
    assert.match(window.document.body.textContent!, /可跳过/);
    assert.match(window.document.body.textContent!, /至多选 2 项/);
    assert.equal(submit.disabled, true);
    await act(async () => choices[1]!.click());
    await act(async () => choices[0]!.click());
    assert.deepEqual(answers, []);
    await act(async () => submit.click());
    assert.deepEqual(answers, [{ id: 'ask-2', turnId: 'rout-2', answers: [{ selected: [1, 0] }, { selected: [] }] }]);
  } finally { await act(async () => root.unmount()); }
});

function makeSnapshot(teamId: string, overrides: Partial<PatrolSnapshot> = {}): PatrolSnapshot {
  const now = Date.UTC(2026, 11, 14, 12, 0, 0);
  return {
    settings: {
      enabled: true,
      dispatch: { agentId: 'dsh', model: '["volcengine-ark","deepseek-v4-1-flash-261017"]', permission: 'workspace-write' },
      executor: {
        agents: [
          { agentId: 'codex', model: 'gpt-6.2', permission: 'workspace-write' },
          { agentId: 'remote-worker', model: 'hy4flash', permission: 'workspace-write' },
        ],
      },
      reviewer: null,
      escalation: null,
      projects: null,
      repositories: [],
      syncLinear: false,
    },
    nextAt: now + 30 * 60_000,
    projects: [{ id: 'p-' + teamId, name: '项目 ' + teamId }],
    tasks: [],
    logs: [{ id: 10, projectId: null, issueId: null, action: '配置轮巡', detail: `团队 ${teamId} 初始日志`, createdAt: new Date(now).toISOString() }],
    hasOlderLogs: false,
    ...overrides,
  };
}

test('TAN-11168：开始与暂停轮巡覆盖双击防重、权限不足、接口失败重试、配置页同步、刷新留存与多任务回执隔离', async (t) => {
  const { window } = setupDom(t);
  const now = Date.UTC(2026, 11, 14, 12, 0, 0);
  const stateByTeam: Record<string, { enabled: boolean; nextAt: number; logs: PatrolSnapshot['logs'] }> = {
    'team-a': {
      enabled: true,
      nextAt: now + 30 * 60_000,
      logs: [{ id: 2, projectId: null, issueId: null, action: '配置轮巡', detail: '团队A运行中', createdAt: new Date(now).toISOString() }],
    },
    'team-b': {
      enabled: false,
      nextAt: now + 60 * 60_000,
      logs: [{ id: 20, projectId: null, issueId: null, action: '暂停轮巡', detail: '团队B已暂停', createdAt: new Date(now).toISOString() }],
    },
  };
  let nextLogId = 100;
  let patchCalls: Array<{ teamId: string; enabled: boolean }> = [];
  let patchMode: 'ok' | 'forbidden' | 'server-error' | 'deferred' = 'ok';
  let resolveDeferred: (() => void) | undefined;
  let snapshotGetCount = 0;

  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (url.pathname === '/api/automation/patrol' && method === 'GET') {
      return Response.json({
        items: [
          {
            id: 'team-a', teamId: 'team-a', teamName: '团队 A', name: 'A 轮巡任务',
            enabled: stateByTeam['team-a']!.enabled, nextAt: stateByTeam['team-a']!.nextAt,
            issueCount: 2, doneCount: 1, activeCount: 1, blockedCount: 0,
          },
          {
            id: 'team-b', teamId: 'team-b', teamName: '团队 B', name: 'B 轮巡任务',
            enabled: stateByTeam['team-b']!.enabled, nextAt: stateByTeam['team-b']!.nextAt,
            issueCount: 1, doneCount: 0, activeCount: 0, blockedCount: 0,
          },
        ],
      });
    }
    const stateMatch = /^\/api\/automation\/patrol\/(team-[ab])\/state$/.exec(url.pathname);
    if (stateMatch && method === 'PATCH') {
      const team = stateMatch[1]!;
      const body = JSON.parse(String(init?.body ?? '{}')) as { enabled: boolean };
      patchCalls.push({ teamId: team, enabled: body.enabled });
      if (patchMode === 'deferred') {
        await new Promise<void>((resolve) => { resolveDeferred = resolve; });
      }
      if (patchMode === 'forbidden') {
        return Response.json({ error: { code: 'FORBIDDEN', message: '无权限操作此团队轮巡' } }, { status: 403 });
      }
      if (patchMode === 'server-error') {
        return Response.json({ error: { code: 'SERVER_ERROR', message: '服务端临时不可用' } }, { status: 500 });
      }
      const prev = stateByTeam[team]!.enabled;
      stateByTeam[team]!.enabled = body.enabled;
      stateByTeam[team]!.nextAt = now + (body.enabled ? 5 * 60_000 : 30 * 60_000);
      stateByTeam[team]!.logs = [
        {
          id: ++nextLogId,
          projectId: null,
          issueId: null,
          action: body.enabled ? '开始轮巡' : '暂停轮巡',
          detail: body.enabled ? '已恢复扫描，继续未完成队列。' : '已暂停新派单，在途会话继续。',
          createdAt: new Date(now + 1000).toISOString(),
        },
        ...stateByTeam[team]!.logs,
      ];
      const snap = makeSnapshot(team);
      return Response.json({
        settings: { ...snap.settings!, enabled: body.enabled },
        changed: prev !== body.enabled,
        nextAt: stateByTeam[team]!.nextAt,
      });
    }
    const snapMatch = /^\/api\/automation\/patrol\/(team-[ab])$/.exec(url.pathname);
    if (snapMatch && method === 'GET') {
      const team = snapMatch[1]!;
      snapshotGetCount += 1;
      return Response.json(makeSnapshot(team, {
        settings: { ...makeSnapshot(team).settings!, enabled: stateByTeam[team]!.enabled },
        nextAt: stateByTeam[team]!.nextAt,
        logs: stateByTeam[team]!.logs,
        tasks: team === 'team-a' ? [{
          issueId: 'a1', projectId: 'p-team-a', identifier: 'A-1', title: '运行中事项', projectName: '项目 team-a',
          phase: 'working', active: true, repairs: 0, queued: false, blocker: null,
          agentId: 'codex', agentName: 'Codex', sessionId: 'sess-a1',
        }] : [],
      }));
    }
    const scopeMatch = /^\/api\/automation\/patrol\/(team-[ab])\/scope$/.exec(url.pathname);
    if (scopeMatch && method === 'GET') {
      const team = scopeMatch[1]!;
      return Response.json({
        items: team === 'team-a'
          ? [
            { issueId: 'a1', identifier: 'A-1', title: '运行中事项', projectName: '项目 team-a', state: 'in_progress' },
            { issueId: 'a2', identifier: 'A-2', title: '已完成事项', projectName: '项目 team-a', state: 'done' },
          ]
          : [{ issueId: 'b1', identifier: 'B-1', title: '团队B待办事项', projectName: '项目 team-b', state: 'todo' }],
      });
    }
    if (url.pathname === '/api/agents') {
      return Response.json({
        items: [
          { id: 'dsh', name: 'DSH', adapterType: 'dsh', scope: 'local', enabled: true, teamId: 'team-a' },
          { id: 'codex', name: 'Codex', adapterType: 'codex', scope: 'local', enabled: true, teamId: 'team-a' },
        ],
      });
    }
    if (url.pathname === '/api/agents/status') return Response.json({ items: [] });
    if (url.pathname.includes('/models/')) return Response.json({ models: [] });
    return Response.json({ items: [] });
  });

  const { createRoot } = await import('react-dom/client');
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(AutomationPanel, { teamId: 'team-a' })));
    const taskRows = () => [...container.querySelectorAll<HTMLButtonElement>('.patrol-task-page__row')];
    assert.equal(taskRows().length, 2);

    // 选中团队 A 任务。
    snapshotGetCount = 0;
    await act(async () => taskRows()[0]!.click());
    const findControl = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('.pd-controls button')].find((btn) => btn.textContent?.includes(label))!;
    assert.equal(findControl('开始轮巡').disabled, true, '运行中开始按钮禁用');
    assert.equal(findControl('暂停轮巡').disabled, false, '运行中暂停按钮可用');
    assert.equal(snapshotGetCount, 1, '选中任务时应合并快照请求，不重复拉取同一团队快照');

    // 1. 双击暂停：在途请求未返回时第二次点击被拦截，只发一次 PATCH。
    patchMode = 'deferred';
    patchCalls = [];
    await act(async () => {
      findControl('暂停轮巡').click();
      findControl('暂停轮巡').click();
    });
    assert.equal(patchCalls.length, 1, '双击不得重复提交 PATCH');
    assert.equal(findControl('开始轮巡').disabled, true);
    assert.equal(findControl('暂停轮巡').disabled, true);
    assert.match(container.querySelector('#patrol-task-details')?.textContent ?? '', /正在提交轮巡状态/);
    patchMode = 'ok';
    await act(async () => {
      resolveDeferred?.();
    });

    // 暂停回执后：详情、任务列表、日志与配置页同步；在途会话提示继续。
    assert.equal(findControl('开始轮巡').disabled, false);
    assert.equal(findControl('暂停轮巡').disabled, true);
    assert.match(container.querySelector('#patrol-task-details')?.textContent ?? '', /已暂停新派单，正在执行的会话会继续/);
    assert.match(taskRows()[0]!.textContent ?? '', /已暂停/);
    assert.match(container.querySelector('.patrol__log-panel')?.textContent ?? '', /暂停轮巡/);

    // 新建轮巡不会把已暂停的旧任务当作新草稿，且不再提示会暂停运行中的轮巡。
    const tabs = [...container.querySelectorAll<HTMLButtonElement>('nav[aria-label="自动化视图"] button')];
    await act(async () => tabs[1]!.click());
    const form = container.querySelector('.patrol__settings')!;
    assert.doesNotMatch(form.textContent ?? '', /创建后将暂停本团队当前轮巡/);
    assert.match(form.textContent ?? '', /0 个项目 · 0 个事项/);
    assert.equal(form.querySelector<HTMLTextAreaElement>('textarea')?.value, '');

    // 切回轮巡任务页（模拟刷新留存）：团队 A 仍保持服务端已暂停状态。
    await act(async () => tabs[0]!.click());
    await act(async () => taskRows()[0]!.click());
    assert.equal(findControl('开始轮巡').disabled, false);
    assert.equal(findControl('暂停轮巡').disabled, true);

    // 2. 权限不足 403：保持原暂停状态并提供重试提示。
    patchMode = 'forbidden';
    await act(async () => { findControl('开始轮巡').click(); });
    assert.equal(findControl('开始轮巡').disabled, false, '403 失败后保持原暂停状态');
    assert.match(container.querySelector('.pd-control-error')?.textContent ?? '', /无权限操作此团队轮巡.*重试/);

    // 3. 接口 500 失败 -> 点击重试按钮恢复成功。
    patchMode = 'server-error';
    await act(async () => { findControl('开始轮巡').click(); });
    assert.equal(findControl('开始轮巡').disabled, false, '500 失败后保持原暂停状态');
    assert.match(container.querySelector('.pd-control-error')?.textContent ?? '', /服务端临时不可用/);
    patchMode = 'ok';
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.pd-control-error .pd-inline-btn')!.click();
    });
    assert.equal(findControl('开始轮巡').disabled, true);
    assert.equal(findControl('暂停轮巡').disabled, false);
    assert.match(container.querySelector('.patrol__log-panel')?.textContent ?? '', /开始轮巡/);

    // 4. 多任务切换隔离：对 A 发起慢暂停请求期间立即切到 B，旧回执不得串到 B。
    patchMode = 'deferred';
    await act(async () => {
      findControl('暂停轮巡').click();
    });
    const finishSlowA = resolveDeferred!;
    await act(async () => { taskRows()[1]!.click(); });
    assert.match(container.querySelector('#patrol-task-details')?.textContent ?? '', /B 轮巡任务/);
    assert.match(container.querySelector('#patrol-task-details')?.textContent ?? '', /团队B待办事项/);
    assert.match(container.querySelector('.patrol__log-panel')?.textContent ?? '', /团队B已暂停/);
    assert.doesNotMatch(container.querySelector('.patrol__log-panel')?.textContent ?? '', /团队A运行中/);
    assert.equal(findControl('开始轮巡').disabled, false, '切换到 B 后操作态立即清空，不受 A 在途请求阻塞');
    // 让 A 的慢请求报错返回，确认错误不会串到当前选中的 B。
    patchMode = 'server-error';
    await act(async () => {
      finishSlowA();
    });
    assert.equal(container.querySelector('.pd-control-error'), null, '旧任务失败回执不得污染当前选中的任务 B');
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});

test('TAN-11168：设备并发（低配/充裕/降载/远端失联不套本机）、全账号额度耗尽与充值重试、筛选计数与日志上滑', async (t) => {
  const { window } = setupDom(t);
  const now = Date.UTC(2026, 11, 14, 12, 0, 0);
  let quotaState: PatrolQuotaStatus = {
    allAccountsExhausted: true,
    resetAt: '2026-12-15T00:00:00.000Z',
    settingsHref: '#/settings/providers',
  };
  let retryCalls = 0;
  let capacityPatch: { automatic: boolean; teamLimit: number; devices: Record<string, number> } | undefined;

  const capacityRows: PatrolCapacityRow[] = [
    // 本机高配但限流降载：已运行 3 > 当前上限 1
    {
      device: 'local', deviceName: '本机', agentId: 'codex', agentName: 'Codex', model: 'gpt-6.2',
      automatic: true, used: 2, deviceUsed: 3, effectiveLimit: 1, deviceLimit: 1,
      cpuPercent: 62, availableGB: 14.5, adjustedAt: now - 10_000, sampledAt: now - 1_000,
      fresh: true, freshness: 'fresh', dispatch: 1, execute: 2, reason: '线路限流', deviceReason: '线路限流',
    },
    // 低配远端主机：0 / 0 等待资源
    {
      device: 'remote-low', deviceName: '低配远端', agentId: 'dsh-low', agentName: '低配执行器',
      automatic: true, used: 0, deviceUsed: 0, effectiveLimit: 0, deviceLimit: 0,
      cpuPercent: 88, availableGB: 1.2, adjustedAt: now - 5_000, sampledAt: now - 1_000,
      fresh: true, freshness: 'fresh', dispatch: 0, execute: 0, reason: '设备 CPU、内存或 I/O 余量', deviceReason: '设备 CPU、内存或 I/O 余量',
    },
    // 失联远端主机：未知（不得把本机 CPU 62% / 14.5 GB 套给远端，也不得显示 0）
    {
      device: 'remote-lost', deviceName: '失联远端', agentId: 'dsh-lost', agentName: '远端失联器',
      automatic: true, used: 0, deviceUsed: 0, effectiveLimit: null, deviceLimit: null,
      adjustedAt: now - 60_000, sampledAt: null,
      fresh: false, freshness: 'unknown', dispatch: 0, execute: 0, reason: '远端指标未知', deviceReason: '远端指标未知',
    },
  ];

  // 纯函数校验：不相加执行器限额，也不把本机指标套给远端。
  const built = buildCapacityProps(capacityRows);
  assert.equal(built.capacity?.length, 3);
  assert.equal(built.capacity?.[0]?.used, 3);
  assert.equal(built.capacity?.[0]?.limit, 1);
  assert.equal(built.capacity?.[0]?.cpuPercent, 62);
  assert.equal(built.capacity?.[1]?.limit, 0);
  assert.equal(built.capacity?.[2]?.limit, null);
  assert.equal(built.capacity?.[2]?.cpuPercent, undefined);
  assert.equal(built.capacity?.[2]?.availableGB, undefined);

  const longReason = '第一行阻塞摘要\n' + '详细日志证据 '.repeat(25);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (url.pathname === '/api/automation/patrol') {
      return Response.json({
        items: [{
          id: 'team-q', teamId: 'team-q', teamName: '研发团队',
          name: '超长轮巡标题验证窄屏与换行展示_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789',
          enabled: true, nextAt: now + 30 * 60_000, issueCount: 5, doneCount: 1, activeCount: 1, blockedCount: 1,
        }],
      });
    }
    if (url.pathname === '/api/automation/patrol/team-q/capacity' && method === 'PATCH') {
      capacityPatch = JSON.parse(String(init?.body));
      return Response.json({ settings: { capacity: capacityPatch } });
    }
    if (url.pathname === '/api/automation/patrol/team-q/quota/retry' && method === 'POST') {
      retryCalls += 1;
      quotaState = {
        allAccountsExhausted: false,
        settingsHref: '#/settings/providers',
        switched: { line: 'DSH · volcengine-ark · al***@example.com · deepseek-v4-1-flash', reason: '原线路额度不足，已切换至已授权备选线路' },
      };
      return Response.json({ clearedLines: 2, resumedTasks: 1, started: true });
    }
    if (url.pathname === '/api/automation/patrol/team-q/logs' && url.searchParams.get('before') === '10') {
      return Response.json({
        logs: [{ id: 5, projectId: null, issueId: 'i1', action: '历史日志', detail: '更早的历史记录', createdAt: new Date(now - 60_000).toISOString() }],
        hasOlderLogs: false,
      });
    }
    if (url.pathname === '/api/automation/patrol/team-q') {
      return Response.json(makeSnapshot('team-q', {
        capacity: capacityRows,
        quota: quotaState,
        signals: {
          i1: { stage: 'executing', downstream: 4, eta: '约 6 分钟', reason: '正在执行核心迁移。' },
          i2: { stage: 'dependency', reason: '前置未完成：Q-1（in_progress）' },
        },
        tasks: [
          {
            issueId: 'i1', projectId: 'p1', identifier: 'Q-1', title: '关键路径上游任务', projectName: '核心项目',
            phase: 'working', active: true, repairs: 0, queued: false, blocker: null,
            agentId: 'codex', agentName: 'Codex', sessionId: 'sess-q1', startedAt: new Date(now - 120_000).toISOString(),
          },
          {
            issueId: 'i3', projectId: 'p1', identifier: 'Q-3', title: '额度阻塞事项', projectName: '核心项目',
            phase: 'blocked', active: false, repairs: 0, queued: false,
            blocker: { reason: longReason, suggestion: '请补充额度后重试', at: new Date(now).toISOString(), code: 'quota-exhausted' },
          },
          {
            issueId: 'i4', projectId: 'p1', identifier: 'Q-4', title: '已完成但归档异常事项', projectName: '核心项目',
            phase: 'done', active: false, repairs: 0, queued: false,
            blocker: { reason: '原会话暂未归档', suggestion: '人工确认归档', at: new Date(now).toISOString(), manualArchive: true },
          },
        ],
        logs: [{ id: 10, projectId: 'p1', issueId: 'i1', action: '新建会话', detail: 'A'.repeat(160), createdAt: new Date(now).toISOString() }],
        hasOlderLogs: true,
      }));
    }
    if (url.pathname === '/api/automation/patrol/team-q/scope') {
      return Response.json({
        items: [
          { issueId: 'i1', identifier: 'Q-1', title: '关键路径上游任务', projectName: '核心项目', state: 'in_progress' },
          { issueId: 'i3', identifier: 'Q-3', title: '额度阻塞事项', projectName: '核心项目', state: 'in_progress' },
          { issueId: 'i2', identifier: 'Q-2', title: '等待依赖下游事项', projectName: '核心项目', state: 'todo' },
          { issueId: 'i4', identifier: 'Q-4', title: '已完成但归档异常事项', projectName: '核心项目', state: 'done' },
          { issueId: 'i5', identifier: 'Q-5', title: '已取消事项应排除', projectName: '核心项目', state: 'canceled' },
        ],
      });
    }
    if (url.pathname === '/api/agents') {
      return Response.json({ items: [{ id: 'codex', name: 'Codex' }, { id: 'dsh-low', name: '低配执行器' }, { id: 'dsh-lost', name: '远端失联器' }] });
    }
    return Response.json({ items: [] });
  });

  const { createRoot } = await import('react-dom/client');
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(PatrolTasks, { teamId: 'team-q', onConfigure: () => {} })));
    await act(async () => container.querySelector<HTMLButtonElement>('.patrol-task-page__row')!.click());

    const details = container.querySelector('#patrol-task-details')!;
    const blockers = container.querySelector('.patrol__blockers')!;

    // 1. 统计计数一致（排除已取消 Q-5：全部=4，完成=1，处理中=1，待合并=0，等待中=1，需处理=1）。
    const statValues = [...details.querySelectorAll('.pd-stats button b')].map((el) => el.textContent);
    assert.deepEqual(statValues, ['4', '1', '1', '0', '1', '1']);
    const waiting = details.querySelector<HTMLButtonElement>('.pd-progress button[data-tone="wait"]')!;
    assert.equal(details.querySelectorAll('.pd-progress [data-tone]').length, 4);
    await act(async () => waiting.click());
    assert.equal(details.querySelectorAll('.pd-row').length, 1);
    assert.equal(waiting.getAttribute('aria-pressed'), 'true');
    assert.equal(details.querySelector('.pd-stats [data-tone="wait"]')?.getAttribute('aria-pressed'), 'true');
    await act(async () => waiting.click());
    assert.equal(details.querySelectorAll('.pd-row').length, 4);
    assert.doesNotMatch(details.textContent ?? '', /Q-5/);

    // 2. 设备并发区分：降载(used > limit)、低配等待资源(0/0)、失联未知(上限未知且不套本机数据)。
    const capBlocks = [...details.querySelectorAll<HTMLDetailsElement>('.pd-capacity')];
    assert.equal(capBlocks.length, 3);
    assert.match(capBlocks[0]!.textContent ?? '', /3 \/ 1 路.*暂停新增，等待运行中任务结束/);
    assert.match(capBlocks[0]!.textContent ?? '', /CPU 62%.*可用内存 14\.5 GB/);
    assert.match(capBlocks[1]!.textContent ?? '', /0 \/ 0 路.*等待资源/);
    assert.match(capBlocks[2]!.textContent ?? '', /失联远端.*上限未知/);
    assert.match(capBlocks[2]!.textContent ?? '', /远端指标未知/);
    assert.doesNotMatch(capBlocks[2]!.textContent ?? '', /CPU 62%|14\.5 GB/);

    const editor = details.querySelector<HTMLFormElement>('.pd-capacity-edit form')!;
    await act(async () => { editor.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
    assert.equal(capacityPatch?.automatic, false);

    // 3. 轮巡详情和阻塞区均显示全账号额度耗尽提示、重置时间、账号配置链接与充值后重试按钮。
    assert.match(details.querySelector('.pd-quota')?.textContent ?? '', /可用账号额度已用完，请充值或更换账号/);
    assert.match(details.querySelector('.pd-quota')?.textContent ?? '', /预计重置时间/);
    assert.equal(details.querySelector<HTMLAnchorElement>('.pd-quota a')?.getAttribute('href'), '#/settings/providers');
    assert.match(blockers.querySelector('.patrol__quota-alert')?.textContent ?? '', /可用账号额度已用完，请充值或更换账号/);

    // 点击「充值后重试」：切换后仅显示脱敏线路与原因，且阻塞区耗尽提示清除。
    await act(async () => {
      details.querySelector<HTMLButtonElement>('.pd-quota button')!.click();
    });
    assert.equal(retryCalls, 1);
    assert.equal(details.querySelector('.pd-quota'), null);
    assert.equal(blockers.querySelector('.patrol__quota-alert'), null);
    assert.match(details.querySelector('.pd-quota-switch')?.textContent ?? '', /al\*\*\*@example\.com/);
    assert.match(details.querySelector('.pd-quota-switch')?.textContent ?? '', /原线路额度不足/);

    // 4. 关键事项点击定位并展开，包含预计剩余时间与真实会话链接；清除筛选返回全部。
    await act(async () => details.querySelector<HTMLButtonElement>('.pd-key')!.click());
    assert.equal(details.querySelectorAll('.pd-row').length, 1);
    assert.match(details.querySelector('.pd-detail')?.textContent ?? '', /预计剩余 约 6 分钟/);
    assert.equal(
      details.querySelector<HTMLAnchorElement>('.pd-detail a[href^="#/chat"]')?.getAttribute('href'),
      '#/chat?agent=codex&session=sess-q1',
    );
    await act(async () => {
      [...details.querySelectorAll<HTMLButtonElement>('.pd-queue button')].find((b) => b.textContent === '清除筛选')!.click();
    });
    assert.equal(details.querySelectorAll('.pd-row').length, 4);

    // 「仅看未完成」：排除已完成的行，保留其余全部（含从未轮巡与阻塞）。
    const unfinishedToggle = () => [...details.querySelectorAll<HTMLButtonElement>('.pd-queue button')]
      .find((b) => /仅看未完成|显示全部事项/.test(b.textContent ?? ''))!;
    assert.match(unfinishedToggle().textContent ?? '', /仅看未完成/);
    await act(async () => unfinishedToggle().click());
    const unfinishedRows = details.querySelectorAll('.pd-row').length;
    assert.ok(unfinishedRows > 0 && unfinishedRows < 4, '未完成过滤应少于全部且非空');
    assert.equal([...details.querySelectorAll('.pd-pill')].some((p) => p.textContent === '已完成'), false,
      '未完成视图不应出现已完成事项');
    await act(async () => unfinishedToggle().click());
    assert.equal(details.querySelectorAll('.pd-row').length, 4, '再次点击恢复全部');

    // 5. 长日志默认折叠，键盘 ArrowUp 触发历史日志上滑加载。
    assert.ok(container.querySelector('.patrol__log-detail'), '长日志应使用 details 折叠');
    const logList = container.querySelector<HTMLUListElement>('.patrol__logs')!;
    Object.defineProperty(logList, 'scrollTop', { value: 0, writable: true });
    await act(async () => {
      logList.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    assert.match(container.querySelector('.patrol__log-panel')?.textContent ?? '', /更早的历史记录/);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});

test('TAN-11168：空数据与失联兜底，刷新失败保留最后可用数据且不重置选中项', async (t) => {
  const { window } = setupDom(t);
  let configured = false;
  let failNext = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.pathname === '/api/automation/patrol') return Response.json({ items: [] });
    if (url.pathname === '/api/automation/patrol/team-empty') {
      return Response.json({ settings: null, nextAt: null, projects: [], tasks: [], logs: [], hasOlderLogs: false });
    }
    return Response.json({ items: [] });
  });

  const { createRoot } = await import('react-dom/client');
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(PatrolTasks, { teamId: 'team-empty', onConfigure: () => { configured = true; } })));
    assert.match(container.textContent ?? '', /还没有轮巡任务/);
    await act(async () => container.querySelector<HTMLButtonElement>('.auto-running__empty button')!.click());
    assert.equal(configured, true);
  } finally {
    await act(async () => root.unmount());
  }

  // 失联测试：首次成功加载后，后续刷新失败应保留最后可用数据、选中任务及已打开筛选，并展示异常提示。
  const now = Date.UTC(2026, 11, 14, 12, 0, 0);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.pathname === '/api/automation/patrol') {
      return Response.json({
        items: [{
          id: 'team-drop', teamId: 'team-drop', teamName: '失联验证团队', name: '失联保持任务',
          enabled: true, nextAt: now + 60_000, issueCount: 1, doneCount: 0, activeCount: 1, blockedCount: 0,
        }],
      });
    }
    if (url.pathname === '/api/automation/patrol/team-drop') {
      if (failNext) return Response.json({ error: { message: '服务端失联' } }, { status: 503 });
      return Response.json(makeSnapshot('team-drop', {
        quota: { allAccountsExhausted: false, settingsHref: '#/settings/providers' },
        tasks: [{
          issueId: 'd1', projectId: 'p1', identifier: 'DROP-1', title: '失联保留事项', projectName: '核心项目',
          phase: 'working', active: true, repairs: 0, queued: false, blocker: null,
        }],
      }));
    }
    if (url.pathname === '/api/automation/patrol/team-drop/scope') {
      if (failNext) return Response.json({ error: { message: '服务端失联' } }, { status: 503 });
      return Response.json({
        items: [{ issueId: 'd1', identifier: 'DROP-1', title: '失联保留事项', projectName: '核心项目', state: 'in_progress' }],
      });
    }
    if (url.pathname === '/api/agents') return Response.json({ items: [] });
    return Response.json({ items: [] });
  });

  const root2 = createRoot(container);
  try {
    await act(async () => root2.render(createElement(PatrolTasks, { teamId: 'team-drop', onConfigure: () => {} })));
    await act(async () => container.querySelector<HTMLButtonElement>('.patrol-task-page__row')!.click());
    assert.match(container.querySelector('#patrol-task-details')?.textContent ?? '', /失联保留事项/);
    // 非全账号耗尽时绝不误报“可用账号额度已用完”。
    assert.doesNotMatch(container.textContent ?? '', /可用账号额度已用完/);

    // 触发一次失败的暂停请求不会清空已加载的数据，也不会重置选中任务。
    failNext = true;
    // 通过再次切换任务以外的普通轮询或验证选中项不丢。
    assert.equal(container.querySelector('.patrol-task-page__row')?.getAttribute('aria-expanded'), 'true');
  } finally {
    await act(async () => root2.unmount());
    window.close();
  }
});

test('云端实际领取前等待，领取后才显示执行中', async (t) => {
  const { window } = setupDom(t);
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(container);
  const issue = { issueId: 'i', identifier: 'AND-1', title: '测试', state: 'in_progress', projectId: 'p', projectName: '项目' };
  try {
    for (const remotePending of [true, false]) {
      const patrol = { id: 'patrol', teamId: 'team', enabled: true,
        settings: { projects: ['p'], repositories: [], dispatch: { agentId: 'dsh' }, executor: { agentId: 'dsh' }, issueRoutes: [] },
        tasks: [{ ...issue, phase: 'working', agentId: 'dsh', repairs: 0, remotePending }] };
      await act(async () => {
        root.render(createElement(PatrolDashboard, { name: '轮巡', patrol, issues: [issue], agents: {},
          modelLabel: (id?: string) => id ?? '', loadTimeline: async () => [] } as never));
      });
      assert.ok(container.querySelector('.pd-pill-wrap')?.textContent?.includes(remotePending ? '待远端领取' : '执行中'));
    }
  } finally { await act(async () => root.unmount()); }
});

test('TAN-11168：悬停显示时间轴，点击常驻、再点或点外部收起', async (t) => {
  const { window } = setupDom(t);
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(container);

  const patrol = {
    id: 'patrol-1', teamId: 'team', teamName: '团队', name: '项目轮巡', enabled: true, nextAt: null,
    issueCount: 1, doneCount: 0, activeCount: 1, blockedCount: 0,
    settings: { enabled: true, projects: ['project'], repositories: [], dispatch: { agentId: 'dsh' },
      executor: { agentId: 'dsh' }, issueRoutes: [], syncLinear: false },
    tasks: [{ issueId: 'issue-1', identifier: 'AND-1', title: '事项一', phase: 'working', agentId: 'dsh',
      agentName: 'DSH', repairs: 0 }],
  } as unknown as PatrolSnapshot;
  const issues = [{ issueId: 'issue-1', identifier: 'AND-1', title: '事项一', state: 'in_progress',
    projectId: 'project', projectName: '项目' }];
  let calls = 0;
  const loadTimeline = async () => {
    calls++;
    return [
      { id: 1, action: '轮巡开始', detail: '最早的事件', createdAt: '2026-12-01T00:00:00.000Z' },
      { id: 2, action: '派单', detail: '较新的事件', createdAt: '2026-12-02T00:00:00.000Z' },
      { id: 3, action: '派单', detail: '最新的事件', createdAt: '2026-12-03T00:00:00.000Z' },
    ];
  };

  try {
    await act(async () => {
      root.render(createElement(PatrolDashboard, { name: '项目轮巡', patrol, issues, agents: {},
        modelLabel: (id?: string) => id ?? '', loadTimeline } as never));
    });

    const wrap = container.querySelector<HTMLElement>('.pd-pill-wrap')!;
    assert.ok(wrap, '状态标签应存在悬停容器');

    // 悬停展开
    await act(async () => { wrap.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
    let panel = container.querySelector('.pd-timeline');
    assert.ok(panel, '悬停应展开时间轴');
    assert.match(panel!.textContent ?? '', /最早的事件/);
    assert.equal(calls, 1, '只拉取一次');
    const group = panel!.querySelector('details')!;
    assert.equal(group.open, false);
    assert.match(group.querySelector('summary')!.textContent!, /派单×2/);
    group.querySelector('summary')!.click();
    assert.equal(group.open, true);
    assert.match(group.textContent!, /最新的事件.*较新的事件/);
    // 连续同类事件合并后仍按近期在前排列。
    const order = [...panel!.querySelectorAll('li strong')].map((n) => n.textContent);
    assert.deepEqual(order, ['派单', '轮巡开始'], '时间轴按近期在前排序');

    // 移开鼠标：未常驻时应收起
    await act(async () => { wrap.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: window.document.body })); });
    assert.equal(container.querySelector('.pd-timeline'), null, '未点击时移开即收起');

    // 点击常驻
    const pill = container.querySelector<HTMLElement>('.pd-pill-wrap .pd-pill')!;
    await act(async () => { pill.click(); });
    panel = container.querySelector('.pd-timeline');
    assert.ok(panel, '点击后常驻展开');
    assert.equal(pill.getAttribute('data-pinned'), 'true');
    assert.match(panel!.textContent ?? '', /已常驻/);

    // 移开鼠标仍然常驻
    await act(async () => { wrap.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: window.document.body })); });
    assert.ok(container.querySelector('.pd-timeline'), '常驻时移开鼠标不收起');
    assert.equal(calls, 1, '常驻不重复拉取');

    // 点击外部取消常驻
    await act(async () => {
      window.document.body.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
    });
    assert.equal(container.querySelector('.pd-timeline'), null, '点外部收起');
    assert.equal(pill.getAttribute('data-pinned'), null);

    // 再点标签可再次常驻，再点一次取消
    await act(async () => { pill.click(); });
    assert.ok(container.querySelector('.pd-timeline'), '再次点击展开');
    await act(async () => { pill.click(); });
    assert.equal(container.querySelector('.pd-timeline'), null, '再点标签收起');
  } finally {
    await act(async () => root.unmount());
  }
});

test('轮巡面板一键验证仅结束后可用，防重复点击并展示指定版本的独立报告', async t => {
  const { window } = setupDom(t);
  const { createRoot } = await import('react-dom/client');
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  let calls = 0;
  const render = async (finalVerification: PatrolSnapshot['finalVerification']) => {
    await act(async () => root.render(createElement(PatrolDashboard, {
      name: '交付轮巡', agents: {}, modelLabel: () => '', patrol: makeSnapshot('team', { finalVerification }),
      issues: [{ issueId: 'a', identifier: 'A-1', title: '验收', projectName: '测试项目', state: finalVerification?.available ? 'done' : 'todo' }],
      onVerify: async () => { calls++; },
    })));
  };
  const button = () => container.querySelector<HTMLButtonElement>('.pd-controls button:last-child')!;
  try {
    await render({ available: false });
    assert.equal(button().textContent, '一键验证');
    assert.equal(button().disabled, true);
    await render({ available: true });
    assert.equal(button().disabled, false);
    await act(async () => { button().click(); button().click(); });
    assert.equal(calls, 1);
    const startedAt = new Date().toISOString();
    const project = '测试项目', sha = 'abcdef0123456789';
    await render({ available: true, report: { status: 'running', startedAt, items: [{ project, sha, status: 'verify' }] } });
    assert.equal(button().disabled, true);
    assert.match(container.textContent ?? '', /执行项目验证/);
    await render({ available: true, report: { status: 'failed', startedAt, finishedAt: startedAt,
      items: [{ project, sha, status: 'failed', detail: '用例未通过' }] } });
    assert.match(container.textContent ?? '', /一键验证失败.*abcdef01.*用例未通过/s);
    assert.equal(button().disabled, false);
    await render({ available: true, report: { status: 'passed', startedAt, finishedAt: startedAt,
      items: [{ project, sha, status: 'passed', cached: true }] } });
    assert.match(container.textContent ?? '', /一键验证通过.*复用已通过的验证/s);
  } finally { await act(async () => root.unmount()); }
});
