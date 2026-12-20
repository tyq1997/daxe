import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { names, otherTeam, startFixture, team } from './acceptance-tan-ux08-web.fixture.ts';

const out = resolve(process.env.UX08_OUT ?? '.data/tan-11112');
mkdirSync(out, { recursive: true });
const fixture = await startFixture();
const results: string[] = [];
try {
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL ?? 'msedge' });
  try {
    const context = await browser.newContext();
    await context.addInitScript(({ gate, base }) => {
      if (location.origin === base) localStorage.setItem('daex.token', gate);
    }, { gate: fixture.gate, base: fixture.base });
    const page = await context.newPage();
    await page.goto(fixture.base + '/#/login');
    await page.getByTestId('auth-email').fill(fixture.owner.email);
    await page.getByTestId('auth-password').fill(fixture.owner.password);
    const [login] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith('/api/auth/login')),
      page.getByTestId('auth-submit').click(),
    ]);
    assert.equal(login.status(), 200);
    const { tokens } = await login.json();
    const headers = { 'x-daex-token': fixture.gate, 'x-daex-team': team.id, Authorization: 'Bearer ' + tokens.accessToken };
    const labelName = '编辑与设计交付，需双人复核';
    const created = await context.request.post(fixture.base + '/api/project-labels', {
      headers, data: { name: labelName, teamId: team.id },
    });
    assert.ok(created.ok(), '隔离团队项目标签创建失败 ' + created.status());
    const label = await created.json();
    const assigned = await context.request.put(fixture.base + '/api/projects/' + fixture.project.id + '/labels', {
      headers, data: { labelIds: [label.id] },
    });
    assert.ok(assigned.ok());
    await page.goto(fixture.base + '/#/projects?teamId=' + team.id);
    const row = page.locator('.projects-linear-row').filter({ hasText: names.project });
    const summary = page.locator('.project-tools summary');
    const search = page.getByRole('searchbox', { name: '搜索项目' });
    const status = page.getByRole('combobox', { name: '筛选项目状态' });
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate((value) => localStorage.setItem('daex.shell.theme.v2', value), theme);
        await page.reload();
        await expect(row).toBeVisible();
        await expect(row).toContainText(labelName);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(status).toBeHidden();
        await summary.focus();
        await page.keyboard.press('Enter');
        await expect(status).toBeVisible();
        const panel = await page.locator('.project-tools__panel').boundingBox();
        assert.ok(panel && panel.x >= 0 && panel.x + panel.width <= width + 1, '面板超出视口 ' + width);
        await page.keyboard.press('Tab');
        await expect(status).toBeFocused();
        await status.selectOption('canceled');
        await page.keyboard.press('Escape');
        await expect(summary).toBeFocused();
        await expect(summary).toHaveAccessibleName('筛选与显示，已启用 1 项');
        await expect(row).toBeHidden();
        await page.getByRole('button', { name: '清除筛选', exact: true }).click();
        await expect(row).toBeVisible();
        await expect(search).toBeFocused();
        await expect(summary).toHaveAccessibleName('筛选与显示');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
        const filename = 'projects-' + width + '-' + theme + '.png';
        await page.screenshot({ path: join(out, filename), animations: 'disabled' });
        results.push(filename);
      }
    }
    await summary.click();
    await page.getByLabel('显示归档项目').check();
    await expect(page.getByText('没有归档项目', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '查看当前项目' }).click();
    await expect(row).toBeVisible();
    await page.getByRole('button', { name: '时间线' }).click();
    await expect(page).toHaveURL(/layout=timeline/);
    await page.reload();
    await expect(page.getByRole('button', { name: '时间线' })).toHaveAttribute('aria-pressed', 'true');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: '列表', exact: true }).click();
    await row.click();
    await page.locator('button[data-tab="issues"]').click();
    await page.locator('button[data-milestone-filter="' + fixture.milestone.id + '"]').click();
    await page.locator('button[data-issue-layout="board"]').click();
    const card = page.getByTestId('board-card-' + fixture.primary.id);
    const receipt = page.locator('.board-move-feedback');
    await expect(card).toBeVisible();
    await expect(page.getByTestId('board-column-in_review')).toHaveCount(0);
    const order = (response: { url(): string; request(): { method(): string } }) =>
      response.url().endsWith('/api/issues/order') && response.request().method() === 'PUT';
    const [saved] = await Promise.all([page.waitForResponse(order), card.press('Control+ArrowRight')]);
    assert.equal(saved.status(), 200, '看板移动失败 ' + (saved.ok() ? '' : await saved.text()));
    await expect(page.getByTestId('board-column-done')).toContainText(names.primary);
    await expect(receipt).toContainText('已保存');
    await expect(card).toBeFocused();
    await page.route('**/api/issues/order', (route) => route.fulfill({
      status: 409,
      json: { error: { code: 'CONFLICT', message: '验收：版本冲突' } },
    }), { times: 1 });
    const [rejected] = await Promise.all([page.waitForResponse(order), card.press('Control+ArrowLeft')]);
    assert.equal(rejected.status(), 409);
    await expect(receipt).toContainText('移动失败，已恢复原位');
    await expect(page.getByTestId('board-column-done')).toContainText(names.primary);
    await expect(card).toBeFocused();
    await page.screenshot({ path: join(out, 'project-board-rollback.png'), animations: 'disabled' });
    const outsiderContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await outsiderContext.addInitScript(({ gate, base }) => {
      if (location.origin === base) localStorage.setItem('daex.token', gate);
    }, { gate: fixture.gate, base: fixture.base });
    const emptyPage = await outsiderContext.newPage();
    await emptyPage.goto(fixture.base + '/#/login');
    await emptyPage.getByTestId('auth-email').fill(fixture.outsider.email);
    await emptyPage.getByTestId('auth-password').fill(fixture.outsider.password);
    await emptyPage.getByTestId('auth-submit').click();
    await expect(emptyPage).toHaveURL(/#\/issues/);
    await emptyPage.goto(fixture.base + '/#/projects?teamId=' + otherTeam.id);
    const first = emptyPage.getByRole('button', { name: '新建第一个项目' });
    await expect(first).toBeVisible();
    await emptyPage.screenshot({ path: join(out, 'empty-projects-390.png'), animations: 'disabled' });
    await first.press('Enter');
    await expect(emptyPage.locator('#create-project-dialog')).toBeVisible();
    writeFileSync(join(out, 'project-tools.json'), JSON.stringify({
      browser: browser.version(), screenshots: results, archiveReturn: true, timelineReload: true,
      boardSavedHttp: saved.status(), boardSimulatedConflictHttp: rejected.status(), keyboardFocusRestored: true, emptyProjectCreation: true,
    }, null, 2));
    console.log('项目筛选、键盘、归档返回、时间线及看板的保存/失败回滚通过，共 ' + results.length + ' 组尺寸与主题');
  } finally {
    await browser.close();
  }
} finally {
  await fixture.close();
}
