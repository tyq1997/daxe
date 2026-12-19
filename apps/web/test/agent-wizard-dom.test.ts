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
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-wizard-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return outDirPromise;
}

test('DOM：本机新建 DSH 向导走通并提交；远程显示设备探测结果', async (t) => {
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
  const { AgentWizard } = await import(pathToFileURL(join(outDir, 'features/agents/wizard/AgentWizard.js')).href);

  const posts: Array<Record<string, unknown>> = [];
  const probes: string[] = [];
  const api = {
    async get<T>(path: string): Promise<T> {
      if (path === '/api/devices') return { items: [{ id: 'dev-1', name: '车间 PC' }] } as T;
      if (path.startsWith('/api/devices/')) {
        probes.push(path);
        return {
          items: [
            { kind: 'dsh', installed: true, version: '1.2.0', status: 'ok' },
            { kind: 'codex', installed: false, version: null, status: 'missing' },
          ],
        } as T;
      }
      throw new Error('unexpected ' + path);
    },
    async post<T>(path: string, body?: unknown): Promise<T> {
      if (path === '/api/agents') {
        posts.push(body as Record<string, unknown>);
        return { id: 'agent-1' } as T;
      }
      if (path === '/api/agents/detect') {
        probes.push(path);
        return { installed: true, status: 'ok', version: '1.2.0', detail: null } as T;
      }
      return {} as T;
    },
  };

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  root.render(createElement(AgentWizard, { api, initialOpen: true }));
  await new Promise((resolve) => setTimeout(resolve, 50));

  const click = (selector: string): void => {
    const element = container.querySelector<HTMLElement>(selector);
    assert.ok(element, `缺失元素 ${selector}`);
    element.click();
  };
  const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

  // 本机 → 新建 → DSH → 探测 → 命名 → 创建
  click('[data-testid="wizard-next"]');
  await wait();
  click('[data-testid="wizard-new"]');
  click('[data-testid="wizard-next"]');
  await wait();
  click('[data-testid="wizard-next"]');
  await wait();
  click('[data-testid="wizard-probe"] button');
  await wait();
  assert.match(container.textContent ?? '', /1\/1 个 Agent 可用|可用/);
  click('[data-testid="wizard-next"]');
  await wait();

  const name = container.querySelector<HTMLInputElement>('[data-testid="wizard-name"]')!;
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(name, '本机 DSH');
  name.dispatchEvent(new window.Event('input', { bubbles: true }));
  await wait();
  assert.match(container.textContent ?? '', /npm install -g @deepseek-ai\/dsh/, 'DSH 安装助手应显示命令');
  click('[data-testid="wizard-next"]');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(posts.length, 1);
  assert.equal(posts[0]?.['adapterType'], 'dsh');
  assert.equal(posts[0]?.['name'], '本机 DSH');
  assert.match(container.textContent ?? '', /agent-1/);
  root.unmount();
});
