import { emitWeb } from './emit-web.ts';
/** TAN-10096 H143 消息页：独立页面结构、智能体入口、无悬浮坞（jsdom）。 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

async function compileWeb(): Promise<string> {
  const outDir = mkdtempSync(join(process.cwd(), '.tmp-chat-page-'));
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

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

async function renderPage(hash: string, captured: CapturedRequest[] = [], hasAgents = true,
  turnResponse?: () => Response, sessionList?: (query: URLSearchParams, url: string) => Response,
  nativeResponse?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined,
  customAgents?: Array<Record<string, unknown>>) {
  const outDir = await compileWeb();
  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: `http://localhost/${hash}`,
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

  const agentItems = customAgents ?? [
    { id: 'agent-1', name: '设计助手', adapterType: 'dsh', scope: 'local', enabled: true },
    { id: 'agent-2', name: '后端助手', adapterType: 'codex', scope: 'local', enabled: true },
  ];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/chat/native/')) {
      const response = nativeResponse?.(url, init);
      if (response) return response;
    }
    if (url.includes('/api/chat/native/') && url.endsWith('/turns')) {
      captured.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (turnResponse) return turnResponse();
      return new Response('data: {"type":"delta","text":"收到"}\n\ndata: {"type":"done"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (url.includes('/api/chat/native/') && url.split('?')[0]?.endsWith('/sessions')) {
      if (sessionList) return sessionList(new URL(url, 'http://localhost').searchParams, url);
      return Response.json({
        items: [], mode: 'native', canCreate: true, canSend: true,
        permissionModes: ['read-only', 'workspace-write', 'danger-full-access'],
      });
    }
    if (url.endsWith('/api/agents/status')) {
      return Response.json({ items: [
        { agentId: 'agent-1', status: 'idle' },
        { agentId: 'agent-2', status: 'offline' },
      ] });
    }
    if (url.includes('/api/agents')) {
      return new Response(JSON.stringify({ items: hasAgents ? agentItems : [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ items: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ChatPage } = await import(pathToFileURL(join(outDir, 'features/chat/ChatPage.js')).href);
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  root.render(createElement(ChatPage));
  await new Promise((resolve) => setTimeout(resolve, 120));
  return { container, root, window, outDir, ChatPage, createElement, createRoot };
}

test('独立消息页：会话列表、消息主区和独立输入行', async () => {
  const { container, root, window, outDir } = await renderPage('#/chat');
  try {
    assert.ok(container.querySelector('.chat-page'), '应有 chat-page 容器');
    assert.ok(container.querySelector('.chat-page__sessions'), '应有会话列表');
    assert.ok(container.querySelector('.chat-page__main'), '应有消息主区');
    assert.ok(container.querySelector('.chat-page__composer-box'), '应有圆角输入框');
    assert.ok(container.querySelector('.chat-page__composer-box > textarea + .chat-page__composer-toolbar'), '输入框应独占一行');
    assert.ok(container.querySelector('.chat-page__send'), '应有发送按钮');
    assert.equal(container.querySelector('#chat-dock-root'), null, '不应出现旧悬浮坞锚点');
    assert.equal(container.querySelector('.chat-dock'), null, '不应渲染悬浮 ChatDock');
    const source = readFileSync(join(process.cwd(), 'apps/web/src/main.ts'), 'utf8');
    assert.doesNotMatch(source, /#chat-dock-root/, 'main.ts 不应再挂载旧悬浮坞');
    const shell = readFileSync(join(process.cwd(), 'apps/web/src/components/layout/shell.ts'), 'utf8');
    assert.doesNotMatch(shell, /agent-rail-root|chat-agents-toggle/);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('外部客户端追加消息时，即使列表更新时间没有变化，窗口重新聚焦也会重新读取', async () => {
  const session = { id: 'external', title: '外部会话', cwd: '/', updatedAt: '2026-01-01' };
  let reads = 0;
  const list = (_query: URLSearchParams, url: string) => Response.json({
    items: url.includes('/agent-2/') ? [session] : [], mode: 'native', canCreate: true, canSend: true,
  });
  const { window, root, container, outDir } = await renderPage('#/chat?agent=agent-2&session=external', [], true, undefined, list,
    url => url.endsWith('/sessions/external') ? Response.json({
      session, busy: false, messages: [{ id: 'reply', role: 'assistant', content: ['原始消息', '外部新增消息'][reads++] ?? '聚焦补读消息', status: 'done', createdAt: session.updatedAt }],
    }) : undefined);
  try {
    const expectMessage = async (message: string) => {
      for (let i = 0; i < 100 && !container.textContent?.includes(message); i++) {
        await new Promise(resolve => setTimeout(resolve, 80));
      }
      assert.ok(container.textContent?.includes(message), container.textContent ?? message);
    };
    await expectMessage('原始消息');
    await expectMessage('外部新增消息');
    window.dispatchEvent(new window.Event('focus'));
    await expectMessage('聚焦补读消息');
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('会话同步先核对短暂回退和空结果，二次确认后允许真实撤回', async () => {
  const session = { id: 'tail', title: '外部会话', cwd: '/', updatedAt: '2026-01-01' };
  const messages = ['早先答复', '本轮请求', '新一轮答复'].map((content, i) => ({
    id: 'm' + i, role: i === 1 ? 'user' : 'assistant', content, status: 'done', createdAt: session.updatedAt,
  }));
  let length = 3;
  let reads = 0;
  const { window, root, container, outDir } = await renderPage('#/chat?agent=agent-2&session=tail', [], true, undefined,
    (_, url) => Response.json({ items: url.includes('/agent-2/') ? [session] : [], mode: 'native', canSend: true }),
    url => {
      if (!url.includes('/sessions/tail')) return;
      reads++;
      return Response.json({ session, busy: false, messages: messages.slice(0, length) });
    });
  try {
    const refresh = async (count: number) => {
      length = count;
      const before = reads;
      window.dispatchEvent(new window.Event('focus'));
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.ok(reads > before);
    };
    const visible = () => container.textContent?.includes('新一轮答复');
    assert.ok(visible());
    await refresh(1);
    assert.ok(visible());
    await refresh(3);
    await refresh(0);
    assert.ok(visible());
    await refresh(0);
    assert.equal(visible(), false);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('回到会话页恢复智能体和会话，支持粘贴图片和拖入文档', async () => {
  const session = { id: 'thread-b', title: '原会话', cwd: '/', updatedAt: '2026-01-01' };
  const list = (_query: URLSearchParams, url: string) => Response.json({
    items: url.includes('/agent-2/') ? [session] : [],
    mode: 'native',
    canCreate: true,
    canSend: true,
  });
  const captured: CapturedRequest[] = [];
  const view = await renderPage('#/chat?agent=agent-2&session=thread-b', captured, true, undefined, list,
    (url) => url.endsWith('/sessions/thread-b') ? Response.json({ session, messages: [], busy: false }) : undefined);
  const { window, container, outDir, ChatPage, createElement, createRoot } = view;
  let root = view.root;
  try {
    assert.equal(container.querySelector('[data-agent-id]')?.getAttribute('data-agent-id'), 'agent-2');
    assert.ok(container.querySelector('[data-session-id="thread-b"].is-active'));
    root.unmount();
    window.location.hash = '#/issues';
    window.location.hash = '#/chat';
    root = createRoot(container);
    root.render(createElement(ChatPage));
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(container.querySelector('[data-agent-id]')?.getAttribute('data-agent-id'), 'agent-2');
    assert.ok(container.querySelector('[data-session-id="thread-b"].is-active'));
    const image = new window.File(['png-bytes'], 'image.png', { type: 'image/png' });
    const doc = new window.File(['document text'], 'notes.txt', { type: 'text/plain' });
    const paste = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { files: [], items: [{ kind: 'file', getAsFile: () => image }] } });
    window.dispatchEvent(paste);
    await new Promise(resolve => setTimeout(resolve, 20));
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [doc] } });
    container.querySelector('.chat-page__composer')!.dispatchEvent(drop);
    await new Promise(resolve => setTimeout(resolve, 20));
    const drafts = container.querySelector('.chat-attachment-drafts');
    assert.match(drafts?.textContent ?? '', /image\.png.*notes\.txt/);
    container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual((captured[0]?.body as { attachments: Array<{ name: string }> }).attachments.map(item => item.name), ['image.png', 'notes.txt']);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('思考中粘贴、优先排队图片不会中断回复，结束后只发送一次并保留下一张草稿', async () => {
  const session = { id: 'image-thread', title: '原会话', cwd: '/', updatedAt: '2026-01-01' };
  const captured: CapturedRequest[] = [];
  const signals: AbortSignal[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const view = await renderPage('#/chat?agent=agent-2&session=image-thread', captured, true,
    () => captured.length === 1
      ? new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }))
      : new Response('data: {"type":"done"}\n\n'),
    () => Response.json({ items: [session], mode: 'native', canCreate: true, canSend: true, canQueue: true }),
    (url, init) => {
      if (url.endsWith('/turns') && init?.signal) signals.push(init.signal);
      if (url.includes('/sessions/image-thread')) return Response.json({ session, messages: [], busy: false });
    });
  const { window, container, root, outDir } = view;
  const wait = () => new Promise(resolve => setTimeout(resolve, 65));
  try {
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    const { Simulate } = await import('react-dom/test-utils');
    textarea.value = '继续分析';
    Simulate.change(textarea);
    await wait();
    container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    await wait();
    const paste = (name: string) => {
      const event = new window.Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { files: [new window.File(['png'], name, { type: 'image/png' })] } });
      textarea.dispatchEvent(event);
    };
    paste('first.png');
    await wait();
    assert.equal(captured.length, 1);
    assert.ok(container.querySelector('.chat-page__thinking'));
    container.querySelector<HTMLButtonElement>('.chat-page__send:not(.is-stop)')!.click();
    await wait();
    container.querySelector<HTMLButtonElement>('.chat-queue-item__btn.is-interject')!.click();
    await wait();
    assert.equal(signals[0]?.aborted, false);
    assert.equal(captured.length, 1);
    stream.enqueue(new TextEncoder().encode('data: {"type":"delta","text":"分析还在继续"}\n\n'));
    await wait();
    assert.match(container.textContent ?? '', /分析还在继续/);
    paste('next.png');
    await wait();
    stream.enqueue(new TextEncoder().encode('data: {"type":"done"}\n\n'));
    await wait();
    await wait();
    assert.equal(captured.length, 2);
    const sent = captured[1]?.body as { attachments: Array<{ name: string }>; sessionId: string };
    assert.deepEqual(sent.attachments.map(item => item.name), ['first.png']);
    assert.equal(sent.sessionId, session.id);
    assert.ok(container.querySelector('[aria-label="移除 next.png"]'));
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('其他客户端仍在思考时，即使支持原生排队也先留住图片，空闲后再上传', async () => {
  const session = { id: 'owner-thread', title: '外部会话', cwd: '/', updatedAt: '2026-01-01' };
  const captured: CapturedRequest[] = [];
  let busy = true;
  const { window, container, root, outDir } = await renderPage('#/chat?agent=agent-2&session=owner-thread', captured, true,
    undefined, () => Response.json({ items: [session], mode: 'native', canCreate: true, canSend: true, canQueue: true }),
    url => url.includes('/sessions/owner-thread') ? Response.json({ session, messages: [], busy }) : undefined);
  try {
    const picker = container.querySelector<HTMLInputElement>('input[type=file]')!;
    const image = new window.File(['png'], 'picker.png', { type: 'image/png' });
    Object.defineProperty(picker, 'files', { value: [image] });
    picker.dispatchEvent(new window.Event('change', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 40));
    const send = container.querySelector<HTMLButtonElement>('.chat-page__send')!;
    assert.equal(send.textContent, '排队发送');
    send.click();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(captured.length, 0);
    assert.ok(container.querySelector('.chat-queue-item'));
    busy = false;
    window.dispatchEvent(new window.Event('focus'));
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(captured.length, 1);
    assert.equal((captured[0]?.body as { attachments: Array<{ name: string }> }).attachments[0]?.name, 'picker.png');
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('DSH 会话页默认显示服务端分组的完整顺序，可单独选择未分组并切回自动', async () => {
  const requested: (string | null)[] = [];
  const response = (query: URLSearchParams, url: string) => {
    if (!url.includes('/agent-1/')) {
      return Response.json({ items: [], mode: 'native', canCreate: false, canSend: false });
    }
    const group = query.get('groupId');
    requested.push(group);
    const titles = group === 'ungrouped' ? ['outside'] : ['pinned', 'recent', 'older'];
    return Response.json({ items: titles.map(title => ({ id: title, title, cwd: '/', updatedAt: '2026-01-01' })),
      mode: 'native', canCreate: false, canSend: false, groupId: group ?? 'workspace:first',
      groups: [{ id: 'workspace:first', label: 'First' }, { id: 'ungrouped', label: '未分组' }] });
  };
  const { container, root, window, outDir } = await renderPage('#/chat?agent=agent-1', [], true, undefined, response);
  try {
    const select = container.querySelector<HTMLSelectElement>('.chat-page__sessions select')!;
    const rows = () => Array.from(container.querySelectorAll<HTMLElement>('.chat-page__session'), row => row.dataset.sessionId);
    assert.deepEqual(requested, [null]);
    assert.deepEqual(rows(), ['pinned', 'recent', 'older']);
    for (const group of ['ungrouped', '']) {
      select.value = group;
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.deepEqual(rows(), group ? ['outside'] : ['pinned', 'recent', 'older']);
    }
    assert.deepEqual(requested, [null, 'ungrouped', null]);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('会话仅显示人工会话并按本机/远程分类，展示跨智能体图标并支持窗格切换智能体', async () => {
  const prefCalls: string[] = [];
  const agents = [
    { id: 'agent-1', name: '设计助手', adapterType: 'dsh', scope: 'local', enabled: true },
    { id: 'agent-2', name: '后端助手', adapterType: 'codex', scope: 'local', enabled: true },
    { id: 'agent-3', name: '云电脑 Codex', adapterType: 'external', scope: 'remote', remotePlatform: 'codex', enabled: true },
  ];
  const listByAgent = (_query: URLSearchParams, url: string) => {
    if (url.includes('/agent-1/')) {
      return Response.json({
        items: [
          { id: 'dsh-manual', title: '检查电脑网络连接', cwd: '/repo', updatedAt: '2026-12-18T10:00:00Z', category: 'manual' },
          { id: 'dsh-patrol', title: 'Daxe 事项 TAN-11171', cwd: '/repo', updatedAt: '2026-12-18T11:00:00Z', category: 'patrol' },
        ],
        mode: 'native',
        canCreate: true,
        canSend: true,
      });
    }
    if (url.includes('/agent-3/')) {
      return Response.json({
        items: [
          { id: 'remote-manual', title: '排查云电脑构建环境', cwd: '/cloud/repo', updatedAt: '2026-12-18T13:00:00Z', category: 'manual' },
          { id: 'remote-patrol', title: 'Daxe 事项 TAN-11299', cwd: '/cloud/repo', updatedAt: '2026-12-18T14:00:00Z', category: 'patrol' },
        ],
        mode: 'managed',
        canCreate: true,
        canSend: true,
      });
    }
    return Response.json({
      items: [
        { id: 'codex-manual', title: '优化分屏焦点样式', cwd: '/repo', updatedAt: '2026-12-18T12:00:00Z', category: 'manual' },
        { id: 'codex-patrol', title: '复核 Daxe 阻塞恢复。', cwd: '/repo', updatedAt: '2026-12-18T09:00:00Z' },
      ],
      mode: 'native',
      canCreate: true,
      canSend: true,
    });
  };
  const { container, root, window, outDir } = await renderPage(
    '#/chat?agent=assistant',
    [],
    true,
    undefined,
    listByAgent,
    (url, init) => {
      if (url.endsWith('/preferences') && init?.method === 'POST') {
        prefCalls.push(url);
        return Response.json({ ok: true });
      }
      if (url.includes('/sessions/')) {
        return Response.json({ session: { id: 'codex-manual', title: '优化分屏焦点样式', cwd: '/repo', updatedAt: '2026-12-18T12:00:00Z' }, messages: [], busy: false });
      }
      return undefined;
    },
    agents,
  );
  try {
    assert.equal(container.querySelector('.chat-page__agent-picker'), null, '侧栏不应再显示按智能体筛选的对话对象选择器');
    const localTab = container.querySelector<HTMLButtonElement>('[data-session-origin="local"]')!;
    const remoteTab = container.querySelector<HTMLButtonElement>('[data-session-origin="remote"]')!;
    assert.equal(localTab.getAttribute('aria-selected'), 'true');
    assert.match(localTab.textContent ?? '', /本机会话.*2/);
    assert.match(remoteTab.textContent ?? '', /远程会话.*1/);

    // 本机会话仅保留人工会话，按时间倒序合并展示两类本机智能体会话，且会话前带各自智能体图标
    const localRows = Array.from(container.querySelectorAll<HTMLElement>('.chat-page__session'));
    assert.deepEqual(
      localRows.map((row) => [
        row.dataset.sessionId,
        row.dataset.sessionAgentId,
        row.dataset.sessionOrigin,
        row.querySelector('.chat-agent-icon')?.getAttribute('data-agent-kind'),
      ]),
      [
        ['codex-manual', 'agent-2', 'local', 'codex'],
        ['dsh-manual', 'agent-1', 'local', 'dsh'],
      ],
    );

    // 对跨智能体会话执行置顶应发往该会话所属的 agent-2
    localRows[0]!.querySelector<HTMLButtonElement>('button[aria-label="置顶会话"]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(prefCalls.some((url) => url.includes('/api/chat/native/agent-2/sessions/codex-manual/preferences')));

    // 切换到远程会话标签后，只展示远程人工会话（过滤掉远程轮巡会话）
    remoteTab.click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(remoteTab.getAttribute('aria-selected'), 'true');
    const remoteRows = Array.from(container.querySelectorAll<HTMLElement>('.chat-page__session'));
    assert.deepEqual(
      remoteRows.map((row) => [row.dataset.sessionId, row.dataset.sessionAgentId, row.dataset.sessionOrigin]),
      [['remote-manual', 'agent-3', 'remote']],
    );

    // 窗格头部保留智能体下拉切换能力，单屏时不显示多屏焦点徽章
    assert.equal(container.querySelector('[data-testid="chat-pane-focus-badge"]'), null);
    const paneSelect = container.querySelector<HTMLSelectElement>('.chat-pane__agent-select')!;
    assert.equal(paneSelect.value, 'agent-1');
    const { Simulate } = await import('react-dom/test-utils');
    paneSelect.value = 'agent-2';
    Simulate.change(paneSelect);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(container.querySelector('.chat-page')?.getAttribute('data-agent-id'), 'agent-2');
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('MessageList 日期分隔：跨天插入分隔条', async () => {
  const outDir = await compileWeb();
  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { pretendToBeVisual: true });
  const { window } = jsdom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    const { createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { MessageList } = await import(pathToFileURL(join(outDir, 'features/chat/MessageList.js')).href);
    const container = window.document.querySelector<HTMLElement>('#root')!;
    const root = createRoot(container);
    root.render(
      createElement(MessageList, {
        messages: [
          { id: 'm1', role: 'user', status: 'done', content: '昨天的问题', createdAt: '2026-11-28T10:00:00.000Z' },
          { id: 'm2', role: 'assistant', status: 'done', content: '昨天的回答', createdAt: '2026-11-28T10:01:00.000Z' },
          { id: 'm3', role: 'user', status: 'done', content: '今天的问题', createdAt: '2026-11-29T09:00:00.000Z' },
        ],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    const seps = container.querySelectorAll('[data-testid="message-date-sep"]');
    assert.equal(seps.length, 2, '两天应有两个日期分隔');
    assert.ok(container.querySelector('.chat-message--user'), '应渲染用户气泡');
    assert.ok(container.querySelector('.chat-message--assistant'), '应渲染助手气泡');
    root.unmount();
  } finally {
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('发送清空输入框，显示思考状态；服务拒收时恢复草稿并保留所选权限', async () => {
  const captured: CapturedRequest[] = [];
  let sendFrame: (body: string) => void = () => { throw new Error('尚未打开消息流'); };
  const { container, root, window, outDir } = await renderPage('#/chat?agent=agent-1', captured, true, () =>
    new Response(new ReadableStream<Uint8Array>({ start(controller) {
      sendFrame = (body) => controller.enqueue(new TextEncoder().encode(body));
    } }), { headers: { 'content-type': 'text/event-stream' } }));
  try {
    const newSession = Array.from(container.querySelectorAll<HTMLButtonElement>('.chat-page__new'))
      .find((button) => button.textContent?.includes('新建'));
    assert.ok(newSession);
    newSession.click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    const { Simulate } = await import('react-dom/test-utils');
    const permission = container.querySelector<HTMLSelectElement>('select[aria-label="权限"]')!;
    permission.value = 'workspace-write';
    Simulate.change(permission);
    textarea.value = '帮我设计登录页';
    Simulate.change(textarea);
    await new Promise((resolve) => setTimeout(resolve, 40));
    container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const request = captured.find((item) => item.url.endsWith('/api/chat/native/agent-1/turns'));
    assert.ok(request, '发送后应走所选智能体的原生会话');
    const payload = request.body as { prompt: string; permission: string };
    assert.equal(payload.prompt, '帮我设计登录页');
    assert.equal(payload.permission, 'workspace-write');
    assert.equal(textarea.value, '');
    assert.equal(container.querySelector('.chat-page__thinking')?.textContent, '正在思考中');
    sendFrame('data: {"type":"error","message":"未接收测试消息"}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(textarea.value, '帮我设计登录页');
    assert.equal(container.querySelector('.chat-page__thinking'), null);

    container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    sendFrame('data: {"type":"accepted"}\n\ndata: {"type":"error","message":"接收后失败"}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(captured.length, 2);
    assert.equal(textarea.value, '');
    assert.equal(container.querySelector('.chat-page__thinking'), null);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('未接入智能体时显示添加入口，没有虚构会话或发送框', async () => {
  const { container, root, window, outDir } = await renderPage('#/chat', [], false);
  try {
    assert.equal(container.querySelector('h1')?.textContent, '还没有智能体');
    assert.equal(container.querySelector('a')?.getAttribute('href'), '#/agents?add=1');
    assert.equal(container.querySelector('.chat-page__send'), null);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('WorkBuddy keeps the draft and model while settings are pending and after sending', async () => {
  const captured: CapturedRequest[] = [];
  const session = { id: 'wb-session', title: 'WorkBuddy', cwd: '/', updatedAt: '2026-01-01' };
  let reads = 0;
  let finishSwitch!: (response: Response) => void;
  const settings = (model: string | null) => Response.json({
    currentModel: model ?? 'hy4', modelOverride: model,
    models: [{ id: 'hy4', label: 'Hy4', efforts: [] }, { id: 'deepseek', label: 'DeepSeek', efforts: [] }],
  });
  const { container, root, window, outDir } = await renderPage('#/chat?agent=agent-1&session=wb-session', captured,
    true, undefined, () => Response.json({ items: [session], mode: 'native', canSend: true, settingsScope: 'session' }),
    (url, request) => {
      if (url.includes('/settings')) {
        if (request?.method === 'PATCH') {
          const body = JSON.parse(String(request.body));
          if (body.model === null) return settings(null);
          assert.equal(body.model, 'deepseek');
          return new Promise((resolve) => { finishSwitch = resolve; });
        }
        reads++;
        return settings(null);
      }
      if (url.endsWith('/sessions/wb-session')) return Response.json({ session, messages: [], busy: false });
      return undefined;
    });
  const flush = () => new Promise((resolve) => setTimeout(resolve, 30));
  try {
    const { Simulate } = await import('react-dom/test-utils');
    const model = container.querySelector<HTMLSelectElement>('select[aria-label="模型"]')!;
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    const send = container.querySelector<HTMLButtonElement>('.chat-page__send')!;
    model.value = 'deepseek';
    Simulate.change(model);
    await flush();
    assert.equal(model.value, 'deepseek');
    assert.equal(model.disabled, true);
    assert.equal(textarea.disabled, false);
    textarea.value = 'switch model and keep typing';
    Simulate.change(textarea);
    await flush();
    assert.equal(send.disabled, true);
    finishSwitch(settings('deepseek'));
    await flush();
    assert.equal(textarea.value, 'switch model and keep typing');
    assert.equal(container.querySelector('textarea'), textarea);
    send.click();
    await flush();
    assert.equal((captured[0]?.body as { model: string })?.model, 'deepseek');
    assert.equal(model.value, 'deepseek');
    assert.equal(reads, 1);
    model.value = '';
    Simulate.change(model);
    await flush();
    assert.equal(model.value, '');
    textarea.value = 'use current WorkBuddy default';
    Simulate.change(textarea);
    await flush();
    container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    await flush();
    assert.equal((captured[1]?.body as { model?: string })?.model, undefined);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('登录限制只拦截发送，登录后刷新显示远程额度，远端没有本机账号入口', async () => {
  for (const scope of ['local', 'remote']) {
    let loggedIn = false;
    const { container, root, window, outDir } = await renderPage('#/chat', [], true, undefined,
      () => Response.json({ items: [], canCreate: true, canSend: true, mode: 'native', accountScope: scope }),
      (url) => url.includes('/accounts') ? Response.json({ profiles: loggedIn ? [{
        id: 'account', label: 'user@example.org', state: 'healthy',
        usage: { loggedIn: true, primary: { remainingPercent: 72 } },
      }] : [] }) : undefined,
      [{ id: 'a1', name: 'Codex', adapterType: scope === 'local' ? 'codex' : 'external', scope, enabled: true }]);
    try {
      const notice = container.querySelector('.chat-account-notice')!;
      assert.match(notice.textContent!, scope === 'remote' ? /远程电脑/ : /账号池/);
      assert.equal(notice.querySelector('a')?.getAttribute('href'), scope === 'remote' ? undefined : '#/account-usage?agentId=a1');
      const send = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '发送')!;
      assert.equal(send.disabled, true);
      loggedIn = true;
      notice.querySelector('button')!.click();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(container.querySelector('.chat-account-notice'), null);
      assert.match(container.textContent!, /user@example.org.*72%/);
    } finally {
      root.unmount();
      window.close();
      rmSync(outDir, { recursive: true, force: true });
    }
  }
});
