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
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-codex-form-'));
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
  globalThis.requestAnimationFrame = (window.requestAnimationFrame?.bind(window) ??
    ((callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0) as unknown as number)) as typeof requestAnimationFrame;
  window.HTMLElement.prototype.scrollTo = () => undefined;
  window.HTMLElement.prototype.scrollIntoView = () => undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  return { window, container: window.document.querySelector<HTMLElement>('#root')! };
}

const relay = {
  channel: 'c'.repeat(64),
  key: 'a'.repeat(43),
  mcpKey: 'b'.repeat(43),
  cloud: 'https://www.daxe.online',
  lan: ['http://192.168.1.9:5181'],
};
const hash = 'd'.repeat(64);

test('DOM：5 平台切换 + 远程 Codex 双模式复制 + 设备码登录闭环 + 切换停止轮询', async (t) => {
  const outDir = await compileWeb();
  const { window, container } = setupDom();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  window.confirm = () => true;

  const codexAuthUrl = 'https://auth.openai.com/codex/device?user_code=ABCD-1234';
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  const copied: string[] = [];
  const opened: string[] = [];
  let authState: 'signed-out' | 'signed-in' = 'signed-out';
  let loginRequested = false;
  let loginPosts = 0;
  let batchCreated = 0;
  Object.defineProperty(window, 'daexDesktop', {
    configurable: true,
    value: { copyText: async (text: string) => { copied.push(text); return true; } },
  });
  window.open = ((url: string | URL | undefined) => {
    opened.push(String(url));
    return {} as Window;
  }) as typeof window.open;

  const loginView = () => {
    if (authState === 'signed-in') {
      return {
        platform: 'codex', status: 'signed-in', authUrl: null, authState, authError: null,
        modelCount: 2, models: ['gpt-5-codex', 'gpt-5'], currentModel: 'gpt-5-codex',
        updatedAt: new Date().toISOString(), userCode: null, guidance: null,
        reusedDesktopLogin: false, loginCommand: null, expiresAt: null,
      };
    }
    return {
      platform: 'codex', status: loginRequested ? 'pending' : 'idle',
      authUrl: loginRequested ? codexAuthUrl : null, authState, authError: null,
      modelCount: 0, models: [], currentModel: null, updatedAt: null,
      userCode: loginRequested ? 'ABCD-1234' : null, guidance: null,
      reusedDesktopLogin: false, loginCommand: null, expiresAt: null,
    };
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    if (url.endsWith('/api/agents/remote-endpoints')) {
      return Response.json({
        publicOrigin: null,
        lanOrigins: ['http://192.168.1.9:5181'],
        publicIpOrigin: null,
        loopbackOrigin: 'http://127.0.0.1:5181',
        recommendedOrigin: 'http://192.168.1.9:5181',
      });
    }
    if (url.endsWith('/api/agents') && method === 'POST') {
      return Response.json({ id: 'codex-new', name: JSON.parse(String(init?.body ?? '{}')).name });
    }
    if (url.endsWith('/api/agents/codex-new/worker-key') && method === 'POST') {
      return Response.json({
        relay: { ...relay, platform: 'codex', sha256: hash },
        bridgeSha256: hash,
        bridgeFile: 'codex-remote-bridge.mjs',
        platform: 'codex',
      });
    }
    if (url.endsWith('/api/agents/status')) {
      return Response.json({
        items: [{
          agentId: 'codex-new', name: '远程 Codex', status: 'idle', enabled: true,
          activeRuns: 0, queuedRuns: 0, currentRunId: null, currentIssueId: null,
          chatBridgeReady: true, lastHeartbeatAt: new Date().toISOString(), lastError: null,
          progress: null, message: null, updatedAt: new Date().toISOString(),
        }],
        counts: { idle: 1, working: 0, offline: 0, error: 0, paused: 0 },
      });
    }
    if (url.endsWith('/api/agents/codex-new/remote-login')) {
      if (method === 'POST') {
        loginPosts += 1;
        loginRequested = true;
        return Response.json(loginView());
      }
      return Response.json(loginView());
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: url } }, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { AgentForm } = await import(pathToFileURL(join(outDir, 'features/agents/AgentForm.js')).href);
  const root = createRoot(container);
  const waitFor = async (predicate: () => boolean, timeoutMs = 6000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  root.render(createElement(AgentForm, {
    mode: 'create',
    presets: [],
    onCancel: () => undefined,
    onSubmit: () => undefined,
    onBatchCreated: () => { batchCreated += 1; },
  }));
  await waitFor(() => Boolean(container.querySelector('[data-testid="agent-mode-remote"]')));
  container.querySelector<HTMLButtonElement>('[data-testid="agent-mode-remote"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-platform-codex"]')));

  // 五张平台卡：官方品牌图标 + 简短特点说明 + 默认名称。
  for (const id of ['dsh', 'workbuddy', 'codex', 'antigravity', 'trae']) {
    const button = container.querySelector<HTMLButtonElement>(`[data-testid="remote-platform-${id}"]`)!;
    assert.ok(button, `缺少平台卡 ${id}`);
    assert.equal(button.getAttribute('role'), 'radio');
    assert.equal(button.querySelector('img')?.getAttribute('src'), `./assets/agents/${id}.svg`);
    const card = button.closest('.agent-remote-platform-card');
    assert.ok((card?.querySelector('.agent-remote-platform-card__tagline')?.textContent ?? '').length > 0);
  }
  assert.equal(container.querySelector('[data-testid="remote-platform-codex"]')?.textContent, '远程 Codex');
  assert.equal(container.querySelector('[data-testid="remote-platform-antigravity"]')?.textContent, '远程 Antigravity');
  assert.equal(container.querySelector('[data-testid="remote-platform-trae"]')?.textContent, '远程 Trae');
  const nameInput = () => container.querySelector<HTMLInputElement>('input[aria-label="远程智能体名称"]')!;
  assert.equal(nameInput().value, '远程 DSH');
  container.querySelector<HTMLButtonElement>('[data-testid="remote-platform-codex"]')!.click();
  await waitFor(() => nameInput().value === '远程 Codex');
  assert.equal(container.querySelector('[data-testid="remote-platform-codex"]')!.getAttribute('aria-checked'), 'true');
  container.querySelector<HTMLButtonElement>('[data-testid="remote-platform-antigravity"]')!.click();
  await waitFor(() => nameInput().value === '远程 Antigravity');
  container.querySelector<HTMLButtonElement>('[data-testid="remote-platform-workbuddy"]')!.click();
  await waitFor(() => nameInput().value === '远程 WorkBuddy');
  container.querySelector<HTMLButtonElement>('[data-testid="remote-platform-codex"]')!.click();
  await waitFor(() => nameInput().value === '远程 Codex');

  // 可选 CODEX_HOME 仅在 Codex 出现，并进入提示词 / 命令。
  const codexHomeInput = () => container.querySelector<HTMLInputElement>('input[aria-label="远端 CODEX_HOME（可选）"]');
  assert.ok(codexHomeInput());
  const codexHome = 'C:\\Users\\alice\\.codex-alt';
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  setValue.call(codexHomeInput()!, codexHome);
  codexHomeInput()!.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => codexHomeInput()!.value === codexHome);

  container.querySelector<HTMLButtonElement>('[data-testid="remote-generate-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-copy-prompt"]')));
  const createBody = requests.find((entry) => entry.method === 'POST' && entry.url.endsWith('/api/agents'));
  assert.ok(createBody?.body);
  const created = JSON.parse(createBody.body) as Record<string, unknown>;
  assert.equal(created['name'], '远程 Codex');
  assert.match(String(created['description']), /Codex/);
  assert.equal(created['adapterType'], 'external');
  const keyBody = requests.find((entry) => entry.method === 'POST' && entry.url.endsWith('/worker-key'));
  assert.deepEqual(JSON.parse(keyBody?.body ?? '{}'), { relay: true, platform: 'codex' });

  const promptButton = container.querySelector<HTMLButtonElement>('[data-testid="remote-copy-prompt"]')!;
  const commandButton = container.querySelector<HTMLButtonElement>('[data-testid="remote-copy-command"]')!;
  assert.equal(promptButton.textContent, '复制 AI 配置提示词');
  assert.equal(commandButton.textContent, '复制终端一键命令（PowerShell / Bash）');
  const promptText = container.querySelector<HTMLTextAreaElement>('[data-testid="remote-codex-prompt"]')!.value;
  const commandText = () => container.querySelector<HTMLTextAreaElement>('[data-testid="remote-codex-command"]')!.value;
  const codexHomeJson = JSON.stringify(codexHome).slice(1, -1);
  assert.match(promptText, /bridge-codex/);
  assert.ok(promptText.includes(hash));
  assert.ok(promptText.includes(codexHomeJson));
  assert.match(commandText(), /Invoke-WebRequest/);
  assert.ok(commandText().includes(codexHomeJson));
  promptButton.click();
  await waitFor(() => copied.length >= 1);
  assert.equal(copied[0], promptText);
  commandButton.click();
  await waitFor(() => copied.length >= 2);
  assert.equal(copied[1], commandText());
  container.querySelector<HTMLButtonElement>('[data-testid="remote-shell-bash"]')!.click();
  await waitFor(() => commandText().includes('systemctl --user'));
  assert.match(commandText(), /sha256sum/);
  commandButton.click();
  await waitFor(() => copied.length >= 3);
  assert.equal(copied[2], commandText());

  // 握手成功 → Codex 未登录卡片 → 点按钮 POST remote-login → 8 位设备码 + 打开验证页。
  container.querySelector<HTMLButtonElement>('[data-testid="remote-confirm-sent-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-codex-signed-out"]')));
  const loginButton = () => container.querySelector<HTMLButtonElement>('[data-testid="remote-codex-scan-login"]')!;
  assert.equal(loginButton().textContent, '在本机浏览器输入设备码登录远程 Codex');
  const fallback = container.querySelector('[data-testid="remote-codex-login-fallback"]')!;
  assert.match(fallback.textContent ?? '', /API Key/);
  assert.match(fallback.textContent ?? '', /--login/);
  assert.match(container.querySelector('[data-testid="remote-codex-login-fallback-bash"]')?.textContent ?? '', /--login/);
  loginButton().click();
  await waitFor(() => loginPosts === 1 && opened.length === 1);
  assert.equal(opened[0], codexAuthUrl);
  const loginPost = requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/remote-login'));
  assert.equal(loginPost.length, 1);
  assert.deepEqual(JSON.parse(loginPost[0]!.body ?? '{}'), { waitMs: 0 });
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-codex-user-code"]')));
  assert.equal(container.querySelector('[data-testid="remote-codex-user-code"]')?.textContent, 'ABCD-1234');
  assert.equal(container.querySelector('[data-testid="remote-codex-device-code"]')?.textContent?.includes('ABCD-1234'), true);
  const authLink = container.querySelector<HTMLAnchorElement>('[data-testid="remote-codex-auth-link"]')!;
  assert.equal(authLink.getAttribute('href'), codexAuthUrl);
  assert.equal(authLink.textContent, '打开验证页');
  authLink.click();
  await waitFor(() => opened.length === 2);
  assert.equal(opened[1], codexAuthUrl);
  container.querySelector<HTMLButtonElement>('[data-testid="remote-codex-copy-code"]')!.click();
  await waitFor(() => copied.includes('ABCD-1234'));

  // 登录尚未完成时切换平台：旧的 remote-login 轮询必须停止。
  const loginGetsBeforeSwitch = () => requests.filter((entry) =>
    entry.method === 'GET' && entry.url.endsWith('/api/agents/codex-new/remote-login')).length;
  const beforeSwitch = loginGetsBeforeSwitch();
  container.querySelector<HTMLButtonElement>('[data-testid="remote-platform-antigravity"]')!.click();
  await waitFor(() => !container.querySelector('[data-testid="remote-codex-login"]'));
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(loginGetsBeforeSwitch(), beforeSwitch, '切换平台后仍在轮询旧 Codex 登录状态');
  assert.equal(nameInput().value, '远程 Antigravity');

  // 切回 Codex 并重新生成，轮询恢复；signed-in 后自动变绿且停止轮询。
  container.querySelector<HTMLButtonElement>('[data-testid="remote-platform-codex"]')!.click();
  await waitFor(() => nameInput().value === '远程 Codex');
  container.querySelector<HTMLButtonElement>('[data-testid="remote-generate-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-codex-command"]')));
  container.querySelector<HTMLButtonElement>('[data-testid="remote-confirm-sent-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-codex-signed-out"]')));
  authState = 'signed-in';
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-codex-signed-in"]')), 5000);
  const success = container.querySelector('[data-testid="remote-codex-signed-in"]')!;
  assert.match(success.textContent ?? '', /远端 Codex 已登录/);
  assert.match(success.textContent ?? '', /可用模型 2 个/);
  assert.match(success.textContent ?? '', /gpt-5-codex/);
  const getsAtSignedIn = loginGetsBeforeSwitch();
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(loginGetsBeforeSwitch(), getsAtSignedIn, 'signed-in 后仍在轮询登录状态');
  await waitFor(() => batchCreated > 0);
  assert.ok(!requests.some((entry) => entry.url.includes('remote-workbuddy-login')), '应使用统一 remote-login 入口');
  root.unmount();
});

test('DOM：远程 Antigravity 未登录引导、自动复用登录态与关闭停止轮询', async (t) => {
  const outDir = await compileWeb();
  const { window, container } = setupDom();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const googleAuthUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=agy-1';
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  const opened: string[] = [];
  let authState: 'signed-out' | 'signed-in' = 'signed-out';
  let loginRequested = false;
  let loginPosts = 0;
  const hint = '请在远端本机终端执行 `agy login` 并按提示完成 Google 授权；桥接会复用该登录态。';
  window.open = ((url: string | URL | undefined) => {
    opened.push(String(url));
    return {} as Window;
  }) as typeof window.open;
  const loginView = () => authState === 'signed-in'
    ? {
      platform: 'antigravity', status: 'signed-in', authUrl: null, authState,
      authError: null, modelCount: 3, models: ['gemini-3-pro', 'gemini-3-flash', 'claude-sonnet'],
      currentModel: 'gemini-3-pro', updatedAt: new Date().toISOString(), userCode: null,
      guidance: '已复用远端 Antigravity 登录态。', reusedDesktopLogin: true,
      loginCommand: 'agy login', expiresAt: null,
    }
    : {
      platform: 'antigravity', status: loginRequested ? 'pending' : 'idle',
      authUrl: loginRequested ? googleAuthUrl : null, authState, authError: null,
      modelCount: 0, models: [], currentModel: null, updatedAt: null, userCode: null,
      guidance: hint, reusedDesktopLogin: false, loginCommand: 'agy login', expiresAt: null,
    };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    if (url.endsWith('/api/agents/remote-endpoints')) {
      return Response.json({
        publicOrigin: null, lanOrigins: ['http://192.168.1.9:5181'], publicIpOrigin: null,
        loopbackOrigin: 'http://127.0.0.1:5181', recommendedOrigin: 'http://192.168.1.9:5181',
      });
    }
    if (url.endsWith('/api/agents') && method === 'POST') {
      return Response.json({ id: 'agy-new', name: JSON.parse(String(init?.body ?? '{}')).name });
    }
    if (url.endsWith('/api/agents/agy-new/worker-key') && method === 'POST') {
      return Response.json({
        relay: { ...relay, platform: 'antigravity', sha256: hash },
        bridgeSha256: hash,
        bridgeFile: 'antigravity-remote-bridge.mjs',
        platform: 'antigravity',
      });
    }
    if (url.endsWith('/api/agents/status')) {
      return Response.json({
        items: [{
          agentId: 'agy-new', name: '远程 Antigravity', status: 'idle', enabled: true,
          activeRuns: 0, queuedRuns: 0, currentRunId: null, currentIssueId: null,
          chatBridgeReady: true, lastHeartbeatAt: new Date().toISOString(), lastError: null,
          progress: null, message: null, updatedAt: new Date().toISOString(),
        }],
        counts: { idle: 1, working: 0, offline: 0, error: 0, paused: 0 },
      });
    }
    if (url.endsWith('/api/agents/agy-new/remote-login')) {
      if (method === 'POST') {
        loginPosts += 1;
        loginRequested = true;
        return Response.json(loginView());
      }
      return Response.json(loginView());
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: url } }, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { AgentForm } = await import(pathToFileURL(join(outDir, 'features/agents/AgentForm.js')).href);
  const root = createRoot(container);
  const waitFor = async (predicate: () => boolean, timeoutMs = 6000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  root.render(createElement(AgentForm, {
    mode: 'create', presets: [], onCancel: () => undefined, onSubmit: () => undefined,
  }));
  await waitFor(() => Boolean(container.querySelector('[data-testid="agent-mode-remote"]')));
  container.querySelector<HTMLButtonElement>('[data-testid="agent-mode-remote"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-platform-antigravity"]')));
  container.querySelector<HTMLButtonElement>('[data-testid="remote-platform-antigravity"]')!.click();
  await waitFor(() => container.querySelector<HTMLInputElement>('input[aria-label="远程智能体名称"]')?.value === '远程 Antigravity');
  container.querySelector<HTMLButtonElement>('[data-testid="remote-generate-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-copy-prompt"]')));
  const promptText = container.querySelector<HTMLTextAreaElement>('[data-testid="remote-antigravity-prompt"]')!.value;
  const commandText = container.querySelector<HTMLTextAreaElement>('[data-testid="remote-antigravity-command"]')!.value;
  assert.match(promptText, /bridge-antigravity/);
  assert.match(promptText, /agy login/);
  assert.ok(promptText.includes(hash));
  assert.match(commandText, /Invoke-WebRequest/);
  assert.ok(commandText.includes('antigravity-remote.json'));
  assert.equal(container.querySelector('[data-testid="remote-copy-prompt"]')?.textContent, '复制 AI 配置提示词');
  assert.equal(container.querySelector('[data-testid="remote-copy-command"]')?.textContent, '复制终端一键命令（PowerShell / Bash）');
  const keyBody = requests.find((entry) => entry.method === 'POST' && entry.url.endsWith('/worker-key'));
  assert.deepEqual(JSON.parse(keyBody?.body ?? '{}'), { relay: true, platform: 'antigravity' });

  container.querySelector<HTMLButtonElement>('[data-testid="remote-confirm-sent-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-antigravity-signed-out"]')));
  const signedOut = container.querySelector('[data-testid="remote-antigravity-signed-out"]')!;
  assert.match(signedOut.textContent ?? '', /远端 Antigravity 未登录/);
  assert.match(signedOut.textContent ?? '', /agy login/);
  assert.match(signedOut.textContent ?? '', /登录远端 Antigravity 桌面客户端/);
  assert.equal(container.querySelector('[data-testid="remote-antigravity-login-command"]')?.textContent?.trim(), 'agy login');
  assert.match(container.querySelector('[data-testid="remote-antigravity-guidance"]')?.textContent ?? '', /agy login/);
  const loginButton = container.querySelector<HTMLButtonElement>('[data-testid="remote-antigravity-scan-login"]')!;
  assert.equal(loginButton.textContent, '检测远端 Antigravity 登录状态');

  // 点击后 POST remote-login（远端 auth/start）并展示白名单 Google 登录页链接。
  loginButton.click();
  await waitFor(() => loginPosts === 1);
  assert.deepEqual(JSON.parse(requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/remote-login'))[0]!.body ?? '{}'), { waitMs: 0 });
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-antigravity-auth-link"]')));
  const authLink = container.querySelector<HTMLAnchorElement>('[data-testid="remote-antigravity-auth-link"]')!;
  assert.equal(authLink.getAttribute('href'), googleAuthUrl);
  assert.equal(authLink.textContent, '打开 Google 登录页');
  assert.ok(opened.includes(googleAuthUrl));

  // 持续轮询心跳直到变绿：signed-in → 自动复用登录态 + 模型数。
  authState = 'signed-in';
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-antigravity-signed-in"]')), 5000);
  const success = container.querySelector('[data-testid="remote-antigravity-signed-in"]')!;
  assert.match(success.textContent ?? '', /远端 Antigravity 已登录/);
  assert.match(success.textContent ?? '', /已自动复用远端 Antigravity 登录态/);
  assert.match(success.textContent ?? '', /可用模型 3 个/);
  assert.match(success.textContent ?? '', /gemini-3-pro/);
  const loginGets = () => requests.filter((entry) =>
    entry.method === 'GET' && entry.url.endsWith('/api/agents/agy-new/remote-login')).length;
  const getsAtSignedIn = loginGets();
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(loginGets(), getsAtSignedIn, 'signed-in 后仍在轮询登录状态');
  root.unmount();
});

test('DOM：关闭表单 / 卸载组件后停止远端 Codex 登录轮询', async (t) => {
  const outDir = await compileWeb();
  const { container } = setupDom();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let loginGets = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.endsWith('/api/agents/remote-endpoints')) {
      return Response.json({
        publicOrigin: null, lanOrigins: ['http://192.168.1.9:5181'], publicIpOrigin: null,
        loopbackOrigin: 'http://127.0.0.1:5181', recommendedOrigin: 'http://192.168.1.9:5181',
      });
    }
    if (url.endsWith('/api/agents') && method === 'POST') {
      return Response.json({ id: 'codex-close', name: '远程 Codex' });
    }
    if (url.endsWith('/api/agents/codex-close/worker-key') && method === 'POST') {
      return Response.json({
        relay: { ...relay, platform: 'codex', sha256: hash },
        bridgeSha256: hash, bridgeFile: 'codex-remote-bridge.mjs', platform: 'codex',
      });
    }
    if (url.endsWith('/api/agents/status')) {
      return Response.json({
        items: [{
          agentId: 'codex-close', name: '远程 Codex', status: 'idle', enabled: true,
          activeRuns: 0, queuedRuns: 0, currentRunId: null, currentIssueId: null,
          chatBridgeReady: true, lastHeartbeatAt: new Date().toISOString(), lastError: null,
          progress: null, message: null, updatedAt: new Date().toISOString(),
        }],
        counts: { idle: 1, working: 0, offline: 0, error: 0, paused: 0 },
      });
    }
    if (url.endsWith('/api/agents/codex-close/remote-login')) {
      if (method === 'GET') loginGets += 1;
      return Response.json({
        platform: 'codex', status: 'idle', authUrl: null, authState: 'signed-out',
        authError: null, modelCount: 0, models: [], currentModel: null, updatedAt: null,
        userCode: null, guidance: null, reusedDesktopLogin: false, loginCommand: null, expiresAt: null,
      });
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: url } }, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { AgentForm } = await import(pathToFileURL(join(outDir, 'features/agents/AgentForm.js')).href);
  const root = createRoot(container);
  const waitFor = async (predicate: () => boolean, timeoutMs = 6000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  root.render(createElement(AgentForm, {
    mode: 'create', presets: [], onCancel: () => undefined, onSubmit: () => undefined,
  }));
  await waitFor(() => Boolean(container.querySelector('[data-testid="agent-mode-remote"]')));
  container.querySelector<HTMLButtonElement>('[data-testid="agent-mode-remote"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-platform-codex"]')));
  container.querySelector<HTMLButtonElement>('[data-testid="remote-platform-codex"]')!.click();
  await waitFor(() => container.querySelector<HTMLInputElement>('input[aria-label="远程智能体名称"]')?.value === '远程 Codex');
  container.querySelector<HTMLButtonElement>('[data-testid="remote-generate-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-confirm-sent-btn"]')));
  container.querySelector<HTMLButtonElement>('[data-testid="remote-confirm-sent-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-codex-signed-out"]')));
  await waitFor(() => loginGets >= 2);
  const beforeUnmount = loginGets;
  root.unmount();
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(loginGets, beforeUnmount, '关闭表单后仍在轮询旧登录状态');
  assert.equal(container.querySelector('[data-testid="remote-codex-login"]'), null);
});

test('DOM：远程 Trae 双模式接入、终端登录引导、重新检测与模型同步', async (t) => {
  const outDir = await compileWeb();
  const { window, container } = setupDom();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  window.confirm = () => true;
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  const copied: string[] = [];
  const opened: string[] = [];
  let authState: 'signed-out' | 'signed-in' = 'signed-out';
  let loginPosts = 0;
  let batchCreated = 0;
  const hint = '请在远端主机终端执行 traecli login 完成登录（TRAE IDE 的登录与 traecli 不共享）；完成后 Daxe 会自动更新登录态。';
  Object.defineProperty(window, 'daexDesktop', {
    configurable: true,
    value: { copyText: async (text: string) => { copied.push(text); return true; } },
  });
  window.open = ((url: string | URL | undefined) => {
    opened.push(String(url));
    return {} as Window;
  }) as typeof window.open;
  const loginView = () => authState === 'signed-in'
    ? {
      platform: 'trae', status: 'signed-in', authUrl: null, authState, authError: null,
      modelCount: 2, models: ['trae-pro', 'trae-lite'], currentModel: 'trae-pro',
      updatedAt: new Date().toISOString(), userCode: null,
      guidance: 'Trae CLI 已登录，可直接使用。', reusedDesktopLogin: false,
      loginCommand: 'traecli login', expiresAt: null,
    }
    : {
      platform: 'trae', status: 'idle', authUrl: null, authState, authError: null,
      modelCount: 0, models: [], currentModel: null, updatedAt: null, userCode: null,
      guidance: hint, reusedDesktopLogin: false, loginCommand: 'traecli login', expiresAt: null,
    };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    if (url.endsWith('/api/agents/remote-endpoints')) {
      return Response.json({
        publicOrigin: null, lanOrigins: ['http://192.168.1.9:5181'], publicIpOrigin: null,
        loopbackOrigin: 'http://127.0.0.1:5181', recommendedOrigin: 'http://192.168.1.9:5181',
      });
    }
    if (url.endsWith('/api/agents') && method === 'POST') {
      return Response.json({ id: 'trae-new', name: JSON.parse(String(init?.body ?? '{}')).name });
    }
    if (url.endsWith('/api/agents/trae-new/worker-key') && method === 'POST') {
      return Response.json({
        relay: { ...relay, platform: 'trae', sha256: hash },
        bridgeSha256: hash,
        bridgeFile: 'trae-remote-bridge.mjs',
        platform: 'trae',
      });
    }
    if (url.endsWith('/api/agents/status')) {
      return Response.json({
        items: [{
          agentId: 'trae-new', name: '远程 Trae', status: 'idle', enabled: true,
          activeRuns: 0, queuedRuns: 0, currentRunId: null, currentIssueId: null,
          chatBridgeReady: true, lastHeartbeatAt: new Date().toISOString(), lastError: null,
          progress: null, message: null, updatedAt: new Date().toISOString(),
        }],
        counts: { idle: 1, working: 0, offline: 0, error: 0, paused: 0 },
      });
    }
    if (url.endsWith('/api/agents/trae-new/remote-login')) {
      if (method === 'POST') loginPosts += 1;
      return Response.json(loginView());
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: url } }, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { AgentForm } = await import(pathToFileURL(join(outDir, 'features/agents/AgentForm.js')).href);
  const root = createRoot(container);
  const waitFor = async (predicate: () => boolean, timeoutMs = 6000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  root.render(createElement(AgentForm, {
    mode: 'create', presets: [], onCancel: () => undefined, onSubmit: () => undefined,
    onBatchCreated: () => { batchCreated += 1; },
  }));
  await waitFor(() => Boolean(container.querySelector('[data-testid="agent-mode-remote"]')));
  container.querySelector<HTMLButtonElement>('[data-testid="agent-mode-remote"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-platform-trae"]')));
  const cards = container.querySelectorAll('[data-testid="remote-platform-select"] [role="radio"]');
  assert.equal(cards.length, 5, '应展示 5 平台远程接入卡');
  const traeCard = container.querySelector<HTMLButtonElement>('[data-testid="remote-platform-trae"]')!;
  assert.equal(traeCard.textContent, '远程 Trae');
  assert.equal(traeCard.querySelector('img')?.getAttribute('src'), './assets/agents/trae.svg');
  assert.ok((traeCard.closest('.agent-remote-platform-card')?.querySelector('.agent-remote-platform-card__tagline')?.textContent ?? '').length > 0);
  traeCard.click();
  await waitFor(() => container.querySelector<HTMLInputElement>('input[aria-label="远程智能体名称"]')?.value === '远程 Trae');
  assert.equal(traeCard.getAttribute('aria-checked'), 'true');

  container.querySelector<HTMLButtonElement>('[data-testid="remote-generate-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-copy-prompt"]')));
  const created = JSON.parse(requests.find((entry) => entry.method === 'POST' && entry.url.endsWith('/api/agents'))?.body ?? '{}');
  assert.equal(created['name'], '远程 Trae');
  assert.match(String(created['description']), /Trae/);
  assert.equal(created['adapterType'], 'external');
  const keyBody = requests.find((entry) => entry.method === 'POST' && entry.url.endsWith('/worker-key'));
  assert.deepEqual(JSON.parse(keyBody?.body ?? '{}'), { relay: true, platform: 'trae' });

  const promptButton = container.querySelector<HTMLButtonElement>('[data-testid="remote-copy-prompt"]')!;
  const commandButton = container.querySelector<HTMLButtonElement>('[data-testid="remote-copy-command"]')!;
  assert.equal(promptButton.textContent, '复制 AI 配置提示词');
  assert.equal(commandButton.textContent, '复制终端一键命令（PowerShell / Bash）');
  const promptText = container.querySelector<HTMLTextAreaElement>('[data-testid="remote-trae-prompt"]')!.value;
  const commandText = () => container.querySelector<HTMLTextAreaElement>('[data-testid="remote-trae-command"]')!.value;
  assert.match(promptText, /bridge-trae/);
  assert.ok(promptText.includes(hash));
  assert.match(promptText, /traecli acp serve/);
  assert.match(promptText, /traecli login/);
  assert.match(commandText(), /Invoke-WebRequest/);
  assert.ok(commandText().includes('trae-remote.json'));
  promptButton.click();
  await waitFor(() => copied.length >= 1);
  assert.equal(copied[0], promptText);
  commandButton.click();
  await waitFor(() => copied.length >= 2);
  assert.equal(copied[1], commandText());
  container.querySelector<HTMLButtonElement>('[data-testid="remote-shell-bash"]')!.click();
  await waitFor(() => commandText().includes('systemctl --user'));
  assert.match(commandText(), /sha256sum/);
  assert.match(commandText(), /daxe-trae-remote\.service/);
  commandButton.click();
  await waitFor(() => copied.length >= 3);
  assert.equal(copied[2], commandText());

  // 握手成功 → Trae 未登录卡片 → 终端登录引导 → 点击重新检测 POST remote-login（无 auth/start / 无浏览器跳转）。
  container.querySelector<HTMLButtonElement>('[data-testid="remote-confirm-sent-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-trae-signed-out"]')));
  const signedOut = container.querySelector('[data-testid="remote-trae-signed-out"]')!;
  assert.match(signedOut.textContent ?? '', /远端 Trae 未登录/);
  assert.match(signedOut.textContent ?? '', /traecli login/);
  assert.equal(container.querySelector('[data-testid="remote-trae-login-command"]')?.textContent?.trim(), 'traecli login');
  assert.match(container.querySelector('[data-testid="remote-trae-guidance"]')?.textContent ?? '', /traecli login/);
  const fallback = container.querySelector('[data-testid="remote-trae-login-fallback"]')!;
  assert.match(fallback.textContent ?? '', /traecli login/);
  assert.match(fallback.textContent ?? '', /--login/);
  assert.match(container.querySelector('[data-testid="remote-trae-login-fallback-bash"]')?.textContent ?? '', /--login/);
  const loginButton = container.querySelector<HTMLButtonElement>('[data-testid="remote-trae-scan-login"]')!;
  assert.equal(loginButton.textContent, '重新检测远端 Trae 登录状态');
  loginButton.click();
  await waitFor(() => loginPosts === 1);
  const loginPost = requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/remote-login'));
  assert.equal(loginPost.length, 1);
  assert.deepEqual(JSON.parse(loginPost[0]!.body ?? '{}'), { waitMs: 0 });
  assert.equal(opened.length, 0, 'Trae 登录不应打开任何浏览器登录地址');
  assert.equal(container.querySelector('[data-testid="remote-trae-auth-link"]'), null);

  // 登录成功后展示同步到的模型并停止轮询。
  authState = 'signed-in';
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-trae-signed-in"]')), 5000);
  const success = container.querySelector('[data-testid="remote-trae-signed-in"]')!;
  assert.match(success.textContent ?? '', /远端 Trae 已登录/);
  assert.match(success.textContent ?? '', /可用模型 2 个/);
  assert.match(success.textContent ?? '', /trae-pro/);
  const loginGets = () => requests.filter((entry) =>
    entry.method === 'GET' && entry.url.endsWith('/api/agents/trae-new/remote-login')).length;
  const getsAtSignedIn = loginGets();
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(loginGets(), getsAtSignedIn, 'signed-in 后仍在轮询登录状态');
  await waitFor(() => batchCreated > 0);
  assert.ok(!requests.some((entry) => entry.url.includes('remote-workbuddy-login')), '应使用统一 remote-login 入口');
  root.unmount();
});
