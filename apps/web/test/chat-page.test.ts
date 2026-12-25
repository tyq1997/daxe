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

async function waitForElement(container: HTMLElement, selector: string) {
  const deadline = Date.now() + 10000;
  while (!container.querySelector(selector) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const element = container.querySelector(selector);
  assert.ok(element, '未出现预期的页面状态 ' + selector);
  return element;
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
  if (hasAgents) await waitForElement(container, '.chat-pane__agent-select');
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

test('DSH 会话部分校验失败时提示缺口并保留正文，文件恢复后清除提示', async () => {
  const session = { id: 'recovery', title: 'daxe打包', cwd: '/', updatedAt: '2026-01-01' };
  const messages = [{ id: 'm1', role: 'assistant', content: '仍可读取的回复', status: 'done', createdAt: session.updatedAt }];
  let historyWarning: string | undefined = 'DSH 会话中有 1 个压缩块校验失败，已跳过。';
  const { window, root, container, outDir } = await renderPage('#/chat?agent=agent-2&session=recovery', [], true, undefined,
    (_, url) => Response.json({ items: url.includes('/agent-2/') ? [session] : [], mode: 'native', canSend: true }),
    url => url.includes('/sessions/recovery') ? Response.json({ session, busy: false, messages, historyWarning }) : undefined);
  try {
    assert.match(container.textContent ?? '', /压缩块校验失败/);
    assert.match(container.textContent ?? '', /仍可读取的回复/);
    assert.doesNotMatch(container.textContent ?? '', /暂时无法读取会话记录/);
    historyWarning = undefined;
    window.dispatchEvent(new window.Event('focus'));
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.doesNotMatch(container.textContent ?? '', /压缩块校验失败/);
    assert.match(container.textContent ?? '', /仍可读取的回复/);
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
    await waitForElement(container, '[data-session-id="thread-b"].is-active');
    root.unmount();
    window.location.hash = '#/issues';
    window.location.hash = '#/chat';
    root = createRoot(container);
    root.render(createElement(ChatPage));
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(container.querySelector('[data-agent-id]')?.getAttribute('data-agent-id'), 'agent-2');
    await waitForElement(container, '[data-session-id="thread-b"].is-active');
    const image = new window.File(['png-bytes'], 'image.png', { type: 'image/png' });
    const doc = new window.File(['document text'], 'notes.txt', { type: 'text/plain' });
    const video = new window.File(['video bytes'], 'clip.mp4', { type: 'video/mp4' });
    const secondVideo = new window.File(['video bytes'], 'clip.webm', { type: 'video/webm' });
    const paste = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { files: [], items: [{ kind: 'file', getAsFile: () => image }] } });
    window.dispatchEvent(paste);
    await new Promise(resolve => setTimeout(resolve, 20));
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [doc, video] } });
    container.querySelector('.chat-page__composer')!.dispatchEvent(drop);
    await new Promise(resolve => setTimeout(resolve, 20));
    const fileInput = container.querySelector<HTMLInputElement>('input[type=file]')!;
    assert.match(fileInput.accept, /video\/\*/);
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [secondVideo] });
    const { Simulate } = await import('react-dom/test-utils');
    Simulate.change(fileInput);
    await new Promise(resolve => setTimeout(resolve, 20));
    const drafts = container.querySelector('.chat-attachment-drafts');
    assert.match(drafts?.textContent ?? '', /image\.png.*notes\.txt.*clip\.mp4.*clip\.webm/);
    container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual((captured[0]?.body as { attachments: Array<{ name: string }> }).attachments.map(item => item.name), ['image.png', 'notes.txt', 'clip.mp4', 'clip.webm']);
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
    await waitForElement(container, '[data-session-id="dsh-manual"]');
    await waitForElement(container, '[data-session-id="codex-manual"]');
    const remoteCountDeadline = Date.now() + 10000;
    while (!/远程会话.*1/.test(container.querySelector('[data-session-origin="remote"]')?.textContent ?? '') && Date.now() < remoteCountDeadline) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }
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

    // 历史会话锁定绑定的智能体，新草稿才能选择。
    assert.equal(container.querySelector('[data-testid="chat-pane-focus-badge"]'), null);
    remoteRows[0]!.querySelector<HTMLButtonElement>('.chat-page__session-main')!.click();
    await new Promise(resolve => setTimeout(resolve, 40));
    const locked = container.querySelector<HTMLSelectElement>('.chat-pane__agent-select')!;
    assert.equal(locked.value, 'agent-3');
    assert.equal(locked.disabled, true);
    const { Simulate } = await import('react-dom/test-utils');
    locked.value = 'agent-2';
    Simulate.change(locked);
    assert.equal(container.querySelector('.chat-pane')?.getAttribute('data-pane-agent-id'), 'agent-3');
    Array.from(container.querySelectorAll<HTMLButtonElement>('.chat-page__new')).find(button => button.textContent?.includes('新建'))!.click();
    await new Promise(resolve => setTimeout(resolve, 80));
    const paneSelect = container.querySelector<HTMLSelectElement>('.chat-pane__agent-select')!;
    assert.equal(paneSelect.disabled, false);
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

test('展开思考过程显示摘要，旧的空记录不重复显示思考标签', async () => {
  const session = { id: 'trace', title: '摘要回读', cwd: '/', updatedAt: '2026-01-01' };
  const { window, root, container, outDir } = await renderPage('#/chat?agent=agent-2&session=trace', [], true, undefined,
    () => Response.json({ items: [session], mode: 'native', canSend: true }),
    url => url.endsWith('/sessions/trace') ? Response.json({
      session, busy: false, messages: [{
        id: 'reply', role: 'assistant', content: '回复', status: 'done', createdAt: session.updatedAt,
        trace: [
          { id: 'r1', kind: 'thinking', label: '思考', status: 'done' },
          { id: 'r2', kind: 'thinking', label: '思考', status: 'done', detail: '检查接口' },
        ],
      }],
    }) : undefined);
  try {
    const button = await waitForElement(container, '.chat-trace button');
    (button as HTMLButtonElement).click();
    const body = await waitForElement(container, '.chat-trace__body');
    assert.match(body.textContent ?? '', /思考 · 检查接口/);
    assert.match(body.textContent ?? '', /未收到思考摘要/);
    assert.doesNotMatch(body.textContent ?? '', /思考 · 思考/);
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
      const notice = await waitForElement(container, '.chat-account-notice[aria-busy="false"]');
      assert.equal(notice.getAttribute('aria-busy'), 'false');
      if (scope === 'local') assert.equal(notice.querySelector('a.chat-account-notice__login')?.textContent, '去添加或登录账号');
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

test('切换同一智能体的会话立即使用各自绑定的账号，旧请求不能覆盖新额度', async () => {
  const rows = ['one', 'two'].map((id) => ({ id, title: id, accountProfileId: id, cwd: '/repo', updatedAt: new Date().toISOString() }));
  const data = (one: number, two: number) => Response.json({ profiles: rows.map(({ id }) => ({
    id, label: 'user-' + id, state: 'healthy', usage: { loggedIn: true,
      primary: { remainingPercent: id === 'one' ? one : two } },
  })) });
  let release!: (response: Response) => void;
  const slow = new Promise<Response>((resolve) => { release = resolve; });
  let phase = 0;
  const { container, root, window, outDir } = await renderPage('#/chat', [], true, undefined,
    () => Response.json({ items: rows, canCreate: true, canSend: true, mode: 'native', accountScope: 'local' }),
    (url) => {
      if (url.includes('/accounts')) return phase === 1 ? slow : phase === 2 ? data(5, 61) : data(17, 77);
      const session = rows.find((r) => url.includes('/sessions/' + r.id));
      return session ? Response.json({ session, messages: [], busy: false }) : undefined;
    }, [{ id: 'a1', name: 'Codex', adapterType: 'codex', scope: 'local', enabled: true }]);
  try {
    const select = async (id: string) => {
      container.querySelector<HTMLButtonElement>('[data-session-id="' + id + '"] .chat-page__session-main')!.click();
      await new Promise((resolve) => setTimeout(resolve, 60));
    };
    await select('two');
    assert.match(container.textContent!, /user-two77%/);
    phase = 1;
    await select('one');
    assert.match(container.textContent!, /user-one17%/);
    phase = 2;
    await select('two');
    release(data(10, 22));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.match(container.textContent!, /user-two61%/);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('远程会话只有周额度时显示周剩余百分比，刷新后无额度时不再显示上次的数字', async () => {
  let hasQuota = true;
  const { container, root, window, outDir } = await renderPage('#/chat', [], true, undefined,
    () => Response.json({ items: [], canCreate: true, canSend: true, mode: 'native', accountScope: 'remote' }),
    (url) => url.includes('/accounts') ? Response.json({ profiles: [{
      id: 'remote', label: 'cloud', state: 'healthy', usage: { loggedIn: true,
        secondary: hasQuota ? { label: 'weekly', remainingPercent: 0 } : undefined },
    }] }) : undefined,
    [{ id: 'a1', name: 'Codex', adapterType: 'external', scope: 'remote', remotePlatform: 'codex', enabled: true }]);
  try {
    assert.match(container.textContent!, /cloud周 0%/);
    hasQuota = false;
    window.dispatchEvent(new window.Event('focus'));
    await new Promise((r) => setTimeout(r, 60));
    assert.match(container.textContent!, /cloud额度待更新/);
    assert.doesNotMatch(container.textContent!, /周 0%/);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

const settleChat = () => new Promise(resolve => setTimeout(resolve, 90));

test('AntiGravity 使用实际登录及其额度，其他账号仅跳转到管理页', async () => {
  const session = { id: 'agy-thread', title: '切换登录', accountProfileId: 'saved', updatedAt: '2026-01-01' };
  const { container, root, window, outDir } = await renderPage('#/chat?agent=agy&session=agy-thread', [], true, undefined,
    () => Response.json({ items: [session], canCreate: true, canSend: true, mode: 'native', accountScope: 'local' }),
    url => url.includes('/accounts') ? Response.json({ profiles: ['saved','current'].map(id => ({
      id, label: '账号-' + id, state: 'healthy', usage: { loggedIn: true, activeInSystem: id === 'current',
        primary: { remainingPercent: id === 'current' ? 83 : 27 } },
    })) }) : url.includes('/sessions/agy-thread') ? Response.json({ session, messages: [], busy: false }) : undefined,
    [{ id: 'agy', name: 'AntiGravity', adapterType: 'antigravity', scope: 'local', enabled: true }]);
  try {
    const badge = container.querySelector<HTMLButtonElement>('button[title^="当前账号"]')!;
    assert.match(badge.textContent!, /账号-current83%/);
    badge.click();
    await settleChat();
    const link = container.querySelector<HTMLAnchorElement>('[aria-label="当前会话账号与额度"] a')!;
    assert.equal(link.textContent, '切换到此账号');
    assert.equal(link.getAttribute('href'), '#/account-usage?agentId=agy&profileId=saved');
    link.click();
    await settleChat();
    assert.equal(window.location.hash, '#/account-usage?agentId=agy&profileId=saved');
    assert.match(badge.textContent!, /账号-current83%/);
  } finally { root.unmount(); window.close(); rmSync(outDir, { recursive: true, force: true }); }
});

test('中断提示可以取消且不发送消息、不清空草稿，刷新后只显示新的中断', async () => {
  const session = { id: 'dismiss', title: '中断', updatedAt: '2026-01-01' };
  const captured: CapturedRequest[] = [];
  let message = 'first';
  const { window, container, root, outDir } = await renderPage('#/chat?agent=agent-1&session=dismiss', captured, true,
    undefined, () => Response.json({ items: [session], mode: 'native', canSend: true }),
    url => url.includes('/sessions/dismiss') ? Response.json({ session, busy: false, interrupted: true,
      messages: [{ id: message, role: 'user', content: '消息', status: 'done', createdAt: session.updatedAt }] }) : undefined);
  try {
    const { Simulate } = await import('react-dom/test-utils');
    const draft = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    draft.value = '保留草稿';
    Simulate.change(draft);
    await settleChat();
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('.chat-page__interrupted button'));
    assert.deepEqual(buttons.map(button => button.textContent), ['取消', '继续']);
    buttons[0]!.click();
    await settleChat();
    const refresh = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '刷新')!;
    refresh.click();
    await settleChat();
    assert.equal(container.querySelector('.chat-page__interrupted'), null);
    assert.equal(draft.value, '保留草稿');
    assert.equal(captured.length, 0);
    message = 'second';
    refresh.click();
    await settleChat();
    assert.ok(container.querySelector('.chat-page__interrupted'));
  } finally { root.unmount(); window.close(); rmSync(outDir, { recursive: true, force: true }); }
});

for (const platform of ['dsh', 'codex', 'workbuddy', 'antigravity']) test(platform + ' 远端问题在原会话内点选后直接回答，无需另发消息', async () => {
  const session = { id: 'cloud', title: '云对话', busy: true, updatedAt: '2026-01-01' };
  const answers: unknown[] = [];
  const { container, root, window, outDir } = await renderPage('#/chat?agent=cloud-agent&session=cloud', [], true, undefined,
    () => Response.json({ items: [session], canCreate: true, canSend: true, mode: 'managed' }),
    (url, init) => {
      if (url.endsWith('/cloud-agent/sessions/cloud/answer')) {
        answers.push(JSON.parse(String(init?.body)));
        return Response.json({ submitted: true });
      }
      if (url.includes('/sessions/cloud')) return Response.json({ session, messages: [], busy: true, remoteTurnId: 'rout-42',
        remoteQuestion: { id: 'q1', turnId: 'rout-42', submitted: !!answers.length,
          items: [{ question: '升级包未收到', multiSelect: false, allowCustom: true,
            options: [{ label: '重新上传 ZIP', description: '上传后校验' }, { label: '提供路径' }] }] } });
    }, [{ id: 'cloud-agent', name: '云端', adapterType: 'external', remotePlatform: platform, scope: 'remote', enabled: true }]);
  try {
    assert.match(container.textContent!, /升级包未收到/);
    assert.match(container.textContent!, /上传后校验/);
    container.querySelector<HTMLButtonElement>('.daxe-question__choice')!.click();
    await settleChat();
    assert.deepEqual(answers, [{ id: 'q1', turnId: 'rout-42', answers: [{ selected: [0] }] }]);
  } finally { root.unmount(); window.close(); rmSync(outDir, { recursive: true, force: true }); }
});

test('远端思考时未选标签显示蓝点，选中恢复数量，停止提交原回合 ID', async () => {
  const session = { id: 'cloud', title: '云对话', busy: true, updatedAt: '2026-01-01' };
  let stopped = '';
  const { container, root, window, outDir } = await renderPage('#/chat', [], true, undefined,
    (_, url) => Response.json({ items: url.includes('/cloud-agent/') ? [session] : [], canCreate: true, canSend: true, mode: 'managed' }),
    (url, init) => {
      if (url.endsWith('/sessions/cloud/stop')) {
        stopped = JSON.parse(String(init?.body)).turnId;
        return Response.json({ ok: true });
      }
      if (url.includes('/sessions/cloud')) return Response.json({ session, messages: [], busy: true, remoteTurnId: 'rout-42',
        remotePending: true, hasQueuedMessages: true, remoteNotice: '远端负载过高（CPU 100%），可领取名额为 0。', stopping: !!stopped });
    }, [{ id: 'local', name: '本地', adapterType: 'dsh', scope: 'local', enabled: true },
      { id: 'cloud-agent', name: '云端', adapterType: 'external', remotePlatform: 'dsh', scope: 'remote', enabled: true }]);
  try {
    const tab = container.querySelector<HTMLButtonElement>('[data-session-origin="remote"]')!;
    assert.ok(tab.querySelector('.chat-page__thinking-dot'));
    tab.click();
    await settleChat();
    assert.match(tab.textContent!, /远程会话1/);
    assert.equal(tab.querySelector('.chat-page__thinking-dot'), null);
    container.querySelector<HTMLButtonElement>('[data-session-id="cloud"] .chat-page__session-main')!.click();
    await settleChat();
    assert.match(container.textContent!, /CPU 100%/);
    assert.equal(container.querySelector('.is-stop')!.textContent, '取消排队');
    container.querySelector<HTMLButtonElement>('.is-stop')!.click();
    await settleChat();
    assert.equal(stopped, 'rout-42');
    assert.equal(container.querySelector<HTMLButtonElement>('.is-stop')!.disabled, true);
  } finally { root.unmount(); window.close(); rmSync(outDir, { recursive: true, force: true }); }
});

test('长文本在同一滚动区内连续展示，复制全文、文件链接及消息右键菜单可操作', async () => {
  const session = { id: 'doc', title: '文件', updatedAt: '2026-01-01' };
  const body = Array.from({ length: 14 }, (_, i) => '行' + i + ' <foo>').join('\n');
  const content = '```text\n' + body + '\n```\n[升级提示词](</C:/我的 目录/升级(一).txt>)';
  const { container, root, window, outDir } = await renderPage('#/chat?agent=agent-1&session=doc', [], true, undefined,
    () => Response.json({ items: [session], mode: 'native', canSend: true }),
    url => url.includes('/sessions/doc') ? Response.json({ session, messages: [
      { id: 'response', role: 'assistant', content, status: 'done', createdAt: new Date().toISOString() },
    ], busy: false }) : undefined);
  try {
    let copied = '';
    Object.defineProperty(window, 'daexDesktop', { value: { copyText: async (value: string) => { copied = value; return true; } } });
    assert.equal(container.querySelector('.md-code-pages'), null);
    assert.equal(container.querySelector('.md-code')!.textContent, body);
    container.querySelector<HTMLButtonElement>('.md-copy-all')!.click();
    await settleChat();
    assert.equal(copied, body);
    const link = container.querySelector<HTMLAnchorElement>('a[data-file-href]')!;
    assert.equal(decodeURI(link.href), 'file:///C:/我的 目录/升级(一).txt');
    link.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await settleChat();
    const copyPath = Array.from(window.document.querySelectorAll('button')).find(b => b.textContent === '复制文件路径')!;
    copyPath.click();
    await settleChat();
    assert.equal(copied, 'C:/我的 目录/升级(一).txt');
    container.querySelector('.md-code')!.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await settleChat();
    assert.match(window.document.body.textContent!, /复制整条消息/);
  } finally { root.unmount(); window.close(); rmSync(outDir, { recursive: true, force: true }); }
});

test('排队的纯文件上传被拒时保留附件，重试只提交一次且不覆盖输入框', async () => {
  const session = { id: 'fileq', title: '队列', updatedAt: '2026-01-01' };
  let busy = true;
  const sent: CapturedRequest[] = [];
  const { container, root, window, outDir } = await renderPage('#/chat?agent=agent-2&session=fileq', sent, true,
    () => new Response(sent.length === 1 ? 'data: {"type":"error","message":"暂时不可用"}\n\n' : 'data: {"type":"done"}\n\n'),
    () => Response.json({ items: [session], mode: 'native', canSend: true, canQueue: true }),
    url => url.includes('/sessions/fileq') ? Response.json({ session, messages: [], busy }) : undefined);
  try {
    const picker = container.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(picker, 'files', { value: [new window.File(['demo'], '需求.txt', { type: 'text/plain' })] });
    picker.dispatchEvent(new window.Event('change', { bubbles: true }));
    await settleChat();
    container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    await settleChat();
    const textarea = container.querySelector<HTMLTextAreaElement>('.chat-page__input')!;
    textarea.value = '尚未发送的草稿';
    (await import('react-dom/test-utils')).Simulate.change(textarea);
    await settleChat();
    assert.equal(sent.length, 0);
    busy = false;
    window.dispatchEvent(new window.Event('focus'));
    await settleChat();
    assert.equal(sent.length, 1);
    assert.match(container.textContent!, /待重试/);
    container.querySelector<HTMLButtonElement>('.chat-queue-item button')!.click();
    await settleChat();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0]?.body, sent[1]?.body);
    assert.match(JSON.stringify(sent[1]?.body), /需求.txt/);
    assert.equal(textarea.value, '尚未发送的草稿');
  } finally { root.unmount(); window.close(); rmSync(outDir, { recursive: true, force: true }); }
});

test('切换到另一条会话时原队列仍发送图文和文件，保留目标会话和顺序', async () => {
  const rows = ['origin','other'].map(id => ({ id, title: id, updatedAt: '2026-01-01' }));
  let busy = true;
  const sent: CapturedRequest[] = [];
  const { container, root, window, outDir } = await renderPage('#/chat?agent=agent-2&session=origin', sent, true,
    undefined, () => Response.json({ items: rows, mode: 'native', canSend: true, canQueue: true }),
    url => {
      const session = rows.find(r => url.includes('/sessions/' + r.id));
      return session ? Response.json({ session, messages: [], busy: session.id === 'origin' && busy }) : undefined;
    });
  try {
    const textarea = container.querySelector<HTMLTextAreaElement>('.chat-page__input')!;
    const { Simulate } = await import('react-dom/test-utils');
    for (const filename of ['one.png', 'two.txt']) {
      textarea.value = '排队' + filename;
      Simulate.change(textarea);
      const paste = new window.Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', { value: { files: [new window.File(['data'], filename)] } });
      textarea.dispatchEvent(paste);
      await settleChat();
      container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
      await settleChat();
    }
    assert.equal(container.querySelectorAll('.chat-queue-item').length, 2);
    container.querySelector<HTMLButtonElement>('[data-session-id="other"] .chat-page__session-main')!.click();
    await settleChat();
    assert.equal(sent.length, 0);
    busy = false;
    window.dispatchEvent(new window.Event('focus'));
    for (let i = 0; i < 15 && sent.length < 2; i++) await settleChat();
    assert.deepEqual(sent.map(req => {
      const body = req.body as { sessionId: string; prompt: string; attachments: Array<{ name: string }> };
      return [body.sessionId, body.prompt, body.attachments[0]?.name];
    }), [['origin','排队one.png','one.png'], ['origin','排队two.txt','two.txt']]);
  } finally { root.unmount(); window.close(); rmSync(outDir, { recursive: true, force: true }); }
});

test('AntiGravity 插话写入后立即显示，连续补充不等原回合结束，延后拒绝保留原文且不自动重发', async () => {
  const session = { id: 'agy-live', title: '原会话', cwd: '/', updatedAt: '2026-01-01' };
  const captured: CapturedRequest[] = [];
  const steers: { turnId: string; submissionId: string; text: string }[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const { window, container, root, outDir } = await renderPage('#/chat?agent=agy&session=agy-live', captured, true,
    () => new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } })),
    () => Response.json({ items: [session], mode: 'native', canCreate: true, canSend: true, canQueue: true }),
    (url, init) => {
      if (url.endsWith('/sessions/agy-live/steer')) {
        const payload = JSON.parse(String(init?.body));
        steers.push(payload);
        return Response.json({ submitted: true, messageId: payload.submissionId });
      }
      if (url.includes('/accounts')) return Response.json({ profiles: [{ id: 'agy-profile', label: 'test', usage: { activeInSystem: true } }] });
      if (url.includes('/sessions/agy-live')) return Response.json({ session, messages: [], busy: false });
    }, [{ id: 'agy', name: 'AntiGravity', adapterType: 'antigravity', scope: 'local', enabled: true }]);
  const wait = () => new Promise(resolve => setTimeout(resolve, 80));
  const event = (data: object) => stream.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(data) + '\n\n'));
  try {
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    const { Simulate } = await import('react-dom/test-utils');
    const send = async (text: string, button: string) => {
      textarea.value = text;
      Simulate.change(textarea);
      await wait();
      const control = [...container.querySelectorAll<HTMLButtonElement>('.chat-page__send')].find(el => el.textContent?.trim() === button);
      assert.ok(control && !control.disabled, container.textContent ?? '');
      control.click();
      await wait();
    };
    await send('开始执行', '发送');
    event({ type: 'steerReady', turnId: 'live' });
    event({ type: 'delta', text: '正在执行' });
    await wait();
    await send('补充甲', '插话发送');
    await send('补充乙', '插话发送');
    assert.equal(captured.length, 1);
    assert.deepEqual(steers.map(item => item.text), ['补充甲', '补充乙']);
    assert.notEqual(steers[0]!.submissionId, steers[1]!.submissionId);
    assert.equal(container.querySelector('.chat-queue-item'), null);
    assert.match(container.textContent ?? '', /补充甲/);
    assert.match(container.textContent ?? '', /补充乙/);
    event({ type: 'steerFailed', turnId: 'live', messageId: steers[1]!.submissionId });
    event({ type: 'delta', text: '原回合继续' });
    await wait();
    assert.match(container.querySelector('.chat-queue-item')?.textContent ?? '', /待重试.*补充乙/);
    assert.match(container.textContent ?? '', /原回合继续/);
    event({ type: 'done' });
    await wait();
    assert.equal(captured.length, 1);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('Codex 插话使用当前回合，连续补充不取消原回复，过期插话仅在空闲后发送一次', async () => {
  const session = { id: 'steer-thread', title: '原会话', cwd: '/', updatedAt: '2026-01-01' };
  const captured: CapturedRequest[] = [];
  const steers: unknown[] = [];
  let signal: AbortSignal | null | undefined;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const view = await renderPage('#/chat?agent=agent-2&session=steer-thread', captured, true,
    () => captured.length === 1
      ? new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }))
      : new Response('data: {"type":"done"}\n\n'),
    () => Response.json({ items: [session], mode: 'native', canCreate: true, canSend: true, canQueue: true }),
    (url, init) => {
      if (url.endsWith('/turns') && !signal) signal = init?.signal;
      if (url.endsWith('/sessions/steer-thread/steer')) {
        steers.push(JSON.parse(String(init?.body)));
        return Response.json({ accepted: steers.length <= 2 });
      }
      if (url.includes('/sessions/steer-thread')) return Response.json({ session, messages: [], busy: false });
    });
  const { window, container, root, outDir } = view;
  const wait = () => new Promise(resolve => setTimeout(resolve, 65));
  const event = (data: object) => stream.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(data) + '\n\n'));
  try {
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    const { Simulate } = await import('react-dom/test-utils');
    const send = async (text: string) => {
      textarea.value = text;
      Simulate.change(textarea);
      await wait();
      container.querySelector<HTMLButtonElement>('.chat-page__send:not(.is-stop)')!.click();
      await wait();
    };
    await send('开始执行');
    event({ type: 'accepted' });
    event({ type: 'steerReady', turnId: 'live-1' });
    event({ type: 'delta', text: '正在做' });
    await wait();
    for (const text of ['先测试', '再推送', '回合已结束']) {
      await send(text);
      container.querySelector<HTMLButtonElement>('.chat-queue-item__btn.is-interject')!.click();
      await wait();
      assert.deepEqual(steers.at(-1), { turnId: 'live-1', text });
      assert.equal(signal?.aborted, false);
      assert.equal(captured.length, 1);
    }
    event({ type: 'delta', text: '完成了' });
    await wait();
    assert.match(container.textContent ?? '', /完成了/);
    assert.match(container.textContent ?? '', /先测试/);
    assert.match(container.textContent ?? '', /再推送/);
    assert.equal(container.querySelector('.chat-page__interrupted'), null);
    event({ type: 'done' });
    await wait();
    await wait();
    assert.equal(captured.length, 2);
    assert.equal((captured[1]?.body as { prompt: string }).prompt, '回合已结束');
    assert.equal(steers.length, 3);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('其他 Daxe 窗口持有原会话时，文字插话不会争抢会话锁或显示重启中断提示', async () => {
  const session = { id: 'other-daxe', title: '原会话', cwd: '/', updatedAt: '2026-01-01' };
  const captured: CapturedRequest[] = [];
  let busy = true;
  const { window, container, root, outDir } = await renderPage('#/chat?agent=agent-2&session=other-daxe', captured, true,
    undefined, () => Response.json({ items: [session], mode: 'native', canCreate: true, canSend: true, canQueue: true }),
    url => url.includes('/sessions/other-daxe')
      ? Response.json({ session, messages: [], busy, serverActive: busy, interrupted: busy }) : undefined);
  const wait = () => new Promise(resolve => setTimeout(resolve, 80));
  try {
    const { Simulate } = await import('react-dom/test-utils');
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    textarea.value = '补充说明';
    Simulate.change(textarea);
    await wait();
    container.querySelector<HTMLButtonElement>('.chat-page__send:not(.is-stop)')!.click();
    await wait();
    container.querySelector<HTMLButtonElement>('.chat-queue-item__btn.is-interject')!.click();
    await wait();
    assert.equal(captured.length, 0);
    assert.equal(container.querySelector('.chat-page__interrupted'), null);
    busy = false;
    window.dispatchEvent(new window.Event('focus'));
    await wait();
    await wait();
    assert.equal(captured.length, 1);
    assert.equal((captured[0]?.body as { sessionId: string }).sessionId, session.id);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

for (const adapterType of ['dsh', 'codex']) {
  test(adapterType + ' 带附件插话直接进入当前回合，纯图片和文件不丢失、不重复、不停止原回复', async () => {
    const session = { id: 'media-' + adapterType, title: '原会话', cwd: '/', updatedAt: '2026-01-01' };
    const captured: CapturedRequest[] = [];
    const steers: Array<{ text: string; attachments: Array<{ name: string; base64: string }> }> = [];
    let signal: AbortSignal | null | undefined;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const agent = adapterType === 'dsh' ? 'agent-1' : 'agent-2';
    const view = await renderPage('#/chat?agent=' + agent + '&session=' + session.id, captured, true,
      () => new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } })),
      () => Response.json({ items: [session], mode: 'native', canCreate: true, canSend: true, canQueue: true }),
      (url, init) => {
        if (url.endsWith('/turns')) signal = init?.signal;
        if (url.endsWith('/sessions/' + session.id + '/steer')) {
          const body = JSON.parse(String(init?.body));
          steers.push(body);
          return Response.json({ accepted: true, items: body.attachments.map((file: { name: string }) => ({
            name: file.name, type: 'application/octet-stream', url: '/api/test',
          })) });
        }
        if (url.includes('/sessions/' + session.id)) return Response.json({ session, messages: [], busy: false });
      });
    const { window, container, root, outDir } = view;
    const wait = () => new Promise(resolve => setTimeout(resolve, 75));
    try {
      const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
      const { Simulate } = await import('react-dom/test-utils');
      textarea.value = '开始';
      Simulate.change(textarea);
      await wait();
      container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
      await wait();
      stream.enqueue(new TextEncoder().encode('data: {"type":"steerReady","turnId":"media-turn"}\n\n'));
      await wait();
      for (const name of ['image.png', 'note.txt']) {
        const picker = container.querySelector<HTMLInputElement>('input[type=file]')!;
        Object.defineProperty(picker, 'files', { configurable: true, value: [
          new window.File(['abcd'], name, { type: name.endsWith('.png') ? 'image/png' : 'text/plain' }),
        ] });
        picker.dispatchEvent(new window.Event('change', { bubbles: true }));
        await wait();
        if (name.endsWith('.png')) {
          const direct = Array.from(container.querySelectorAll<HTMLButtonElement>('.chat-page__send'))
            .find(button => button.textContent === '插话发送');
          assert.ok(direct);
          direct.click();
        } else {
          container.querySelector<HTMLButtonElement>('.chat-page__send:not(.is-stop)')!.click();
          await wait();
          container.querySelector<HTMLButtonElement>('.chat-queue-item__btn.is-interject')!.click();
        }
        await wait();
        assert.equal(steers.at(-1)?.turnId, 'media-turn');
        assert.equal(steers.at(-1)?.attachments[0].name, name);
        assert.equal(steers.at(-1)?.attachments[0].base64, 'YWJjZA==');
        assert.equal(signal?.aborted, false);
        assert.equal(container.querySelector('.chat-queue-item'), null);
      }
      stream.enqueue(new TextEncoder().encode('data: {"type":"done"}\n\n'));
      await wait();
      await wait();
      assert.equal(steers.length, 2);
      assert.equal(captured.length, 1);
    } finally {
      root.unmount();
      window.close();
      rmSync(outDir, { recursive: true, force: true });
    }
  });
}

for (const [kind, agent] of [['Codex', 'agent-2'], ['DSH', 'agent-1']] as const) test(kind + ' 新建仅打开草稿，首条消息不携带空线程 ID', async () => {
  const captured: CapturedRequest[] = [];
  let prepared = 0;
  const { window, container, root, outDir } = await renderPage('#/chat?agent=' + agent, captured, true, undefined,
    () => Response.json({ items: [], mode: 'native', canCreate: true, canSend: true, preparesNewSession: true }),
    (url, init) => {
      if (url.endsWith('/sessions') && init?.method === 'POST') {
        prepared++;
        return Response.json({ session: { id: 'lost', title: '新会话' }, settings: { models: [] } });
      }
    });
  const wait = () => new Promise(resolve => setTimeout(resolve, 100));
  try {
    Array.from(container.querySelectorAll<HTMLButtonElement>('.chat-page__new'))
      .find(button => button.textContent?.includes('新建'))!.click();
    await wait();
    assert.equal(prepared, 0);
    assert.equal(container.querySelector<HTMLSelectElement>('.chat-pane__agent-select')?.disabled, false);
    const { Simulate } = await import('react-dom/test-utils');
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    textarea.value = '第一条消息';
    Simulate.change(textarea);
    await wait();
    container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    await wait();
    assert.equal(captured.length, 1);
    assert.equal((captured[0]!.body as { sessionId?: string }).sessionId, undefined);
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('WorkBuddy 新建会话只打开草稿且可自由切换智能体，不会提前创建空会话', async () => {
  let prepared = 0;
  const customAgents = [
    { id: 'agent-wb', name: 'WorkBuddy', adapterType: 'workbuddy', scope: 'local', enabled: true },
    { id: 'agent-2', name: '后端助手', adapterType: 'codex', scope: 'local', enabled: true },
  ];
  const { window, container, root, outDir } = await renderPage(
    '#/chat?agent=agent-wb',
    [],
    true,
    undefined,
    () => Response.json({ items: [], mode: 'native', canCreate: true, canSend: true, preparesNewSession: true }),
    (url, init) => {
      if (url.endsWith('/sessions') && init?.method === 'POST') {
        prepared++;
        return Response.json({ session: { id: 'wb-empty', title: '新 WorkBuddy 会话' }, settings: { models: [] } });
      }
    },
    customAgents,
  );
  const wait = () => new Promise(resolve => setTimeout(resolve, 100));
  try {
    const newBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.chat-page__new'))
      .find(button => button.textContent?.includes('新建'));
    assert.ok(newBtn, '应有新建按钮');
    newBtn!.click();
    await wait();
    assert.equal(prepared, 0, '新建会话不应提前 POST /sessions 创建空会话');
    const select = container.querySelector<HTMLSelectElement>('.chat-pane__agent-select')!;
    assert.equal(select.disabled, false, '新建草稿时智能体下拉必须可用');
    const { Simulate } = await import('react-dom/test-utils');
    select.value = 'agent-2';
    Simulate.change(select);
    await wait();
    assert.equal(container.querySelector('.chat-pane')?.getAttribute('data-pane-agent-id'), 'agent-2');
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('Codex 旧空线程无法读取时可将文字与附件转到新草稿，不重试旧 ID', async () => {
  const session = { id: 'lost-thread', title: '新会话', cwd: '/', updatedAt: '2026-01-01' };
  const captured: CapturedRequest[] = [];
  const { window, container, root, outDir } = await renderPage('#/chat?agent=agent-2&session=lost-thread',
    captured, true, undefined,
    () => Response.json({ items: [session], mode: 'native', canCreate: true, canSend: true }),
    url => url.includes('/sessions/lost-thread')
      ? Response.json({ error: { message: 'thread not loaded: lost-thread' } }, { status: 409 })
      : undefined);
  const wait = () => new Promise(resolve => setTimeout(resolve, 120));
  try {
    const { Simulate } = await import('react-dom/test-utils');
    const input = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    input().value = '保留这条消息';
    Simulate.change(input());
    const picker = container.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(picker, 'files', { value: [new window.File(['abc'], 'note.txt', { type: 'text/plain' })] });
    picker.dispatchEvent(new window.Event('change', { bubbles: true }));
    await wait();
    await waitForElement(container, '.chat-native-error .chat-page__new');
    const recover = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '转到新草稿');
    assert.ok(recover);
    recover.click();
    await wait();
    assert.equal(input().value, '保留这条消息');
    assert.ok(container.querySelector('[aria-label="移除 note.txt"]'));
    assert.equal(captured.length, 0);
    container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    await wait();
    assert.equal(captured.length, 1);
    const sent = captured[0]!.body as { sessionId?: string; attachments: { name: string }[] };
    assert.equal(sent.sessionId, undefined);
    assert.equal(sent.attachments[0]?.name, 'note.txt');
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('桌面本机大视频仅提交原路径，原生图片剪贴板可在浏览器 API 不可用时复制', async () => {
  const captured: CapturedRequest[] = [];
  const { window, container, root, outDir } = await renderPage('#/chat?agent=agent-2', captured);
  const bridgeWindow = window as unknown as { daexDesktop?: { localFilePath(file: File): string; copyImage(bytes: Uint8Array): Promise<boolean> } };
  const originalFetch = globalThis.fetch;
  const path = 'D:/视频/large.mp4';
  let copied = new Uint8Array();
  bridgeWindow.daexDesktop = {
    localFilePath: (file) => file.name === 'large.mp4' ? path : '',
    copyImage: async bytes => { copied = bytes; return true; },
  };
  try {
    const video = new window.File(['fixture'], 'large.mp4', { type: 'video/mp4' });
    Object.defineProperty(video, 'size', { value: 1024 * 1024 * 1024 });
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [video] } });
    container.querySelector('.chat-page__composer')!.dispatchEvent(drop);
    await waitForElement(container, '.chat-attachment-drafts');
    assert.match(container.querySelector('.chat-attachment-drafts')?.textContent ?? '', /large\.mp4/);
    container.querySelector<HTMLButtonElement>('.chat-page__send')!.click();
    const deadline = Date.now() + 10000;
    while (!captured.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual((captured[0]?.body as { attachments: unknown[] }).attachments, [{ name: 'large.mp4', localPath: path }]);
    const { copyImageSrcToClipboard } = await import(pathToFileURL(join(outDir, 'features/chat/ChatAttachments.js')).href);
    const expected = new Uint8Array([137, 80, 78, 71]);
    globalThis.fetch = (async () => new Response(expected)) as typeof fetch;
    assert.equal(await copyImageSrcToClipboard('blob:fixture'), true);
    assert.deepEqual(copied, expected);
  } finally {
    globalThis.fetch = originalFetch;
    delete bridgeWindow.daexDesktop;
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('assistant output cards display saved image, video and document in the chat', async () => {
  const session = { id: 'output-thread', title: 'Output', cwd: '/', updatedAt: '2026-01-01' };
  const base = '/api/chat/native/agent-2/output-file?';
  const items = [
    { name: 'cover.png', type: 'image/png', output: true, url: base + 'cover' },
    { name: 'clip.mp4', type: 'video/mp4', output: true, url: base + 'video' },
    { name: 'report.pdf', type: 'application/octet-stream', output: true, url: base + 'report' },
  ];
  const view = await renderPage('#/chat?agent=agent-2&session=output-thread', [], true,
    undefined, () => Response.json({ items: [session], mode: 'native', canCreate: true, canSend: true }),
    url => {
      if (url.includes('/output-file?cover')) return new Response(new Uint8Array([137,80,78,71]), { headers: { 'content-type': 'image/png' } });
      if (url.includes('/output-file?video')) return new Response('video bytes', { headers: { 'content-type': 'video/mp4' } });
      if (url.includes('/sessions/output-thread')) return Response.json({ session, busy: false, messages: [
        { id: 'reply', role: 'assistant', content: 'Done', status: 'done', createdAt: session.updatedAt, attachments: items },
      ] });
    });
  const { container, root, window, outDir } = view;
  try {
    await waitForElement(container, '.chat-message--assistant img[alt="cover.png"]');
    const reply = container.querySelector('.chat-message--assistant')!;
    assert.match(reply.textContent ?? '', /cover\.png/);
    assert.match(reply.textContent ?? '', /report\.pdf/);
    const play = [...reply.querySelectorAll('button')].find(button => button.textContent === '播放视频');
    assert.ok(play);
    play.click();
    await waitForElement(container, '.chat-message--assistant video[controls]');
  } finally {
    root.unmount();
    window.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});
