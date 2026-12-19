import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import {
  createRouteStyleLoader,
  resolveRouteStyleHref,
} from '../src/lib/route-style.ts';

function setup(url = 'https://daxe.test/', coreHref = '/styles.css') {
  const dom = new JSDOM(
    `<!doctype html><html><head><link rel="stylesheet" href="${coreHref}" data-daex-core-style></head><body></body></html>`,
    { url },
  );
  const doc = dom.window.document;
  const loader = createRouteStyleLoader({ getDocument: () => doc, timeoutMs: 1000 });
  return { dom, doc, loader };
}

function routeLink(doc: Document, name: string): HTMLLinkElement | null {
  return doc.head.querySelector<HTMLLinkElement>(`link[data-daex-route-style="${name}"]`);
}

function settle(dom: JSDOM, link: HTMLLinkElement, ok: boolean): void {
  link.dispatchEvent(new dom.window.Event(ok ? 'load' : 'error'));
}

test('首次加载插入 link，成功后命中内存 Set 不再重复请求', async () => {
  const { dom, doc, loader } = setup();
  let first = false;
  const loading = loader.ensureRouteStyle('patrol').then((ok) => {
    first = ok;
    return ok;
  });
  const link = routeLink(doc, 'patrol');
  assert.ok(link, '应插入带 data-daex-route-style 的 stylesheet link');
  assert.equal(link?.rel, 'stylesheet');
  assert.equal(link?.getAttribute('href'), 'https://daxe.test/styles/patrol.css');
  assert.equal(loader.isRouteStyleLoaded('patrol'), false);
  settle(dom, link!, true);
  assert.equal(await loading, true);
  assert.equal(first, true);
  assert.equal(loader.isRouteStyleLoaded('patrol'), true);
  const before = doc.head.querySelectorAll('link[data-daex-route-style]').length;
  assert.equal(await loader.ensureRouteStyle('patrol'), true);
  assert.equal(doc.head.querySelectorAll('link[data-daex-route-style]').length, before);
});

test('并发调用单飞：同一 name 只插入一个 link、共享同一个 Promise', async () => {
  const { dom, doc, loader } = setup();
  const first = loader.ensureRouteStyle('review');
  const second = loader.ensureRouteStyle('review');
  assert.equal(first, second);
  assert.equal(doc.head.querySelectorAll('link[data-daex-route-style="review"]').length, 1);
  settle(dom, routeLink(doc, 'review')!, true);
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(doc.head.querySelectorAll('link[data-daex-route-style="review"]').length, 1);
});

test('加载失败 resolve(false) 不阻断路由切换，并允许后续重试', async () => {
  const { dom, doc, loader } = setup();
  const routeChunk = Promise.resolve({ mounted: 'patrol-page' });
  const stylePromise = loader.ensureRouteStyle('patrol');
  settle(dom, routeLink(doc, 'patrol')!, false);
  const [loaded, styled] = await Promise.all([routeChunk, stylePromise]);
  assert.equal(loaded.mounted, 'patrol-page');
  assert.equal(styled, false);
  assert.equal(loader.isRouteStyleLoaded('patrol'), false);
  assert.equal(routeLink(doc, 'patrol'), null, '失败 link 应被移除，避免卡在 pending');

  const retry = loader.ensureRouteStyle('patrol');
  const retryLink = routeLink(doc, 'patrol');
  assert.ok(retryLink, '失败后下一次导航应重新插入 link');
  assert.notEqual(retryLink, null);
  settle(dom, retryLink!, true);
  assert.equal(await retry, true);
});

test('超时 resolve(false) 且清理 link，不抛错', async () => {
  const { doc, loader } = setup();
  const result = await loader.ensureRouteStyle('agents', { timeoutMs: 8 });
  assert.equal(result, false);
  assert.equal(loader.isRouteStyleLoaded('agents'), false);
  assert.equal(routeLink(doc, 'agents'), null);
});

test('href 相对核心样式表解析：根路径、子路径与离线 file:// 桌面端', () => {
  const root = setup('https://daxe.test/some/hash', '/styles.css');
  assert.equal(
    resolveRouteStyleHref('patrol', root.doc),
    'https://daxe.test/styles/patrol.css',
  );
  const sub = setup('https://daxe.test/app/', '/app/styles.css');
  assert.equal(
    resolveRouteStyleHref('review', sub.doc),
    'https://daxe.test/app/styles/review.css',
  );
  const offline = setup('file:///C:/Daxe/dist/index.html', './styles.css');
  assert.equal(
    resolveRouteStyleHref('workbench', offline.doc),
    'file:///C:/Daxe/dist/styles/workbench.css',
  );
});

test('非法样式名不解析也不插入 link（阻止路径穿越）', async () => {
  const { doc, loader } = setup();
  assert.equal(resolveRouteStyleHref('../secrets', doc), null);
  assert.equal(resolveRouteStyleHref('patrol/extra', doc), null);
  assert.equal(await loader.ensureRouteStyle('../secrets'), false);
  assert.equal(doc.head.querySelectorAll('link[data-daex-route-style]').length, 0);
});

test('加载器可选使用 document.baseURI 兜底（无核心 link 场景）', () => {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'https://daxe.test/desktop/index.html',
  });
  assert.equal(
    resolveRouteStyleHref('teams', dom.window.document),
    'https://daxe.test/desktop/styles/teams.css',
  );
});
