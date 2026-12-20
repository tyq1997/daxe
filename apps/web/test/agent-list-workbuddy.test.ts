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
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-wb-list-'));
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

function remoteWorkBuddyAgent(now: string) {
  return {
    id: 'wb-card', name: '远程 WorkBuddy', description: null, presetKey: null,
    adapterType: 'external', platformId: null, command: null, args: [],
    env: {}, cwd: null, teamId: null, deviceId: null, scope: 'remote', enabled: true,
    installedVersion: null, models: ['wb-deep', 'wb-fast'], health: 'connected',
    healthDetail: '远端 WorkBuddy 未登录，点击远程扫码登录',
    lastHeartbeatAt: now, maxConcurrentRuns: 1, modelRef: null, autoProcessMode: 'assigned',
    autoProcessLabels: [], remotePlatform: 'workbuddy',
    adapterConfig: { remotePlatform: 'workbuddy' }, platformConfig: { remotePlatform: 'workbuddy' },
    createdAt: now, updatedAt: now, version: 1,
  };
}

test('DOM：远程 WorkBuddy 卡片在线未登录时展示快捷「远程扫码登录」并打开 authUrl', async (t) => {
  const outDir = await compileWeb();
  const { window, container } = setupDom();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const now = new Date().toISOString();
  const authUrl = 'https://copilot.tencent.com/login?state=card-state-1';
  let authState: 'signed-out' | 'signed-in' = 'signed-out';
  let loginRequested = false;
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  const opened: string[] = [];
  window.open = ((url: string | URL | undefined) => {
    opened.push(String(url));
    return {} as Window;
  }) as typeof window.open;
  const loginView = () => authState === 'signed-in'
    ? {
      status: 'signed-in', authUrl: null, authState, authError: null,
      modelCount: 2, models: ['wb-deep', 'wb-fast'], currentModel: 'wb-deep', updatedAt: now,
    }
    : {
      status: loginRequested ? 'pending' : 'idle',
      authUrl: loginRequested ? authUrl : null,
      authState, authError: null,
      modelCount: 2, models: ['wb-deep', 'wb-fast'], currentModel: 'wb-deep', updatedAt: now,
    };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    if (url.endsWith('/api/agents/status')) {
      return Response.json({
        items: [{
          agentId: 'wb-card', name: '远程 WorkBuddy', status: 'idle', enabled: true,
          activeRuns: 0, queuedRuns: 0, currentRunId: null, currentIssueId: null,
          chatBridgeReady: true, lastHeartbeatAt: now, lastError: null, progress: null, message: null, updatedAt: now,
          remoteLoad: {
            at: now, stale: false, cpu: 42, rssMiB: 450, heapPercent: 5,
            totalMiB: 32768, availableMiB: 20000, pressure: 'normal', active: 2, slots: 1,
            incident: '桥接已重新启动',
          },
          healthMatrix: {
            agentId: 'wb-card', aggregateCode: 'login_only', aggregateLabel: '仅需登录',
            aggregateTone: 'warn', allReady: false, okCount: 4, totalCount: 6, updatedAt: now,
            dimensions: [{
              key: 'authenticated', label: '授权', status: 'fail', summary: '未登录或凭据无效',
              detail: '远端 WorkBuddy 未登录，点击远程扫码登录', lastCheckedAt: now,
              fixAction: { label: '远程扫码登录', action: 'login' },
            }],
          },
        }],
        counts: { idle: 1, working: 0, offline: 0, error: 0, paused: 0 },
      });
    }
    if (url.endsWith('/api/agents/wb-card/remote-login')) {
      if (method === 'POST') {
        loginRequested = true;
        return Response.json({
          status: 'pending', authUrl, authState: 'signed-out', authError: null,
          modelCount: 2, models: ['wb-deep', 'wb-fast'], currentModel: 'wb-deep', updatedAt: now,
        });
      }
      return Response.json(loginView());
    }
    if (url.includes('/api/agents') && !url.includes('/api/agents/')) {
      return Response.json({ items: [remoteWorkBuddyAgent(now)] });
    }
    if (url.includes('/api/agents/presets')) return Response.json({ items: [] });
    if (url.includes('/api/teams')) return Response.json({ items: [] });
    if (url.includes('/api/labels')) return Response.json({ items: [] });
    return Response.json({ items: [] });
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { AgentList } = await import(pathToFileURL(join(outDir, 'features/agents/AgentList.js')).href);
  const root = createRoot(container);
  const waitFor = async (predicate: () => boolean, timeoutMs = 3500): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  root.render(createElement(AgentList, {}));
  await waitFor(() => Boolean(container.querySelector('[data-testid="agent-card"]')));
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-workbuddy-card-login"]')));
  const notice = container.querySelector('[data-testid="remote-workbuddy-card-login"]')!;
  const load = container.querySelector('[data-testid="remote-load"]')?.textContent ?? '';
  assert.match(load, /CPU 42%/);
  assert.match(load, /桥接已重新启动/);
  assert.doesNotMatch(load, /DSH/);
  assert.match(notice.textContent ?? '', /远程 WorkBuddy CLI 未登录/);
  const button = notice.querySelector<HTMLButtonElement>('[data-testid="remote-workbuddy-card-scan-login"]')!;
  assert.equal(button.textContent, '远程扫码登录');
  assert.match(container.querySelector('[data-testid="agent-card"]')?.textContent ?? '', /远程 WorkBuddy CLI 未登录/);

  button.click();
  await waitFor(() => opened.length === 1);
  assert.equal(opened[0], authUrl);
  const posts = requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/remote-login'));
  assert.equal(posts.length, 1);
  assert.match(posts[0]!.url, /\/api\/agents\/wb-card\/remote-login$/);
  assert.ok(!requests.some((entry) => entry.url.includes('remote-workbuddy-login')), '应使用统一 remote-login 入口');
  assert.deepEqual(JSON.parse(posts[0]!.body ?? '{}'), { waitMs: 0 });
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-workbuddy-card-auth-link"]')));
  assert.equal(
    container.querySelector<HTMLAnchorElement>('[data-testid="remote-workbuddy-card-auth-link"]')!.getAttribute('href'),
    authUrl,
  );

  authState = 'signed-in';
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-workbuddy-card-signed-in"]')), 4000);
  assert.match(
    container.querySelector('[data-testid="remote-workbuddy-card-signed-in"]')?.textContent ?? '',
    /远程 WorkBuddy 已登录，可用模型 2 个/,
  );
  root.unmount();
});

test('DOM：离线远程 WorkBuddy 卡片不显示扫码登录快捷入口', async (t) => {
  const outDir = await compileWeb();
  const { window, container } = setupDom();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const now = new Date().toISOString();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/agents/status')) {
      return Response.json({
        items: [{
          agentId: 'wb-card', name: '远程 WorkBuddy', status: 'offline', enabled: true,
          activeRuns: 0, queuedRuns: 0, currentRunId: null, currentIssueId: null,
          lastHeartbeatAt: null, lastError: null, progress: null, message: null, updatedAt: now,
        }],
        counts: { idle: 0, working: 0, offline: 1, error: 0, paused: 0 },
      });
    }
    if (url.includes('/api/agents') && !url.includes('/api/agents/')) {
      return Response.json({ items: [remoteWorkBuddyAgent(now)] });
    }
    return Response.json({ items: [] });
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { AgentList } = await import(pathToFileURL(join(outDir, 'features/agents/AgentList.js')).href);
  const root = createRoot(container);
  const waitFor = async (predicate: () => boolean, timeoutMs = 3000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  root.render(createElement(AgentList, {}));
  await waitFor(() => Boolean(container.querySelector('[data-testid="agent-card"]')));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(container.querySelectorAll('[data-testid="remote-workbuddy-card-login"]').length, 0);
  root.unmount();
});
