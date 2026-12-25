import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { chromium } from 'playwright';
import { STUDIO_BRIDGE_CHANNEL, STUDIO_BRIDGE_PROTOCOL_VERSION } from '@daex/studio-core';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { registerErrorHandling } from '../../http/errors.ts';
import { StudioPreviewProxy } from './preview-proxy.ts';
import { registerStudioRoutes } from './routes.ts';
import { StudioRuntimeManager } from './runtime-manager.ts';

test('TAN-11268 服务端批注队列 CRUD 与状态流转（pending -> in_progress -> resolved -> dismissed）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-studio-ann-'));
  const dbPath = join(dir, 'test.db');
  const projectDir = join(dir, 'demo-web');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);

  const runtime = new StudioRuntimeManager({
    handle,
    idleSweepIntervalMs: 0,
  });
  const app = Fastify({ logger: false });
  registerErrorHandling(app);
  registerStudioRoutes(app, { runtime: () => runtime });

  try {
    writeFileSync(join(dir, 'placeholder.txt'), 'ok', 'utf8');
    // 创建项目目录并注册 Studio 项目
    const { mkdirSync } = await import('node:fs');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'index.html'), '<h1>Demo</h1>', 'utf8');

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/studio/projects',
      payload: { workspacePath: projectDir, name: 'Demo Web' },
    });
    assert.equal(regRes.statusCode, 201);
    const project = regRes.json() as { id: string };

    // 1. 创建两条批注
    const createRes1 = await app.inject({
      method: 'POST',
      url: `/api/studio/projects/${project.id}/annotations`,
      payload: {
        route: '/',
        severity: 'issue',
        comment: '主按钮圆角太小，改成 10px 并加粗字体',
        element: {
          elementPath: 'main > button#cta',
          tagName: 'button',
          id: 'cta',
          componentName: 'HeroButton',
          componentStack: ['HeroButton', 'App'],
          source: {
            file: 'src/components/HeroButton.tsx',
            line: 14,
            column: 7,
            componentName: 'HeroButton',
            framework: 'react',
            resolution: 'ast',
          },
          computedStyle: { backgroundColor: 'rgb(37, 99, 235)', borderRadius: '4px' },
          boundingBox: { x: 100, y: 200, width: 120, height: 40 },
        },
      },
    });
    assert.equal(createRes1.statusCode, 201);
    const ann1 = createRes1.json() as { id: string; status: string; resolvedAt: string | null };
    assert.equal(ann1.status, 'pending');
    assert.equal(ann1.resolvedAt, null);

    const createRes2 = await app.inject({
      method: 'POST',
      url: `/api/studio/projects/${project.id}/annotations`,
      payload: {
        route: '/pricing',
        severity: 'suggestion',
        comment: '价格卡片间距加大',
        element: {
          elementPath: 'section.pricing > div.card',
          tagName: 'div',
          boundingBox: { x: 10, y: 20, width: 300, height: 180 },
        },
      },
    });
    assert.equal(createRes2.statusCode, 201);
    const ann2 = createRes2.json() as { id: string; status: string };

    // 2. 列表与筛选
    const listAll = await app.inject({
      method: 'GET',
      url: `/api/studio/projects/${project.id}/annotations`,
    });
    assert.equal(listAll.statusCode, 200);
    assert.equal((listAll.json() as { items: unknown[] }).items.length, 2);

    const listPricing = await app.inject({
      method: 'GET',
      url: `/api/studio/projects/${project.id}/annotations?route=%2Fpricing`,
    });
    assert.equal((listPricing.json() as { items: Array<{ id: string }> }).items.length, 1);
    assert.equal((listPricing.json() as { items: Array<{ id: string }> }).items[0]!.id, ann2.id);

    // 3. 状态流转：pending -> in_progress -> resolved -> dismissed
    const patchInProgress = await app.inject({
      method: 'PATCH',
      url: `/api/studio/annotations/${ann1.id}`,
      payload: { status: 'in_progress' },
    });
    assert.equal(patchInProgress.statusCode, 200);
    assert.equal((patchInProgress.json() as { status: string }).status, 'in_progress');

    const patchResolved = await app.inject({
      method: 'PATCH',
      url: `/api/studio/annotations/${ann1.id}`,
      payload: { status: 'resolved', resolutionNote: '已调整为 10px', resolvedBy: 'agent-codex' },
    });
    assert.equal(patchResolved.statusCode, 200);
    const resolvedBody = patchResolved.json() as {
      status: string;
      resolvedAt: string | null;
      resolutionNote: string;
      resolvedBy: string;
    };
    assert.equal(resolvedBody.status, 'resolved');
    assert.ok(resolvedBody.resolvedAt, 'resolved 状态应自动写入 resolvedAt');
    assert.equal(resolvedBody.resolutionNote, '已调整为 10px');
    assert.equal(resolvedBody.resolvedBy, 'agent-codex');

    const patchDismissed = await app.inject({
      method: 'PATCH',
      url: `/api/studio/annotations/${ann2.id}`,
      payload: { status: 'dismissed' },
    });
    assert.equal(patchDismissed.statusCode, 200);
    assert.equal((patchDismissed.json() as { status: string }).status, 'dismissed');

    // 4. 删除与 404 校验
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/studio/annotations/${ann2.id}`,
    });
    assert.equal(delRes.statusCode, 204);

    const getMissing = await app.inject({
      method: 'GET',
      url: `/api/studio/annotations/${ann2.id}`,
    });
    assert.equal(getMissing.statusCode, 404);
  } finally {
    await runtime.close();
    await app.close();
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TAN-11268 Playwright 真实浏览器验证：Bridge 点选 AST+React19 Fiber 定位、静态页降级与批注打点', async () => {
  const nonce = 'nonce-inspector-e2e-1234567890';
  const receivedMessages: Array<{ type: string; payload: Record<string, unknown> }> = [];

  const html = `<!doctype html>
  <html>
    <body>
      <main data-daxe-loc="src/App.tsx:5:5" data-daxe-comp="App">
        <button
          id="react-btn"
          data-daxe-loc="src/components/PrimaryButton.tsx:12:7"
          data-daxe-comp="PrimaryButton"
          style="background:#2563eb;color:#fff;padding:10px 18px;border-radius:8px;font-size:15px"
        >立即开始</button>
      </main>
      <section id="static-zone">
        <button id="plain-btn" style="padding:8px 14px;color:#111">静态按钮</button>
      </section>
      <script>
        // 模拟 React 19 Fiber 挂点（不含已移除的 _debugSource）
        function PrimaryButton() {}
        function App() {}
        var btn = document.getElementById('react-btn');
        btn['__reactFiber$react19'] = {
          type: 'button',
          return: {
            type: PrimaryButton,
            return: {
              type: App,
              return: null
            }
          }
        };
      </script>
    </body>
  </html>`;

  const upstream = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const upstreamAddr = upstream.address();
  assert.ok(upstreamAddr && typeof upstreamAddr === 'object');

  const proxy = new StudioPreviewProxy({
    sessionId: 'inspector-browser-session',
    upstreamPort: upstreamAddr.port,
    upstreamHost: '127.0.0.1',
    proxyPort: 0,
    proxyHost: '127.0.0.1',
    sessionNonce: nonce,
    injectBridge: true,
    onBridgeMessage: (msg) => {
      receivedMessages.push({
        type: msg.type,
        payload: msg.payload as unknown as Record<string, unknown>,
      });
    },
  });

  const bound = await proxy.start();
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
    await page.goto(bound.proxyUrl, { waitUntil: 'load' });
    await page.waitForFunction(
      () =>
        (globalThis as unknown as { __DAXE_STUDIO_BRIDGE_INIT__?: boolean })
          .__DAXE_STUDIO_BRIDGE_INIT__ === true,
    );

    // 开启 pick 模式
    await page.evaluate(
      ({ ch, ver, n }) => {
        (globalThis as unknown as { postMessage: (m: unknown, o: string) => void }).postMessage(
          { channel: ch, version: ver, nonce: n, type: 'inspector:set-mode', payload: { mode: 'pick' } },
          '*',
        );
      },
      { ch: STUDIO_BRIDGE_CHANNEL, ver: STUDIO_BRIDGE_PROTOCOL_VERSION, n: nonce },
    );

    // 1. 悬停并点击带 AST + React 19 Fiber 的按钮
    await page.hover('#react-btn');
    const labelText = await page.locator('[data-daxe-inspector-label="1"]').textContent();
    assert.ok(
      labelText?.includes('PrimaryButton') && labelText.includes('src/components/PrimaryButton.tsx:12'),
      `悬停浮标应显示组件名与精确行号，实际：${labelText}`,
    );

    await page.click('#react-btn');
    await page.waitForTimeout(150);

    const reactSelect = receivedMessages.find(
      (m) =>
        m.type === 'inspector:select' &&
        (m.payload['element'] as { id?: string })?.id === 'react-btn',
    );
    assert.ok(reactSelect, '应上报 react-btn 的 inspector:select');
    const reactEl = reactSelect.payload['element'] as {
      componentName?: string;
      componentStack?: string[];
      source?: { file: string; line: number; column?: number; resolution: string };
      computedStyle?: Record<string, string>;
      boundingBox?: { width: number; height: number };
    };
    assert.equal(reactSelect.payload['mode'], 'pick');
    assert.equal(reactEl.componentName, 'PrimaryButton');
    assert.deepEqual(reactEl.componentStack, ['PrimaryButton', 'App']);
    assert.equal(reactEl.source?.file, 'src/components/PrimaryButton.tsx');
    assert.equal(reactEl.source?.line, 12);
    assert.equal(reactEl.source?.column, 7);
    assert.equal(reactEl.source?.resolution, 'ast');
    assert.ok((reactEl.boundingBox?.width ?? 0) > 0);
    assert.ok(reactEl.computedStyle?.['borderRadius']);

    // 2. 点击无 AST 属性的静态 HTML 按钮：验证优雅降级
    await page.click('#plain-btn');
    await page.waitForTimeout(150);

    const plainSelect = receivedMessages.find(
      (m) =>
        m.type === 'inspector:select' &&
        (m.payload['element'] as { id?: string })?.id === 'plain-btn',
    );
    assert.ok(plainSelect, '静态 HTML 按钮应正常上报 inspector:select');
    const plainEl = plainSelect.payload['element'] as {
      elementPath: string;
      textPreview?: string;
      source?: unknown;
      computedStyle?: Record<string, string>;
    };
    assert.equal(plainEl.source, undefined);
    assert.equal(plainEl.elementPath, 'button#plain-btn');
    assert.equal(plainEl.textPreview, '静态按钮');
    assert.ok(plainEl.computedStyle?.['padding']);

    // 3. 切换 annotate 模式并同步批注标记
    await page.evaluate(
      ({ ch, ver, n }) => {
        const win = globalThis as unknown as { postMessage: (m: unknown, o: string) => void };
        win.postMessage(
          { channel: ch, version: ver, nonce: n, type: 'inspector:set-mode', payload: { mode: 'annotate' } },
          '*',
        );
        win.postMessage(
          {
            channel: ch,
            version: ver,
            nonce: n,
            type: 'inspector:sync-annotations',
            payload: {
              annotations: [
                { id: 'ann-1', status: 'pending', selector: '#react-btn', comment: '调整圆角', index: 1 },
              ],
            },
          },
          '*',
        );
      },
      { ch: STUDIO_BRIDGE_CHANNEL, ver: STUDIO_BRIDGE_PROTOCOL_VERSION, n: nonce },
    );

    const pinCount = await page.locator('[data-daxe-annotation-pin="ann-1"]').count();
    assert.equal(pinCount, 1, '预览页应渲染编号为 1 的批注打点标记');

    // 4. 验证点选锁定、缩放/改文本/发给AI、右键解锁
    await page.evaluate(
      ({ ch, ver, n }) => {
        (globalThis as unknown as { postMessage: (m: unknown, o: string) => void }).postMessage(
          { channel: ch, version: ver, nonce: n, type: 'inspector:set-mode', payload: { mode: 'pick' } },
          '*',
        );
      },
      { ch: STUDIO_BRIDGE_CHANNEL, ver: STUDIO_BRIDGE_PROTOCOL_VERSION, n: nonce },
    );

    await page.click('#react-btn');
    await page.waitForTimeout(100);
    // 鼠标移到另一个元素时，锁定框不应跟随移动
    await page.hover('#plain-btn');
    const lockedLabel = await page.locator('[data-daxe-inspector-label="1"]').textContent();
    assert.ok(
      lockedLabel?.includes('已锁定') && lockedLabel.includes('PrimaryButton'),
      `锁定后鼠标移走仍应保持锁定原元素，实际：${lockedLabel}`,
    );

    // 放大 + 改文本 + 发给 AI
    await page.click('[data-daxe-edit-action="scale-up"]');
    const scaleReadout = await page.locator('[data-daxe-edit-scale="1"]').textContent();
    assert.ok(scaleReadout?.includes('110%'), `点放大后应显示 110%，实际：${scaleReadout}`);

    await page.click('[data-daxe-edit-action="edit-text"]');
    await page.fill('[data-daxe-edit-text-input="1"]', '立刻体验');
    await page.click('[data-daxe-edit-action="text-confirm"]');
    assert.equal(await page.locator('#react-btn').textContent(), '立刻体验');

    await page.click('[data-daxe-edit-action="apply-ai"]');
    await page.waitForTimeout(120);
    const editMsg = receivedMessages.find((m) => m.type === 'inspector:edit');
    assert.ok(editMsg, '点击发给AI应上报 inspector:edit');
    const editChanges = editMsg.payload['changes'] as {
      scale?: number;
      originalText?: string;
      newText?: string;
    };
    assert.equal(editChanges.scale, 1.1);
    assert.equal(editChanges.originalText, '立即开始');
    assert.equal(editChanges.newText, '立刻体验');

    // 右键空白画布区域解除锁定后，悬停 plain-btn 恢复跟随
    await page.mouse.click(880, 580, { button: 'right' });
    await page.waitForTimeout(80);
    await page.hover('#plain-btn');
    const unlockedLabel = await page.locator('[data-daxe-inspector-label="1"]').textContent();
    assert.ok(
      unlockedLabel && !unlockedLabel.includes('已锁定') && unlockedLabel.includes('plain-btn'),
      `右键解锁后应恢复跟随新元素，实际：${unlockedLabel}`,
    );

    // 5. 验证点选右键菜单（调整大小 / 修改文本 / 设置路由）与点击跳转生效
    await page.evaluate(
      ({ ch, ver, n }) => {
        (globalThis as unknown as { postMessage: (m: unknown, o: string) => void }).postMessage(
          {
            channel: ch,
            version: ver,
            nonce: n,
            type: 'inspector:sync-routes',
            payload: {
              routes: [
                { path: '/', label: '首页' },
                { path: '/#/login', label: '登录' },
                { path: '/#/promo', label: '活动空白页', isBlank: true },
              ],
            },
          },
          '*',
        );
      },
      { ch: STUDIO_BRIDGE_CHANNEL, ver: STUDIO_BRIDGE_PROTOCOL_VERSION, n: nonce },
    );

    const pickSelectCountBeforeRightClick = receivedMessages.filter(
      (m) => m.type === 'inspector:select' && m.payload['mode'] === 'pick',
    ).length;
    await page.click('#plain-btn', { button: 'right' });
    await page.waitForTimeout(80);
    assert.equal(await page.locator('[data-daxe-context-menu="1"]').isVisible(), true, '点选模式右键元素应弹出上下文菜单');
    assert.equal(
      receivedMessages.filter((m) => m.type === 'inspector:select' && m.payload['mode'] === 'pick').length,
      pickSelectCountBeforeRightClick,
      '右键打开菜单不应向输入框注入 pick 元素',
    );
    assert.equal(await page.locator('[data-daxe-menu-action="annotate"]').count(), 1);
    assert.ok(
      ((await page.locator('[data-daxe-menu-action="annotate"]').textContent()) ?? '').includes('添加批注'),
      '右键菜单应包含「添加批注」选项',
    );
    assert.equal(await page.locator('[data-daxe-menu-action="resize"]').count(), 1);
    assert.equal(await page.locator('[data-daxe-menu-action="edit-text"]').count(), 1);
    assert.equal(await page.locator('[data-daxe-menu-action="set-route"]').count(), 1);

    // 点击空白处关闭右键菜单不应误选底层元素，且不会增加 pick 元素计数
    await page.waitForTimeout(150);
    await page.mouse.click(10, 10);
    await page.waitForTimeout(60);
    assert.equal(await page.locator('[data-daxe-context-menu="1"]').isVisible(), false, '点击外部应关闭右键菜单');
    assert.equal(
      receivedMessages.filter((m) => m.type === 'inspector:select' && m.payload['mode'] === 'pick').length,
      pickSelectCountBeforeRightClick,
      '点击外部关闭右键菜单不应误触发底层元素点选',
    );

    // 重新右键锁定框打开菜单
    await page.click('[data-daxe-inspector-box="1"]', { button: 'right' });
    await page.waitForTimeout(80);
    assert.equal(await page.locator('[data-daxe-context-menu="1"]').isVisible(), true, '右键锁定框应重新弹出上下文菜单');

    // 模拟宿主重渲染后重复同步相同 inspector:set-mode('pick')，不应关闭右键菜单或解锁
    await page.evaluate(
      ({ ch, ver, n }) => {
        (globalThis as unknown as { postMessage: (m: unknown, o: string) => void }).postMessage(
          { channel: ch, version: ver, nonce: n, type: 'inspector:set-mode', payload: { mode: 'pick' } },
          '*',
        );
      },
      { ch: STUDIO_BRIDGE_CHANNEL, ver: STUDIO_BRIDGE_PROTOCOL_VERSION, n: nonce },
    );
    await page.waitForTimeout(80);
    assert.equal(
      await page.locator('[data-daxe-context-menu="1"]').isVisible(),
      true,
      '重复下发相同 pick 模式不应关闭右键菜单',
    );

    // 点「添加批注」应上报 inspector:select（mode: 'annotate'）
    await page.click('[data-daxe-menu-action="annotate"]');
    await page.waitForTimeout(80);
    const annotateSelectMsg = [...receivedMessages]
      .reverse()
      .find((m) => m.type === 'inspector:select' && m.payload['mode'] === 'annotate');
    assert.ok(annotateSelectMsg, '点击右键「添加批注」应上报 mode=annotate 的选中事件');

    // 重新右键打开菜单，继续验证「设置路由」（元素已被锁定，右键命中覆盖层锁定框）
    await page.click('[data-daxe-inspector-box="1"]', { button: 'right' });
    await page.waitForTimeout(80);
    assert.equal(await page.locator('[data-daxe-context-menu="1"]').isVisible(), true);

    // 点「设置路由」绑定到空白路由 /#/promo
    await page.click('[data-daxe-menu-action="set-route"]');
    await page.selectOption('[data-daxe-edit-route-select="1"]', '/#/promo');
    await page.click('[data-daxe-edit-action="route-confirm"]');
    await page.waitForTimeout(100);

    const routeEditMsg = [...receivedMessages].reverse().find((m) => m.type === 'inspector:edit');
    assert.equal(
      (routeEditMsg?.payload['changes'] as { targetRoute?: string } | undefined)?.targetRoute,
      '/#/promo',
      '设置路由后应上报 targetRoute 给 AI',
    );

    // 切回浏览模式，点击该按钮应直接跳转到 /#/promo 并展示空白页面画布
    await page.evaluate(
      ({ ch, ver, n }) => {
        (globalThis as unknown as { postMessage: (m: unknown, o: string) => void }).postMessage(
          { channel: ch, version: ver, nonce: n, type: 'inspector:set-mode', payload: { mode: 'off' } },
          '*',
        );
      },
      { ch: STUDIO_BRIDGE_CHANNEL, ver: STUDIO_BRIDGE_PROTOCOL_VERSION, n: nonce },
    );
    await page.click('#plain-btn');
    await page.waitForTimeout(120);
    assert.ok(page.url().includes('#/promo'), `点击绑定路由的按钮应跳转到 #/promo，实际：${page.url()}`);
    assert.equal(
      await page.locator('[data-daxe-blank-page="1"]').count(),
      1,
      '跳转到新建空白路由后应呈现干净的空白页面画布',
    );
  } finally {
    await browser.close();
    await proxy.stop();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('Studio 可视化数据与权限配置 GET/PUT 持久化到 .daxe/studio-data-access.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-studio-da-'));
  const dbPath = join(dir, 'test.db');
  const projectDir = join(dir, 'demo-da');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);

  const runtime = new StudioRuntimeManager({
    handle,
    idleSweepIntervalMs: 0,
  });
  const app = Fastify({ logger: false });
  registerErrorHandling(app);
  registerStudioRoutes(app, { runtime: () => runtime });

  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'index.html'), '<h1>DA</h1>', 'utf8');

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/studio/projects',
      payload: { workspacePath: projectDir, name: 'DA Web' },
    });
    assert.equal(regRes.statusCode, 201);
    const project = regRes.json() as { id: string };

    const initRes = await app.inject({
      method: 'GET',
      url: `/api/studio/projects/${project.id}/data-access`,
    });
    assert.equal(initRes.statusCode, 200);
    const initBody = initRes.json() as {
      exists: boolean;
      config: { tables: unknown[]; roles: unknown[] };
    };
    assert.equal(initBody.exists, false);
    assert.ok(initBody.config.tables.length >= 2);
    assert.ok(initBody.config.roles.length >= 3);

    const saveRes = await app.inject({
      method: 'PUT',
      url: `/api/studio/projects/${project.id}/data-access`,
      payload: {
        ...initBody.config,
        databaseEngine: 'postgres',
      },
    });
    assert.equal(saveRes.statusCode, 200);
    const savedBody = saveRes.json() as {
      exists: boolean;
      config: { databaseEngine: string };
    };
    assert.equal(savedBody.exists, true);
    assert.equal(savedBody.config.databaseEngine, 'postgres');

    const reloadRes = await app.inject({
      method: 'GET',
      url: `/api/studio/projects/${project.id}/data-access`,
    });
    assert.equal(reloadRes.statusCode, 200);
    assert.equal(
      (reloadRes.json() as { config: { databaseEngine: string } }).config.databaseEngine,
      'postgres',
    );
  } finally {
    await runtime.close();
    await app.close();
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true });
  }
});
