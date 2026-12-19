import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * TAN-11069 (D02)：智能体页入口、五档响应式与右侧运行栏真浏览器验收。
 * 所有数据均来自本地临时 E2E 服务；输出截图/断言不含凭据。
 */
const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token';
const headers = { 'x-daex-token': TOKEN };
const WIDTHS = [1440, 1280, 1024, 768, 390] as const;
const SHOT_DIR = fileURLToPath(new URL('../../../docs/acceptance/screenshots/', import.meta.url));

async function seedSession(page: Page, withTeam = true): Promise<void> {
  await page.addInitScript(
    ({ token, team }) => {
      window.localStorage.setItem('daex.token', token);
      window.localStorage.setItem('daex.skipAuth', '1');
      window.localStorage.setItem(
        'daex.onboarding.v1',
        JSON.stringify({ step: 0, completed: true, skipped: true, updatedAt: new Date().toISOString() }),
      );
      if (team) window.localStorage.setItem('daex.currentTeamId', 'team-e2e');
      else window.localStorage.removeItem('daex.currentTeamId');
      window.localStorage.removeItem('daex.runRail.open');
    },
    { token: TOKEN, team: withTeam },
  );
}

async function expectNoOverflow(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.overflowX), { timeout: 5000 })
    .toBe('false');
}

async function createAgent(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post('/api/agents', {
    headers,
    data: { name, adapterType: 'codex', command: process.env.E2E_AGENT_BIN ?? process.execPath },
  });
  expect(res.ok(), `创建 agent 失败：${res.status()}`).toBeTruthy();
  return ((await res.json()) as { id: string }).id;
}

for (const width of WIDTHS) {
  test(`D02 响应式 ${width}px：左导航唯一、无横向溢出、运行栏可折叠恢复`, async ({ page }) => {
    await seedSession(page);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/#/agents');
    await expect(page.getByTestId('agents-page')).toBeVisible();
    await expectNoOverflow(page);

    // 现有左导航保留且只有一个「智能体」入口，当前页高亮。
    const agentNav = page.locator('.sidebar a.nav-item[href="#/agents"]');
    await expect(agentNav).toHaveCount(1);
    await expect(agentNav).toHaveAttribute('aria-current', 'page');

    // 运行中界面：默认按视口决定；手动展开后断言未越界。
    const toggle = page.locator('#run-rail-toggle');
    await expect(toggle).toBeVisible();
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await expect(page.locator('#run-rail-root')).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const box = await page.locator('#run-rail-root').boundingBox();
    expect(box, '运行栏应有可见边界').not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);

    mkdirSync(SHOT_DIR, { recursive: true });
    await page.screenshot({ path: `${SHOT_DIR}TAN-11069-${width}.png` });
    await expectNoOverflow(page);

    // 收起后焦点归还触发按钮，再恢复一次。
    await page.locator('[data-run-rail-close]').click();
    await expect(page.locator('#run-rail-root')).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('run-rail-toggle');
    await toggle.click();
    await expect(page.locator('#run-rail-root')).toBeVisible();
    await expectNoOverflow(page);
  });
}

test('D02 深链与滚动：?agent= 定位卡片，滚动后运行栏不位移', async ({ page, request }) => {
  const agentId = await createAgent(request, `e2e-d02-deeplink-${Date.now()}`);
  await seedSession(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`/#/agents?agent=${encodeURIComponent(agentId)}`);
  const card = page.locator(`[data-agent-id="${agentId}"]`);
  await expect(card).toHaveCount(1);
  await expect(card).toHaveClass(/is-deep-linked/);
  await expect(card).toBeInViewport();

  await page.locator('#run-rail-toggle').click();
  const before = await page.locator('#run-rail-root').boundingBox();
  await page.evaluate(() => window.scrollTo(0, 320));
  const after = await page.locator('#run-rail-root').boundingBox();
  expect(after?.y).toBe(before?.y);
  await expectNoOverflow(page);
});

test('D02 个人无团队上下文：无 currentTeamId 仍可渲染并展开运行栏', async ({ page }) => {
  await seedSession(page, false);
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.goto('/#/agents');
  await expect(page.getByTestId('agents-page')).toBeVisible();
  await expect(page.locator('.agents-error')).toHaveCount(0);
  await page.locator('#run-rail-toggle').click();
  await expect(page.locator('#run-rail-root')).toBeVisible();
  await expect(page.getByTestId('run-rail').getByRole('link', { name: '查看审批' })).toHaveAttribute('href', '#/approvals');
  await expectNoOverflow(page);
});

test('D02 不遮挡详情抽屉与系统弹窗：离开本页卸载右栏，层级低于弹窗', async ({ page, request }) => {
  await seedSession(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/agents');
  await page.locator('#run-rail-toggle').click();
  const zIndex = await page
    .locator('#run-rail-root')
    .evaluate((element) => Number(getComputedStyle(element).zIndex));
  expect(zIndex).toBeLessThan(100);

  const created = await request.post('/api/issues', {
    headers,
    data: { teamId: 'team-e2e', title: `E2E D02 抽屉 ${Date.now()}`, state: 'todo' },
  });
  expect(created.status()).toBe(201);
  const issue = (await created.json()) as { identifier: string };
  await page.goto(`/#/issues?issue=${encodeURIComponent(issue.identifier)}`);
  await expect(page.getByTestId('issue-detail')).toBeVisible();
  await expect(page.locator('#run-rail-root')).toBeHidden();
  await expectNoOverflow(page);
});

test('个人范围的设置与项目页使用完整宽度并且不加载团队智能体栏', async ({ page }) => {
  await seedSession(page, false);
  await page.setViewportSize({ width: 1440, height: 900 });
  const requests: string[] = [];
  await page.route(/\/api\/agents(?:$|[/?])/, async (route) => {
    requests.push(new URL(route.request().url()).pathname);
    await route.fulfill({ status: 400, json: { error: { message: '请先选择一个团队' } } });
  });
  await page.goto('/#/settings/providers');
  await expect(page.locator('#settings-root')).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#agent-rail-root')).toBeHidden();
  await expect(page.locator('#run-rail-toggle')).toBeHidden();
  expect(await page.locator('.workspace').evaluate((el) => el.getBoundingClientRect().right)).toBe(1440);
  await page.locator('.sidebar a[data-nav-key="projects"][data-nav-scope="workspace"]').click();
  await expect(page.locator('[data-project-count]')).toBeVisible();
  await expect(page.locator('#daex-toast > div').filter({ hasText: '请先选择一个团队' })).toHaveCount(0);
  expect(requests).toEqual([]);
});
