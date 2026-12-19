import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

/** 用 jsdom 真挂载 React 组件并点击按钮（DOM 级测试，不是源码字符串匹配）。 */
async function mount(html: string): Promise<{ window: JSDOM['window']; container: HTMLElement; cleanup: () => void }> {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root">${html}</div></body></html>`, {
    url: 'http://localhost/',
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const container = window.document.querySelector<HTMLElement>('#root')!;
  return { window, container, cleanup: () => window.close() };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

test('DOM：审批弹窗点「批准」回调 approved；点「拒绝」回调 rejected', async () => {
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ApprovalDialog } = await import('../src/features/approvals/ApprovalDialog.ts');

  const { window, container, cleanup } = await mount('');
  const decisions: string[] = [];
  const ticket = {
    id: 'ap-dom-1',
    runId: 'run-dom-1',
    action: 'command',
    target: 'rm -rf build',
    ruleId: 'danger-rm-rf',
    reason: '递归强制删除（rm -rf）',
    status: 'pending' as const,
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    createdAt: new Date().toISOString(),
  };

  const root = createRoot(container);
  root.render(
    createElement(ApprovalDialog, {
      ticket,
      onDecide: (decision: string) => {
        decisions.push(decision);
      },
    }),
  );
  await flush();

  const approve = [...window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('批准'));
  assert.ok(approve, '应有批准按钮');
  approve!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await flush();

  const reject = [...window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('拒绝'));
  reject!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await flush();

  assert.deepEqual(decisions, ['approved', 'rejected']);

  root.unmount();
  cleanup();
});

test('DOM：审批页空态显示「没有待审批」，有单时渲染目标与规则', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { ApprovalsPage } = await import('../src/features/approvals/ApprovalsPage.ts');

  const empty = renderToStaticMarkup(createElement(ApprovalsPage, { tickets: [] }));
  assert.match(empty, /当前没有待审批的操作/);
  assert.match(empty, /data-empty="true"/);

  const withTicket = renderToStaticMarkup(
    createElement(ApprovalsPage, {
      tickets: [
        {
          id: 'ap-2',
          runId: 'run-2',
          action: 'command',
          target: 'git push --force origin dev',
          ruleId: 'danger-git-push-force',
          reason: '强制推送会改写远端历史',
          status: 'pending',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          createdAt: new Date().toISOString(),
        },
      ],
    }),
  );
  assert.match(withTicket, /审批（1）/);
  assert.match(withTicket, /git push --force origin dev/);
  assert.match(withTicket, /强制推送会改写远端历史/);
  assert.match(withTicket, /批准/);
});