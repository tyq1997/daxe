import { emitWeb } from './emit-web.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

/**
 * TAN-11034：添加 Agent 时的豆包可选配置（DOM 级）。
 * 断言三件事：
 * 1. 平台=豆包 时出现豆包配置区，且只给「未实测」的入口说明；
 * 2. 方舟模型 ID 会随创建请求提交（modelRef）；
 * 3. 桥接平台必须选团队，选团队后 teamId 随请求提交。
 */

let outDirPromise: Promise<string> | null = null;
async function compileWeb(): Promise<string> {
  outDirPromise ??= (async () => {
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-doubao-form-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return outDirPromise;
}

test('DOM：豆包可选配置要求团队，并提交方舟模型 ID', async (t) => {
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
        name: '豆包助理',
        description: '',
        platformId: 'doubao',
        adapterType: 'external',
        command: '',
        args: '',
        env: '',
        cwd: '',
        models: '',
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

  const config = container.querySelector('[data-testid="doubao-config"]');
  assert.ok(config, '平台=豆包 时必须出现豆包可选配置');
  assert.match(container.textContent ?? '', /消费端/);
  assert.match(container.textContent ?? '', /自定义连接器/);
  assert.match(container.textContent ?? '', /不会主动唤醒/);
  assert.equal(
    (container.textContent ?? '').includes('已验证'),
    false,
    '创建前不能声称已验证',
  );

  const submit = container.querySelector<HTMLButtonElement>('[data-testid="agent-form-submit"]');
  assert.ok(submit);
  submit.click();
  await wait();
  assert.equal(submitted.length, 0, '未选团队时不应提交（桥接平台必填团队）');

  const model = container.querySelector<HTMLInputElement>('input[aria-label="方舟模型 ID"]');
  assert.ok(model, '缺少方舟模型 ID 输入');
  // React 受控输入：绕过 value tracker，直接调用原生 setter 再派发 input 事件。
  const setInput = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  assert.ok(setInput);
  setInput.call(model, 'doubao-seed-2-1-pro-260915');
  model.dispatchEvent(new window.Event('input', { bubbles: true }));
  await wait();

  const team = container.querySelector<HTMLSelectElement>('select[aria-label="所属团队"]');
  assert.ok(team, '桥接平台必须渲染团队选择');
  team.value = 'team-1';
  team.dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait();

  submit.click();
  await wait();

  assert.equal(submitted.length, 1, '表单应提交一次');
  const payload = submitted[0]!;
  assert.equal(payload['platformId'], 'doubao');
  assert.equal(payload['adapterType'], 'external');
  assert.equal(payload['teamId'], 'team-1');
  assert.equal(payload['modelRef'], 'doubao-seed-2-1-pro-260915');
  assert.equal('command' in payload, false, '桥接平台不提交本机命令');
  root.unmount();
});
