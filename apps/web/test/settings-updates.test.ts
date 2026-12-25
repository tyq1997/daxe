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
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-updates-'));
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

test('DOM：UpdatesPage 严格按状态矩阵显隐，覆盖 idle→available→downloading→downloaded', async () => {
  const outDir = await compileWeb();
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/settings/updates',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { UpdatesPage } = await import(pathToFileURL(join(outDir, 'features/settings/updates/UpdatesPage.js')).href);

  let installed = false;
  let notify: ((s: unknown) => void) | undefined;
  let settle: { resolve: (state: unknown) => void; reject: (error: Error) => void } | undefined;
  const base = {
    status: 'idle' as const,
    currentVersion: '0.2.4',
    availableVersion: null,
    releaseNotes: null,
    feedUrl: 'https://www.daxe.online/releases/',
    incremental: true,
    progress: null,
    error: null,
    checkedAt: null,
  };
  const bridge = {
    getUpdateState: async () => base,
    onUpdateStatus(cb: (s: unknown) => void) { notify = cb; return () => { notify = undefined; }; },
    checkForUpdates: async () => ({
      ...base,
      status: 'available' as const,
      availableVersion: '0.2.5',
      checkedAt: '2026-12-17T03:30:12.000Z',
    }),
    downloadUpdate: () => {
      notify?.({
        ...base,
        status: 'downloading',
        availableVersion: '0.2.5',
        progress: { percent: 58.4, transferred: 8_300_000, total: 14_200_000, bytesPerSecond: 4_400_000 },
      });
      return new Promise<unknown>((resolve, reject) => {
        settle = { resolve, reject };
      });
    },
    installUpdate: async () => { installed = true; },
  };

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  const waitFor = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  root.render(createElement(UpdatesPage, { bridge }));
  await waitFor(() => /0\.2\.4/.test(container.textContent ?? '')
    && Boolean(container.querySelector('[data-testid="update-check-btn"]'))
    && Boolean(notify));

  const byTestId = <T extends Element = HTMLElement>(id: string): T | null =>
    container.querySelector<T>(`[data-testid="${id}"]`);
  const buttonTexts = (): string[] =>
    Array.from(container.querySelectorAll('button')).map((button) => button.textContent?.trim() ?? '');

  // idle：只允许「检查更新」。
  assert.deepEqual(buttonTexts(), ['检查更新']);
  assert.equal(byTestId('update-status-badge')?.textContent, '未检查');
  assert.equal(byTestId('update-download-btn'), null);
  assert.equal(byTestId('update-install-btn'), null);

  // checking：只渲染禁用的「检查中…」。
  notify?.({ ...base, status: 'checking' });
  await waitFor(() => byTestId('update-status-badge')?.textContent === '正在检查更新…');
  assert.deepEqual(buttonTexts(), ['检查中…']);
  assert.equal(byTestId<HTMLButtonElement>('update-check-btn')?.disabled, true);

  // not-available：仍只显示「检查更新」。
  notify?.({ ...base, status: 'not-available' });
  await waitFor(() => byTestId('update-status-badge')?.textContent === '已是最新版本');
  assert.deepEqual(buttonTexts(), ['检查更新']);
  assert.equal(byTestId('update-download-btn'), null);
  assert.equal(byTestId('update-install-btn'), null);
  assert.match(byTestId('update-status-label')?.textContent ?? '', /已是最新/);

  // available：出现「下载更新」+「重新检查」，但绝不提前出现「安装并重启」。
  byTestId<HTMLButtonElement>('update-check-btn')?.click();
  await waitFor(() => Boolean(byTestId('update-download-btn')));
  assert.deepEqual(buttonTexts(), ['下载更新', '重新检查']);
  assert.equal(byTestId('update-install-btn'), null);
  assert.match(byTestId('update-status-badge')?.textContent ?? '', /发现新版本 v0\.2\.5/);
  assert.match(container.textContent ?? '', /增量包/);

  // downloading：仅保留禁用的下载按钮 + 实时进度条，仍无「安装并重启」。
  byTestId<HTMLButtonElement>('update-download-btn')?.click();
  await waitFor(() => Boolean(byTestId('update-progress')));
  assert.deepEqual(buttonTexts(), ['下载中 58%…']);
  assert.equal(byTestId<HTMLButtonElement>('update-download-btn')?.disabled, true);
  assert.equal(byTestId('update-check-btn'), null);
  assert.equal(byTestId('update-install-btn'), null);
  assert.equal(byTestId<HTMLProgressElement>('update-progress')?.querySelector('progress')?.value, 58.4);
  assert.match(container.textContent ?? '', /7\.9 MB \/ 13\.5 MB · 4\.2 MB\/s/);

  // downloaded：「下载更新」消失，改为仅显示「安装并重启」。
  settle?.resolve({
    ...base,
    status: 'downloaded',
    availableVersion: '0.2.5',
    progress: { percent: 100, transferred: 14_200_000, total: 14_200_000, bytesPerSecond: 0 },
  });
  await waitFor(() => Boolean(byTestId('update-install-btn')));
  assert.deepEqual(buttonTexts(), ['安装并重启']);
  assert.equal(byTestId('update-download-btn'), null);
  assert.equal(byTestId('update-check-btn'), null);
  assert.match(byTestId('update-status-badge')?.textContent ?? '', /已就绪 · 待安装/);
  assert.match(container.textContent ?? '', /安装包已就绪/);
  assert.equal(installed, false);
  byTestId<HTMLButtonElement>('update-install-btn')?.click();
  await waitFor(() => installed);

  // 下载阶段失败：错误摘要 + 「重试下载」，不渲染无效的安装按钮。
  notify?.({ ...base, status: 'available', availableVersion: '0.2.5' });
  await waitFor(() => {
    const button = byTestId<HTMLButtonElement>('update-download-btn');
    return Boolean(button && !button.disabled);
  });
  byTestId<HTMLButtonElement>('update-download-btn')?.click();
  await waitFor(() => Boolean(byTestId('update-progress')));
  notify?.({ ...base, status: 'error', availableVersion: '0.2.5', error: '无法连接更新源（网络连接超时）' });
  settle?.reject(new Error('network down'));
  await waitFor(() => Boolean(byTestId('update-retry-download-btn')));
  assert.deepEqual(buttonTexts(), ['重试下载']);
  assert.equal(byTestId('update-install-btn'), null);
  assert.equal(byTestId('update-download-btn'), null);
  assert.match(byTestId('update-error')?.textContent ?? '', /网络连接超时/);
  root.unmount();
});

test('DOM：UpdatesPage 源码模式展示启动更新提示、新提交与一键更新重启', async () => {
  const outDir = await compileWeb();
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:5180/#/settings/updates',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url.endsWith('/api/dev/source-update')) {
      return Response.json({
        enabled: true,
        supervisorAvailable: true,
        command: 'pnpm daxe:update',
        status: 'available',
        canApply: true,
        currentVersion: '0.2.38',
        branch: 'main',
        upstream: 'origin/main',
        currentCommit: 'aaa1111',
        remoteCommit: 'bbb2222',
        behindCount: 2,
        aheadCount: 0,
        dirty: false,
        commits: ['bbb2222 fix: source update'],
        startupAutoUpdateFailed: true,
        error: '检查远端更新失败：连接远端仓库超时',
        checkedAt: '2026-12-25T07:00:00.000Z',
      });
    }
    if (url.endsWith('/api/dev/source-update/apply')) {
      return Response.json({ ok: true, restarting: true, message: '正在重启' }, { status: 202 });
    }
    return new Response(null, { status: 503 });
  }) as typeof fetch;
  globalThis.fetch = mockFetch;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { UpdatesPage } = await import(pathToFileURL(join(outDir, 'features/settings/updates/UpdatesPage.js')).href);
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);

  const waitFor = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  try {
    root.render(createElement(UpdatesPage, { sourceFetch: mockFetch }));
    await waitFor(() => Boolean(container.querySelector('[data-testid="source-update-card"]')));
    assert.match(container.textContent ?? '', /bbb2222 fix: source update/);
    assert.match(container.textContent ?? '', /pnpm daxe:update/);
    assert.match(container.querySelector('[data-testid="update-error"]')?.textContent ?? '', /超时/);
    const applyBtn = container.querySelector<HTMLButtonElement>('[data-testid="source-update-apply-btn"]');
    assert.ok(applyBtn, '守护模式下应显示「立即更新并重启」按钮');
    applyBtn!.click();
    await waitFor(() => Boolean(container.querySelector('[data-testid="update-restarting-modal"]')));
    assert.ok(calls.includes('POST /api/dev/source-update/apply'));
  } finally {
    root.unmount();
    globalThis.fetch = originalFetch;
    window.close();
  }
});
