#!/usr/bin/env node
/**
 * TAN-10993 收尾验收：真实本地后端 + 临时 SQLite + Playwright 真鼠标拖拽。
 *
 * 不是 mock：页面由真实 Fastify 静态托管，读写走 /api/issues，拖拽用鼠标事件，
 * 落库结果同时用 HTTP GET 和直接读 SQLite 复核。所有测试账号/数据只写入临时库。
 *
 * 用法：node scripts/acceptance-tan-10993.mjs [--port 5293]
 * 产物：docs/acceptance/TAN-10993/artifacts/*.png + evidence.json
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { TEAMS, USERS, prepareDataset } from './tan11003-data.mjs';
import { closeDatabase, openDatabase } from '../apps/server/src/db/client.ts';

const ROOT = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const value = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? (args[index + 1] ?? fallback) : fallback;
};
const PORT = Number(value('port', '5293'));
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 't10993-token';
const AUTH_SECRET = 't10993-local-auth-secret-0123456789abcdef';
const OUT = resolve(value('out', join(ROOT, 'docs', 'acceptance', 'TAN-10993', 'artifacts')));
const DATA_ROOT = resolve(value('root', join(tmpdir(), 'daex-tan-10993-closeout')));
const DB_PATH = join(DATA_ROOT, 'closeout.db');
const TEAM = TEAMS[0];
const OWNER = USERS[0];
const CHECKS = [];
const PATCHES = [];
const ORDERS = [];
const HTTP_ERRORS = [];

function check(name, detail) {
  CHECKS.push({ name, detail, at: new Date().toISOString() });
  console.log(`[TAN-10993] ✓ ${name}`);
}

async function waitHealth() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      // server 尚未监听
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`server 60s 内未通过 /health：${BASE}`);
}

async function call(path, { method = 'GET', body, accessToken } = {}) {
  const headers = { 'x-daex-token': TOKEN, 'x-daex-team': TEAM.id };
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

function dbRow(id) {
  const handle = openDatabase(DB_PATH);
  try {
    return handle.sqlite
      .prepare('SELECT id, identifier, state, sort_order, version FROM issues WHERE id = ?')
      .get(id);
  } finally {
    closeDatabase(handle);
  }
}

/** 数据库里的整列精确顺序（已归一为 0..n-1）。 */
function dbOrder(state) {
  const handle = openDatabase(DB_PATH);
  try {
    return handle.sqlite
      .prepare('SELECT id FROM issues WHERE state = ? ORDER BY sort_order, id')
      .all(state)
      .map((row) => row.id);
  } finally {
    closeDatabase(handle);
  }
}

/** 页面 DOM 里的整列顺序，与 buildBoard.sortCards 的渲染结果一致。 */
async function uiOrder(page, state) {
  return page
    .locator(`[data-testid="board-column-${state}"] [data-testid^="board-card-"]`)
    .evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-testid').replace('board-card-', '')),
    );
}

async function pollDbOrder(state, expected, label) {
  const deadline = Date.now() + 15_000;
  let last;
  while (Date.now() < deadline) {
    last = dbOrder(state);
    if (JSON.stringify(last) === JSON.stringify(expected)) return last;
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error(`${label} 超时：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(last)}`);
}

async function pollIssue(id, accessToken, predicate, label) {
  const deadline = Date.now() + 15_000;
  let last;
  while (Date.now() < deadline) {
    const response = await call(`/api/issues/${id}`, { accessToken });
    last = response.body;
    if (response.status === 200 && predicate(last)) return last;
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error(`${label} 超时，最后响应：${JSON.stringify(last)}`);
}

async function shot(page, name) {
  const path = join(OUT, name);
  await page.screenshot({ path, animations: 'disabled' });
  return path;
}

async function installSession(context, tokens) {
  await context.addInitScript(
    (input) => {
      localStorage.setItem('daex.token', input.token);
      localStorage.setItem('daex.accessToken', input.accessToken);
      localStorage.setItem('daex.refreshToken', input.refreshToken);
      localStorage.setItem('daex.currentTeamId', input.teamId);
      localStorage.setItem(
        'daex.onboarding.v1',
        JSON.stringify({ step: 0, completed: true, skipped: true, updatedAt: new Date().toISOString() }),
      );
    },
    {
      token: TOKEN,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      teamId: TEAM.id,
    },
  );
}

async function hideSideColumns(page) {
  // 只保留 Todo / In Progress / Done，让 Done 在 1280/1440 两种宽度下都无需横向滚动。
  for (const label of ['Backlog', 'In Review', 'Canceled']) {
    const toggle = page.locator('.issue-board__toolbar label').filter({ hasText: label }).locator('input');
    if (await toggle.count()) await toggle.uncheck();
  }
}

async function openBoard(context, _viewport) {
  const page = await context.newPage();
  page.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes('/api/issues/')) {
      PATCHES.push({ at: new Date().toISOString(), url: request.url().replace(BASE, ''), body: request.postData() });
    }
    if (request.method() === 'PUT' && request.url().includes('/api/issues/order')) {
      ORDERS.push({ at: new Date().toISOString(), url: request.url().replace(BASE, ''), body: request.postData() });
    }
  });
  page.on('response', (response) => {
    if (response.status() >= 400) {
      HTTP_ERRORS.push({ at: new Date().toISOString(), status: response.status(), url: response.url().replace(BASE, '') });
    }
  });
  await page.goto(`${BASE}/#/issues/legacy`);
  await expectVisible(page, '[data-testid="issue-view"]');
  await page.getByTestId('toggle-board').click();
  await expectVisible(page, '[data-testid="issue-board"]');
  await hideSideColumns(page);
  return page;
}

/** 刷新后看板模式与列隐藏是组件本地状态，重新进入看板即可复核落库结果。 */
async function reloadBoard(page) {
  await page.reload();
  await expectVisible(page, '[data-testid="issue-view"]');
  await page.getByTestId('toggle-board').click();
  await expectVisible(page, '[data-testid="issue-board"]');
  await hideSideColumns(page);
}

async function expectVisible(page, selector) {
  await page.locator(selector).first().waitFor({ state: 'visible', timeout: 20_000 });
}

async function center(locator) {
  const box = await locator.boundingBox();
  assert.ok(box, `元素不可见：${locator}`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function dragCard(
  page,
  cardId,
  targetLocator,
  { escape = false, screenshot = '', via = null, viaScreenshot = '', probe = null, toPoint = null } = {},
) {
  const card = page.locator(`[data-testid="board-card-${cardId}"]`);
  await expectVisible(page, `[data-testid="board-card-${cardId}"]`);
  const from = await center(card);
  const to = toPoint ?? (await center(targetLocator));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 8, from.y + 8, { steps: 3 });
  let viaEvidence = null;
  if (via) {
    const viaCenter = await center(via);
    await page.mouse.move(viaCenter.x, viaCenter.y, { steps: 10 });
    await page.waitForTimeout(200);
    viaEvidence = {
      dropTarget: await via.getAttribute('data-drop-target'),
      placeholder: await page.locator('[data-testid="board-placeholder"]').count(),
      screenshot: viaScreenshot ? await shot(page, viaScreenshot) : null,
    };
  }
  await page.mouse.move(to.x, to.y, { steps: 18 });
  await page.waitForTimeout(250);
  // 拖拽插入 placeholder 会把目标卡往下顶；重新读取目标中心再落点，
  // 否则指针会落在下一张卡上（closest 碰撞会误判）。
  let finalPoint = to;
  if (!toPoint) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await center(targetLocator);
      finalPoint = current;
      await page.mouse.move(current.x, current.y, { steps: 10 });
      await page.waitForTimeout(150);
      const after = await center(targetLocator);
      if (Math.abs(after.x - current.x) < 2 && Math.abs(after.y - current.y) < 2) break;
    }
  }
  await page.mouse.move(finalPoint.x, finalPoint.y, { steps: 12 });
  await page.waitForTimeout(250);
  const during = {
    overlay: await page.locator('[data-testid="board-drag-overlay"]').count(),
    dropTarget: await targetLocator.getAttribute('data-drop-target'),
    placeholder: await page.locator('[data-testid="board-placeholder"]').count(),
    screenshot: screenshot ? await shot(page, screenshot) : null,
    via: viaEvidence,
    probeDropTarget: probe ? await probe.getAttribute('data-drop-target') : null,
  };
  if (escape) await page.keyboard.press('Escape');
  await page.mouse.up();
  await page.waitForTimeout(250);
  return during;
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  for (const file of readdirSync(OUT)) {
    if (file.endsWith('.png') || file === 'evidence.json') rmSync(join(OUT, file), { force: true });
  }
  mkdirSync(DATA_ROOT, { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${DB_PATH}${suffix}`, { force: true });
  const prepared = await prepareDataset('fresh', DB_PATH, ROOT);

  const server = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'src', 'server.ts')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(PORT),
      AUTH_TOKEN: TOKEN,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_DB_PATH: DB_PATH,
      DAEX_WEB_DIST: join(ROOT, 'apps', 'web', 'dist'),
      NODE_ENV: 'production',
      LOG_LEVEL: 'warn',
      DAEX_DISPATCH_LOOP: '0',
      DAEX_RATE_LIMIT: 'off',
      DAEX_BOOTSTRAP_DEFAULT_TEAM: '0',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });

  let browser;
  try {
    await waitHealth();
    check('真实后端启动', { health: await call('/health'), dbPath: DB_PATH, appliedMigrations: prepared.appliedNow.length });

    const login = await call('/api/auth/login', {
      method: 'POST',
      body: { email: OWNER.email, password: OWNER.password },
    });
    assert.equal(login.status, 200, `登录失败：${JSON.stringify(login.body)}`);
    const tokens = login.body.tokens;
    check('真实账号登录', { email: OWNER.email, status: login.status });

    const specs = [
      // A/B 故意重复、C 稀疏：复现审核指出的「只写被拖卡片 sortOrder 会乱序」。
      { key: 'A', title: 'TAN-10993 1440 拖到 Done', state: 'todo', sortOrder: 0, priority: 'high', labelIds: [`${TEAM.id}-label-bug`] },
      { key: 'B', title: 'TAN-10993 1280 拖到 Done', state: 'todo', sortOrder: 0, priority: 'medium' },
      { key: 'C', title: 'TAN-10993 列内排序目标', state: 'todo', sortOrder: 7, priority: 'low' },
      { key: 'D', title: 'TAN-10993 取消与回滚', state: 'todo', sortOrder: 3, priority: 'urgent' },
      { key: 'E', title: 'TAN-10993 Backlog 语义', state: 'backlog', sortOrder: 0, priority: 'none' },
      { key: 'F', title: 'TAN-10993 Done 语义', state: 'done', sortOrder: 0, priority: 'none' },
    ];
    const issues = {};
    for (const spec of specs) {
      const { key, ...payload } = spec;
      const created = await call('/api/issues', {
        method: 'POST',
        accessToken: tokens.accessToken,
        body: { teamId: TEAM.id, ...payload },
      });
      assert.equal(created.status, 201, `创建 ${key} 失败：${JSON.stringify(created)}`);
      issues[key] = created.body;
    }
    check('真实接口创建测试事项', Object.fromEntries(Object.entries(issues).map(([k, v]) => [k, { id: v.id, identifier: v.identifier, state: v.state, sortOrder: v.sortOrder }])));

    // 优先复用本机已安装浏览器，避免下载 Playwright 自带浏览器。
    const launchOptions = process.env.E2E_CHROME_PATH
      ? { executablePath: process.env.E2E_CHROME_PATH }
      : { channel: 'msedge' };
    browser = await chromium.launch({ headless: true, args: ['--no-sandbox'], ...launchOptions });

    // ---------- 1440×900：Active/Backlog/All 语义 + 列表分组筛选排序 ----------
    const context1440 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await installSession(context1440, tokens);
    const listPage = await context1440.newPage();
    await listPage.goto(`${BASE}/#/issues`);
    await expectVisible(listPage, '.lw-page');
    const tabs = await listPage.locator('[role="tab"]').allTextContents();
    assert.deepEqual(tabs, ['活跃', '特别列表', '所有问题']);
    await shot(listPage, '01-issues-active-1440x900.png');
    await listPage.getByRole('tab', { name: '所有问题' }).click();
    await expectVisible(listPage, `[data-issue-id="${issues.E.id}"]`);
    await expectVisible(listPage, `[data-issue-id="${issues.F.id}"]`);
    await listPage.getByRole('tab', { name: '活跃' }).click();
    await listPage.waitForTimeout(150);
    // 现有框架把「活跃」定义为非 done/canceled，Backlog 仍属于活跃范围。
    await expectVisible(listPage, `[data-issue-id="${issues.E.id}"]`);
    assert.equal(await listPage.locator(`[data-issue-id="${issues.F.id}"]`).count(), 0, '活跃页应隐藏 Done');
    await listPage.getByRole('button', { name: '筛选状态' }).click();
    // 弹层第一项是「全部状态」，其后按 STATE_ORDER 排列（backlog 在首位）。
    await listPage.locator('.lw-popover button').nth(1).click();
    await expectVisible(listPage, `[data-issue-id="${issues.E.id}"]`);
    assert.equal(await listPage.locator(`[data-issue-id="${issues.F.id}"]`).count(), 0, 'Backlog 筛选应隐藏 Done');
    await shot(listPage, '02-issues-backlog-filter-1440x900.png');
    await listPage.getByRole('button', { name: '切换排序' }).click();
    await listPage.getByRole('button', { name: '切换分组' }).click();
    await shot(listPage, '03-issues-sorted-flat-1440x900.png');
    check('Active/Backlog/All 语义与分组筛选排序', {
      tabs,
      allShowsDoneAndBacklog: true,
      activeHidesDone: true,
      activeIncludesBacklogPerExistingFramework: true,
      backlogFilterShowsBacklog: true,
      sortAndGroupToggles: 'clicked without error',
    });
    await listPage.close();

    // ---------- 1440×900：整列顺序真实 UI 回归（至少 3 张卡） ----------
    const page = await openBoard(context1440, { width: 1440, height: 900 });
    const id = (key) => issues[key].id;
    const keys = (list) => list.map(id);
    /** 刷新后同时断言 UI DOM、数据库、HTTP 落库顺序完全一致。 */
    const assertFullOrder = async (state, expectedKeys, label, screenshot, expectedIds = null) => {
      const expected = expectedIds ?? keys(expectedKeys);
      const db = await pollDbOrder(state, expected, label);
      await reloadBoard(page);
      const ui = await uiOrder(page, state);
      assert.deepEqual(ui, expected, `${label}：刷新后 UI 整列顺序`);
      if (screenshot) await shot(page, screenshot);
      check(label, { expectedKeys: expectedIds ? undefined : expectedKeys, expected, ui, db, request: 'PUT /api/issues/order' });
    };

    await shot(page, '04-board-before-1440x900.png');
    const initialTodo = await uiOrder(page, 'todo');
    assert.deepEqual(initialTodo, keys(['A', 'B', 'D', 'C']), '初始应按 sortOrder 0/0/3/7 渲染');
    check('重复/稀疏旧值初始渲染', { ui: initialTodo, db: dbOrder('todo') });

    // 末张 → 首位：C(sortOrder=7) 拖到 A 前；旧值重复且稀疏。
    await dragCard(page, id('C'), page.locator(`[data-testid="board-card-${id('A')}"]`));
    await assertFullOrder('todo', ['C', 'A', 'B', 'D'], '末张拖到首位：刷新后整列精确顺序', '14-todo-last-to-first-1440x900.png');
    const lastToFirstOrder = ORDERS.at(-1);
    assert.ok(lastToFirstOrder, '应发出一次批量重排请求');
    const lastToFirstBody = JSON.parse(lastToFirstOrder.body);
    const submitted = [...lastToFirstBody.items].sort((a, b) => a.sortOrder - b.sortOrder);
    assert.deepEqual(submitted.map((item) => [item.id, item.sortOrder]), [
      [id('C'), 0], [id('A'), 1], [id('B'), 2], [id('D'), 3],
    ]);
    check('末张到首位一次请求提交整列', { request: lastToFirstOrder.url, items: lastToFirstBody.items });

    // 首张 → 末位：C 拖到 Todo 列尾部空区（col:todo 落点）。
    const todoColumn = page.locator('[data-testid="board-column-todo"]');
    const todoTail = page.locator('[data-testid="board-tail-todo"]');
    await expectVisible(page, '[data-testid="board-tail-todo"]');
    const tailDuring = await dragCard(page, id('C'), todoTail, {
      probe: todoColumn,
      screenshot: '15-todo-drag-to-tail-1440x900.png',
    });
    assert.equal(tailDuring.probeDropTarget, 'true', 'Todo 列应显示落点高亮');
    await assertFullOrder('todo', ['A', 'B', 'D', 'C'], '首张拖到末位：刷新后整列精确顺序', '16-todo-first-to-last-1440x900.png');

    // 跨列插到已有卡片前：D 插到 Done 列 F 之前。
    await dragCard(page, id('D'), page.locator(`[data-testid="board-card-${id('F')}"]`), {
      screenshot: '17-cross-column-before-card-1440x900.png',
    });
    await assertFullOrder('done', ['D', 'F'], '跨列插到已有卡片前：目标列精确顺序', '18-done-after-cross-column-1440x900.png');
    await assertFullOrder('todo', ['A', 'B', 'C'], '跨列插入后源列精确顺序', '19-todo-after-cross-column-1440x900.png');

    // 请求失败：注入 500 后数据库与 UI 必须同时保持原顺序，无部分写入。
    const beforeFailureTodo = await uiOrder(page, 'todo');
    const beforeFailureDb = dbOrder('todo');
    let armed = true;
    await page.route('**/api/issues/order', async (route) => {
      if (armed && route.request().method() === 'PUT') {
        armed = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'INJECTED', message: '验收注入失败' } }),
        });
        return;
      }
      await route.continue();
    });
    await dragCard(page, id('B'), page.locator(`[data-testid="board-card-${id('A')}"]`));
    await page.waitForTimeout(300);
    const afterFailureTodo = await uiOrder(page, 'todo');
    const afterFailureDb = dbOrder('todo');
    assert.equal(armed, false, '应实际拦截到一次批量重排请求');
    assert.deepEqual(afterFailureTodo, beforeFailureTodo, '失败后 UI 应回到拖拽前顺序');
    assert.deepEqual(afterFailureDb, beforeFailureDb, '失败后数据库不应部分写入');
    await shot(page, '09-board-rollback-1440x900.png');
    await page.unroute('**/api/issues/order');
    check('请求失败时库与 UI 一致', { ui: afterFailureTodo, db: afterFailureDb, injectedStatus: 500, orderRequests: 1 });

    // Esc 取消：高亮/投影保留到取消前，取消后不发任何写请求。
    const writesBeforeCancel = PATCHES.length + ORDERS.length;
    const cancelDuring = await dragCard(page, id('B'), page.locator('[data-testid="board-column-done"]'), {
      escape: true,
      screenshot: '15b-board-esc-cancel-1440x900.png',
    });
    await page.waitForTimeout(300);
    assert.equal(PATCHES.length + ORDERS.length, writesBeforeCancel, 'Esc 取消不应发送写请求');
    assert.equal(dbRow(id('B')).state, 'todo');
    assert.equal(cancelDuring.overlay, 1);
    check('Esc 取消拖拽', { overlayShown: cancelDuring.overlay === 1, writeCountDelta: PATCHES.length + ORDERS.length - writesBeforeCancel, db: dbRow(id('B')) });

    // ---------- 1440×900：跨列拖到 Done + drop 高亮/占位 + 刷新持久 ----------
    const during = await dragCard(page, id('A'), page.locator('[data-testid="board-column-done"]'), {
      screenshot: '05-board-drag-highlight-1440x900.png',
      via: page.locator('[data-testid="board-column-in_progress"]'),
      viaScreenshot: '05b-board-placeholder-empty-column-1440x900.png',
    });
    assert.equal(during.overlay, 1, '拖动时应有跟随指针的卡片投影');
    assert.equal(during.dropTarget, 'true', 'Done 列应有 drop 高亮标记');
    assert.equal(during.via?.dropTarget, 'true', '经过 In Progress 空列时应高亮');
    assert.equal(during.via?.placeholder, 1, '空列应有占位提示');
    await expectVisible(page, `[data-testid="board-column-done"] [data-testid="board-card-${id('A')}"]`);
    const afterDrop = await pollIssue(id('A'), tokens.accessToken, (row) => row.state === 'done', '拖到 Done');
    await shot(page, '06-board-after-drop-1440x900.png');
    const doneAfterDrop = await uiOrder(page, 'done');
    await assertFullOrder('done', [], '真实 UI 拖到 Done 并刷新保持', '07-board-after-refresh-1440x900.png', doneAfterDrop);
    const dbAfterDrop = dbRow(id('A'));
    assert.equal(dbAfterDrop.state, 'done');
    assert.equal(afterDrop.state, 'done');
    check('拖到 Done 的 HTTP 与 DB 值', {
      http: { status: 200, state: afterDrop.state, version: afterDrop.version },
      db: dbAfterDrop,
    });

    // ---------- 1280×800：同一真实会话缩窄视口后再真拖一张卡到 Done ----------
    await page.setViewportSize({ width: 1280, height: 800 });
    await reloadBoard(page);
    await shot(page, '10-board-before-1280x800.png');
    const during1280 = await dragCard(page, id('B'), page.locator('[data-testid="board-column-done"]'), {
      screenshot: '11-board-drag-highlight-1280x800.png',
    });
    assert.equal(during1280.dropTarget, 'true');
    await expectVisible(page, `[data-testid="board-column-done"] [data-testid="board-card-${id('B')}"]`);
    await shot(page, '12-board-after-drop-1280x800.png');
    const doneAfter1280 = await uiOrder(page, 'done');
    await assertFullOrder('done', [], '1280×800 拖到 Done 刷新后整列精确顺序', '13-board-after-refresh-1280x800.png', doneAfter1280);
    const db1280 = dbRow(id('B'));
    assert.equal(db1280.state, 'done');
    check('1280×800 真实拖拽并刷新保持', { during: during1280, db: db1280 });
    await page.close();
    await context1440.close();

    const evidence = {
      generatedAt: new Date().toISOString(),
      baseline: 'origin/dev cb6f7e1',
      branch: 'agent/tan-10993-dec04-closeout',
      mode: 'real-local-backend + isolated temp SQLite + real mouse drag',
      outDir: OUT,
      dbPath: DB_PATH,
      team: { id: TEAM.id, key: TEAM.key },
      user: { id: OWNER.id, email: OWNER.email },
      checks: CHECKS,
      patches: PATCHES,
      orders: ORDERS,
      httpErrors: HTTP_ERRORS,
      finalDb: Object.fromEntries(Object.entries(issues).map(([k, v]) => [k, dbRow(v.id)])),
      finalDbByState: Object.fromEntries(['todo', 'done', 'backlog'].map((state) => [state, dbOrder(state)])),
      screenshots: readdirSync(OUT).filter((f) => f.endsWith('.png')).sort(),
    };
    writeFileSync(join(OUT, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(`[TAN-10993] 验收通过：${CHECKS.length} 项检查，证据 ${OUT}`);
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
}

main().catch((error) => {
  console.error(`[TAN-10993] 验收失败：${error.stack ?? error}`);
  process.exit(1);
});
