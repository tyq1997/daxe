import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { PatrolBlockers } from '../src/features/automation/PatrolBlockers.tsx';
import { PatrolDashboard } from '../src/features/automation/PatrolDashboard.tsx';
import type { PatrolBlockerAction, PatrolTask } from '../src/features/automation/patrol-api.ts';

function setupDom(t: TestContext) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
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
  return { window };
}

const tasks: PatrolTask[] = [
  {
    issueId: 'issue-quota', projectId: 'project', identifier: 'TAN-11188', title: '额度阻塞事项', projectName: 'daxe',
    phase: 'blocked', repairs: 0, queued: false,
    blocker: {
      reason: '[HTTP 429 Too Many Requests] quota exceeded for tier=free (model=hy4-flash-free)\nat WorkBuddyRunner.turn (runner.ts:218)',
      suggestion: '切换备用模型或补充额度。', at: new Date(Date.now() - 14 * 60_000).toISOString(),
      code: 'quota-exhausted', mode: 'manual', attempts: 2,
      category: 'quota_exceeded', categoryLabel: '额度不足 / 限流',
      summary: 'WorkBuddy 当前免费模型额度已耗尽（HTTP 429），自动轮巡已暂停该事项继续重试。',
      rootCauseEvidence: ['[HTTP 429 Too Many Requests] quota exceeded for tier=free (model=hy4-flash-free)',
        'at WorkBuddyRunner.turn (runner.ts:218)'],
      suggestedActions: [
        { id: 'switch-model', label: '切换备用模型并立即重试', kind: 'recovery', primary: true },
        { id: 'retry-quota', label: '充值后重试', kind: 'recovery' },
        { id: 'open-session', label: '打开对应会话', kind: 'navigate' },
      ],
      rawLogRef: { kind: 'patrol-log', issueId: 'issue-quota', at: new Date().toISOString(), action: '遇到阻塞', lineCount: 2 },
    },
    agentId: 'workbuddy', sessionId: 'session-quota',
  },
  {
    issueId: 'issue-baseline', projectId: 'project', identifier: 'TAN-11175', title: '基线阻塞事项', projectName: 'daxe',
    phase: 'blocked', repairs: 0, queued: false,
    blocker: {
      reason: '合并验证失败：dev 基线自身验证未通过\napps/server/src/modules/sync/legacy.ts:14:9 error TS6133',
      suggestion: '修复基线后重试。', at: new Date(Date.now() - 6 * 60_000).toISOString(),
      category: 'baseline_failure', categoryLabel: '基线验证失败',
      summary: '代码已通过本事项验证，但合并前仓库基线验证失败，需要先修复基线。',
      rootCauseEvidence: ['apps/server/src/modules/sync/legacy.ts:14:9 error TS6133'],
      suggestedActions: [{ id: 'repair-baseline', label: '一键派单修复基线', kind: 'recovery', primary: true }],
    },
  },
];

test('TAN-11199：阻塞卡片首屏展示分类、白话原因、证据与一键推荐动作，原始日志和人工表单默认折叠', async (t) => {
  const { window } = setupDom(t);
  const calls: string[] = [];
  const onAction = async (_task: PatrolTask, action: PatrolBlockerAction) => { calls.push(action.id); };
  const loadLog = async () => [
    { id: 2, action: '遇到阻塞', detail: 'quota exceeded', createdAt: new Date().toISOString() },
    { id: 1, action: '派单', detail: 'dispatch TAN-11188', createdAt: new Date().toISOString() },
  ];
  const { createRoot } = await import('react-dom/client');
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(PatrolBlockers, {
      tasks: tasks.map(task => ({ ...task, automaticRecovery: true })), submit: async () => undefined, onAction, loadLog,
    })));
    // Never pass a React DOM node into a strict equality diff. Its attached
    // Fiber tree can exhaust the test worker while formatting a failure.
    assert.equal(container.querySelectorAll('.patrol__blocker').length, 2, '自动恢复中的事项仍允许人工介入');
    await act(async () => root.render(createElement(PatrolBlockers, {
      tasks: [...tasks, { ...tasks[0]!, issueId: 'auto', automaticRecovery: true }],
      submit: async () => undefined, onAction, loadLog,
    })));

    const cards = [...container.querySelectorAll<HTMLElement>('.patrol__blocker')];
    assert.equal(cards.length, 3, '手动与自动恢复中的阻塞都要显示');
    const quota = cards[0]!;
    assert.match(quota.textContent ?? '', /额度不足 \/ 限流/);
    assert.match(quota.textContent ?? '', /原因总结/);
    assert.match(quota.textContent ?? '', /免费模型额度已耗尽/);
    assert.match(quota.textContent ?? '', /关键报错摘录/);
    assert.match(quota.querySelector('.patrol__blocker-evidence')?.textContent ?? '', /429 Too Many Requests/);
    const primary = quota.querySelector<HTMLButtonElement>('.patrol__blocker-action.is-primary')!;
    assert.match(primary.textContent ?? '', /切换备用模型并立即重试/);
    assert.equal(quota.querySelector<HTMLAnchorElement>('.patrol__blocker-action[href^="#/chat"]')?.getAttribute('href'),
      '#/chat?agent=workbuddy&session=session-quota');

    const details = [...quota.querySelectorAll<HTMLDetailsElement>('.patrol__blocker-details > details')];
    assert.equal(details.length, 2, '底部保留原始日志与人工处理双折叠');
    assert.equal(details[0]!.open, false);
    assert.equal(details[1]!.open, false);
    assert.match(details[0]!.querySelector('summary')?.textContent ?? '', /展开原始技术日志/);
    assert.match(details[1]!.querySelector('summary')?.textContent ?? '', /填写人工处理说明 \/ 上传截图提交调度智能体/);

    await act(async () => { primary.click(); });
    assert.deepEqual(calls, ['switch-model']);

    await act(async () => { details[0]!.querySelector('summary')!.click(); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(details[0]!.open, true);
    assert.match(details[0]!.textContent ?? '', /quota exceeded/);
    assert.match(details[0]!.textContent ?? '', /派单/);

    assert.match(cards[1]!.textContent ?? '', /基线验证失败/);
    assert.match(cards[1]!.textContent ?? '', /一键派单修复基线/);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});

test('TAN-11199：旧回传没有归因字段时按原因码兜底，仍显示原因与打开会话', async (t) => {
  const { window } = setupDom(t);
  const legacy = {
    ...tasks[0]!,
    issueId: 'legacy',
    blocker: {
      reason: '429 Too Many Requests: quota exceeded', suggestion: '补充额度', at: new Date().toISOString(),
      code: 'quota-exhausted',
    },
  } as PatrolTask;
  const { createRoot } = await import('react-dom/client');
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(PatrolBlockers, {
      tasks: [legacy], submit: async () => undefined,
    })));
    assert.match(container.textContent ?? '', /额度不足 \/ 限流/);
    assert.match(container.textContent ?? '', /429 Too Many Requests/);
    assert.match(container.textContent ?? '', /切换备用模型并立即重试/);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});

test('TAN-11199：事项详情同样摘要优先，原始日志折叠在 details 内', async (t) => {
  const { window } = setupDom(t);
  const patrol = {
    settings: {
      enabled: false,
      dispatch: { agentId: 'workbuddy', permission: 'workspace-write' },
      executor: { agentId: 'workbuddy' }, reviewer: null, escalation: null, projects: ['project'],
      repositories: [], syncLinear: false,
    },
    nextAt: null, projects: [{ id: 'project', name: 'daxe' }], tasks, logs: [], hasOlderLogs: false,
  };
  const issues = [
    { issueId: 'issue-quota', identifier: 'TAN-11188', title: '额度阻塞事项', projectName: 'daxe', state: 'in_progress' },
  ];
  const { createRoot } = await import('react-dom/client');
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(PatrolDashboard, {
      name: 'daxe 轮巡演示', patrol, issues, agents: {}, modelLabel: (id?: string) => id ?? '',
      onBlockerAction: async () => undefined,
    } as never)));
    await act(async () => { container.querySelector<HTMLButtonElement>('.pd-row')!.click(); });
    const blocker = container.querySelector<HTMLElement>('.pd-blocker')!;
    assert.ok(blocker, '事项详情应出现摘要优先阻塞块');
    assert.match(blocker.textContent ?? '', /额度不足 \/ 限流/);
    assert.match(blocker.textContent ?? '', /免费模型额度已耗尽/);
    assert.match(blocker.textContent ?? '', /切换备用模型并立即重试/);
    assert.equal(blocker.querySelector<HTMLDetailsElement>('.pd-blocker-raw')?.open, false);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});
