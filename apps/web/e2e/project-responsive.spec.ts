import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { closeDatabase, openDatabase } from '../../server/src/db/client.ts';
import { signToken } from '../../server/src/modules/auth/tokens.ts';

const token = process.env.E2E_TOKEN ?? 'e2e-token';
const teamName = '协作验收团队，用长中文名称检查顶部团队切换和项目入口';
const projectName = '协作工作区超长中文项目名称，用于检查窄屏项目标题与操作入口能否同时阅读';
const summary = '跨团队验证项目标题、里程碑和项目操作在缩小窗口后仍然清晰可读，保留项目的进度信息。';
const milestoneName = '指定里程碑：跨角色协作验收与关键操作在窄屏中的完整显示';
const completedName = '已完成里程碑：所有参与团队完成首轮工作区协作设备与响应式布局测试';
const emptyName = '空里程碑：等待分配事项与验收负责人';
const assigned = '属于指定里程碑的长中文事项，用来确认列表与卡片切换后仍为同一批数据';
const unassigned = '无里程碑的事项用于检查筛选范围';
const update = '项目动态：已完成第一轮响应式布局核查，准备复跑长中文里程碑和键盘操作。';
const baseline = process.env.TAN_11101_CAPTURE_BASELINE === '1';

function createSession() {
  const dbDir = process.env.E2E_DB_DIR;
  const secret = process.env.DAEX_AUTH_SECRET;
  if (!dbDir || !secret) throw new Error('使用 E2E_DB_DIR 和 DAEX_AUTH_SECRET 指向隔离验收服务');
  const teamId = randomUUID();
  const userId = randomUUID();
  const sessionId = randomUUID();
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 3_600_000).toISOString();
  const db = openDatabase(join(dbDir, 'e2e.db'));
  try {
    db.sqlite.prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)').run(
      teamId, teamName, `UX${teamId.slice(0, 5).toUpperCase()}`,
    );
    db.sqlite.prepare(
      'INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(userId, `${userId}@example.com`, '响应式验收用户', randomUUID(), now, now);
    db.sqlite.prepare(
      'INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(sessionId, userId, randomUUID(), now, now, expires);
    db.sqlite.prepare(
      'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(teamId, userId, 'owner', now, now);
  } finally {
    closeDatabase(db);
  }
  return { teamId, accessToken: signToken({ userId, sessionId, type: 'access', ttlSeconds: 3600 }, secret) };
}

async function createFixture(request: APIRequestContext) {
  const { teamId, accessToken } = createSession();
  const headers = { 'x-daex-token': token, 'x-daex-team': teamId, authorization: `Bearer ${accessToken}` };
  async function post(path: string, data: Record<string, unknown>) {
    const response = await request.post(path, { headers, data });
    expect(response.status(), `${path} ${await response.text()}`).toBe(201);
    return (await response.json()) as { id: string };
  }
  const project = await post('/api/projects', {
    name: projectName, slug: `tan-11101-${randomUUID()}`, description: summary, teamIds: [teamId],
  });
  const path = `/api/projects/${project.id}`;
  const selected = await post(`${path}/milestones`, { name: milestoneName });
  const empty = await post(`${path}/milestones`, { name: emptyName });
  const completed = await post(`${path}/milestones`, { name: completedName, state: 'done' });
  await post('/api/issues', { teamId, title: assigned, projectId: project.id, milestoneId: selected.id });
  await post('/api/issues', { teamId, title: unassigned, projectId: project.id });
  await post(`${path}/updates`, { body: update, notify: false });
  return { project, selected, empty, completed, teamId, accessToken };
}

async function textGeometry(locator: Locator) {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const rects = [...range.getClientRects()];
    return {
      width: box.width,
      lines: new Set(rects.map((rect) => Math.round(rect.top))).size,
      fits: rects.length > 0 && rects.every((rect) =>
        rect.left >= box.left - 1 && rect.right <= box.right + 1 &&
        rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1),
    };
  });
}

async function widths(page: Page) {
  return page.evaluate(() => {
    const boxes = ['html', '#shell', '.workspace', '.topbar', '#content', '#project-root'];
    return Object.fromEntries(boxes.map((selector) => {
      const element = document.querySelector<HTMLElement>(selector)!;
      return [selector, { width: element.clientWidth, scrollWidth: element.scrollWidth }];
    }));
  });
}

async function expectFocusRing(locator: Locator) {
  await expect(locator).toBeFocused();
  expect(await locator.evaluate((element) => element.matches(':focus-visible') &&
    getComputedStyle(element).outlineStyle !== 'none')).toBe(true);
}

async function expectTopbarControlsInViewport(page: Page) {
  const topbar = page.getByRole('banner', { name: '顶部栏' });
  for (const name of ['打开导航', '筛选', '新建事项', '账户菜单', '切换主题']) {
    await expect(topbar.getByRole('button', { name, exact: true })).toBeVisible();
  }
  await expect(topbar.getByRole('combobox', { name: '切换团队' })).toBeVisible();
  const controls = await topbar.locator('button:visible, select:visible').evaluateAll((elements) =>
    elements.map((element) => {
      const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
      const header = element.closest('.topbar')!.getBoundingClientRect();
      const target = document.elementFromPoint(left + width / 2, top + height / 2);
      return {
        name: element.id || element.getAttribute('aria-label'),
        left, right, top, bottom, width, height,
        fits: left >= Math.max(0, header.left) &&
          right <= Math.min(document.documentElement.clientWidth, header.right) &&
          top >= Math.max(0, header.top) &&
          bottom <= Math.min(document.documentElement.clientHeight, header.bottom),
        hit: element.contains(target),
      };
    }),
  );
  for (const control of controls) {
    expect(control, control.name ?? '顶部栏控件').toMatchObject({ fits: true, hit: true });
  }
  expect(controls.find((control) => control.name === '切换团队')?.width).toBeGreaterThanOrEqual(92);
  return controls;
}

for (const width of [1440, 1024, 390]) {
  test(`TAN-11101 · ${width}px 项目标题、里程碑与操作布局`, async ({ page, request, browser }, info) => {
    const { project, selected, empty, completed, teamId, accessToken } = await createFixture(request);
    const projectUrl = `/#/project/${project.id}`;
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.addInitScript(({ authToken, accessToken, teamId }) => {
      localStorage.setItem('daex.token', authToken);
      localStorage.setItem('daex.accessToken', accessToken);
      localStorage.setItem('daex.currentTeamId', teamId);
      localStorage.setItem('daex.onboarding.v1', JSON.stringify({ step: 0, completed: true, skipped: true }));
    }, { authToken: token, accessToken, teamId });
    await page.goto(projectUrl);
    const title = page.locator('.project-detail__title-main h1');
    await expect(title).toHaveText(projectName);
    const team = page.getByRole('combobox', { name: '切换团队' });
    await expect(team).toHaveValue(teamId);
    await expect(team.locator('option:checked')).toContainText(teamName);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const teamWidth = await team.evaluate((select) => {
      const field = select.getBoundingClientRect();
      const topbar = select.closest('.topbar')!.getBoundingClientRect();
      return Math.max(0, Math.min(field.right, topbar.right) - Math.max(field.left, topbar.left));
    });
    const overviewWidths = await widths(page);
    const titleGeometry = await textGeometry(title);
    await page.screenshot({ path: info.outputPath('overview.png'), animations: 'disabled' });
    if (width === 390 && !baseline) {
      await page.locator('.topbar').screenshot({ path: info.outputPath('topbar-team.png'), animations: 'disabled' });
    }

    // 从真实项目入口打开已选中的列表，修前也能保存导航挤压后的实际画面。
    await page.goto(`${projectUrl}?tab=issues&layout=list&m=${selected.id}`);
    const row = page.locator(`[data-milestone-filter="${selected.id}"]`);
    await expect(row).toHaveAttribute('aria-pressed', 'true');
    const name = row.locator('.project-side-filter__name');
    await expect(name).toHaveText(milestoneName);
    const milestone = await textGeometry(name);
    if (await row.isVisible() && titleGeometry.width > 0) await row.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('selected-milestone.png'), animations: 'disabled' });
    const issueWidths = await widths(page);
    await info.attach('geometry.json', {
      body: JSON.stringify({
        browser: browser.version(), width, overviewWidths, title: titleGeometry, issueWidths, milestone, teamWidth,
      }, null, 2),
      contentType: 'application/json',
    });
    if (baseline) return;

    await expect(team).toBeVisible();
    if (width === 390) expect(teamWidth).toBeGreaterThanOrEqual(92);
    const nav = page.locator('#sidebar-toggle');
    if (width <= 1024) {
      await page.keyboard.press('Tab');
      await expectFocusRing(nav);
    }
    expect(titleGeometry.fits).toBe(true);
    expect(titleGeometry.width).toBeGreaterThanOrEqual(280);
    expect(titleGeometry.lines).toBeLessThanOrEqual(4);
    if (width === 390) expect(titleGeometry.lines).toBeGreaterThan(1);
    for (const geometry of [overviewWidths, issueWidths]) {
      expect(geometry['#shell']?.width).toBe(width);
      expect(geometry['.workspace']?.width).toBe(width <= 1024 ? width : width - await page.locator('#sidebar').evaluate((el) => el.getBoundingClientRect().width));
      for (const [selector, box] of Object.entries(geometry)) {
        expect(box.scrollWidth, selector).toBeLessThanOrEqual(box.width);
      }
    }

    if (width === 390) {
      const controls390 = await expectTopbarControlsInViewport(page);
      await page.locator('.breadcrumb .crumb-link').last().focus();
      await page.keyboard.press('Tab');
      await expectFocusRing(team);
      await team.selectOption({ value: '' });
      await expect(team).toHaveValue('');
      await expect.poll(() => page.evaluate(() => localStorage.getItem('daex.currentTeamId'))).toBe('');
      await team.selectOption(teamId);
      await expect(team).toHaveValue(teamId);
      await expect.poll(() => page.evaluate(() => localStorage.getItem('daex.currentTeamId'))).toBe(teamId);
      await expect(row).toHaveAttribute('aria-pressed', 'true');

      const shell = page.locator('#shell');
      const originalTheme = await shell.getAttribute('data-theme');
      const theme = page.getByRole('button', { name: '切换主题' });
      await theme.press('Enter');
      await expect(shell).toHaveAttribute('data-theme', originalTheme === 'dark' ? 'light' : 'dark');
      await expectFocusRing(theme);
      await theme.press('Space');
      await expect(shell).toHaveAttribute('data-theme', originalTheme!);

      await page.setViewportSize({ width: 320, height: 844 });
      await page.locator('.topbar').screenshot({ path: info.outputPath('topbar-team-320.png'), animations: 'disabled' });
      const controls320 = await expectTopbarControlsInViewport(page);
      for (const [selector, box] of Object.entries(await widths(page))) {
        expect(box.scrollWidth, `320px ${selector}`).toBeLessThanOrEqual(box.width);
      }
      await info.attach('narrow-topbar.json', {
        body: JSON.stringify({ 390: controls390, 320: controls320 }, null, 2),
        contentType: 'application/json',
      });
      await page.setViewportSize({ width, height: 844 });
    }

    expect(milestone.fits).toBe(true);
    expect(milestone.lines).toBeGreaterThan(1);
    const nameBox = await name.boundingBox();
    const countBox = await row.locator('.project-side-filter__value').boundingBox();
    expect(nameBox!.x + nameBox!.width).toBeLessThan(countBox!.x);
    await expect(row.locator('.project-side-filter__value')).toHaveText('0% · 0/1');
    const scope = page.locator('[data-project-issue-scope]');
    await expect(scope).toHaveText(`${milestoneName} · 1`);
    expect((await textGeometry(scope)).fits).toBe(true);

    const actions = page.locator('.project-detail__actions').getByRole('button').or(
      page.locator('.project-detail__actions').getByRole('link', { name: '新建事项' }),
    );
    await expect(actions).toHaveCount(5);
    for (const action of await actions.all()) {
      await expect(action).toBeVisible();
      if (width === 390) expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(36);
    }
    const createIssue = page.locator('.project-detail__actions').getByRole('link', { name: '新建事项' });
    await createIssue.press('Enter');
    const dialog = page.locator('#create-issue-dialog');
    await expect(dialog.getByPlaceholder('事项标题')).toBeVisible();
    await dialog.getByRole('button', { name: '关闭', exact: true }).press('Enter');
    await expect(dialog).toBeHidden();

    const notes = page.locator('[data-side-section="activity"]');
    const progress = page.locator('[data-side-section="progress"]');
    await expect(notes).toContainText(update);
    await expect(progress.locator('[data-role="history"]')).not.toHaveAttribute('data-state', 'loading');
    if (width === 390) {
      const main = (await page.locator('.project-detail__main').boundingBox())!;
      const activityBox = (await notes.boundingBox())!;
      const progressBox = (await progress.boundingBox())!;
      expect(progressBox.x).toBe(main.x);
      expect(progressBox.width).toBe(main.width);
      expect(activityBox.y).toBeGreaterThanOrEqual(progressBox.y + progressBox.height);
    }

    const done = page.locator('.project-completed-milestones > summary');
    await done.press('Space');
    await expectFocusRing(done);
    const doneRow = page.locator(`[data-milestone-filter="${completed.id}"]`);
    await expect(doneRow).toBeVisible();
    expect((await textGeometry(doneRow.locator('.project-side-filter__name'))).fits).toBe(true);
    await done.press('Enter');
    await expect(doneRow).toBeHidden();
    await progress.locator('summary').first().press('Enter');
    await expect(progress.locator('[data-project-side-progress]')).toBeHidden();
    await expect(notes.locator('[data-show-updates]')).toBeVisible();
    await progress.locator('summary').first().press('Space');
    await expect(progress.locator('[data-project-side-progress]')).toBeVisible();

    await expect(page.getByRole('link', { name: new RegExp(assigned) })).toBeVisible();
    const board = page.locator('[data-issue-layout="board"]');
    await board.press('Enter');
    await expect(board).toHaveAttribute('aria-pressed', 'true');
    const card = page.locator('.issue-card__open', { hasText: assigned });
    await expect(card).toBeVisible();
    await expectFocusRing(board);
    const boardUrl = page.url();
    expect(new URLSearchParams(new URL(boardUrl).hash.split('?')[1]).has('view')).toBe(false);
    const columns = page.locator('.issue-board__columns').first();
    if (width === 390) {
      await columns.scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath('board.png'), animations: 'disabled' });
      expect(await columns.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
        return el.scrollLeft;
      })).toBeGreaterThan(0);
      expect(await widths(page)).toEqual(issueWidths);
    }
    const list = page.locator('[data-issue-layout="list"]');
    await page.keyboard.press('Tab');
    await expectFocusRing(list);
    await page.keyboard.press('Space');
    await expect(list).toHaveAttribute('aria-pressed', 'true');
    const assignedLink = page.getByRole('link', { name: new RegExp(assigned) });
    await expect(assignedLink).toBeVisible();
    await expect(assignedLink).toHaveAttribute('href', /[?&]view=list/);
    await expectFocusRing(list);
    const listUrl = page.url();
    expect(new URLSearchParams(new URL(listUrl).hash.split('?')[1]).get('view')).toBe('list');

    await team.focus();
    await page.goBack();
    await expect(page).toHaveURL(boardUrl);
    await expect(board).toHaveAttribute('aria-pressed', 'true');
    await expect(card).toBeVisible();
    await expect(team).toBeFocused();
    await page.goForward();
    await expect(page).toHaveURL(listUrl);
    await expect(list).toHaveAttribute('aria-pressed', 'true');
    await expect(assignedLink).toBeVisible();
    await expect(team).toBeFocused();
    const emptyRow = page.locator(`[data-milestone-filter="${empty.id}"]`);
    await emptyRow.press('Enter');
    await expect(emptyRow).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-project-issue-empty]')).toBeVisible();
    await page.getByRole('button', { name: '无里程碑', exact: true }).press('Space');
    await expect(scope).toHaveText('未分配 · 1');
    await expect(page.getByRole('link', { name: new RegExp(unassigned) })).toBeVisible();
    await page.getByRole('button', { name: '清除筛选' }).press('Enter');
    await expect(scope).toHaveText('全部问题 · 2');
    await expect(page.getByRole('link', { name: new RegExp(assigned) })).toBeVisible();
    await page.getByRole('button', { name: '查看全部动态' }).press('Enter');
    await expect(page.locator('[data-panel="updates"]')).toBeVisible();
    await expect(page.locator('.project-update-list')).toContainText(update);

    if (width <= 1024) {
      await expect(page.locator('#sidebar')).toBeHidden();
      await expect(nav).toHaveAccessibleName('打开导航');
      await nav.press('Enter');
      await expect(nav).toHaveAttribute('aria-expanded', 'true');
      const close = page.getByRole('button', { name: '关闭导航' });
      await expectFocusRing(close);
      await page.keyboard.press('Tab');
      await expect(page.locator('#team-switcher')).toBeFocused();
      await page.keyboard.press('Escape');
      await expectFocusRing(nav);
      await expect(nav).toHaveAttribute('aria-expanded', 'false');
      await expect(page.locator('#sidebar')).toBeHidden();
      await nav.press('Space');
      await expectFocusRing(close);
      await page.screenshot({ path: info.outputPath('navigation.png'), animations: 'disabled' });
      await close.press('Enter');
      await expect(nav).toBeFocused();
      await nav.press('Enter');
      await page.locator('#sidebar a[href="#/projects"]').first().press('Enter');
      await expect(page).toHaveURL(/#\/projects/);
      await expect(page.locator('#projects-root .projects-linear-head')).toBeVisible();
      await expect(nav).toBeFocused();
      await page.goto('/#/my-issues');
      await expect(page.locator('body')).toHaveClass(/issues-page-active/);
      expect(await page.locator('.workspace').evaluate((el) => el.clientWidth)).toBe(width);
      await nav.press('Enter');
      await expect(close).toBeFocused();
      await close.press('Escape');
      await expect(nav).toBeFocused();
    } else {
      await expect(nav).toBeHidden();
      await expect(page.locator('#sidebar')).toBeVisible();
    }
  });
}
