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
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-remote-list-'));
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

function remoteAgent(platform: 'codex' | 'antigravity' | 'trae', now: string) {
  const detail = platform === 'codex'
    ? '远端 Codex 未登录，点击远程设备码登录并输入设备码'
    : platform === 'antigravity'
      ? '远端 Antigravity 未登录，请在远端终端执行 agy login 完成 Google 授权'
      : '远端 Trae 未登录，请在远端终端执行 traecli login 完成登录';
  const name = platform === 'codex' ? 'Codex' : platform === 'antigravity' ? 'Antigravity' : 'Trae';
  return {
    id: `${platform}-card`, name: `远程 ${name}`, description: null,
    presetKey: null, adapterType: 'external', platformId: null, command: null, args: [],
    env: {}, cwd: null, teamId: null, deviceId: null, scope: 'remote', enabled: true,
    installedVersion: null, models: [], health: 'connected', healthDetail: detail,
    lastHeartbeatAt: now, maxConcurrentRuns: 1, modelRef: null, autoProcessMode: 'assigned',
    autoProcessLabels: [], remotePlatform: platform,
    adapterConfig: { remotePlatform: platform }, platformConfig: { remotePlatform: platform },
    createdAt: now, updatedAt: now, version: 1,
  };
}

function statusItem(agentId: string, now: string, state: 'idle' | 'offline' = 'idle') {
  return {
    agentId, name: agentId, status: state, enabled: true,
    activeRuns: 0, queuedRuns: 0, currentRunId: null, currentIssueId: null,
    chatBridgeReady: state === 'idle', lastHeartbeatAt: state === 'idle' ? now : null,
    lastError: null, progress: null, message: null, updatedAt: now,
    ...(state === 'idle' ? {
      healthMatrix: {
        agentId, aggregateCode: 'login_only', aggregateLabel: '仅需登录', aggregateTone: 'warn',
        allReady: false, okCount: 4, totalCount: 6, updatedAt: now,
        dimensions: [{
          key: 'authenticated', label: '授权', status: 'fail', summary: '未登录或凭据无效',
          detail: '远端 CLI 未登录', lastCheckedAt: now,
          fixAction: { label: '远程登录', action: 'login' },
        }],
      },
    } : {}),
  };
}

async function mountPreset(
  platform: 'codex' | 'antigravity' | 'trae' | 'offline-codex',
  hooks: {
    loginView: () => unknown;
    onLoginPost: () => void;
    onRequest?: (url: string, method: string) => void;
  },
  t: test.TestContext,
) {
  const outDir = await compileWeb();
  const { window, container } = setupDom();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const now = new Date().toISOString();
  const isOffline = platform === 'offline-codex';
  const realPlatform = platform === 'offline-codex' ? 'codex' : platform;
  const agent = remoteAgent(realPlatform, now);
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  const opened: string[] = [];
  const copied: string[] = [];
  Object.defineProperty(window, 'daexDesktop', {
    configurable: true,
    value: { copyText: async (text: string) => { copied.push(text); return true; } },
  });
  window.open = ((url: string | URL | undefined) => {
    opened.push(String(url));
    return {} as Window;
  }) as typeof window.open;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    hooks.onRequest?.(url, method);
    if (url.endsWith('/api/agents/status')) {
      return Response.json({
        items: [statusItem(agent.id, now, isOffline ? 'offline' : 'idle')],
        counts: { idle: isOffline ? 0 : 1, working: 0, offline: isOffline ? 1 : 0, error: 0, paused: 0 },
      });
    }
    if (url.endsWith(`/api/agents/${agent.id}/remote-login`)) {
      if (method === 'POST') {
        hooks.onLoginPost();
        return Response.json(hooks.loginView());
      }
      return Response.json(hooks.loginView());
    }
    if (url.includes('/api/agents') && !url.includes('/api/agents/')) {
      return Response.json({ items: [agent] });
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
  let unmounted = false;
  const unmount = (): void => {
    if (unmounted) return;
    unmounted = true;
    try { root.unmount(); } catch { /* React may already have torn down the root. */ }
  };
  t.after(unmount);
  const waitFor = async (predicate: () => boolean, timeoutMs = 5000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  root.render(createElement(AgentList, {}));
  await waitFor(() => Boolean(container.querySelector('[data-testid="agent-card"]')));
  return { container, requests, opened, copied, waitFor, unmount };
}

test('DOM：远程 Codex 卡片在线未登录展示「远程登录」并走设备码登录闭环', async (t) => {
  const authUrl = 'https://auth.openai.com/codex/device?user_code=WXYZ-9876';
  let authState: 'signed-out' | 'signed-in' = 'signed-out';
  let loginRequested = false;
  const now = new Date().toISOString();
  const { container, requests, opened, copied, waitFor, unmount } = await mountPreset('codex', {
    loginView: () => authState === 'signed-in'
      ? {
        platform: 'codex', status: 'signed-in', authUrl: null, authState, authError: null,
        modelCount: 2, models: ['gpt-5-codex', 'gpt-5'], currentModel: 'gpt-5-codex',
        updatedAt: now, userCode: null, guidance: null, reusedDesktopLogin: false,
        loginCommand: null, expiresAt: null,
      }
      : {
        platform: 'codex', status: loginRequested ? 'pending' : 'idle',
        authUrl: loginRequested ? authUrl : null, authState, authError: null,
        modelCount: 0, models: [], currentModel: null, updatedAt: now,
        userCode: loginRequested ? 'WXYZ-9876' : null, guidance: null,
        reusedDesktopLogin: false, loginCommand: null, expiresAt: null,
      },
    onLoginPost: () => { loginRequested = true; },
  }, t);
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-codex-card-login"]')));
  const notice = container.querySelector('[data-testid="remote-codex-card-login"]')!;
  assert.match(notice.textContent ?? '', /远程 Codex CLI 未登录或登录已过期/);
  const button = notice.querySelector<HTMLButtonElement>('[data-testid="remote-codex-card-scan-login"]')!;
  assert.equal(button.textContent, '远程登录');

  button.click();
  await waitFor(() => opened.length === 1);
  assert.equal(opened[0], authUrl);
  const posts = requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/remote-login'));
  assert.equal(posts.length, 1);
  assert.match(posts[0]!.url, /\/api\/agents\/codex-card\/remote-login$/);
  assert.deepEqual(JSON.parse(posts[0]!.body ?? '{}'), { waitMs: 0 });
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-codex-card-user-code"]')));
  assert.equal(container.querySelector('[data-testid="remote-codex-card-user-code"]')?.textContent, 'WXYZ-9876');
  const link = container.querySelector<HTMLAnchorElement>('[data-testid="remote-codex-card-auth-link"]')!;
  assert.equal(link.getAttribute('href'), authUrl);
  assert.equal(link.textContent, '打开验证页');
  container.querySelector<HTMLButtonElement>('[data-testid="remote-codex-card-copy-code"]')!.click();
  await waitFor(() => copied.includes('WXYZ-9876'));
  assert.ok(!requests.some((entry) => entry.url.includes('remote-workbuddy-login')), '应使用统一 remote-login 入口');

  authState = 'signed-in';
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-codex-card-signed-in"]')), 5000);
  const success = container.querySelector('[data-testid="remote-codex-card-signed-in"]')!;
  assert.match(success.textContent ?? '', /远程 Codex 已登录，可用模型 2 个/);
  unmount();
});

test('DOM：远程 Antigravity 卡片展示登录检测引导与复用登录态', async (t) => {
  const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=card-1';
  let authState: 'signed-out' | 'signed-in' = 'signed-out';
  let loginRequested = false;
  const now = new Date().toISOString();
  const hint = '请在远端本机终端执行 `agy login` 并按提示完成 Google 授权，或直接登录远端 Antigravity 桌面客户端；桥接会复用该登录态。';
  const { container, requests, opened, waitFor, unmount } = await mountPreset('antigravity', {
    loginView: () => authState === 'signed-in'
      ? {
        platform: 'antigravity', status: 'signed-in', authUrl: null, authState, authError: null,
        modelCount: 3, models: ['gemini-3-pro', 'gemini-3-flash', 'claude-sonnet'],
        currentModel: 'gemini-3-pro', updatedAt: now, userCode: null,
        guidance: '已复用远端 Antigravity 登录态。', reusedDesktopLogin: true,
        loginCommand: 'agy login', expiresAt: null,
      }
      : {
        platform: 'antigravity', status: loginRequested ? 'pending' : 'idle',
        authUrl: loginRequested ? authUrl : null, authState, authError: null,
        modelCount: 0, models: [], currentModel: null, updatedAt: now, userCode: null,
        guidance: hint, reusedDesktopLogin: false, loginCommand: 'agy login', expiresAt: null,
      },
    onLoginPost: () => { loginRequested = true; },
  }, t);
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-antigravity-card-login"]')));
  const notice = container.querySelector('[data-testid="remote-antigravity-card-login"]')!;
  assert.match(notice.textContent ?? '', /远程 Antigravity CLI 未登录或登录已过期/);
  assert.match(notice.textContent ?? '', /登录远端 Antigravity 桌面客户端/);
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-antigravity-card-guidance"]')));
  assert.match(container.querySelector('[data-testid="remote-antigravity-card-guidance"]')?.textContent ?? '', /agy login/);
  assert.equal(container.querySelector('[data-testid="remote-antigravity-card-login-command"]')?.textContent?.trim(), 'agy login');
  assert.match(container.querySelector('[data-testid="remote-antigravity-card-status"]')?.textContent ?? '', /登录状态：未登录/);
  const button = container.querySelector<HTMLButtonElement>('[data-testid="remote-antigravity-card-scan-login"]')!;
  assert.equal(button.textContent, '远程登录');

  button.click();
  await waitFor(() => opened.length === 1);
  assert.equal(opened[0], authUrl);
  const posts = requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/remote-login'));
  assert.equal(posts.length, 1);
  assert.match(posts[0]!.url, /\/api\/agents\/antigravity-card\/remote-login$/);
  assert.deepEqual(JSON.parse(posts[0]!.body ?? '{}'), { waitMs: 0 });
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-antigravity-card-auth-link"]')));
  const link = container.querySelector<HTMLAnchorElement>('[data-testid="remote-antigravity-card-auth-link"]')!;
  assert.equal(link.getAttribute('href'), authUrl);
  assert.equal(link.textContent, '打开 Google 登录页');

  authState = 'signed-in';
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-antigravity-card-signed-in"]')), 5000);
  const success = container.querySelector('[data-testid="remote-antigravity-card-signed-in"]')!;
  assert.match(success.textContent ?? '', /远程 Antigravity 已登录/);
  assert.match(success.textContent ?? '', /已自动复用远端 Antigravity 登录态/);
  assert.match(success.textContent ?? '', /可用模型 3 个/);
  unmount();
});

test('DOM：离线远程 Codex 卡片不显示远程登录快捷入口', async (t) => {
  const { container, unmount } = await mountPreset('offline-codex', {
    loginView: () => ({
      platform: 'codex', status: 'idle', authUrl: null, authState: 'signed-out', authError: null,
      modelCount: 0, models: [], currentModel: null, updatedAt: null, userCode: null,
      guidance: null, reusedDesktopLogin: false, loginCommand: null, expiresAt: null,
    }),
    onLoginPost: () => undefined,
  }, t);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(container.querySelectorAll('[data-testid="remote-codex-card-login"]').length, 0);
  unmount();
});

test('DOM：远程 Trae 卡片展示终端登录引导、重新检测入口与登录态同步', async (t) => {
  let authState: 'signed-out' | 'signed-in' = 'signed-out';
  const now = new Date().toISOString();
  const hint = '请在远端主机终端执行 traecli login 完成登录（TRAE IDE 的登录与 traecli 不共享）；完成后 Daxe 会自动更新登录态。';
  const { container, requests, opened, waitFor, unmount } = await mountPreset('trae', {
    loginView: () => authState === 'signed-in'
      ? {
        platform: 'trae', status: 'signed-in', authUrl: null, authState, authError: null,
        modelCount: 2, models: ['trae-pro', 'trae-lite'], currentModel: 'trae-pro',
        updatedAt: now, userCode: null, guidance: 'Trae CLI 已登录，可直接使用。',
        reusedDesktopLogin: false, loginCommand: 'traecli login', expiresAt: null,
      }
      : {
        platform: 'trae', status: 'idle', authUrl: null, authState, authError: null,
        modelCount: 0, models: [], currentModel: null, updatedAt: now, userCode: null,
        guidance: hint, reusedDesktopLogin: false, loginCommand: 'traecli login', expiresAt: null,
      },
    onLoginPost: () => undefined,
  }, t);
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-trae-card-login"]')));
  const notice = container.querySelector('[data-testid="remote-trae-card-login"]')!;
  assert.match(notice.textContent ?? '', /远程 Trae CLI 未登录或登录已过期/);
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-trae-card-guidance"]')));
  assert.match(container.querySelector('[data-testid="remote-trae-card-guidance"]')?.textContent ?? '', /traecli login/);
  assert.match(container.querySelector('[data-testid="remote-trae-card-status"]')?.textContent ?? '', /登录状态：未登录/);
  assert.equal(container.querySelector('[data-testid="remote-trae-card-login-command"]')?.textContent?.trim(), 'traecli login');
  const button = container.querySelector<HTMLButtonElement>('[data-testid="remote-trae-card-scan-login"]')!;
  assert.equal(button.textContent, '重新检测 Trae 登录状态');
  button.click();
  await waitFor(() => requests.some((entry) => entry.method === 'POST' && entry.url.endsWith('/remote-login')));
  const post = requests.find((entry) => entry.method === 'POST' && entry.url.endsWith('/remote-login'))!;
  assert.match(post.url, /\/api\/agents\/trae-card\/remote-login$/);
  assert.deepEqual(JSON.parse(post.body ?? '{}'), { waitMs: 0 });
  assert.equal(opened.length, 0, 'Trae 登录不应打开浏览器登录地址');
  assert.equal(container.querySelector('[data-testid="remote-trae-card-auth-link"]'), null);

  authState = 'signed-in';
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-trae-card-signed-in"]')), 5000);
  const success = container.querySelector('[data-testid="remote-trae-card-signed-in"]')!;
  assert.match(success.textContent ?? '', /远程 Trae 已登录，可用模型 2 个/);
  unmount();
});
