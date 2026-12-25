import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import type { ChatStorage } from '../src/features/chat/chatStore.ts';
import type { StudioElementContextItem } from '../src/features/chat/context.ts';
import {
  FALLBACK_DESIGN_PRESETS,
  FALLBACK_OFFICIAL_TEMPLATES,
  type PreviewTarget,
  type StudioProjectRecord,
} from '../src/features/studio/contracts.ts';
import type { StudioApi } from '../src/features/studio/studio-api.ts';

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:5180/#/studio',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const prev = new Map<string, PropertyDescriptor | undefined>();
  const assign = (key: string, value: unknown) => {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  assign('window', window);
  assign('document', window.document);
  assign('HTMLElement', window.HTMLElement);
  assign('HTMLInputElement', window.HTMLInputElement);
  assign('HTMLTextAreaElement', window.HTMLTextAreaElement);
  assign('HTMLSelectElement', window.HTMLSelectElement);
  assign('HTMLButtonElement', window.HTMLButtonElement);
  assign('HTMLIFrameElement', window.HTMLIFrameElement);
  assign('Event', window.Event);
  assign('CustomEvent', window.CustomEvent);
  assign('MessageEvent', window.MessageEvent);
  assign('KeyboardEvent', window.KeyboardEvent);
  assign('MouseEvent', window.MouseEvent);
  assign('Node', window.Node);
  assign('localStorage', window.localStorage);
  assign('sessionStorage', window.sessionStorage);
  assign('location', window.location);
  assign('history', window.history);
  assign('IS_REACT_ACT_ENVIRONMENT', true);
  const cleanup = () => {
    dom.window.close();
    for (const [key, desc] of prev.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  return { window, container: window.document.querySelector<HTMLElement>('#root')!, cleanup };
}

const flush = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

function setTextareaValue(input: HTMLTextAreaElement, value: string): void {
  const proto = Object.getPrototypeOf(input) as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function makeMemoryStorage(initial: Record<string, string> = {}): ChatStorage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

function sseResponseFromController(): {
  response: Response;
  push: (event: Record<string, unknown>) => void;
  close: () => void;
} {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }),
    push(event) {
      ctrl.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`));
    },
    close() {
      ctrl.close();
    },
  };
}

const PROJECT: StudioProjectRecord = {
  id: 'st-test-interject',
  name: 'Interject Test',
  projectType: 'web',
  rootPath: 'D:\\tmp\\interject-test',
  adapter: 'generic-web',
  packageManager: 'npm',
  previewKind: 'web',
  services: [],
  updatedAt: new Date().toISOString(),
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function makeSampleElement(id: string): StudioElementContextItem {
  return {
    id,
    tagName: 'span',
    elementPath: `div#admin-users-root > section.admin-page > span.${id}`,
    textPreview: `元素 ${id}`,
  };
}

async function startBusyAgyTurn(
  window: JSDOM['window'],
  container: HTMLElement,
  opts: {
    onSteer: (body: Record<string, unknown>) => Promise<Response>;
    onTurnRequest?: (body: Record<string, unknown>) => void;
  },
) {
  const prevFetch = globalThis.fetch;
  const turnStream = sseResponseFromController();
  const steerCalls: Array<Record<string, unknown>> = [];
  const turnBodies: Array<Record<string, unknown>> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/api/agents') && !url.includes('/models')) {
      return Response.json({
        items: [{ id: 'agy-1', name: 'AntiGravity', adapterType: 'antigravity', enabled: true }],
      });
    }
    if (url.includes('/api/agents/agy-1/models')) {
      return Response.json({ models: [] });
    }
    if (url.includes('/api/chat/native/agy-1/accounts')) {
      return Response.json({ profiles: [], scope: 'local' });
    }
    if (url.includes('/api/chat/native/agy-1/sessions') && (!init?.method || init.method === 'GET')) {
      if (url.endsWith('/sessions')) {
        return Response.json({ items: [], permissionModes: [] });
      }
      return Response.json({ busy: true, messages: [] });
    }
    if (url.includes('/api/chat/native/agy-1/settings')) {
      return Response.json({ models: [] });
    }
    if (url.includes('/api/chat/native/agy-1/turns')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      turnBodies.push(body);
      opts.onTurnRequest?.(body);
      return turnStream.response;
    }
    if (url.includes('/api/chat/native/agy-1/sessions/sess-1/steer')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      steerCalls.push(body);
      return opts.onSteer(body);
    }
    return Response.json({});
  }) as typeof fetch;

  let clearedCount = 0;
  let elements = [makeSampleElement('el-1'), makeSampleElement('el-2')];
  const { createRoot } = await import('react-dom/client');
  const { StudioChatPanel } = await import('../src/features/studio/StudioChatPanel.tsx');
  const root = createRoot(container);
  const storage = makeMemoryStorage({
    [`daex.studio.chat.${PROJECT.id}.agentId`]: 'agy-1',
  });

  const renderPanel = () => {
    root.render(
      createElement(StudioChatPanel, {
        project: PROJECT,
        currentRoute: '/#/admin/users',
        diagnostics: [],
        storage,
        attachedElements: elements,
        onRemoveAttachedElement: (id) => {
          elements = elements.filter((e) => e.id !== id);
          renderPanel();
        },
        onClearAttachedContext: () => {
          clearedCount += 1;
          elements = [];
          renderPanel();
        },
      }),
    );
  };

  await act(async () => {
    renderPanel();
    await flush(40);
  });

  // Start initial turn
  const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="studio-chat-input"]')!;
  await act(async () => {
    setTextareaValue(textarea, '第一轮需求');
    await flush(10);
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="studio-chat-send"]')?.click();
    await flush(40);
  });

  await act(async () => {
    turnStream.push({ type: 'session', session: { id: 'sess-1' } });
    turnStream.push({ type: 'steerReady', turnId: 'turn-1' });
    await flush(40);
  });

  // Attach elements again for the interject test
  elements = [makeSampleElement('el-1'), makeSampleElement('el-2')];
  await act(async () => {
    renderPanel();
    await flush(20);
  });

  const restore = async () => {
    await act(async () => {
      root.unmount();
    });
    globalThis.fetch = prevFetch;
  };
  return {
    window,
    turnStream,
    steerCalls,
    turnBodies,
    getClearedCount: () => clearedCount,
    getElements: () => elements,
    restore,
  };
}

test('AntiGravity interject sends UUID submissionId, accepts submitted=true, clears draft & chips, and appends message', async () => {
  const { window, container, cleanup } = setupDom();
  const ctx = await startBusyAgyTurn(window, container, {
    async onSteer(body) {
      assert.ok(typeof body['submissionId'] === 'string' && UUID_RE.test(body['submissionId']), 'must send UUID submissionId');
      return Response.json({ submitted: true, messageId: body['submissionId'] });
    },
  });
  try {
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="studio-chat-input"]')!;
    await act(async () => {
      setTextareaValue(textarea, '把这个标签改小一点');
      await flush(10);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="studio-chat-interject"]')?.click();
      await flush(50);
    });

    assert.equal(ctx.steerCalls.length, 1);
    assert.equal(textarea.value, '', '草稿应已清空');
    assert.equal(ctx.getElements().length, 0, '附带的元素上下文标签应已清空');
    assert.ok(
      String(ctx.steerCalls[0]?.['text'] ?? '').includes('span.el-1'),
      '插话正文应包含元素上下文',
    );
    assert.ok(
      (container.textContent ?? '').includes('把这个标签改小一点'),
      '插话消息应显示在会话列表中',
    );
    assert.equal(container.querySelector('[data-testid="studio-chat-failed-interject"]'), null);
  } finally {
    await act(async () => {
      ctx.turnStream.push({ type: 'done' });
      ctx.turnStream.close();
      await flush(20);
    });
    await ctx.restore();
    cleanup();
  }
});

test('AntiGravity SSE steerFailed retains failed interject without auto-replaying', async () => {
  const { window, container, cleanup } = setupDom();
  let lastSubmissionId = '';
  const ctx = await startBusyAgyTurn(window, container, {
    async onSteer(body) {
      lastSubmissionId = String(body['submissionId']);
      return Response.json({ submitted: true, messageId: lastSubmissionId });
    },
  });
  try {
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="studio-chat-input"]')!;
    await act(async () => {
      setTextareaValue(textarea, '需要确认是否失败的插话');
      await flush(10);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="studio-chat-interject"]')?.click();
      await flush(50);
    });

    await act(async () => {
      ctx.turnStream.push({ type: 'steerFailed', turnId: 'turn-1', submissionId: lastSubmissionId });
      await flush(40);
    });

    assert.ok(container.querySelector('[data-testid="studio-chat-failed-interject"]'), '应展示未确认插话提示条');
    await act(async () => {
      ctx.turnStream.push({ type: 'done' });
      ctx.turnStream.close();
      await flush(50);
    });

    // 结束后不得自动重放
    assert.equal(ctx.turnBodies.length, 1, 'SSE steerFailed 后不得自动重发');
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="studio-chat-failed-restore"]')?.click();
      await flush(20);
    });
    assert.equal(textarea.value, '需要确认是否失败的插话', '点击放回输入框应恢复文字');
  } finally {
    await ctx.restore();
    cleanup();
  }
});

test('explicit accepted=false clears composer chips, preserves elements in queue, and sends them after turn ends', async () => {
  const { window, container, cleanup } = setupDom();
  const ctx = await startBusyAgyTurn(window, container, {
    async onSteer() {
      return Response.json({ accepted: false });
    },
  });
  try {
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="studio-chat-input"]')!;
    await act(async () => {
      setTextareaValue(textarea, '排队发送并保留元素');
      await flush(10);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="studio-chat-interject"]')?.click();
      await flush(50);
    });

    assert.equal(ctx.getElements().length, 0, '进入待插话队列后应清空输入框元素标签');
    assert.ok(container.querySelector('[data-testid="studio-chat-pending-steer"]'), '应显示待插话队列');

    await act(async () => {
      ctx.turnStream.push({ type: 'done' });
      ctx.turnStream.close();
      await flush(80);
    });

    assert.equal(ctx.turnBodies.length, 2, '本轮结束后应自动发送排队插话');
    assert.ok(
      String(ctx.turnBodies[1]?.['prompt'] ?? '').includes('span.el-1'),
      '自动续发请求必须保留入队时的元素上下文',
    );
  } finally {
    await ctx.restore();
    cleanup();
  }
});

test('HTTP 500 on steer does NOT auto-enqueue/double-send and allows manual retry', async () => {
  const { window, container, cleanup } = setupDom();
  let attempt = 0;
  const ctx = await startBusyAgyTurn(window, container, {
    async onSteer(body) {
      attempt += 1;
      if (attempt === 1) {
        return Response.json({ error: { message: '服务端繁忙' } }, { status: 500 });
      }
      return Response.json({ submitted: true, messageId: body['submissionId'] });
    },
  });
  try {
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="studio-chat-input"]')!;
    await act(async () => {
      setTextareaValue(textarea, '失败后手动重试');
      await flush(10);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="studio-chat-interject"]')?.click();
      await flush(50);
    });

    assert.ok(container.querySelector('[data-testid="studio-chat-failed-interject"]'), '失败后应展示未确认插话');
    assert.equal(container.querySelector('[data-testid="studio-chat-pending-steer"]'), null, '失败不得自动入队重放');

    // Retry while still busy
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="studio-chat-failed-retry"]')?.click();
      await flush(50);
    });
    assert.equal(attempt, 2);
    assert.equal(container.querySelector('[data-testid="studio-chat-failed-interject"]'), null);
  } finally {
    await act(async () => {
      ctx.turnStream.push({ type: 'done' });
      ctx.turnStream.close();
      await flush(20);
    });
    await ctx.restore();
    cleanup();
  }
});

test('PreviewSurface does not re-call onIframeHandleReady when only callback identity changes', async () => {
  const { container, cleanup } = setupDom();
  const calls: Array<'ready' | 'null'> = [];
  const target: PreviewTarget = {
    kind: 'web',
    sessionId: 's-1',
    serviceId: 'web',
    url: 'http://127.0.0.1:52437',
    upstreamUrl: 'http://127.0.0.1:52438',
    proxyPort: 52437,
    upstreamPort: 52438,
    sessionNonce: 'nonce-1234567890',
    route: '/',
    capabilities: {
      supportsInspector: true,
      supportsScreenshot: true,
      supportsHmr: false,
      supportsViewportSwitch: true,
      supportsAnnotations: true,
    },
  };
  const { createRoot } = await import('react-dom/client');
  const { PreviewSurface } = await import('../src/features/studio/PreviewSurface.tsx');
  const root = createRoot(container);
  try {
    const renderWithFreshCallback = () =>
      root.render(
        createElement(PreviewSurface, {
          target,
          fallbackKind: 'web',
          phase: 'ready',
          viewport: 'desktop',
          route: '/',
          reloadNonce: 0,
          hostOrigin: 'http://127.0.0.1:5180',
          onStartPreview: () => {},
          onBridgeMessage: () => {},
          onRouteChange: () => {},
          onIframeHandleReady: (h) => calls.push(h ? 'ready' : 'null'),
        }),
      );
    await act(async () => {
      renderWithFreshCallback();
    });
    assert.deepEqual([...calls], ['ready']);

    // Re-render with new inline callback identity (simulating setAttachedElements)
    await act(async () => {
      renderWithFreshCallback();
    });
    assert.deepEqual([...calls], ['ready'], '父组件重渲染更换内联回调时不应重新触发 onIframeHandleReady');
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('StudioWorkspace 代码 tab shows full file tree in focus mode, auto-opens a file, and saves edits via writeFile', async () => {
  const { container, cleanup } = setupDom();
  const savedCalls: Array<{ path: string; content: string }> = [];
  const files = new Map<string, string>([
    ['src/main.ts', 'export const hello = "world";\n'],
    ['package.json', '{"name":"demo"}\n'],
  ]);
  const api: StudioApi = {
    async listTemplates() {
      return { items: [...FALLBACK_OFFICIAL_TEMPLATES], fromFallback: false };
    },
    async listDesignPresets() {
      return { items: [...FALLBACK_DESIGN_PRESETS], fromFallback: false };
    },
    async checkEnv() {
      return { ok: true, checkedAt: new Date().toISOString(), tools: [], warnings: [] };
    },
    async listStudioProjects() {
      return [PROJECT];
    },
    async listDaxeProjects() {
      return [];
    },
    async getStudioProject() {
      return PROJECT;
    },
    async createFromTemplate() {
      throw new Error('not used');
    },
    async detectLocalDirectory() {
      throw new Error('not used');
    },
    async importLocalProject() {
      throw new Error('not used');
    },
    async startPreview() {
      throw new Error('not used');
    },
    async stopPreview() {},
    async reloadPreview() {},
    async getRuntimeStatus() {
      return null;
    },
    async getDiagnostics() {
      return [];
    },
    async getLogs() {
      return [];
    },
    async listFiles() {
      return [
        {
          name: 'src',
          path: 'src',
          kind: 'directory',
          children: [{ name: 'main.ts', path: 'src/main.ts', kind: 'file' }],
        },
        { name: 'package.json', path: 'package.json', kind: 'file' },
      ];
    },
    async readFile(_projectId, relPath) {
      return { path: relPath, content: files.get(relPath) ?? '', binary: false, truncated: false };
    },
    async writeFile(_projectId, relPath, content) {
      savedCalls.push({ path: relPath, content });
      files.set(relPath, content);
      return { path: relPath, content, binary: false, truncated: false };
    },
    async subscribeSessionEvents() {},
    async beginAiTurn() {
      throw new Error('not used');
    },
    async finishAiTurn() {
      throw new Error('not used');
    },
    async getAiTurnChanges() {
      return { turn: null, items: [], userDirtyFiles: [], canRollback: false };
    },
    async getAiFileDiff() {
      throw new Error('not used');
    },
    async rollbackAiTurn() {
      throw new Error('not used');
    },
    async buildProject() {
      throw new Error('not used');
    },
    async getBuildState() {
      return { sessionId: 's', status: 'idle', logs: [] };
    },
    async startArtifactPreview() {
      throw new Error('not used');
    },
    async stopArtifactPreview() {},
    async revealArtifacts() {},
    async listAnnotations() {
      return [];
    },
    async createAnnotation() {
      throw new Error('not used');
    },
    async updateAnnotation() {
      throw new Error('not used');
    },
    async deleteAnnotation() {},
    async resolveAnnotation() {
      throw new Error('not used');
    },
  };

  const { createRoot } = await import('react-dom/client');
  const { StudioWorkspace } = await import('../src/features/studio/StudioWorkspace.tsx');
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(StudioWorkspace, {
          api,
          project: PROJECT,
          autoStartPreview: false,
          chatStorage: makeMemoryStorage(),
          chatTransport: { async send() {} },
          onBackHome: () => {},
        }),
      );
      await flush(30);
    });

    // Switch to 代码 tab (default focus mode)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="studio-right-tab-code"]')?.click();
      await flush(50);
    });

    assert.ok(container.querySelector('[data-testid="studio-code-workspace"]'), '代码页应展示双栏工作区');
    assert.ok(container.querySelector('[data-testid="studio-file-tree"]'), '代码页左侧应展示项目目录');
    assert.ok(container.querySelector('[data-testid="studio-file-src/main.ts"]'), '应展示 src/main.ts');

    const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="studio-code-editor"]');
    assert.ok(editor, '应自动加载并显示可编辑代码框');
    assert.equal(editor.value, 'export const hello = "world";\n');

    // Edit & save
    await act(async () => {
      setTextareaValue(editor, 'export const hello = "daxe";\n');
      await flush(10);
    });
    assert.ok(container.querySelector('[data-testid="studio-code-dirty"]'), '修改后应显示未保存标识');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="studio-code-save"]')?.click();
      await flush(40);
    });
    assert.equal(savedCalls.length, 1);
    assert.deepEqual(savedCalls[0], { path: 'src/main.ts', content: 'export const hello = "daxe";\n' });
    assert.equal(container.querySelector('[data-testid="studio-code-dirty"]'), null, '保存后应清除未保存标识');
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});
