import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

/** TAN-11020 返修：通知对象只保存不投递，界面不得宣称「已通知」或「未通知」。 */
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');
const { window } = dom;
globalThis.window = window as unknown as Window & typeof globalThis;
globalThis.document = window.document as unknown as Document;
globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
globalThis.Event = window.Event as unknown as typeof Event;

type Handler = (url: string, init?: RequestInit) => Promise<Response>;
let handler: Handler = async () => json({});
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
  handler(String(input), init)) as typeof fetch;

const { renderProjectDetail } = await import('../src/features/projects/view.ts');

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function project(): Record<string, unknown> {
  return {
    id: 'p1',
    name: 'P1',
    slug: 'p1',
    description: null,
    state: 'in_progress',
    priority: 'none',
    health: 'on_track',
    leadId: null,
    startAt: null,
    targetAt: null,
    version: 1,
    issueCounts: { total: 0, done: 0, canceled: 0 },
    progressPercent: 0,
    milestones: [],
    dependencies: { items: [], blockedBy: [], blocks: [] },
  };
}

function update(id: string, recipients?: string[]): Record<string, unknown> {
  return {
    id,
    projectId: 'p1',
    body: '进展正常',
    health: 'on_track',
    kind: 'update',
    authorId: 'u-author',
    authorName: '作者',
    supersedesId: null,
    ...(recipients === undefined ? {} : { selectedRecipientIds: recipients }),
    editable: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    version: 1,
  };
}

function container(): HTMLElement {
  const root = window.document.querySelector<HTMLElement>('#app')!;
  root.innerHTML = '';
  return root;
}

test('选定通知对象：有对象时显示准确文案，不宣称已投递', async () => {
  handler = async (url) =>
    json(url.includes('/updates') ? { items: [update('with-recipients', ['u1', 'u2'])] } : project());
  const root = container();
  renderProjectDetail(root, project() as never, []);
  await settle();

  const text = root.querySelector('[data-panel="updates"] .project-update')?.textContent ?? '';
  assert.match(text, /选定通知对象 2 人/);
  assert.doesNotMatch(text, /已通知|未通知/);
  assert.match(
    root.querySelector('.project-update-form__hint')?.textContent ?? '',
    /不会发送站内信或邮件/,
  );
});

test('空列表：空对象数组、字段缺失与无动态都不显示通知成功语义', async () => {
  handler = async (url) =>
    json(url.includes('/updates') ? { items: [update('empty-recipients', []), update('legacy-no-field')] } : project());
  const root = container();
  renderProjectDetail(root, project() as never, []);
  await settle();

  const items = root.querySelectorAll('[data-panel="updates"] .project-update');
  assert.equal(items.length, 2);
  for (const item of items) {
    assert.match(item.textContent ?? '', /未选定通知对象/);
    assert.doesNotMatch(item.textContent ?? '', /已通知|未通知/);
  }

  handler = async (url) => json(url.includes('/updates') ? { items: [] } : project());
  const emptyRoot = container();
  renderProjectDetail(emptyRoot, project() as never, []);
  await settle();
  const list = emptyRoot.querySelector('[data-panel="updates"] .project-update-list')!;
  assert.equal(list.querySelectorAll('[data-update-id]').length, 0);
  assert.match(list.querySelector('.project-empty-panel')?.textContent ?? '', /从未更新/);
  assert.doesNotMatch(list.textContent ?? '', /已通知|未通知|选定通知对象/);
});

test('发布失败：显示错误、保留输入且不显示成功', async () => {
  handler = async (url, init) => {
    if (url.includes('/updates') && init?.method === 'POST') {
      return json({ error: { code: 'SERVER_ERROR', message: '服务端保存失败' } }, 500);
    }
    return json(url.includes('/updates') ? { items: [] } : project());
  };
  const root = container();
  renderProjectDetail(root, project() as never, []);
  await settle();

  const form = root.querySelector<HTMLFormElement>('.project-update-form')!;
  const textarea = form.querySelector('textarea')!;
  textarea.value = '失败内容';
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();

  assert.equal(textarea.value, '失败内容', '失败不得清空输入');
  assert.match(
    root.querySelector('.project-update-form__error')?.textContent ?? '',
    /服务端保存失败/,
  );
  assert.equal(root.querySelector('.project-update-form__status')?.textContent ?? '', '');
  assert.doesNotMatch(root.querySelector('[data-panel="updates"]')?.textContent ?? '', /已发布/);
});

dom.window.close();
