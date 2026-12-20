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
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-wb-form-'));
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

test('DOM：远程 WorkBuddy 平台切换、默认名称、双模式复制与远程扫码登录闭环', async (t) => {
  const outDir = await compileWeb();
  const { window, container } = setupDom();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const hash = 'd'.repeat(64);
  const channel = 'c'.repeat(64);
  const key = 'a'.repeat(43);
  const mcpKey = 'b'.repeat(43);
  const authUrl = 'https://copilot.tencent.com/login?state=wb-state-1';
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  const copied: string[] = [];
  const opened: string[] = [];
  let authState: 'installing' | 'signed-out' | 'signed-in' = 'installing';
  let loginPosts = 0;
  let loginRequested = false;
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
    if (authState === 'installing') {
      return { status: 'idle', authUrl: null, authState, authError: null, modelCount: 0, models: [], currentModel: null, updatedAt: null };
    }
    if (authState === 'signed-in') {
      return {
        status: 'signed-in', authUrl: null, authState, authError: null,
        modelCount: 2, models: ['wb-deep', 'wb-fast'], currentModel: 'wb-deep', updatedAt: new Date().toISOString(),
      };
    }
    return {
      status: loginRequested ? 'pending' : 'idle',
      authUrl: loginRequested ? authUrl : null,
      authState, authError: null, modelCount: 0, models: [], currentModel: null, updatedAt: null,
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
      return Response.json({ id: 'wb-new', name: JSON.parse(String(init?.body ?? '{}')).name });
    }
    if (url.endsWith('/api/agents/wb-new/worker-key') && method === 'POST') {
      return Response.json({
        relay: {
          channel, key, mcpKey, cloud: 'https://www.daxe.online',
          lan: ['http://192.168.1.9:5181'], platform: 'workbuddy', sha256: hash,
        },
        bridgeSha256: hash,
        bridgeFile: 'workbuddy-remote-bridge.mjs',
        platform: 'workbuddy',
      });
    }
    if (url.endsWith('/api/agents/status')) {
      return Response.json({
        items: [{
          agentId: 'wb-new', name: '远程 WorkBuddy', status: 'idle', enabled: true,
          activeRuns: 0, queuedRuns: 0, currentRunId: null, currentIssueId: null,
          chatBridgeReady: true, lastHeartbeatAt: new Date().toISOString(), lastError: null,
          progress: null, message: null, updatedAt: new Date().toISOString(),
        }],
        counts: { idle: 1, working: 0, offline: 0, error: 0, paused: 0 },
      });
    }
    if (url.endsWith('/api/agents/wb-new/remote-login')) {
      if (method === 'POST') {
        loginPosts += 1;
        loginRequested = true;
        return Response.json({
          status: 'pending', authUrl, authState: 'signed-out', authError: null,
          modelCount: 0, models: [], currentModel: null, updatedAt: null,
        });
      }
      return Response.json(loginView());
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: url } }, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { AgentForm } = await import(pathToFileURL(join(outDir, 'features/agents/AgentForm.js')).href);
  const root = createRoot(container);
  const waitFor = async (predicate: () => boolean, timeoutMs = 3500): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  root.render(createElement(AgentForm, {
    mode: 'create',
    presets: [],
    initial: undefined,
    onCancel: () => undefined,
    onSubmit: () => undefined,
    onBatchCreated: () => { batchCreated += 1; },
  }));
  await waitFor(() => Boolean(container.querySelector('[data-testid="agent-mode-remote"]')));
  container.querySelector<HTMLButtonElement>('[data-testid="agent-mode-remote"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-platform-workbuddy"]')));

  const wbButton = container.querySelector<HTMLButtonElement>('[data-testid="remote-platform-workbuddy"]')!;
  const dshButton = container.querySelector<HTMLButtonElement>('[data-testid="remote-platform-dsh"]')!;
  assert.equal(wbButton.textContent, '远程 WorkBuddy');
  assert.equal(dshButton.textContent, '远程 DSH');
  const nameInput = () => container.querySelector<HTMLInputElement>('input[aria-label="远程智能体名称"]')!;
  assert.equal(nameInput().value, '远程 DSH');
  wbButton.click();
  await waitFor(() => nameInput().value === '远程 WorkBuddy');
  assert.equal(wbButton.getAttribute('aria-checked'), 'true');
  assert.equal(dshButton.getAttribute('aria-checked'), 'false');

  // 手工改名后切换平台，不再覆盖用户输入。
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  setValue.call(nameInput(), '实验室 WorkBuddy');
  nameInput().dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => nameInput().value === '实验室 WorkBuddy');
  dshButton.click();
  await waitFor(() => nameInput().value === '实验室 WorkBuddy');
  wbButton.click();
  await waitFor(() => nameInput().value === '实验室 WorkBuddy');
  assert.equal(wbButton.getAttribute('aria-checked'), 'true');

  // 生成 WorkBuddy 引导：worker-key 必须显式使用 workbuddy 平台。
  container.querySelector<HTMLButtonElement>('[data-testid="remote-generate-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-copy-prompt"]')));
  const createBody = requests.find((entry) => entry.method === 'POST' && entry.url.endsWith('/api/agents'));
  assert.ok(createBody?.body);
  const created = JSON.parse(createBody.body) as Record<string, unknown>;
  assert.equal(created['name'], '实验室 WorkBuddy');
  assert.match(String(created['description']), /WorkBuddy/);
  assert.equal(created['adapterType'], 'external');
  const keyBody = requests.find((entry) => entry.method === 'POST' && entry.url.endsWith('/worker-key'));
  assert.deepEqual(JSON.parse(keyBody?.body ?? '{}'), { relay: true, platform: 'workbuddy' });

  const promptButton = container.querySelector<HTMLButtonElement>('[data-testid="remote-copy-prompt"]')!;
  const commandButton = container.querySelector<HTMLButtonElement>('[data-testid="remote-copy-command"]')!;
  assert.equal(promptButton.textContent, '复制 AI 配置提示词');
  assert.equal(commandButton.textContent, '复制终端一键命令（PowerShell / Bash）');
  const promptText = container.querySelector<HTMLTextAreaElement>('[data-testid="remote-workbuddy-prompt"]')!.value;
  const commandText = () => container.querySelector<HTMLTextAreaElement>('[data-testid="remote-workbuddy-command"]')!.value;
  assert.match(promptText, /bridge-workbuddy/);
  assert.ok(promptText.includes(hash));
  assert.equal(promptText.split(key).length, 2);
  assert.match(commandText(), /Invoke-WebRequest/);
  assert.match(commandText(), /icacls/);

  promptButton.click();
  await waitFor(() => copied.length >= 1);
  assert.equal(copied[0], promptText);
  commandButton.click();
  await waitFor(() => copied.length >= 2);
  assert.equal(copied[1], commandText());
  container.querySelector<HTMLButtonElement>('[data-testid="remote-shell-bash"]')!.click();
  await waitFor(() => commandText().includes('chmod 600'));
  assert.match(commandText(), /systemctl --user/);
  commandButton.click();
  await waitFor(() => copied.length >= 3);
  assert.equal(copied[2], commandText());
  assert.ok(copied.some((text) => text.includes('bridge-workbuddy')));
  assert.ok(copied.some((text) => text.includes('icacls')));
  assert.ok(copied.some((text) => text.includes('chmod 600')));

  // 确认已发送后自动轮询握手，在线后读取 authState=installing。
  container.querySelector<HTMLButtonElement>('[data-testid="remote-confirm-sent-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-wb-installing"]')));
  assert.match(
    container.querySelector('[data-testid="remote-wb-installing"]')?.textContent ?? '',
    /远端正在自动安装官方 WorkBuddy CLI…/,
  );
  assert.equal(container.querySelectorAll('[data-testid="remote-wb-signed-out"]').length, 0);

  authState = 'signed-out';
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-wb-signed-out"]')));
  const signedOutCard = container.querySelector('[data-testid="remote-wb-signed-out"]')!;
  assert.match(signedOutCard.textContent ?? '', /远端 WorkBuddy CLI 未登录/);
  const scanButton = container.querySelector<HTMLButtonElement>('[data-testid="remote-wb-scan-login"]')!;
  assert.equal(scanButton.textContent, '在本机浏览器扫码登录远程 WorkBuddy');
  assert.match(
    container.querySelector('[data-testid="remote-wb-login-fallback"]')?.textContent ?? '',
    /远端终端兜底命令（--login）/,
  );
  assert.match(
    container.querySelector('[data-testid="remote-wb-login-fallback"]')?.textContent ?? '',
    /--login/,
  );

  // 点击主按钮：POST 发起远端登录，拿到白名单 authUrl 后直接打开本机浏览器。
  scanButton.click();
  await waitFor(() => loginPosts === 1 && opened.length === 1);
  assert.equal(opened[0], authUrl);
  const loginPost = requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/remote-login'));
  assert.equal(loginPost.length, 1);
  assert.deepEqual(JSON.parse(loginPost[0]!.body ?? '{}'), { waitMs: 0 });
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-wb-auth-link"]')));
  assert.equal(
    container.querySelector<HTMLAnchorElement>('[data-testid="remote-wb-auth-link"]')!.getAttribute('href'),
    authUrl,
  );

  // 远端扫码完成 → 自动轮询至 signed-in → 展示可用模型数与入会话/返回列表入口。
  authState = 'signed-in';
  await waitFor(() => Boolean(container.querySelector('[data-testid="remote-wb-signed-in"]')), 4000);
  const success = container.querySelector('[data-testid="remote-wb-signed-in"]')!;
  assert.match(success.textContent ?? '', /远端 WorkBuddy 已登录/);
  assert.match(success.textContent ?? '', /可用模型 2 个/);
  assert.equal(
    container.querySelector<HTMLAnchorElement>('[data-testid="remote-wb-enter-chat"]')!.getAttribute('href'),
    '#/chat?agent=wb-new',
  );
  assert.equal(
    container.querySelector<HTMLButtonElement>('[data-testid="remote-wb-back-list"]')!.textContent,
    '返回智能体列表',
  );
  await waitFor(() => batchCreated > 0);
  assert.ok(requests.some((entry) => entry.method === 'GET' && entry.url.endsWith('/remote-login')));
  assert.ok(!requests.some((entry) => entry.url.includes('remote-workbuddy-login')), '应使用统一 remote-login 入口');
  root.unmount();
});
