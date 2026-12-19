import { emitWeb } from './emit-web.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

let outDirPromise: Promise<string> | null = null;
async function compileWeb(): Promise<string> {
  outDirPromise ??= (async () => {
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-tan11194-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return outDirPromise;
}

test('TAN-11194：5 步接入向导自动检测、多选一键接入与 6 维分层健康矩阵渲染', async (t) => {
  const outDir = await compileWeb();
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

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
  const { AgentOnboardingWizard } = await import(
    pathToFileURL(join(outDir, 'features/onboarding/AgentOnboardingWizard.js')).href
  );
  const { AgentWizard } = await import(
    pathToFileURL(join(outDir, 'features/agents/wizard/AgentWizard.js')).href
  );

  const createdAgents: string[] = [];
  const healthChecks: Array<{ id: string; fix?: string }> = [];

  const mockClient = {
    async get<T>(path: string): Promise<T> {
      if (path === '/api/agents/presets') {
        return {
          items: [
            { key: 'dsh', name: 'DSH', localCli: true, command: 'dsh' },
            { key: 'codex', name: 'Codex', localCli: true, command: 'codex' },
            { key: 'claude', name: 'Claude Code', localCli: true, command: 'claude' },
            { key: 'antigravity', name: '反重力 AntiGravity', localCli: true, command: 'agy' },
          ],
        } as T;
      }
      throw new Error(`unexpected GET ${path}`);
    },
    async post<T>(path: string, body?: unknown): Promise<T> {
      if (path === '/api/agents/detect-installed') {
        const { presetKey } = body as { presetKey: string };
        if (presetKey === 'dsh') {
          return { items: [{ id: 'deepseek-harness', name: 'DSH', status: 'connected', version: '2.14.0', command: 'dsh' }] } as T;
        }
        if (presetKey === 'codex') {
          return { items: [{ id: 'codex', name: 'Codex', status: 'connected', version: '0.42.0', command: 'codex' }] } as T;
        }
        if (presetKey === 'antigravity') {
          return { items: [{ id: 'anti-gravity', name: '反重力 AntiGravity', status: 'unauthenticated', version: '1.8.2', command: 'agy' }] } as T;
        }
        return { items: [{ id: 'claude', name: 'Claude Code', status: 'missing', version: null, command: null }] } as T;
      }
      if (path === '/api/agents') {
        const payload = body as { presetKey: string };
        if (payload.presetKey === 'codex') {
          throw new Error('模拟 Codex 写入失败');
        }
        const id = `agent-${payload.presetKey}`;
        createdAgents.push(id);
        return { id } as T;
      }
      if (path.endsWith('/health-check')) {
        const id = path.split('/')[3]!;
        const fix = (body as { fix?: string } | undefined)?.fix;
        healthChecks.push({ id, ...(fix ? { fix } : {}) });
        return {
          agentId: id,
          aggregateCode: 'partial',
          aggregateLabel: '可会话 · 任务受限',
          aggregateTone: 'warn',
          allReady: false,
          okCount: 4,
          totalCount: 6,
          updatedAt: new Date().toISOString(),
          dimensions: [
            { key: 'installed', label: '已安装', status: 'ok', summary: 'v2.14.0', detail: null, lastCheckedAt: new Date().toISOString(), fixAction: null },
            { key: 'authenticated', label: '已登录', status: 'ok', summary: '账号已鉴权', detail: null, lastCheckedAt: new Date().toISOString(), fixAction: null },
            { key: 'sessionReady', label: '可以会话', status: 'ok', summary: '探活 0.9s', detail: null, lastCheckedAt: new Date().toISOString(), fixAction: null },
            { key: 'taskReady', label: '可以执行任务', status: 'warn', summary: '未配置可用模型', detail: '缺少默认模型', lastCheckedAt: null, fixAction: { label: '配置模型', action: 'configure_models' } },
            { key: 'mcpHealthy', label: 'MCP 正常', status: 'ok', summary: '46 工具连通', detail: null, lastCheckedAt: new Date().toISOString(), fixAction: null },
            { key: 'memorySync', label: '记忆同步正常', status: 'fail', summary: '未开启同步', detail: '未绑定团队记忆', lastCheckedAt: null, fixAction: { label: '一键配置', action: 'configure_memory' } },
          ],
        } as T;
      }
      return {} as T;
    },
  };

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  let closed = 0;
  root.render(createElement(AgentOnboardingWizard, { client: mockClient as never, onClose: () => closed++ }));
  await new Promise((resolve) => setTimeout(resolve, 120));

  // Step 1: 自动检测结果
  assert.ok(container.querySelector('[data-testid="onb-step-1"]'));
  assert.match(container.textContent ?? '', /已发现 3 个本机智能体/);
  assert.match(container.textContent ?? '', /DSH/);
  assert.match(container.textContent ?? '', /未检测到/);
  const cancel = container.querySelector<HTMLButtonElement>('[data-testid="onb-cancel"]')!;
  assert.equal(cancel.textContent?.trim(), '取消');
  cancel.click();
  assert.equal(closed, 1);
  assert.deepEqual(createdAgents, []);

  // Step 2: 多选（预选 DSH + Codex，未登录的 AntiGravity 可选，未安装的 Claude 禁用）
  container.querySelector<HTMLElement>('[data-testid="onb-next"]')!.click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(container.querySelector('[data-testid="onb-step-2"]'));
  const claudeCheckbox = container.querySelector<HTMLInputElement>('[data-testid="onb-select-claude"] input')!;
  assert.equal(claudeCheckbox.disabled, true);
  assert.match(container.querySelector('[data-testid="onb-select-summary"]')?.textContent ?? '', /已选择 2 个智能体/);

  // Step 3: 并行配置与验证（Codex 失败不阻断 DSH）
  container.querySelector<HTMLElement>('[data-testid="onb-next"]')!.click();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(container.querySelector('[data-testid="onb-step-3"]'));
  assert.deepEqual(createdAgents, ['agent-dsh']);
  assert.match(container.querySelector('[data-testid="onb-pipeline-codex"]')?.textContent ?? '', /模拟 Codex 写入失败/);
  assert.match(container.querySelector('[data-testid="onb-pipeline-dsh"]')?.textContent ?? '', /可会话 · 任务受限/);

  // Step 4: 6 维分层健康矩阵，绝不误报「全部就绪」
  container.querySelector<HTMLElement>('[data-testid="onb-next"]')!.click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(container.querySelector('[data-testid="onb-step-4"]'));
  assert.match(container.querySelector('[data-testid="health-aggregate-pill"]')?.textContent ?? '', /可会话 · 任务受限/);
  assert.doesNotMatch(container.textContent ?? '', /全部就绪 \(6\/6\)/);
  assert.equal(container.querySelector('[data-testid="health-dim-taskReady"]')?.getAttribute('data-status'), 'warn');
  assert.equal(container.querySelector('[data-testid="health-dim-memorySync"]')?.getAttribute('data-status'), 'fail');

  // 点击单项修复按钮触发 fix 请求
  container.querySelector<HTMLElement>('[data-testid="health-fix-memorySync"]')!.click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(healthChecks.some((c) => c.id === 'agent-dsh' && c.fix === 'memorySync'));

  // Step 5: 完成总览
  container.querySelector<HTMLElement>('[data-testid="onb-next"]')!.click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(container.querySelector('[data-testid="onb-step-5"]'));
  assert.match(container.textContent ?? '', /已就绪 0 个智能体 · 部分受限 1 个/);

  // 验证 AgentWizard 可切换 5 步自动接入向导
  root.render(createElement(AgentWizard, { api: mockClient as never, initialOpen: true }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  container.querySelector<HTMLElement>('[data-testid="wizard-mode-toggle"]')!.click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(container.querySelector('[data-testid="agent-onboarding-wizard"]'));

  root.unmount();
  window.close();
});
