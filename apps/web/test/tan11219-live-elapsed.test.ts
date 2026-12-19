import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

type FiberNode = {
  flags?: number;
  type?: unknown;
  child?: FiberNode | null;
  sibling?: FiberNode | null;
};

const commits: Array<Record<string, number>> = [];
let lastCommittedFibers = new Set<FiberNode>();

function fiberComponentName(type: unknown): string | null {
  if (typeof type === 'function') {
    const fn = type as { displayName?: string; name?: string };
    return fn.displayName || fn.name || null;
  }
  if (type && typeof type === 'object') {
    const wrapper = type as { displayName?: string; type?: unknown };
    if (wrapper.displayName) return wrapper.displayName;
    return fiberComponentName(wrapper.type);
  }
  return null;
}

/**
 * 只读的 React DevTools 提交钩子：统计每次 commit 中 flags 带 PerformedWork 的组件，
 * 用来断言 1 秒计时器只让 LiveElapsed 自身重渲染。
 */
function installDevToolsHook(): void {
  if ('__REACT_DEVTOOLS_GLOBAL_HOOK__' in globalThis) return;
  const renderers = new Map<unknown, unknown>();
  const hook = {
    supportsFiber: true,
    isDisabled: false,
    renderers,
    inject(renderer: unknown) {
      const id = renderers.size + 1;
      renderers.set(id, renderer);
      return id;
    },
    onCommitFiberRoot(
      _rendererId: unknown,
      root: { current?: FiberNode | null } | null | undefined,
    ) {
      const counts: Record<string, number> = {};
      const nextFibers = new Set<FiberNode>();
      const visit = (fiber: FiberNode | null | undefined): void => {
        if (!fiber) return;
        nextFibers.add(fiber);
        // 复用自上一提交的 fiber 对象可能残留旧的 PerformedWork 标记，必须跳过。
        if (!lastCommittedFibers.has(fiber) && ((fiber.flags ?? 0) & 1) !== 0) {
          const name = fiberComponentName(fiber.type);
          if (name) counts[name] = (counts[name] ?? 0) + 1;
        }
        visit(fiber.child);
        visit(fiber.sibling);
      };
      visit(root?.current);
      lastCommittedFibers = nextFibers;
      commits.push(counts);
    },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
  };
  Object.defineProperty(globalThis, '__REACT_DEVTOOLS_GLOBAL_HOOK__', {
    value: hook,
    configurable: true,
  });
}

installDevToolsHook();

function commitNamesSince(start: number): Set<string> {
  const names = new Set<string>();
  for (let i = start; i < commits.length; i += 1) {
    for (const name of Object.keys(commits[i]!)) names.add(name);
  }
  return names;
}

function setupDom(initialHash = '#/') {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="root"></div>
    </body></html>`,
    { url: `http://localhost/${initialHash}`, pretendToBeVisual: true },
  );
  const { window } = dom;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1600 });
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.HTMLInputElement = window.HTMLInputElement as unknown as typeof HTMLInputElement;
  globalThis.HTMLTextAreaElement =
    window.HTMLTextAreaElement as unknown as typeof HTMLTextAreaElement;
  globalThis.HTMLSelectElement = window.HTMLSelectElement as unknown as typeof HTMLSelectElement;
  globalThis.HTMLButtonElement = window.HTMLButtonElement as unknown as typeof HTMLButtonElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.KeyboardEvent = window.KeyboardEvent as unknown as typeof KeyboardEvent;
  globalThis.MouseEvent = window.MouseEvent as unknown as typeof MouseEvent;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.localStorage = window.localStorage;
  globalThis.sessionStorage = window.sessionStorage;
  globalThis.location = window.location as unknown as Location;
  globalThis.history = window.history as unknown as History;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  return { dom, window, container: window.document.querySelector<HTMLElement>('#root')! };
}

const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => unknown, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await flush(20);
  }
  throw new Error('waitFor timed out');
}

test('LiveElapsed：只更新自身文本节点，父组件与兄弟节点不随 1 秒计时器重渲染', async () => {
  const { window, container } = setupDom();
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { LiveElapsed } = await import('../src/components/LiveElapsed.tsx');
  let parentRenders = 0;
  const format = (ms: number) => String(Math.floor(ms / 25));
  function Parent() {
    parentRenders += 1;
    return createElement(
      'div',
      null,
      createElement('span', { 'data-testid': 'static-sibling' }, 'static'),
      createElement(LiveElapsed, {
        startedAt: Date.now(),
        intervalMs: 25,
        format,
        'data-testid': 'live-elapsed',
      }),
    );
  }
  const root = createRoot(container);
  try {
    root.render(createElement(Parent));
    await flush(30);
    const sibling = container.querySelector('[data-testid="static-sibling"]')!;
    const elapsed = container.querySelector('[data-testid="live-elapsed"]')!;
    const before = elapsed.textContent;
    const commitMark = commits.length;

    await flush(140);

    assert.equal(parentRenders, 1, '计时器不应触发父组件重渲染');
    assert.notEqual(elapsed.textContent, before, 'LiveElapsed 文本应随计时刷新');
    assert.equal(container.querySelector('[data-testid="live-elapsed"]'), elapsed);
    assert.equal(container.querySelector('[data-testid="static-sibling"]'), sibling);
    assert.equal(sibling.textContent, 'static');
    assert.deepEqual([...commitNamesSince(commitMark)], ['LiveElapsed']);
    assert.ok(commits.length > commitMark);
  } finally {
    root.unmount();
    window.close();
  }
});

test('LiveElapsed：document.hidden 为 true 时暂停刷新，恢复前台后立即校准并继续', async () => {
  const { window, container } = setupDom();
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { LiveElapsed } = await import('../src/components/LiveElapsed.tsx');
  let hidden = false;
  Object.defineProperty(window.document, 'hidden', { configurable: true, get: () => hidden });
  const root = createRoot(container);
  try {
    root.render(
      createElement(LiveElapsed, {
        startedAt: Date.now(),
        intervalMs: 25,
        format: (ms: number) => String(Math.floor(ms / 25)),
        'data-testid': 'live-elapsed',
      }),
    );
    await flush(70);
    const elapsed = container.querySelector('[data-testid="live-elapsed"]')!;
    const runningText = elapsed.textContent;
    assert.ok(Number(runningText) > 0, '前台时文本应刷新');

    hidden = true;
    window.document.dispatchEvent(new window.Event('visibilitychange'));
    await flush(30);
    const frozenText = elapsed.textContent;
    const commitMark = commits.length;
    await flush(120);
    assert.equal(elapsed.textContent, frozenText, '后台期间耗时文本不应变化');
    assert.equal(commits.length, commitMark, '后台期间不应产生计时提交');

    hidden = false;
    window.document.dispatchEvent(new window.Event('visibilitychange'));
    await flush(70);
    assert.notEqual(elapsed.textContent, frozenText, '回到前台后应立即校准并继续刷新');
  } finally {
    root.unmount();
    window.close();
  }
});

test('LiveElapsed：卸载时清理定时器', async () => {
  const { window, container } = setupDom();
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { LiveElapsed } = await import('../src/components/LiveElapsed.tsx');

  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const active = new Set<ReturnType<typeof setInterval>>();
  let cleared = 0;
  globalThis.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    const id = realSetInterval(handler as (...rest: unknown[]) => void, timeout, ...args);
    active.add(id);
    return id;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    if (active.delete(id)) cleared += 1;
    return realClearInterval(id);
  }) as typeof clearInterval;

  const root = createRoot(container);
  try {
    const baseline = active.size;
    root.render(createElement(LiveElapsed, { startedAt: Date.now(), intervalMs: 1000 }));
    await flush(20);
    assert.equal(active.size, baseline + 1, '挂载后应只注册 LiveElapsed 自己的计时器');
    root.unmount();
    await flush(0);
    assert.equal(active.size, baseline, '卸载后应清除计时器');
    assert.ok(cleared >= 1);
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    window.close();
  }
});

test('UnifiedWorkbench：1 秒计时器只更新 LiveElapsed，不重渲染工作台与右侧重型面板', async () => {
  const { window, container } = setupDom('#/workbench?issue=TAN-101');
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { Simulate } = await import('react-dom/test-utils');
  const { UnifiedWorkbench } = await import('../src/features/workbench/UnifiedWorkbench.tsx');

  window.localStorage.clear();
  const startedAt = new Date(Date.now() - 5500).toISOString();
  const sha = (ch: string) => ch.repeat(40);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/automation/patrol')) {
      return Response.json({
        items: [
          {
            id: 'pat-1',
            teamId: 'team-1',
            teamName: '核心团队',
            name: 'daxe',
            enabled: true,
            nextAt: null,
            issueCount: 1,
            doneCount: 0,
            activeCount: 1,
            blockedCount: 0,
            mergeCount: 0,
          },
        ],
      });
    }
    if (url.endsWith('/api/automation/patrol/pat-1/scope')) {
      return Response.json({
        items: [
          {
            issueId: 'i-act',
            identifier: 'TAN-101',
            title: '运行中事项',
            projectName: 'daxe',
            projectId: 'proj-1',
            state: 'in_progress',
          },
        ],
      });
    }
    if (url.endsWith('/api/automation/patrol/pat-1')) {
      return Response.json({
        id: 'pat-1',
        name: 'daxe',
        nextAt: null,
        settings: null,
        logs: [],
        hasOlderLogs: false,
        projects: [{ id: 'proj-1', name: 'daxe' }],
        capacity: [],
        tasks: [
          {
            issueId: 'i-act',
            projectId: 'proj-1',
            identifier: 'TAN-101',
            title: '运行中事项',
            projectName: 'daxe',
            phase: 'working',
            active: true,
            repairs: 0,
            agentId: 'a1',
            agentName: '反重力',
            startedAt,
            blocker: null,
            queued: false,
          },
        ],
      });
    }
    if (url.includes('/timeline')) return Response.json({ events: [] });
    if (url.includes('/delivery')) {
      return Response.json({
        issueId: 'i-act',
        identifier: 'TAN-101',
        title: '运行中事项',
        source: 'patrol',
        repository: '/repo',
        worktree: '/wt/tan-101',
        branch: 'dev',
        baseSha: sha('a'),
        headSha: sha('b'),
        files: {
          total: 1,
          additions: 1,
          deletions: 0,
          items: [{ path: 'src/index.ts', status: 'M', additions: 1, deletions: 0 }],
        },
        diff: {
          endpoint: '/api/issues/i-act/diff',
          supportsFileSelection: true,
          defaultMaxBytes: 524288,
        },
        testReport: {
          command: 'pnpm test',
          exitCode: 0,
          durationMs: 10,
          total: 1,
          passed: 1,
          failed: 0,
          skipped: 0,
          status: 'passed',
          failures: [],
        },
        merge: {
          merged: false,
          baselineSha: sha('a'),
          deliverySha: sha('b'),
          mergedSha: null,
          targetBranch: 'dev',
        },
        codeReview: { total: 0, pendingDispatch: 0 },
      });
    }
    if (url.includes('/diff')) {
      return Response.json({
        diff: 'diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;\n',
      });
    }
    if (url.includes('/code-review-comments')) return Response.json({ items: [] });
    if (url.includes('/attachments')) return Response.json({ items: [] });
    if (url.includes('/api/agents')) return Response.json({ items: [] });
    if (url.includes('/api/projects')) return Response.json([]);
    if (url.includes('/api/issues')) return Response.json({ items: [] });
    return Response.json({ items: [] });
  }) as unknown as typeof fetch;

  const root = createRoot(container);
  try {
    root.render(createElement(UnifiedWorkbench, { currentTeamId: 'team-1' }));
    await waitFor(() => container.querySelector('[data-testid="wb-diff-inspector"]'));
    await flush(60);
    const badge = container.querySelector('[data-testid="wb-queue-item-TAN-101"] .wb-pill')!;
    assert.match(badge.textContent ?? '', /^执行中 \d\d:\d\d$/);
    const badgeBefore = badge.textContent;

    const timerMark = commits.length;
    await flush(1150);
    const timerNames = commitNamesSince(timerMark);
    assert.ok(timerNames.has('LiveElapsed'), '1 秒计时器应只提交 LiveElapsed 自身');
    assert.deepEqual([...timerNames], ['LiveElapsed'], '父组件/右侧面板不应被计时器触发重渲染');
    assert.equal(
      commits.some((commit, index) => index >= timerMark && 'UnifiedWorkbench' in commit),
      false,
    );
    assert.equal(
      commits.some((commit, index) => index >= timerMark && 'DiffInspector' in commit),
      false,
    );
    assert.notEqual(badge.textContent, badgeBefore, '队列中的耗时文本应随时间更新');

    // 无关输入状态变化触发父组件重渲染时，右侧重型面板仍应因 memo + 稳定回调而跳过。
    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="向当前执行会话发送补充指令"]',
    )!;
    const inputMark = commits.length;
    Simulate.change(textarea, { target: { value: '补充一条执行指令' } });
    await flush(40);
    const inputNames = commitNamesSince(inputMark);
    assert.ok(inputNames.has('UnifiedWorkbench'), '输入应更新工作台父组件状态');
    assert.equal(inputNames.has('DiffInspector'), false, 'Diff 查看器不应随输入状态变化重渲染');
    assert.equal(inputNames.has('DeliverablesPanel'), false);
    assert.equal(inputNames.has('TerminalLogsPanel'), false);
  } finally {
    root.unmount();
    window.close();
  }
});

test('GlobalRunOverview：运行中耗时与巡检倒计时仅由 LiveElapsed 刷新，总览父组件不重渲染', async () => {
  const { window, container } = setupDom('#/my-issues');
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { GlobalRunOverview } = await import('../src/features/workbench/GlobalRunOverview.tsx');

  window.localStorage.clear();
  const nextAt = Date.now() + 25_000;
  const startedAt = new Date(Date.now() - 5500).toISOString();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/automation/patrol')) {
      return Response.json({
        items: [
          {
            id: 'pat-1',
            teamId: 'team-1',
            teamName: '核心团队',
            name: 'daxe 轮巡',
            enabled: true,
            nextAt,
            issueCount: 1,
            doneCount: 0,
            activeCount: 1,
            blockedCount: 0,
            mergeCount: 0,
          },
        ],
      });
    }
    if (url.endsWith('/api/automation/patrol/pat-1/scope')) {
      return Response.json({
        items: [
          {
            issueId: 'i-act',
            identifier: 'TAN-102',
            title: '运行中事项',
            projectName: 'daxe',
            projectId: 'proj-1',
            state: 'in_progress',
          },
        ],
      });
    }
    if (url.endsWith('/api/automation/patrol/pat-1')) {
      return Response.json({
        id: 'pat-1',
        name: 'daxe 轮巡',
        nextAt,
        settings: null,
        logs: [],
        hasOlderLogs: false,
        projects: [{ id: 'proj-1', name: 'daxe' }],
        capacity: [],
        tasks: [
          {
            issueId: 'i-act',
            projectId: 'proj-1',
            identifier: 'TAN-102',
            title: '运行中事项',
            projectName: 'daxe',
            phase: 'working',
            active: true,
            repairs: 0,
            agentId: 'a1',
            agentName: '反重力',
            startedAt,
            blocker: null,
            queued: false,
          },
        ],
      });
    }
    return Response.json({});
  }) as unknown as typeof fetch;

  const root = createRoot(container);
  try {
    root.render(createElement(GlobalRunOverview));
    await waitFor(() => container.querySelector('[data-testid="overview-project-proj-1"]'));
    await flush(60);
    const agents = container.querySelector('.overview-proj-agents')!;
    assert.match(agents.textContent ?? '', /反重力 \(TAN-102 · \d\d:\d\d\)/);
    const agentsBefore = agents.textContent;
    const pollNode = [...container.querySelectorAll('span')].find((span) =>
      /下次巡检/.test(span.textContent ?? ''),
    )!;
    assert.ok(pollNode);
    const pollBefore = pollNode.textContent;

    const timerMark = commits.length;
    await flush(1150);
    const timerNames = commitNamesSince(timerMark);
    assert.deepEqual([...timerNames], ['LiveElapsed'], '总览父组件不应对 1 秒计时器重渲染');
    assert.equal(
      commits.some((commit, index) => index >= timerMark && 'GlobalRunOverview' in commit),
      false,
    );
    assert.notEqual(agents.textContent, agentsBefore, '活跃智能体耗时文本应刷新');
    assert.notEqual(pollNode.textContent, pollBefore, '下次巡检倒计时应刷新');
  } finally {
    root.unmount();
    window.close();
  }
});

test('SmartIssues：生成中仅 LiveElapsed 按秒提交，草稿编辑静置时无计时提交', async () => {
  const { window, container } = setupDom('#/smart-issues');
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { configureSmartStoreTransport, resetSmartStoreForTests, updateSmartTeamState } =
    await import('../src/features/issues/smart-store.ts');
  const { SmartIssues } = await import('../src/features/issues/SmartIssues.tsx');

  resetSmartStoreForTests();
  window.localStorage.clear();

  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/smart-issues/team-1')) {
      return Response.json({ projects: [{ id: 'proj-1', name: 'daxe' }] });
    }
    if (url.endsWith('/api/agents/status')) {
      return Response.json({ items: [{ agentId: 'agent-1', status: 'idle' }] });
    }
    if (url.includes('/api/agents')) {
      return Response.json({
        items: [
          {
            id: 'agent-1',
            name: 'DSH',
            adapterType: 'dsh',
            enabled: true,
            status: 'idle',
            source: 'local',
          },
        ],
      });
    }
    if (url.includes('/models/agent-1')) {
      return Response.json({ models: [{ id: 'model-1', label: 'Model 1' }] });
    }
    return Response.json({});
  }) as unknown as typeof fetch;

  globalThis.fetch = mockFetch;
  configureSmartStoreTransport({ fetchImpl: mockFetch });

  const root = createRoot(container);
  try {
    root.render(
      createElement(SmartIssues, {
        teams: [{ id: 'team-1', name: '核心团队' }],
        current: 'team-1',
      }),
    );
    await waitFor(() => container.querySelector('textarea'));
    await flush(80);

    // 静置在需求草稿表单：旧实现此前无计时器，但这里显式锁死“不得再有页面级 1 秒计时提交”。
    updateSmartTeamState('team-1', { requirement: '编辑中的需求草稿' });
    await flush(40);
    const idleMark = commits.length;
    await flush(1150);
    assert.equal(commits.length, idleMark, '静置编辑草稿时不应有任何 1 秒计时提交');

    // 进入生成中状态（不启动流/网络，仅驱动 UI 的 LiveElapsed）。
    updateSmartTeamState('team-1', {
      jobId: null,
      jobStatus: 'running',
      stage: 'context',
      stageCompleted: { context: false, analyze: false, assemble: false },
      sessionId: null,
      plannerLabel: 'DSH · Model 1',
      targetName: 'daxe',
      startedAt: Date.now() - 5500,
      completedAt: null,
      lastSeq: 0,
      blocks: [
        {
          id: 'b-1',
          seq: 1,
          kind: 'thinking',
          text: '分析中',
          at: new Date().toISOString(),
        },
      ],
      jobError: null,
      formCollapsed: true,
    });
    await flush(80);
    assert.match(container.textContent ?? '', /后台生成中 · \d\d:\d\d/);
    const elapsedBefore = container.querySelector('.si-bg-banner .si-pill')?.textContent;
    const timerMark = commits.length;
    await flush(1150);
    const timerNames = commitNamesSince(timerMark);
    assert.ok(timerNames.has('LiveElapsed'), '生成中应只由 LiveElapsed 按秒提交');
    assert.deepEqual(
      [...timerNames],
      ['LiveElapsed'],
      'Planner/草稿/预览面板不应被计时器触发重渲染',
    );
    assert.notEqual(container.querySelector('.si-bg-banner .si-pill')?.textContent, elapsedBefore);
  } finally {
    root.unmount();
    resetSmartStoreForTests();
    window.close();
  }
});
