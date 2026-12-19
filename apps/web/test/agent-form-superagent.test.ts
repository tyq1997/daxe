import { emitWeb } from './emit-web.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

/** TAN-11038：添加 Agent 时的 SuperAgent 可选配置（DOM 级）。 */

let outDirPromise: Promise<string> | null = null;
async function compileWeb(): Promise<string> {
  outDirPromise ??= (async () => {
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-superagent-form-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(
      configFile.config,
      ts.sys,
      join(process.cwd(), 'apps/web'),
    );
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return outDirPromise;
}

test('DOM：SuperAgent 可选配置写入 args，团队绑定随创建请求提交', async (t) => {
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
  const { AgentForm } = await import(
    pathToFileURL(join(outDir, 'features/agents/AgentForm.js')).href
  );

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
        name: 'SuperAgent 调度',
        description: '',
        platformId: 'deepseek-superagent',
        adapterType: 'superagent',
        command: '',
        args: '--base-url http://127.0.0.1:3082 --chat-id daxe-worker --actor-id daxe --profile superagent',
        env: '',
        cwd: '',
        models: '',
        modelRef: '',
        autoProcessMode: 'assigned',
        autoProcessLabels: '',
      },
      onCancel: () => undefined,
      onSubmit: (payload: Record<string, unknown>) => {
        submitted.push(payload);
      },
    }),
  );
  await wait();

  const config = container.querySelector('[data-testid="superagent-config"]');
  assert.ok(config, '平台=DeepSeek SuperAgent 时必须出现可选配置');
  assert.match(container.textContent ?? '', /暂不支持/);
  assert.equal(container.querySelector('[data-testid="codex-config"]'), null);

  const chatInput = container.querySelector<HTMLInputElement>(
    'input[aria-label="SuperAgent chatId"]',
  );
  assert.ok(chatInput);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(chatInput, 'daxe-w1');
  chatInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await wait();

  const teamSelect = container.querySelector<HTMLSelectElement>(
    'select[aria-label="所属团队"]',
  );
  assert.ok(teamSelect);
  teamSelect.value = 'team-1';
  teamSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait();

  const submit = container.querySelector<HTMLButtonElement>('[data-testid="agent-form-submit"]');
  assert.ok(submit);
  submit.click();
  await wait();

  assert.equal(submitted.length, 1, '表单应提交一次');
  const payload = submitted[0]!;
  assert.equal(payload['platformId'], 'deepseek-superagent');
  assert.equal(payload['adapterType'], 'superagent');
  assert.equal(payload['teamId'], 'team-1');
  assert.deepEqual(payload['args'], [
    '--base-url',
    'http://127.0.0.1:3082',
    '--chat-id',
    'daxe-w1',
    '--actor-id',
    'daxe',
    '--profile',
    'superagent',
  ]);
  assert.equal('command' in payload, false, '桥接平台不提交 command');
  root.unmount();
});
