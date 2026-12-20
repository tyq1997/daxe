import { emitWeb } from './emit-web.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

let outDirPromise: Promise<string> | null = null;
let createdOutDir: string | null = null;
async function compileWeb(): Promise<string> {
  outDirPromise ??= (async () => {
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-grok-form-'));
    createdOutDir = outDir;
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return outDirPromise;
}
after(() => {
  if (createdOutDir) rmSync(createdOutDir, { recursive: true, force: true });
});

function setupDom(): { window: JSDOM['window']; container: HTMLElement } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/agents',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.location = window.location as unknown as Location;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  return { window, container: window.document.querySelector<HTMLElement>('#root')! };
}

test('DOM：Grok 本机向导不再显示暂不可用，未登录给出 grok login 引导并可重新检测', async (t) => {
  const outDir = await compileWeb();
  const { window, container } = setupDom();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  let detections = 0;
  let submitted: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    if (url.includes('/api/agents/detect-installed')) {
      detections += 1;
      const connected = detections > 1;
      return Response.json({
        items: [{
          id: 'grok', name: 'Grok', status: connected ? 'connected' : 'unauthenticated',
          version: '1.0.106', command: 'C:/bin/grok.exe',
          detail: connected ? 'Grok Build 已授权' : 'Grok Build 已安装，请完成 grok login 授权',
        }],
      });
    }
    if (url.includes('/api/agents') && method === 'POST') {
      submitted = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return Response.json({ id: 'grok-new' });
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: url } }, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { AgentForm } = await import(pathToFileURL(join(outDir, 'features/agents/AgentForm.js')).href);
  const root = createRoot(container);
  const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));
  const waitFor = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  let cancelled = false;
  root.render(createElement(AgentForm, {
    mode: 'create',
    presets: [],
    initial: undefined,
    onCancel: () => { cancelled = true; },
    onSubmit: () => undefined,
  }));
  await wait();

  const scan = container.querySelector<HTMLButtonElement>('.agent-local-scan__check');
  assert.ok(scan, '缺少本机检测按钮');
  scan.click();
  await waitFor(() => Boolean(container.querySelector('input[aria-label="选择 Grok"]')));
  assert.match(container.textContent ?? '', /Grok/);
  assert.equal(container.textContent?.includes('暂不可用'), false, 'Grok 不应再显示暂不可用');

  container.querySelector<HTMLInputElement>('input[aria-label="选择 Grok"]')!.click();
  await wait();
  const next = [...container.querySelectorAll('button')].find((button) => /下一步：配置所选/.test(button.textContent ?? ''));
  assert.ok(next);
  next.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="grok-login-guide"]')));
  const guide = container.querySelector('[data-testid="grok-login-guide"]')!;
  assert.match(guide.textContent ?? '', /grok login/);
  assert.match(guide.textContent ?? '', /重新检测/);
  container.querySelector<HTMLButtonElement>('[data-testid="grok-redetect"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="grok-detect-result"]')));
  assert.equal(container.querySelector('[data-testid="grok-login-guide"]'), null, '重新检测已登录后应撤掉引导');
  assert.match(container.querySelector('[data-testid="grok-detect-result"]')?.textContent ?? '', /已授权/);
  assert.ok(requests.some((request) => request.method === 'POST' &&
    request.url.includes('/api/agents/detect-installed') && request.body?.includes('"presetKey":"grok"')));

  const submit = [...container.querySelectorAll('button')].find((button) => button.textContent === '完成添加');
  assert.ok(submit);
  submit.click();
  await waitFor(() => Boolean(submitted));
  assert.equal(submitted?.['platformId'], 'grok');
  assert.equal(submitted?.['adapterType'], 'acp');
  assert.deepEqual(submitted?.['args'], ['--no-auto-update', 'agent', 'stdio']);
  assert.deepEqual((submitted?.['adapterConfig'] as { runtime?: { mcpChannel?: string } } | undefined)?.runtime?.mcpChannel,
    'native');
  root.unmount();
});

test('DOM：编辑未登录的 Grok 表单显示登录引导，probe 成功后重新检测按钮消失', async (t) => {
  const outDir = await compileWeb();
  const { window, container } = setupDom();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let probed = 0;
  let health = 'unauthenticated';
  let healthDetail: string | null = 'Grok Build 已安装，请完成 grok login 授权';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.endsWith('/api/agents/agent-1/probe') && method === 'POST') {
      probed += 1;
      health = 'connected';
      healthDetail = 'Grok Build 已授权';
      return Response.json({ id: 'agent-1', health, healthDetail });
    }
    if (url.endsWith('/api/agents/agent-1/capabilities')) {
      return Response.json({ legacy: true, connection: 'local-cli', restriction: null, items: [] });
    }
    if (url.endsWith('/api/agents/agent-1/memory')) return Response.json(null);
    if (url.endsWith('/api/agents/agent-1')) {
      return Response.json({ id: 'agent-1', health, healthDetail });
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: url } }, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { AgentForm } = await import(pathToFileURL(join(outDir, 'features/agents/AgentForm.js')).href);
  const { EMPTY_FORM } = await import(pathToFileURL(join(outDir, 'features/agents/logic.js')).href);
  const root = createRoot(container);
  const waitFor = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  root.render(createElement(AgentForm, {
    mode: 'edit',
    agentId: 'agent-1',
    presets: [],
    initial: {
      ...EMPTY_FORM,
      name: 'Grok',
      platformId: 'grok',
      adapterType: 'acp',
      command: 'grok',
      args: '--no-auto-update agent stdio',
      mcpChannel: 'native',
    },
    onCancel: () => undefined,
    onSubmit: () => undefined,
  }));
  await waitFor(() => Boolean(container.querySelector('[data-testid="grok-login-guide"]')));
  assert.match(container.querySelector('[data-testid="grok-login-guide"]')?.textContent ?? '', /grok login/);
  container.querySelector<HTMLButtonElement>('[data-testid="grok-redetect"]')!.click();
  await waitFor(() => probed === 1 && Boolean(container.querySelector('[data-testid="grok-detect-result"]')));
  assert.equal(probed, 1);
  assert.equal(container.querySelector('[data-testid="grok-login-guide"]'), null);
  assert.match(container.querySelector('[data-testid="grok-detect-result"]')?.textContent ?? '', /已授权/);
  root.unmount();
});

test('DOM：Grok 智能体卡片在未登录时显示 grok login 引导与重新检测，不显示暂不可用', async (t) => {
  const outDir = await compileWeb();
  const { window, container } = setupDom();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let connected = false;
  let probeCalls = 0;
  const agent = () => ({
    id: 'grok-1', name: 'Grok', description: null, presetKey: null,
    adapterType: 'acp', platformId: 'grok', command: 'grok', args: ['--no-auto-update', 'agent', 'stdio'],
    env: {}, cwd: null, deviceId: null, scope: 'local', enabled: true, installedVersion: '1.0.106',
    models: ['grok-4.7', 'grok-4.6'], health: connected ? 'connected' : 'unauthenticated',
    healthDetail: connected ? 'Grok Build 已授权' : 'Grok Build 已安装，请完成 grok login 授权',
    lastHeartbeatAt: null, maxConcurrentRuns: 1, modelRef: null, autoProcessMode: 'off',
    autoProcessLabels: [], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', version: 1,
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && url.endsWith('/api/agents/grok-1/probe')) {
      probeCalls += 1;
      connected = true;
      return Response.json({ ...agent(), health: 'connected', healthDetail: 'Grok Build 已授权' });
    }
    if (url.includes('/api/agents/status')) {
      return Response.json({
        items: [{
          agentId: 'grok-1', name: 'Grok', status: 'offline', enabled: true, activeRuns: 0, queuedRuns: 0,
          currentRunId: null, currentIssueId: null, currentIssueIdentifier: null, lastHeartbeatAt: null,
          lastError: null, progress: null, message: null, updatedAt: '2026-12-01T00:00:00.000Z',
        }],
        counts: { offline: 1, idle: 0, working: 0, error: 0, paused: 0 },
      });
    }
    if (url.includes('/api/agents') && !url.includes('/api/agents/')) return Response.json({ items: [agent()] });
    if (url.includes('/api/teams')) return Response.json({ items: [] });
    if (url.includes('/api/agents/presets')) return Response.json({ items: [] });
    if (url.includes('/api/labels')) return Response.json({ items: [] });
    return Response.json({ items: [] });
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { AgentList } = await import(pathToFileURL(join(outDir, 'features/agents/AgentList.js')).href);
  const root = createRoot(container);
  const waitFor = async (predicate: () => boolean, timeoutMs = 3000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  root.render(createElement(AgentList, {}));
  await waitFor(() => Boolean(container.querySelector('[data-testid="agent-card"]')));
  assert.equal(container.textContent?.includes('暂不可用'), false);
  const guide = container.querySelector('[data-testid="grok-login-guide"]');
  assert.ok(guide, '未登录的 Grok 卡片应显示登录引导');
  assert.match(guide.textContent ?? '', /grok login/);
  container.querySelector<HTMLButtonElement>('[data-testid="grok-redetect"]')!.click();
  await waitFor(() => probeCalls === 1 && !container.querySelector('[data-testid="grok-login-guide"]'));
  assert.equal(probeCalls, 1);
  assert.ok(container.querySelector('[data-testid="agent-card"]'));
  root.unmount();
});
