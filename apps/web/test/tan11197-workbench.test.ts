import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
  adjacentQueueIssue,
  aggregateGlobalOverview,
  buildTerminalLines,
  buildWorkbenchQueue,
  clampRightPaneWidth,
  extractDeliverables,
  filterTerminalLogs,
  parseUnifiedDiff,
  readLeftCollapsed,
  readOverviewCollapsed,
  readRightPaneWidth,
  writeLeftCollapsed,
  writeOverviewCollapsed,
  writeRightPaneWidth,
  type OverviewPatrolItem,
} from '../src/features/workbench/workbench-model.ts';
import { activeNav, parseRoute, workbenchHref, workspaceHref } from '../src/features/navigation/routes.ts';
import { Shell } from '../src/components/layout/shell.ts';
import type { PatrolSnapshot } from '../src/features/automation/patrol-api.ts';

function setupDom(initialHash = '#/my-issues') {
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
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement as unknown as typeof HTMLTextAreaElement;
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

const flush = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

test('路由与侧栏导航：#/workbench 解析、高亮与上下文链接拼接', () => {
  assert.equal(parseRoute('#/workbench').page, 'workbench');
  assert.equal(parseRoute('#/workbench?issue=TAN-11197&tab=deliverables').issue, 'TAN-11197');
  assert.deepEqual(activeNav('workbench', null), { scope: 'workspace', key: 'workbench' });
  assert.equal(workspaceHref('workbench'), '#/workbench');
  assert.equal(
    workbenchHref({ teamId: 't1', projectId: 'p1', issue: 'TAN-11197', tab: 'terminal' }),
    '#/workbench?teamId=t1&projectId=p1&issue=TAN-11197&tab=terminal',
  );

  const shellHtml = Shell('expanded', 'light');
  assert.match(shellHtml, /href="#\/workbench"/);
  assert.match(shellHtml, /data-nav-key="workbench"/);
});

test('持久化偏好：总览折叠、左栏折叠与右栏宽度限幅', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };

  assert.equal(readOverviewCollapsed(storage), false);
  writeOverviewCollapsed(storage, true);
  assert.equal(readOverviewCollapsed(storage), true);

  assert.equal(readLeftCollapsed(storage), false);
  writeLeftCollapsed(storage, true);
  assert.equal(readLeftCollapsed(storage), true);

  assert.equal(readRightPaneWidth(storage), 460);
  assert.equal(clampRightPaneWidth(200), 360);
  assert.equal(clampRightPaneWidth(900), 720);
  writeRightPaneWidth(storage, 540);
  assert.equal(readRightPaneWidth(storage), 540);
});

test('全局运行总览数据聚合与执行队列紧迫度排序', () => {
  const patrols: OverviewPatrolItem[] = [
    {
      id: 'pat-1',
      teamId: 'team-1',
      teamName: '核心团队',
      name: 'daxe 主线轮巡',
      enabled: true,
      nextAt: Date.now() + 30_000,
      issueCount: 4,
      doneCount: 1,
      activeCount: 1,
      blockedCount: 1,
      mergeCount: 1,
    },
  ];
  const snapshots: Record<string, PatrolSnapshot> = {
    'pat-1': {
      id: 'pat-1',
      name: 'daxe 主线轮巡',
      nextAt: Date.now() + 30_000,
      settings: null,
      logs: [],
      hasOlderLogs: false,
      projects: [{ id: 'proj-1', name: 'daxe' }],
      capacity: [
        {
          device: 'local',
          agentId: 'agent-dsh',
          agentName: 'DSH',
          automatic: true,
          used: 2,
          deviceUsed: 3,
          effectiveLimit: 4,
          deviceLimit: 8,
          adjustedAt: Date.now(),
          sampledAt: Date.now(),
          fresh: true,
        },
        {
          device: 'local',
          agentId: 'agent-agy',
          agentName: '反重力',
          automatic: true,
          used: 1,
          deviceUsed: 3,
          effectiveLimit: 4,
          deviceLimit: 8,
          adjustedAt: Date.now(),
          sampledAt: Date.now(),
          fresh: true,
        },
      ],
      tasks: [
        {
          issueId: 'i-done',
          projectId: 'proj-1',
          identifier: 'TAN-1',
          title: '已完成项',
          projectName: 'daxe',
          phase: 'done',
          repairs: 0,
          blocker: null,
          queued: false,
        },
        {
          issueId: 'i-active',
          projectId: 'proj-1',
          identifier: 'TAN-2',
          title: '执行中项',
          projectName: 'daxe',
          phase: 'working',
          active: true,
          agentId: 'agent-agy',
          agentName: '反重力',
          startedAt: new Date(Date.now() - 60_000).toISOString(),
          repairs: 0,
          blocker: null,
          queued: false,
        },
        {
          issueId: 'i-blocked',
          projectId: 'proj-1',
          identifier: 'TAN-3',
          title: '阻塞项',
          projectName: 'daxe',
          phase: 'blocked',
          repairs: 1,
          blocker: { reason: 'HTTP 429', suggestion: '切备用模型', at: new Date().toISOString() },
          queued: false,
        },
        {
          issueId: 'i-merge',
          projectId: 'proj-1',
          identifier: 'TAN-4',
          title: '待合并项',
          projectName: 'daxe',
          phase: 'approved',
          repairs: 0,
          blocker: null,
          queued: false,
        },
      ],
    },
  };

  const summary = aggregateGlobalOverview(patrols, snapshots);
  assert.equal(summary.runningPatrolCount, 1);
  assert.equal(summary.usedSlots, 3);
  assert.equal(summary.totalSlots, 8);
  assert.equal(summary.blockedCount, 1);
  assert.equal(summary.mergeCount, 1);
  assert.equal(summary.projects.length, 1);
  assert.equal(summary.projects[0]?.percent, 25);
  assert.equal(summary.projects[0]?.activeAgents[0]?.identifier, 'TAN-2');

  const queue = buildWorkbenchQueue({ patrols, snapshots });
  assert.deepEqual(
    queue.flat.map((i) => i.identifier),
    ['TAN-3', 'TAN-2', 'TAN-4', 'TAN-1'],
  );
  assert.equal(adjacentQueueIssue(queue.flat, 'TAN-3', 1)?.identifier, 'TAN-2');
  assert.equal(adjacentQueueIssue(queue.flat, 'TAN-3', -1)?.identifier, 'TAN-1');
});

test('Diff 解析、终端日志过滤与交付物提取', () => {
  const diff = [
    'diff --git a/apps/web/src/App.tsx b/apps/web/src/App.tsx',
    'index 1111111..2222222 100644',
    '--- a/apps/web/src/App.tsx',
    '+++ b/apps/web/src/App.tsx',
    '@@ -10,3 +10,4 @@ export function App() {',
    '   const x = 1;',
    '-  return x;',
    '+  const y = 2;',
    '+  return x + y;',
  ].join('\n');

  const files = parseUnifiedDiff(diff);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.additions, 2);
  assert.equal(files[0]?.deletions, 1);

  const lines = buildTerminalLines({
    testReport: {
      command: 'pnpm --filter @daex/web test',
      exitCode: 1,
      durationMs: 1200,
      total: 2,
      passed: 1,
      failed: 1,
      skipped: 0,
      status: 'failed',
      failures: [{ test: 'renders overview', message: 'AssertionError: expected true' }],
      outputExcerpt: '✓ pass 1\nFAIL renders overview',
    },
  });
  assert.equal(filterTerminalLogs(lines, 'err', '').length > 0, true);
  assert.equal(filterTerminalLogs(lines, 'all', 'renders').length >= 1, true);

  const bundle = extractDeliverables({
    delivery: {
      issueId: 'i1',
      identifier: 'TAN-11197',
      title: '工作台',
      source: 'patrol',
      repository: '/repo',
      worktree: '/wt/tan-11197',
      branch: 'dev',
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      files: {
        total: 2,
        additions: 20,
        deletions: 4,
        items: [
          { path: 'docs/design/workbench-ui/README.md', status: 'M', additions: 10, deletions: 2 },
          { path: 'apps/web/src/App.tsx', status: 'M', additions: 10, deletions: 2 },
        ],
      },
      diff: { endpoint: '/api/issues/i1/diff', supportsFileSelection: true, defaultMaxBytes: 524288 },
      testReport: null,
      merge: { merged: false, baselineSha: 'a'.repeat(40), deliverySha: 'b'.repeat(40), mergedSha: null, targetBranch: 'dev' },
      codeReview: { total: 0, pendingDispatch: 0 },
    },
    messages: [
      {
        id: 'm1',
        role: 'assistant',
        content: '本地预览已启动在 http://localhost:5180/#/workbench ，截图如下：',
        status: 'done',
        createdAt: new Date().toISOString(),
        attachments: [{ name: 'workbench-1440.png', type: 'image/png', url: '/api/files/workbench.png' }],
      },
    ],
    attachments: [
      { id: 'att-1', issueId: 'i1', name: 'report.html', ext: '.html', mime: 'text/html', size: 2048 },
    ],
  });

  assert.equal(bundle.previews.some((p) => p.url.includes('http://localhost:5180/#/workbench')), true);
  assert.equal(bundle.previews.some((p) => p.kind === 'html'), true);
  assert.equal(bundle.images.length, 1);
  assert.equal(bundle.documents.some((d) => d.kind === 'markdown' && d.path.includes('README.md')), true);
  assert.equal(bundle.modifiedFiles.length, 2);
});

test('GlobalRunOverview 组件：渲染进度卡、折叠持久化与阻塞/工作台跳转', async () => {
  const { window, container } = setupDom('#/my-issues');
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { GlobalRunOverview } = await import('../src/features/workbench/GlobalRunOverview.tsx');

  window.localStorage.clear();
  const navigated: string[] = [];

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
            nextAt: Date.now() + 25_000,
            issueCount: 2,
            doneCount: 1,
            activeCount: 0,
            blockedCount: 1,
            mergeCount: 0,
          },
        ],
      });
    }
    if (url.endsWith('/api/automation/patrol/pat-1')) {
      return Response.json({
        id: 'pat-1',
        name: 'daxe 轮巡',
        nextAt: Date.now() + 25_000,
        settings: null,
        logs: [],
        hasOlderLogs: false,
        projects: [{ id: 'proj-1', name: 'daxe' }],
        capacity: [],
        tasks: [
          {
            issueId: 'i-1',
            projectId: 'proj-1',
            identifier: 'TAN-11188',
            title: '阻塞任务',
            projectName: 'daxe',
            phase: 'blocked',
            repairs: 0,
            blocker: { reason: 'HTTP 429', suggestion: '重试', at: new Date().toISOString() },
            queued: false,
          },
          {
            issueId: 'i-2',
            projectId: 'proj-1',
            identifier: 'TAN-11191',
            title: '已完成任务',
            projectName: 'daxe',
            phase: 'done',
            repairs: 0,
            blocker: null,
            queued: false,
          },
        ],
      });
    }
    if (url.endsWith('/api/automation/patrol/pat-1/scope')) {
      return Response.json({
        items: [
          { issueId: 'i-1', identifier: 'TAN-11188', title: '阻塞任务', projectName: 'daxe', projectId: 'proj-1', state: 'in_progress' },
          { issueId: 'i-2', identifier: 'TAN-11191', title: '已完成任务', projectName: 'daxe', projectId: 'proj-1', state: 'done' },
        ],
      });
    }
    return Response.json({});
  }) as unknown as typeof fetch;

  const root = createRoot(container);
  try {
    root.render(createElement(GlobalRunOverview, { onNavigate: (h: string) => navigated.push(h) }));
    for (let n = 0; n < 80 && !container.querySelector('[data-testid="overview-project-proj-1"]'); n++) await flush(50);

    assert.match(container.textContent ?? '', /1 个轮巡运行中/);
    assert.match(container.textContent ?? '', /daxe/);
    assert.match(container.textContent ?? '', /50%/);

    // 点击卡片进入工作台
    const card = container.querySelector<HTMLElement>('[data-testid="overview-project-proj-1"]')!;
    card.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.match(navigated[0] ?? '', /^#\/workbench\?/);

    // 点击阻塞跳转按钮
    const blockBtn = container.querySelector<HTMLElement>('[data-testid="overview-blocked-jump"]')!;
    blockBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.match(navigated[1] ?? '', /^#\/automation\?filter=blocked/);

    // 折叠并持久化
    const toggleBtn = container.querySelector<HTMLButtonElement>('[data-testid="overview-toggle"]')!;
    toggleBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await flush(30);
    assert.equal(window.localStorage.getItem('daex.homeOverview.collapsed'), '1');
    assert.equal(container.querySelector('.overview-grid'), null);
  } finally {
    root.unmount();
  }
});

test('UnifiedWorkbench 组件：三栏渲染、快捷键 [ / ] / 1 / 2 / 3 / Ctrl+B 与交付物预览 Lightbox', async () => {
  const { window, container } = setupDom('#/workbench');
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { UnifiedWorkbench } = await import('../src/features/workbench/UnifiedWorkbench.tsx');

  window.localStorage.clear();

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    // 模拟团队事项分页一直未返回，轮巡队列和详情仍应独立可用。
    if (url.includes('/api/issues?')) return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    });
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
            issueCount: 2,
            doneCount: 0,
            activeCount: 1,
            blockedCount: 1,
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
        capacity: [{ device: 'local', agentId: 'a1', agentName: '反重力', automatic: true, used: 1, effectiveLimit: 4, adjustedAt: Date.now(), sampledAt: Date.now(), fresh: true }],
        tasks: [
          {
            issueId: 'i-blk',
            projectId: 'proj-1',
            identifier: 'TAN-100',
            title: '阻塞事项',
            projectName: 'daxe',
            phase: 'blocked',
            repairs: 0,
            agentId: 'a1',
            agentName: '反重力',
            sessionId: 's-100',
            blocker: { categoryLabel: '额度不足', reason: 'HTTP 429', suggestion: '切模型', at: new Date().toISOString() },
            queued: false,
          },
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
            sessionId: 's-101',
            blocker: null,
            queued: false,
          },
        ],
      });
    }
    if (url.includes('/api/chat/native/a1/sessions/')) {
      return Response.json({
        session: { id: 's-100', title: '对话', cwd: '/wt/tan-100', updatedAt: new Date().toISOString(), busy: false },
        messages: [
          {
            id: 'msg-1',
            role: 'assistant',
            content: '已完成改动，预览地址 http://localhost:5180/#/workbench',
            status: 'done',
            createdAt: new Date().toISOString(),
            attachments: [{ name: 'preview.png', type: 'image/png', url: 'data:image/png;base64,iVBORw0KGgo=' }],
          },
        ],
      });
    }
    if (url.includes('/delivery')) {
      return Response.json({
        issueId: 'i-blk',
        identifier: 'TAN-100',
        title: '阻塞事项',
        source: 'patrol',
        repository: '/repo',
        worktree: '/wt/tan-100',
        branch: 'dev',
        baseSha: 'a'.repeat(40),
        headSha: 'b'.repeat(40),
        files: {
          total: 1,
          additions: 5,
          deletions: 1,
          items: [{ path: 'src/index.ts', status: 'M', additions: 5, deletions: 1 }],
        },
        diff: { endpoint: '/api/issues/i-blk/diff', supportsFileSelection: true, defaultMaxBytes: 524288 },
        testReport: {
          command: 'pnpm test',
          exitCode: 1,
          durationMs: 420,
          total: 2,
          passed: 1,
          failed: 1,
          skipped: 0,
          status: 'failed',
          failures: [{ test: 'sample test', message: 'boom' }],
          outputExcerpt: '✓ ok\nFAIL sample test',
        },
        merge: { merged: false, baselineSha: 'a'.repeat(40), deliverySha: 'b'.repeat(40), mergedSha: null, targetBranch: 'dev' },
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
    if (url.includes('/timeline')) return Response.json({ events: [] });
    return Response.json({ items: [] });
  }) as unknown as typeof fetch;

  const root = createRoot(container);
  try {
    root.render(createElement(UnifiedWorkbench, { currentTeamId: 'team-1' }));
    const row = '[data-testid="wb-queue-item-TAN-100"]';
    for (let n = 0; n < 80 && !container.querySelector(row); n++) await flush(50);
    assert.ok(container.querySelector('.wb-grid.is-queue'));
    assert.equal(container.querySelector('[data-testid="wb-diff-inspector"]'), null);
    container.querySelector<HTMLButtonElement>(row)!.click();
    for (let n = 0; n < 80 && !container.querySelector('[data-testid="wb-diff-inspector"]'); n++) await flush(50);

    // 选择阻塞项后进入三栏工作台。
    assert.equal(container.querySelector('.wb-grid.is-queue'), null);
    assert.ok(container.querySelector('[data-testid="wb-blocker-banner"]'), '阻塞项应显示顶部横幅');
    assert.ok(container.querySelector('[data-testid="wb-diff-inspector"]'), '默认右侧显示 Diff');

    // 按 ] 切到下一条事项 TAN-101
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: ']', bubbles: true }));
    await flush(80);
    assert.equal(
      container.querySelector('[data-testid="wb-queue-item-TAN-101"]')?.classList.contains('is-selected'),
      true,
    );

    // 按 2 切到终端日志
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: '2', bubbles: true }));
    await flush(40);
    assert.ok(container.querySelector('[data-testid="wb-terminal-panel"]'));

    // 按 3 切到交付物与预览，并打开 Lightbox
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: '3', bubbles: true }));
    await flush(40);
    assert.ok(container.querySelector('[data-testid="wb-deliverables-panel"]'));
    assert.ok(container.querySelector('[data-testid="wb-deliv-preview"]'));
    const thumb = container.querySelector<HTMLButtonElement>('.wb-thumb-btn')!;
    thumb.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await flush(30);
    assert.ok(container.querySelector('.wb-modal-mask'), '点击缩略图应打开 Lightbox');
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flush(30);
    assert.equal(container.querySelector('.wb-modal-mask'), null);

    // Ctrl+B 折叠左栏
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }));
    await flush(30);
    assert.equal(container.querySelector('[data-testid="wb-left-pane"]')?.classList.contains('is-collapsed'), true);
  } finally {
    root.unmount();
  }
});
