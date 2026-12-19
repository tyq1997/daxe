import { emitWeb } from './emit-web.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

/**
 * TAN-11031：添加 Agent 时的 Codex 可选配置（DOM 级）。
 * 断言三件事：
 * 1. 平台=Codex 时出现 Codex 配置区；
 * 2. 沙箱/审批改动会写进真实 argv（用 `-c approval_policy=`，不是 `--ask-for-approval`）；
 * 3. 可绑定团队，并随创建请求提交 teamId（调度 Agent 前置条件）。
 */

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

test('DOM：Codex 可选配置写进真实参数，并能绑定团队', async () => {
  const outDir = await compileWeb();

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

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { AgentForm } = await import(pathToFileURL(join(outDir, 'features/agents/AgentForm.js')).href);

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  const submitted: Array<Record<string, unknown>> = [];
  const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

  root.render(
    createElement(AgentForm, {
      mode: 'create',
      presets: [],
      teams: [{ id: 'team-1', name: 'TAN' }],
      initial: {
        name: 'Codex 主力',
        description: '',
        platformId: 'codex',
        adapterType: 'codex',
        command: 'codex',
        args: 'exec --json --skip-git-repo-check --sandbox read-only -c approval_policy=never -',
        env: '',
        cwd: '',
        models: 'gpt-5-codex',
        modelRef: '',
        autoProcessMode: 'off',
        autoProcessLabels: '',
      },
      onCancel: () => undefined,
      onSubmit: (payload: Record<string, unknown>) => {
        submitted.push(payload);
      },
    }),
  );
  await wait();

  const config = container.querySelector('[data-testid="codex-config"]');
  assert.ok(config, '平台=Codex 时必须出现 Codex 可选配置');
  assert.equal(container.querySelectorAll('[data-testid="agent-platform-select"]').length, 1);
  const advanced = config.closest('details');
  assert.ok(advanced);
  assert.equal(advanced.open, false, '高级设置应默认收起');
  advanced.querySelector('summary')?.click();
  assert.match(container.textContent ?? '', /暂不支持/);

  const setSelect = (label: string, value: string): void => {
    const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
    assert.ok(select, `缺失下拉 ${label}`);
    select.value = value;
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  };

  setSelect('沙箱模式', 'workspace-write');
  await wait();
  setSelect('审批策略', 'on-request');
  await wait();

  const preview = container.querySelector('[data-testid="codex-args-preview"]')?.textContent ?? '';
  assert.match(preview, /--sandbox workspace-write/);
  assert.match(preview, /-c approval_policy=on-request/);
  assert.equal(preview.includes('--ask-for-approval'), false, '不能生成 exec 不支持的开关');

  setSelect('所属团队', 'team-1');
  await wait();

  const submit = container.querySelector<HTMLButtonElement>('[data-testid="agent-form-submit"]');
  assert.ok(submit);
  submit.click();
  await wait();

  assert.equal(submitted.length, 1, '表单应提交一次');
  const payload = submitted[0]!;
  assert.equal(payload['teamId'], 'team-1', '绑定团队要随创建请求提交');
  assert.deepEqual(payload['args'], [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--sandbox',
    'workspace-write',
    '-c',
    'approval_policy=on-request',
    '-',
  ]);
  root.unmount();
});

test('DOM：CodexMemoryTrust 展示精确命令，点击信任后回写并支持失败重试', async (t) => {
  const outDir = await compileWeb();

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

  const command = '"C:/Program Files/nodejs/node.exe" "C:/Users/test/.codex/daxe-honcho.mjs" codex';
  const fingerprint = 'a'.repeat(64);
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  let failNext = true;
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
    if (failNext) {
      failNext = false;
      return new Response(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'cli busy' } }), {
        status: 400, headers: { 'content-type': 'application/json' },
      });
    }
    if (method === 'GET') {
      return new Response(JSON.stringify({ command, fingerprint, trusted: false }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ command, fingerprint, trusted: true }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { CodexMemoryTrust } = await import(pathToFileURL(join(outDir, 'features/agents/CodexMemoryTrust.js')).href);

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  let dismissed = false;
  const waitFor = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  root.render(createElement(CodexMemoryTrust, { agentId: 'codex-1', dismiss: () => { dismissed = true; } }));
  await waitFor(() => /无法核对钩子/.test(container.textContent ?? ''));

  assert.match(container.textContent ?? '', /无法核对钩子/);
  const retryBtn = [...container.querySelectorAll('button')].find((btn) => btn.textContent === '重新检查');
  assert.ok(retryBtn, '失败时应提供重新检查按钮');
  retryBtn.click();
  await waitFor(() => container.querySelector('code')?.textContent === command);

  assert.equal(container.querySelector('code')?.textContent, command);
  const trustBtn = [...container.querySelectorAll('button')].find((btn) => btn.textContent === '信任并启用');
  assert.ok(trustBtn, '未信任时应显示信任并启用按钮');
  trustBtn.click();
  await waitFor(() => /Codex 已信任 Daxe 记忆钩子/.test(container.textContent ?? ''));

  assert.match(container.textContent ?? '', /Codex 已信任 Daxe 记忆钩子/);
  const postReq = requests.find((req) => req.method === 'POST');
  assert.ok(postReq);
  assert.equal(postReq.url, '/api/agents/codex-1/memory/codex-hook');
  assert.deepEqual(JSON.parse(postReq.body ?? '{}'), { confirm: true, fingerprint });

  const closeBtn = [...container.querySelectorAll('button')].find((btn) => btn.textContent === '关闭');
  assert.ok(closeBtn);
  closeBtn.click();
  assert.equal(dismissed, true);
  root.unmount();
});
