import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import { emitWeb } from './emit-web.ts';

async function compileWeb(): Promise<string> {
  const outDir = mkdtempSync(join(process.cwd(), '.tmp-chat-split-'));
  const webModules = join(process.cwd(), 'apps/web/node_modules');
  const rootModules = join(process.cwd(), 'node_modules');
  const modules = existsSync(join(webModules, '@daex/core')) ? webModules : rootModules;
  if (existsSync(modules)) symlinkSync(modules, join(outDir, 'node_modules'), 'junction');
  const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
  emitWeb(parsed, outDir);
  return outDir;
}

const flush = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

test('双分屏跨智能体并发 SSE 流式输出不串台、快捷键切换、拖拽打开与切页持久化恢复', async () => {
  const outDir = await compileWeb();
  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/chat?agent=agent-dsh&session=dsh-1',
    pretendToBeVisual: true,
  });
  const { window } = jsdom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.localStorage = window.localStorage;
  globalThis.sessionStorage = window.sessionStorage;
  globalThis.location = window.location as unknown as Location;
  globalThis.FileReader = window.FileReader as unknown as typeof FileReader;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  let agentReads = 0;
  const dshSessions = [
    { id: 'dsh-1', title: 'DSH 调试会话', cwd: '/repo/dsh', updatedAt: '2026-12-17T10:00:00Z' },
    { id: 'dsh-2', title: 'DSH 备选会话', cwd: '/repo/dsh-2', updatedAt: '2026-12-17T09:00:00Z' },
  ];
  const agySessions = [
    { id: 'agy-1', title: 'AntiGravity 架构会话', cwd: '/repo/agy', updatedAt: '2026-12-17T10:05:00Z' },
  ];

  const streamControllers = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  const pushSse = (agentId: string, frame: string) => {
    const controller = streamControllers.get(agentId);
    assert.ok(controller, `缺少 ${agentId} 流控制器`);
    controller.enqueue(encoder.encode(frame));
  };

  const historyBySession: Record<string, Array<{ id: string; role: string; content: string; status: string; createdAt: string }>> = {
    'dsh-1': [],
    'dsh-2': [],
    'agy-1': [],
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/agents')) {
      agentReads++;
      return Response.json({
        items: [
          { id: 'agent-dsh', name: 'DSH', enabled: true },
          { id: 'agent-agy', name: 'AntiGravity', enabled: true },
        ],
      });
    }
    if (url.endsWith('/api/agents/status')) {
      return Response.json({
        items: [
          { agentId: 'agent-dsh', status: 'idle' },
          { agentId: 'agent-agy', status: 'idle' },
        ],
      });
    }
    if (url.includes('/api/chat/native/agent-dsh/worktree')) {
      return Response.json({
        path: '/repo/dsh',
        exists: true,
        isGitRepo: true,
        isWorktree: false,
        repoName: 'daex',
        repoRoot: '/repo/dsh',
        branch: 'dev',
        dirtyCount: 0,
        modified: 0,
        added: 0,
        deleted: 0,
        idleWorktrees: [],
      });
    }
    if (url.includes('/api/chat/native/agent-agy/worktree')) {
      return Response.json({
        path: '/repo/agy',
        exists: true,
        isGitRepo: true,
        isWorktree: true,
        repoName: 'daex',
        repoRoot: '/repo/dsh',
        branch: 'chat/agy-wt',
        dirtyCount: 2,
        modified: 1,
        added: 1,
        deleted: 0,
        idleWorktrees: [],
      });
    }
    if (url.includes('/api/chat/native/agent-dsh/sessions/')) {
      const id = url.split('/').pop()!.split('?')[0]!;
      const session = dshSessions.find((s) => s.id === id) ?? dshSessions[0]!;
      return Response.json({ session, messages: historyBySession[id] ?? [], busy: false });
    }
    if (url.includes('/api/chat/native/agent-agy/sessions/')) {
      const id = url.split('/').pop()!.split('?')[0]!;
      const session = agySessions.find((s) => s.id === id) ?? agySessions[0]!;
      return Response.json({ session, messages: historyBySession[id] ?? [], busy: false });
    }
    if (url.includes('/api/chat/native/agent-dsh/sessions')) {
      return Response.json({ items: dshSessions, mode: 'native', canCreate: true, canSend: true });
    }
    if (url.includes('/api/chat/native/agent-agy/sessions')) {
      return Response.json({ items: agySessions, mode: 'native', canCreate: true, canSend: true });
    }
    if (url.includes('/api/chat/native/') && url.endsWith('/turns')) {
      const agentId = url.includes('agent-agy') ? 'agent-agy' : 'agent-dsh';
      const body = JSON.parse(String(init?.body ?? '{}')) as { prompt: string; sessionId?: string };
      if (body.sessionId) {
        historyBySession[body.sessionId]?.push({
          id: `${agentId}-u-${Date.now()}`,
          role: 'user',
          content: body.prompt,
          status: 'done',
          createdAt: new Date().toISOString(),
        });
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streamControllers.set(agentId, controller);
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    return Response.json({ items: [] });
  }) as unknown as typeof fetch;

  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { Simulate } = await import('react-dom/test-utils');
  const { ChatPage } = await import(pathToFileURL(join(outDir, 'features/chat/ChatPage.js')).href);
  const container = window.document.querySelector<HTMLElement>('#root')!;
  let root = createRoot(container);

  try {
    root.render(createElement(ChatPage));
    await flush(140);

    // 初始单屏不应显示多屏焦点徽章；Alt+4 切四宫格，Alt+2 切双分屏
    assert.equal(container.querySelectorAll('.chat-pane').length, 1);
    assert.equal(container.querySelector('[data-testid="chat-pane-focus-badge"]'), null);
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: '4', altKey: true, bubbles: true }));
    await flush();
    assert.equal(container.querySelectorAll('.chat-pane').length, 4);
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: '2', altKey: true, bubbles: true }));
    await flush();
    assert.equal(container.querySelectorAll('.chat-pane').length, 2);

    // 左侧统一会话栏同时展示 DSH 与 AntiGravity 会话，各自带有智能体图标，无需先切换侧栏智能体下拉
    assert.equal(
      container.querySelector('[data-session-id="dsh-1"] .chat-agent-icon')?.getAttribute('data-agent-kind'),
      'dsh',
    );
    assert.equal(
      container.querySelector('[data-session-id="agy-1"] .chat-agent-icon')?.getAttribute('data-agent-kind'),
      'antigravity',
    );

    const originalPane = container.querySelector('[data-pane-index="0"]');
    const draft = originalPane!.querySelector('textarea')!;
    draft.value = '草稿保留';
    Simulate.change(draft);
    await flush(30);
    assert.equal(agentReads, 1);
    assert.equal(container.querySelector('[data-pane-index="0"]'), originalPane);
    assert.equal(container.querySelector('.chat-split-toolbar')?.querySelectorAll('button').length, 3);
    assert.equal(originalPane!.querySelector('textarea')?.value, '草稿保留');

    const openSplitBtn = container.querySelector<HTMLButtonElement>(
      '[data-session-id="agy-1"] .chat-page__session-split-btn',
    );
    assert.ok(openSplitBtn, '左侧会话条目应有「在分屏中打开」悬停按钮');
    openSplitBtn.click();
    await flush(100);

    const pane0 = container.querySelector<HTMLElement>('[data-pane-index="0"]')!;
    const pane1 = container.querySelector<HTMLElement>('[data-pane-index="1"]')!;
    assert.equal(pane0.dataset.paneAgentId, 'agent-dsh');
    assert.equal(pane0.dataset.paneSessionId, 'dsh-1');
    assert.equal(pane1.dataset.paneAgentId, 'agent-agy');
    assert.equal(pane1.dataset.paneSessionId, 'agy-1');
    assert.ok(pane1.classList.contains('is-focused'), '新打开的分屏窗格应获焦并带焦点反馈');
    assert.equal(pane1.dataset.paneFocused, 'true');
    assert.equal(pane0.dataset.paneFocused, 'false');
    assert.match(pane1.querySelector('[data-testid="chat-pane-focus-badge"]')?.textContent ?? '', /当前焦点/);
    assert.equal(pane0.querySelector('[data-testid="chat-pane-focus-badge"]'), null);

    // 点击窗格 0 后，焦点标识应立即转移到窗格 0
    pane0.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
    await flush(30);
    assert.equal(pane0.dataset.paneFocused, 'true');
    assert.equal(pane1.dataset.paneFocused, 'false');
    assert.match(pane0.querySelector('[data-testid="chat-pane-focus-badge"]')?.textContent ?? '', /当前焦点/);
    assert.equal(pane1.querySelector('[data-testid="chat-pane-focus-badge"]'), null);

    // 在双分屏两个不同智能体窗格中同时发起流式对话
    const input0 = pane0.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    const input1 = pane1.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    input0.value = 'DSH 并发提问';
    Simulate.change(input0);
    input1.value = 'AGY 并发提问';
    Simulate.change(input1);
    await flush(30);

    pane0.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    pane1.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    await flush(60);

    // 交错推送 SSE delta，验证两窗格独立流式写入且互不串台
    pushSse('agent-dsh', 'data: {"type":"accepted"}\n\ndata: {"type":"delta","text":"DSH_REPLY_1"}\n\n');
    pushSse('agent-agy', 'data: {"type":"accepted"}\n\ndata: {"type":"delta","text":"AGY_REPLY_1"}\n\n');
    await flush(40);
    assert.match(pane0.textContent ?? '', /DSH_REPLY_1/);
    assert.doesNotMatch(pane0.textContent ?? '', /AGY_REPLY_1/);
    assert.match(pane1.textContent ?? '', /AGY_REPLY_1/);
    assert.doesNotMatch(pane1.textContent ?? '', /DSH_REPLY_1/);

    // 仅结束 DSH，AGY 保持流式思考状态
    pushSse('agent-dsh', 'data: {"type":"done"}\n\n');
    streamControllers.get('agent-dsh')!.close();
    await flush(50);
    assert.equal(pane0.querySelector('.chat-page__thinking'), null);
    assert.ok(pane1.querySelector('.chat-page__thinking'), 'AGY 窗格应继续保持独立思考状态');

    // 切走其他页面再切回会话页，验证分屏模式、两窗格智能体与会话状态完整保留
    historyBySession['agy-1']!.push({
      id: 'agy-a-done',
      role: 'assistant',
      content: 'AGY_REPLY_1',
      status: 'done',
      createdAt: new Date().toISOString(),
    });
    pushSse('agent-agy', 'data: {"type":"done"}\n\n');
    streamControllers.get('agent-agy')!.close();
    await flush(40);

    root.unmount();
    window.location.hash = '#/issues';
    window.location.hash = '#/chat';
    root = createRoot(container);
    root.render(createElement(ChatPage));
    await flush(140);

    assert.equal(container.querySelectorAll('.chat-pane').length, 2, '切页回来后应恢复双分屏');
    assert.equal(container.querySelector<HTMLElement>('[data-pane-index="0"]')?.dataset.paneAgentId, 'agent-dsh');
    assert.equal(container.querySelector<HTMLElement>('[data-pane-index="0"]')?.dataset.paneSessionId, 'dsh-1');
    assert.equal(container.querySelector<HTMLElement>('[data-pane-index="1"]')?.dataset.paneAgentId, 'agent-agy');
    assert.equal(container.querySelector<HTMLElement>('[data-pane-index="1"]')?.dataset.paneSessionId, 'agy-1');
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('Git Worktree 胶囊、320px 管理浮层、Diff 弹窗、新建隔离目录与安全清理二次确认', async () => {
  const outDir = await compileWeb();
  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/chat?agent=agent-1&session=s-wt',
    pretendToBeVisual: true,
  });
  const { window } = jsdom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.localStorage = window.localStorage;
  globalThis.sessionStorage = window.sessionStorage;
  globalThis.location = window.location as unknown as Location;
  globalThis.FileReader = window.FileReader as unknown as typeof FileReader;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  let idleCleared = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.includes('/worktree')) calls.push({ method, url, body });

    if (url.endsWith('/api/agents')) {
      return Response.json({ items: [{ id: 'agent-1', name: 'DSH', enabled: true }] });
    }
    if (url.endsWith('/api/agents/status')) {
      return Response.json({ items: [{ agentId: 'agent-1', status: 'idle' }] });
    }
    if (url.includes('/worktree/diff')) {
      return Response.json({
        path: 'C:\\repo\\wt-1',
        branch: 'agent/tan-11198',
        isGitRepo: true,
        files: [{ path: 'apps/web/src/App.tsx', status: 'M' }],
        diff: '@@ -1,2 +1,2 @@\n-old\n+new',
        truncated: false,
      });
    }
    if (url.includes('/worktree/cleanup') && method === 'POST') {
      idleCleared = true;
      return Response.json({ removed: ['C:\\repo\\.daex\\chat-worktrees\\idle-1'], skipped: [] });
    }
    if (url.endsWith('/worktree') && method === 'POST') {
      return Response.json(
        { path: 'C:\\repo\\.daex\\chat-worktrees\\isolated-1', branch: 'chat/isolated-1', repoName: 'daex', repoRoot: 'C:\\repo' },
        { status: 201 },
      );
    }
    if (url.includes('/worktree') && method === 'GET') {
      return Response.json({
        path: 'C:\\repo\\wt-1',
        exists: true,
        isGitRepo: true,
        isWorktree: true,
        repoName: 'daex',
        repoRoot: 'C:\\repo',
        branch: 'agent/tan-11198',
        dirtyCount: 3,
        modified: 2,
        added: 1,
        deleted: 0,
        idleWorktrees: idleCleared
          ? []
          : [{ path: 'C:\\repo\\.daex\\chat-worktrees\\idle-1', branch: 'chat/old-1', dirty: 0, chatManaged: true }],
      });
    }
    if (url.includes('/sessions/s-wt')) {
      return Response.json({
        session: { id: 's-wt', title: 'Worktree 会话', cwd: 'C:\\repo\\wt-1', updatedAt: '2026-12-17T10:00:00Z' },
        messages: [],
        busy: false,
      });
    }
    if (url.includes('/sessions')) {
      return Response.json({
        items: [{ id: 's-wt', title: 'Worktree 会话', cwd: 'C:\\repo\\wt-1', updatedAt: '2026-12-17T10:00:00Z' }],
        mode: 'native',
        canCreate: true,
        canSend: true,
      });
    }
    if (url.endsWith('/turns')) {
      calls.push({ method, url, body });
      return new Response('data: {"type":"done"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({ items: [] });
  }) as unknown as typeof fetch;

  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { Simulate } = await import('react-dom/test-utils');
  const { ChatPage } = await import(pathToFileURL(join(outDir, 'features/chat/ChatPage.js')).href);
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);

  try {
    root.render(createElement(ChatPage));
    await flush(140);

    const pill = container.querySelector<HTMLButtonElement>('.wt-pill')!;
    assert.ok(pill, '顶栏应渲染 Worktree 胶囊');
    assert.match(pill.textContent ?? '', /daex \/ agent\/tan-11198/);
    assert.match(pill.textContent ?? '', /● 3/);

    pill.click();
    await flush(60);
    const popover = container.querySelector<HTMLElement>('.wt-popover')!;
    assert.ok(popover, '点击胶囊应弹出 Worktree 管理浮层');
    assert.match(popover.textContent ?? '', /C:\\repo\\wt-1/);
    assert.match(popover.textContent ?? '', /M 2 · A 1 · D 0/);

    // 查看当前目录 Diff
    const diffBtn = Array.from(popover.querySelectorAll('button')).find((b) => b.textContent?.includes('查看当前目录 Diff'))!;
    diffBtn.click();
    await flush(60);
    const diffModal = container.querySelector<HTMLElement>('.wt-diff-modal')!;
    assert.ok(diffModal, '应打开 Diff 模态框');
    assert.match(diffModal.textContent ?? '', /apps\/web\/src\/App\.tsx/);
    assert.match(diffModal.textContent ?? '', /\+new/);
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flush(30);
    assert.equal(container.querySelector('.wt-diff-modal'), null, 'Esc 应关闭 Diff 弹窗');

    // 清理空闲 Worktree 带二次确认
    const cleanupBtn = Array.from(popover.querySelectorAll('button')).find((b) => b.textContent?.includes('清理空闲 Worktree'))!;
    cleanupBtn.click();
    await flush(20);
    const confirmBtn = Array.from(popover.querySelectorAll('button')).find((b) => b.textContent === '确认清理')!;
    assert.ok(confirmBtn, '清理前应出现二次确认按钮');
    confirmBtn.click();
    await flush(60);
    assert.ok(calls.some((c) => c.url.includes('/worktree/cleanup') && c.method === 'POST'));

    // 新建隔离 Worktree 并绑定到新草稿，发送时透传 cwd
    const createWtBtn = Array.from(container.querySelectorAll('.wt-popover button')).find((b) => b.textContent === '新建隔离目录')!;
    createWtBtn.click();
    await flush(60);
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    textarea.value = '在隔离目录执行';
    Simulate.change(textarea);
    await flush(20);
    container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    await flush(60);
    const turnCall = calls.find((c) => c.url.endsWith('/turns'));
    assert.equal((turnCall?.body as { cwd?: string })?.cwd, 'C:\\repo\\.daex\\chat-worktrees\\isolated-1');
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});
