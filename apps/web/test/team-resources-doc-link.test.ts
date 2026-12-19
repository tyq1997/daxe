import { emitWeb } from './emit-web.ts';
/**
 * TAN-11006 返修：团队资源文档深链点击定位、撤权后的返回值与界面状态。
 *
 * .tsx 不能被 node 直接 import：沿用仓库既有做法，用 TypeScript 编译器 API 就地 emit。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after, before, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';

interface Emitted {
  TeamResourceGrid: (props: Record<string, unknown>) => unknown;
  KbPage: (props: Record<string, unknown>) => unknown;
  documentIdFromHash: (hash: string) => string | null;
}

let outDir = '';
let emitted: Emitted;

before(async () => {
  const ts = await import('typescript');
  outDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-resources-doc-link-'));
  const configFile = ts.readConfigFile(join(process.cwd(), 'apps/web/tsconfig.json'), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    join(process.cwd(), 'apps/web'),
  );
  emitWeb(parsed, outDir);

  const grid = await import(pathToFileURL(join(outDir, 'features/workspace/TeamResources.js')).href);
  const page = await import(pathToFileURL(join(outDir, 'features/kb/KbPage.js')).href);
  const link = await import(pathToFileURL(join(outDir, 'features/kb/document-link.js')).href);
  emitted = {
    TeamResourceGrid: grid.TeamResourceGrid,
    KbPage: page.KbPage,
    documentIdFromHash: link.documentIdFromHash,
  };
});

after(() => {
  try {
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // 忽略 Windows 句柄清理失败
  }
});

async function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/#/team/home',
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = dom.window;
  g['document'] = dom.window.document;
  g['HTMLElement'] = dom.window.HTMLElement;
  g['Event'] = dom.window.Event;
  g['MouseEvent'] = dom.window.MouseEvent;
  g['CustomEvent'] = dom.window.CustomEvent;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });

  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const render = async (element: unknown): Promise<void> => {
    await act(async () => {
      root.render(element as never);
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  };
  return { dom, container, root, act, createElement, render };
}

function resourceItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'res-1',
    teamId: 'team-a',
    kind: 'kb',
    refId: 'doc-42',
    title: '设计文档',
    url: '#/kb?doc=doc-42',
    group: '规范',
    sortOrder: 0,
    broken: false,
    brokenReason: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function stats() {
  return { sources: 1, indexed: 1, failed: 0, unsupported: 0, documents: 1, chunks: 1 };
}

test('正常文档资源点击后落到实际文档深链', async (t: TestContext) => {
  const { dom, root, act, createElement, render } = await setupDom();
  t.after(async () => {
    await act(async () => root.unmount());
  });
  await render(createElement(emitted.TeamResourceGrid, { items: [resourceItem()], onAdd: () => {} }));

  const anchor = dom.window.document.querySelector('a.lw-resource');
  assert.equal(anchor?.getAttribute('href'), '#/kb?doc=doc-42');
  await act(async () => {
    anchor?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  assert.equal(dom.window.location.hash, '#/kb?doc=doc-42');
  assert.equal(emitted.documentIdFromHash(dom.window.location.hash), 'doc-42');
});

test('撤权后的资源是无链接占位，不显示旧标题与引用 ID', async (t: TestContext) => {
  const { container, root, act, createElement, render } = await setupDom();
  t.after(async () => {
    await act(async () => root.unmount());
  });
  await render(
    createElement(emitted.TeamResourceGrid, {
      items: [
        resourceItem({
          refId: undefined,
          url: undefined,
          title: '文档已失效',
          broken: true,
          brokenReason: '文档已移除或当前团队无权访问',
        }),
      ],
      onAdd: () => {},
    }),
  );

  assert.equal(container.querySelector('a.lw-resource'), null, '断链资源不应渲染成可点击链接');
  const row = container.querySelector('.lw-resource.is-broken') as HTMLElement | null;
  assert.ok(row);
  assert.match(row.textContent ?? '', /文档已失效/);
  assert.match(row.textContent ?? '', /断链：文档已移除或当前团队无权访问/);
  assert.ok(!container.innerHTML.includes('doc-42'), '界面不应泄漏引用 ID');
  assert.ok(!container.innerHTML.includes('设计文档'), '界面不应泄漏旧标题');
});

test('知识库页按深链打开实际文档并切到所属集合', async (t: TestContext) => {
  const { container, root, act, createElement, render } = await setupDom();
  t.after(async () => {
    await act(async () => root.unmount());
  });
  const calls: Array<{ documentId: string; teamId: string | null }> = [];
  const emptySources: unknown[] = [];
  const api = {
    listCollections: async () => [
      { id: 'col-other', name: '其他集合', description: null, createdAt: '2026-01-01T00:00:00.000Z', stats: stats() },
      { id: 'col-1', name: '团队手册', description: null, createdAt: '2026-01-01T00:00:00.000Z', stats: stats() },
    ],
    getDocument: async (documentId: string, teamId: string | null) => {
      calls.push({ documentId, teamId });
      return {
        id: documentId,
        collectionId: 'col-1',
        title: '设计文档',
        body: '正文内容',
        charCount: 4,
        sourcePath: '/docs/design.md',
        kind: 'file',
        mime: 'text/plain',
      };
    },
    listSources: async () => emptySources,
  };
  await render(
    createElement(emitted.KbPage, {
      api,
      permissions: {},
      pollMs: 100000,
      documentId: 'doc-42',
      teamId: 'team-a',
    }),
  );

  assert.deepEqual(calls, [{ documentId: 'doc-42', teamId: 'team-a' }], '读取文档必须带团队上下文复核 ACL');
  const panel = container.querySelector('[data-testid="kb-linked-document"]');
  assert.equal(panel?.getAttribute('data-document-id'), 'doc-42');
  assert.match(panel?.textContent ?? '', /设计文档/);
  assert.match(panel?.textContent ?? '', /正文内容/);
  assert.match(container.querySelector('.kb-main-head h1')?.textContent ?? '', /团队手册/, '应切到文档所属集合');
});

test('深链目标撤权后显示无权状态且不回显文档内容', async (t: TestContext) => {
  const { container, root, act, createElement, render } = await setupDom();
  t.after(async () => {
    await act(async () => root.unmount());
  });
  const emptySources: unknown[] = [];
  const api = {
    listCollections: async () => [
      { id: 'col-1', name: '团队手册', description: null, createdAt: '2026-01-01T00:00:00.000Z', stats: stats() },
    ],
    getDocument: async () => {
      throw new Error('403 FORBIDDEN');
    },
    listSources: async () => emptySources,
  };
  await render(
    createElement(emitted.KbPage, {
      api,
      permissions: {},
      pollMs: 100000,
      documentId: 'doc-42',
      teamId: 'team-a',
    }),
  );

  assert.match(container.querySelector('[data-testid="kb-document-error"]')?.textContent ?? '', /无权访问/);
  assert.equal(container.querySelector('[data-testid="kb-linked-document"]'), null);
  assert.ok(!container.innerHTML.includes('设计文档'));
  assert.ok(!container.innerHTML.includes('正文内容'));
});
