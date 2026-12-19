import { emitWeb } from './emit-web.ts';
/**
 * 确认卡片测试：diff/影响条数渲染、批准/拒绝/会话允许回调、批量二次确认门禁、已决策态。
 *
 * .tsx 不能被 node 直接 import：用 TypeScript 编译器 API 就地 emit 到仓库内临时目录。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';

interface Assessment {
  tool: string;
  risk: 'read' | 'write' | 'danger';
  reason: string;
  needsConfirmation: boolean;
  needsSecondConfirm: boolean;
  affectedCount: number;
  diff: Array<{ field: string; value: string }>;
}

function assessment(patch: Partial<Assessment> = {}): Assessment {
  return {
    tool: 'create_issue',
    risk: 'write',
    reason: '创建 issue 会写入数据库',
    needsConfirmation: true,
    needsSecondConfirm: false,
    affectedCount: 1,
    diff: [
      { field: 'title', value: '只建一次' },
      { field: 'priority', value: 'high' },
    ],
    ...patch,
  };
}

async function setup(t: TestContext) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = dom.window;
  g['document'] = dom.window.document;
  g['HTMLElement'] = dom.window.HTMLElement;
  g['Event'] = dom.window.Event;
  g['MouseEvent'] = dom.window.MouseEvent;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
  });

  const ts = await import('typescript');
  const outDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-approval-'));
  t.after(() => {
    try {
      rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // 忽略清理失败
    }
  });
  const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    join(process.cwd(), 'apps/web'),
  );
  emitWeb(parsed, outDir);

  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const { ApprovalCard } = await import(
    pathToFileURL(join(outDir, 'features/chat/ApprovalCard.js')).href
  );

  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const render = async (element: unknown): Promise<void> => {
    await act(async () => {
      root.render(element as never);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
  return { dom, container, root, act, createElement, ApprovalCard, render };
}

test('确认卡片：展示风险/影响条数/diff，点击批准与拒绝回调', async (t) => {
  const { container, render, act, createElement, ApprovalCard, root } = await setup(t);
  const decisions: string[] = [];
  await render(
    createElement(ApprovalCard, {
      confirmationId: 'c-1',
      assessment: assessment(),
      onDecide: (decision: string) => decisions.push(decision),
    }),
  );

  assert.equal(
    container.querySelector('.approval-card')?.getAttribute('data-tool'),
    'create_issue',
  );
  assert.equal(container.querySelector('.approval-card__risk')?.getAttribute('data-risk'), 'write');
  assert.match(container.textContent ?? '', /影响 1 条/);
  const diffItems = [...container.querySelectorAll('[data-testid="approval-diff"] li')].map(
    (el) => el.textContent,
  );
  assert.equal(diffItems.length, 2);
  assert.match(diffItems[0] ?? '', /title/);

  const buttons = [...container.querySelectorAll('button')];
  const approve = buttons.find((button) => button.textContent === '批准')!;
  const reject = buttons.find((button) => button.textContent === '拒绝')!;
  await act(async () => {
    approve.dispatchEvent(
      new (globalThis as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent('click', {
        bubbles: true,
      }),
    );
    reject.dispatchEvent(
      new (globalThis as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent('click', {
        bubbles: true,
      }),
    );
  });
  assert.deepEqual(decisions, ['approved', 'rejected']);

  await act(async () => root.unmount());
});

test('批量 >10：批准/会话允许需二次确认，拒绝仍可直接点', async (t) => {
  const { container, render, act, createElement, ApprovalCard, root } = await setup(t);
  const decisions: string[] = [];
  await render(
    createElement(ApprovalCard, {
      confirmationId: 'c-2',
      assessment: assessment({
        tool: 'set_state',
        affectedCount: 12,
        needsSecondConfirm: true,
        reason: '批量影响 12 条（>10）',
      }),
      onDecide: (decision: string) => decisions.push(decision),
    }),
  );

  const buttons = [...container.querySelectorAll('button')];
  const approve = buttons.find((button) => button.textContent === '批准')!;
  const reject = buttons.find((button) => button.textContent === '拒绝')!;
  const session = buttons.find((button) => button.textContent === '本次会话允许')!;
  assert.equal(approve.disabled, true, '二次确认前批准必须禁用');
  assert.equal(session.disabled, true);
  assert.equal(reject.disabled, false, '拒绝始终可用');
  assert.match(container.textContent ?? '', /需要二次确认/);

  // 勾选二次确认后按钮解锁
  await render(
    createElement(ApprovalCard, {
      confirmationId: 'c-2',
      assessment: assessment({ tool: 'set_state', affectedCount: 12, needsSecondConfirm: true }),
      secondConfirmChecked: true,
      onDecide: (decision: string) => decisions.push(decision),
    }),
  );
  const approve2 = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === '批准',
  )!;
  assert.equal(approve2.disabled, false);
  await act(async () => {
    approve2.dispatchEvent(
      new (globalThis as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent('click', {
        bubbles: true,
      }),
    );
  });
  assert.deepEqual(decisions, ['approved']);

  await act(async () => root.unmount());
});

test('已决策/超时：显示结果并隐藏操作按钮', async (t) => {
  const { container, render, act, createElement, ApprovalCard, root } = await setup(t);
  await render(
    createElement(ApprovalCard, {
      confirmationId: 'c-3',
      assessment: assessment(),
      decided: 'rejected',
      onDecide: () => undefined,
    }),
  );
  assert.match(container.textContent ?? '', /已拒绝（未写入）/);
  assert.equal(container.querySelectorAll('button').length, 0);

  await render(
    createElement(ApprovalCard, {
      confirmationId: 'c-4',
      assessment: assessment(),
      decided: 'expired',
      onDecide: () => undefined,
    }),
  );
  assert.match(container.textContent ?? '', /已超时，自动拒绝/);

  await act(async () => root.unmount());
});
