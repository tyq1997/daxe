import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * TAN-11003 核心工作流验收。
 *
 * 由 scripts/acceptance-11003.mjs 启动独立 fresh/upgrade DB 后执行：
 * 双团队、双角色、主页 → 项目 → 里程碑 → 事项 → 状态/标签/负责人 →
 * 列表/看板 → 我的事项/通知，并覆盖刷新、失败重试、空态、键盘与窄屏。
 */
const TOKEN = process.env.E2E_TOKEN ?? 't11003-token';
const MODE = process.env.T11003_MODE ?? 'fresh';
const MANIFEST_PATH = process.env.T11003_MANIFEST ?? '';
const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as {
  teams: Array<{ id: string; name: string; key: string }>;
  users: Array<{ id: string; email: string; name: string; password: string; role: string }>;
};
const [teamA, teamB] = manifest.teams;
const owner = manifest.users.find((user) => user.role === 'owner')!;
const member = manifest.users.find((user) => user.role === 'member')!;
const artifacts = resolve(process.cwd(), 'docs', 'acceptance', 'TAN-11003', 'artifacts', MODE);
mkdirSync(artifacts, { recursive: true });
// 全局 HTTP 限流为 600 次/分钟/路径前缀；降低轮询频率，避免验收自身把服务限流。
const pollOpts = { timeout: 15_000, intervals: [500] };

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

function auth(tokens: Tokens): Record<string, string> {
  return {
    'x-daex-token': TOKEN,
    'x-daex-team': teamA.id,
    authorization: `Bearer ${tokens.accessToken}`,
  };
}

async function login(request: APIRequestContext, user: typeof owner): Promise<Tokens> {
  const response = await request.post('/api/auth/login', {
    data: { email: user.email, password: user.password },
  });
  expect(response.ok(), `登录 ${user.email} 失败：${response.status()} ${await response.text()}`).toBeTruthy();
  return (await response.json()).tokens as Tokens;
}

async function installSession(page: Page, tokens: Tokens): Promise<void> {
  await page.addInitScript(
    (input) => {
      localStorage.setItem('daex.token', input.token);
      localStorage.setItem('daex.accessToken', input.accessToken);
      localStorage.setItem('daex.refreshToken', input.refreshToken);
      localStorage.setItem(
        'daex.onboarding.v1',
        JSON.stringify({ step: 0, completed: true, skipped: true, updatedAt: new Date().toISOString() }),
      );
    },
    { token: TOKEN, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken },
  );
}

async function switchTeam(page: Page, teamId: string): Promise<void> {
  await page.evaluate((id) => localStorage.setItem('daex.currentTeamId', id), teamId);
  await page.reload();
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: join(artifacts, name), fullPage: true });
}

async function findIssueByTitle(request: APIRequestContext, title: string, tokens: Tokens) {
  const response = await request.get('/api/issues?limit=100', { headers: auth(tokens) });
  expect(response.ok()).toBeTruthy();
  const body = (await response.json()) as {
    items: Array<{ id: string; identifier: string; title: string }>;
  };
  const found = body.items.find((issue) => issue.title === title);
  expect(found, `找不到事项：${title}`).toBeTruthy();
  return found!;
}

test.describe.configure({ mode: 'serial' });

test(`${MODE}: 双团队双角色核心工作流`, async ({ page, request, browser }) => {
  const ownerTokens = await login(request, owner);
  const memberTokens = await login(request, member);
  await installSession(page, ownerTokens);

  // 1) 主页进入项目
  await page.goto('#/team/home');
  await switchTeam(page, teamA.id);
  await expect(page.locator('body')).toContainText(teamA.name);
  await shot(page, '01-team-home.png');
  await page.locator('a[data-nav="项目"]').first().click();
  await expect(page).toHaveURL(/#\/projects/);
  await expect(page.locator('[data-project-count]')).toBeVisible();

  if (MODE === 'upgrade') {
    await expect(page.locator('body')).toContainText('升级前保留项目');
  } else {
    await expect(page.locator('[data-project-count]')).toContainText('0 个项目');
  }

  // 2) 从主页新建项目，并在同一弹窗创建里程碑（双团队归属）
  const projectName = `核心工作流项目-${MODE}-${Date.now().toString(36)}`;
  const milestoneName = `发布里程碑-${MODE}`;
  await page.locator('.projects-new').first().click();
  const dialog = page.locator('#create-project-dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[name="name"]').fill(projectName);
  await expect(dialog.locator('select[name="teamIds"] option')).toHaveCount(2);
  await dialog.locator('select[name="teamIds"]').selectOption([teamA.id, teamB.id]);
  await dialog.locator('select[name="primaryTeamId"]').selectOption(teamA.id);
  await dialog.locator('.create-project-milestone-add').click();
  await dialog.locator('input[name="milestoneName"]').fill(milestoneName);
  await shot(page, '02-create-project-dialog.png');
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });

  const row = page.locator('.projects-linear-row').filter({ hasText: projectName });
  await expect(row).toBeVisible();
  const projectId = await row.getAttribute('data-project-id');
  expect(projectId, '项目行应带 data-project-id').toBeTruthy();
  await shot(page, '03-project-list.png');

  // 3) 项目详情：里程碑可见
  await row.click();
  await expect(page).toHaveURL(new RegExp(`#/project/${projectId}`));
  await expect(page.locator('body')).toContainText(milestoneName);
  await shot(page, '04-project-detail.png');
  const projectResponse = await request.get(`/api/projects/${projectId}`, { headers: auth(ownerTokens) });
  expect(projectResponse.ok()).toBeTruthy();
  const projectDetail = (await projectResponse.json()) as {
    teamIds: string[];
    milestones: Array<{ id: string; name: string }>;
  };
  expect(projectDetail.teamIds).toEqual(expect.arrayContaining([teamA.id, teamB.id]));
  const milestoneId = projectDetail.milestones.find((item) => item.name === milestoneName)?.id;
  expect(milestoneId, '里程碑应被 API 持久化').toBeTruthy();

  // 4) 项目内建事项（真实 UI）
  const projectIssueTitle = `项目内事项-${MODE}-${Date.now().toString(36)}`;
  await page.locator('.projects-new').filter({ hasText: '新建事项' }).first().click();
  const issueDialog = page.locator('#create-issue-dialog');
  await expect(issueDialog).toBeVisible();
  await issueDialog.locator('input[name="title"]').fill(projectIssueTitle);
  await issueDialog.locator('select[name="project"]').selectOption({ label: projectName });
  await expect(issueDialog.locator('select[name="milestone"] option')).toHaveCount(2);
  await issueDialog.locator('select[name="state"]').selectOption('todo');
  await issueDialog.locator('button[type="submit"]').click();
  await expect(issueDialog).toBeHidden({ timeout: 30_000 });
  const projectIssue = await findIssueByTitle(request, projectIssueTitle, ownerTokens);
  expect(projectIssue.identifier).toMatch(new RegExp(`^${teamA.key}-`));

  // 5) 里程碑内建事项（真实 UI：新增的里程碑候选）
  const milestoneIssueTitle = `里程碑内事项-${MODE}-${Date.now().toString(36)}`;
  await page.locator('.projects-new').filter({ hasText: '新建事项' }).first().click();
  await expect(issueDialog).toBeVisible();
  await issueDialog.locator('input[name="title"]').fill(milestoneIssueTitle);
  await issueDialog.locator('select[name="project"]').selectOption({ label: projectName });
  await issueDialog.locator('select[name="milestone"]').selectOption(milestoneId!);
  await issueDialog.locator('button[type="submit"]').click();
  await expect(issueDialog).toBeHidden({ timeout: 30_000 });
  const milestoneIssue = await findIssueByTitle(request, milestoneIssueTitle, ownerTokens);
  const milestoneIssueDetail = await request.get(`/api/issues/${milestoneIssue.id}`, {
    headers: auth(ownerTokens),
  });
  expect((await milestoneIssueDetail.json()).milestoneId).toBe(milestoneId);

  // 6) 详情页改状态、标签、负责人，并刷新保持
  await page.goto(`#/issues?issue=${projectIssue.identifier}`);
  const detail = page.getByTestId('issue-detail');
  await expect(detail).toBeVisible();
  await detail.locator('select[aria-label="状态"]').selectOption('in_progress');
  await expect
    .poll(async () => {
      const response = await request.get(`/api/issues/${projectIssue.id}`, { headers: auth(ownerTokens) });
      return ((await response.json()) as { state: string }).state;
    }, pollOpts)
    .toBe('in_progress');
  // TAN-11088：标签改按名称搜索 + 键盘选择，不再手工输入 ID。
  await detail.getByTestId('detail-label-toggle').click();
  const labelSearch = detail.getByTestId('detail-label-search');
  await labelSearch.fill('bug');
  await labelSearch.press('Enter');
  await expect(detail.getByTestId(`detail-label-option-${teamA.id}-label-bug`)).toBeChecked();
  await detail.locator('.label-popover__save').click();
  await expect
    .poll(async () => {
      const response = await request.get(`/api/issues/${projectIssue.id}`, { headers: auth(ownerTokens) });
      return ((await response.json()) as { labelIds: string[] }).labelIds;
    }, pollOpts)
    .toContain(`${teamA.id}-label-bug`);
  const heartbeat = await request.post(`/api/agents/${teamA.id}-agent/heartbeat`, {
    headers: auth(ownerTokens),
    data: { message: 'TAN-11003 acceptance online' },
  });
  expect(heartbeat.ok(), `agent 心跳失败：${heartbeat.status()}`).toBeTruthy();
  // 选择器在详情挂载时已加载快照，心跳后刷新让运行时状态重新拉取。
  await page.reload();
  await expect(page.getByTestId('issue-detail')).toBeVisible();
  await expect(page.getByTestId(`assignee-option-${teamA.id}-agent`)).toBeVisible();
  await expect(page.getByTestId(`assignee-option-${teamA.id}-agent`)).toBeEnabled();
  await page.getByTestId(`assignee-option-${teamA.id}-agent`).click();
  await expect
    .poll(async () => {
      const response = await request.get(`/api/issues/${projectIssue.id}`, { headers: auth(ownerTokens) });
      return ((await response.json()) as { assigneeId: string | null }).assigneeId;
    }, pollOpts)
    .toBe(`${teamA.id}-agent`);
  const changed = await request.get(`/api/issues/${projectIssue.id}`, { headers: auth(ownerTokens) });
  const changedBody = (await changed.json()) as {
    state: string;
    labelIds: string[];
    assigneeType: string | null;
    assigneeId: string | null;
    version: number;
  };
  expect(changedBody.state).toBe('in_progress');
  expect(changedBody.labelIds).toContain(`${teamA.id}-label-bug`);
  expect(changedBody.assigneeId).toBe(`${teamA.id}-agent`);
  await page.reload();
  await expect(page.getByTestId('issue-detail')).toBeVisible();
  await shot(page, '05-issue-detail-after-refresh.png');

  // 7) 看板 + 键盘换列
  // 看板交互在保留的旧视图中（团队新页提供列表/分组，不含看板切换）。
  await page.goto('#/issues/legacy');
  await expect(page.getByTestId('issue-view')).toBeVisible();
  await page.getByTestId('toggle-board').click();
  const card = page.getByTestId(`board-card-${projectIssue.id}`);
  await expect(card).toBeVisible();
  await card.focus();
  await page.keyboard.press('Control+ArrowRight');
  await expect
    .poll(async () => {
      const response = await request.get(`/api/issues/${projectIssue.id}`, {
        headers: auth(ownerTokens),
      });
      return ((await response.json()) as { state: string }).state;
    }, pollOpts)
    .toBe('in_review');
  await shot(page, '06-board-keyboard.png');

  // 8) 失败重试：注入一次 PATCH 500，重试后落库
  await page.goto(`#/issues?issue=${projectIssue.identifier}`);
  await expect(page.getByTestId('issue-detail')).toBeVisible();
  const routePattern = `**/api/issues/${projectIssue.id}`;
  let failOnce = true;
  await page.route(routePattern, async (route) => {
    if (failOnce && route.request().method() === 'PATCH') {
      failOnce = false;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'INJECTED', message: '验收注入失败' } }),
      });
      return;
    }
    await route.continue();
  });
  await page.getByTestId('issue-detail').locator('select[aria-label="状态"]').selectOption('done');
  await expect(page.getByTestId('detail-error')).toBeVisible();
  await page.unroute(routePattern);
  await page.getByTestId('issue-detail').locator('select[aria-label="状态"]').selectOption('done');
  await expect
    .poll(async () => {
      const response = await request.get(`/api/issues/${projectIssue.id}`, {
        headers: auth(ownerTokens),
      });
      return ((await response.json()) as { state: string }).state;
    }, pollOpts)
    .toBe('done');
  await shot(page, '07-retry-verified.png');

  // 9) 双团队切换：同一项目在 B 团队可见
  await page.goto('#/projects');
  await switchTeam(page, teamB.id);
  await expect(page.locator('.projects-linear-row').filter({ hasText: projectName })).toBeVisible();
  await shot(page, '08-team-b-projects.png');

  // 10) 普通成员权限：可写事项、不可改项目成员
  const memberWrite = await request.patch(`/api/issues/${projectIssue.id}`, {
    headers: auth(memberTokens),
    data: { version: 1, title: projectIssueTitle },
  });
  // version 不是最新时 409 也算写路径可达；401/403 才是权限错误。
  expect([200, 409]).toContain(memberWrite.status());
  const memberProjectWrite = await request.put(`/api/projects/${projectId}/members`, {
    headers: auth(memberTokens),
    data: { memberIds: [owner.id] },
  });
  expect(memberProjectWrite.status()).toBe(403);

  // 11) 通知：成员订阅 → 负责人评论 → 成员收件箱
  await request.post(`/api/issues/${projectIssue.id}/subscription`, {
    headers: auth(memberTokens),
    data: { subscribed: true },
  });
  const comment = await request.post(`/api/issues/${projectIssue.id}/comments`, {
    headers: auth(ownerTokens),
    data: { body: 'TAN-11003 验收评论：请查看最新状态' },
  });
  expect(comment.ok(), `评论失败：${comment.status()} ${await comment.text()}`).toBeTruthy();
  const memberPage = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
  await memberPage.addInitScript(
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
    { token: TOKEN, accessToken: memberTokens.accessToken, refreshToken: memberTokens.refreshToken, teamId: teamA.id },
  );
  const inboxPage = await memberPage.newPage();
  await inboxPage.goto('#/inbox');
  await expect(inboxPage.getByTestId('inbox')).toBeVisible();
  // 收件箱列表只展示类型/关联 ID，评论正文由详情页加载；这里断言通知条目本身。
  await expect(inboxPage.locator('[data-testid^="inbox-item-"]')).toHaveCount(1);
  await expect(inboxPage.getByTestId('inbox-unread')).toContainText('1 未读');
  await shot(inboxPage, '09-member-inbox.png');
  await memberPage.close();

  // 12) 我的事项 + 窄屏
  await page.goto('#/my-issues');
  await switchTeam(page, teamA.id);
  // 事项已指派给 Agent，因此在“已创建”页签中核对，而不是“已分配”。
  await page.getByRole('tab', { name: '已创建' }).click();
  await expect(page.locator('body')).toContainText(projectIssueTitle);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await shot(page, '10-narrow-my-issues.png');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `窄屏出现横向溢出 ${overflow}px`).toBeLessThanOrEqual(2);

  // 13) TAN-11088：优先级设置/清空、跨团队不可写、409 不覆盖、历史标签可读。
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`#/issues?issue=${projectIssue.identifier}`);
  const props = page.getByTestId('issue-detail');
  await expect(props).toBeVisible();
  await props.locator('select[aria-label="优先级"]').selectOption('high');
  await expect
    .poll(async () => {
      const response = await request.get(`/api/issues/${projectIssue.id}`, { headers: auth(ownerTokens) });
      return ((await response.json()) as { priority: string }).priority;
    }, pollOpts)
    .toBe('high');
  await props.locator('select[aria-label="优先级"]').selectOption('none');
  await expect
    .poll(async () => {
      const response = await request.get(`/api/issues/${projectIssue.id}`, { headers: auth(ownerTokens) });
      return ((await response.json()) as { priority: string }).priority;
    }, pollOpts)
    .toBe('none');

  const crossTeamWrite = await request.patch(`/api/issues/${projectIssue.id}`, {
    headers: { ...auth(ownerTokens), 'x-daex-team': teamB.id },
    data: { version: 1, priority: 'urgent' },
  });
  expect([403, 404]).toContain(crossTeamWrite.status());
  const staleWrite = await request.patch(`/api/issues/${projectIssue.id}`, {
    headers: auth(ownerTokens),
    data: { version: 1, priority: 'urgent' },
  });
  expect(staleWrite.status()).toBe(409);
  const current = await request.get(`/api/issues/${projectIssue.id}`, { headers: auth(ownerTokens) });
  expect((await current.json() as { priority: string }).priority).toBe('none', '冲突不得覆盖他人更新');

  await page.goto(`#/issues?issue=${teamA.key}-9001`);
  await expect(page.getByTestId('issue-detail')).toContainText('历史标签');
  await shot(page, '11-tan11088-properties.png');
});
