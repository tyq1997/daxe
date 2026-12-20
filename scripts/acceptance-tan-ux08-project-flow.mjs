import assert from 'node:assert/strict';
import { expect } from '@playwright/test';

const rootText = '协作验收甲从项目卡片提交的评论。';
const replyText = '协作验收乙从项目列表读回并回复。';
const status = (page, method, path, action) =>
  Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.origin === new URL(page.url()).origin &&
        url.pathname === path &&
        response.request().method() === method
      );
    }),
    action(),
  ]).then(([response]) => response);

async function openTeamProjects(page, teamId) {
  const projects = page.locator(
    `a[data-nav-scope="team"][data-nav-key="projects"][href*="${teamId}"]`,
  );
  const navToggle = page.getByRole('button', { name: '打开导航' });
  if (await navToggle.isVisible() && !(await projects.isVisible())) await navToggle.click();
  const teamEntry = page.locator(`a[data-team-id="${teamId}"]`);
  if (!(await projects.count()) && await teamEntry.isVisible()) {
    await teamEntry.click();
    if (await navToggle.isVisible() && !(await projects.isVisible())) await navToggle.click();
  }
  await projects.click();
}

export async function projectIssue(page, fixture, layout = 'board', keyboard = false) {
  const { project, milestone, primary } = fixture;
  await openTeamProjects(page, primary.teamId);
  await page.locator('.projects-linear-row').filter({ hasText: project.name }).click();
  await page.locator('button[data-tab="issues"]').click();
  const filter = page.locator(`button[data-milestone-filter="${milestone.id}"]`);
  const mode = page.locator(`button[data-issue-layout="${layout}"]`);
  if (keyboard) {
    await filter.press('Enter');
    await mode.press('Enter');
  } else {
    await filter.click();
    await mode.click();
  }
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-project-issue-scope]')).toHaveText(milestone.name + ' · 1');
  const route = page.url();
  const card = page.getByTestId('board-card-' + primary.id);
  const entry =
    layout === 'board'
      ? card.getByRole('button', { name: primary.title, exact: true })
      : page
          .locator('[data-project-issue-list]')
          .getByRole('link', { name: new RegExp(primary.title) });
  const opened = await status(page, 'GET', issuePath(fixture) + '/comments', () =>
    keyboard ? entry.press('Enter') : entry.click(),
  );
  assert.equal(opened.status(), 200);
  await expect(detail(page).getByRole('textbox', { name: '标题', exact: true })).toHaveValue(
    primary.title,
  );
  return { entry, focusTarget: layout === 'board' ? card : entry, filter, mode, route };
}

const detail = (page) => page.getByTestId('issue-detail');
const thread = (page) => detail(page).getByTestId('comment-thread');
const issuePath = ({ primary }) => '/api/issues/' + primary.id;
const priority = (page) => detail(page).getByRole('combobox', { name: '优先级' });

export async function writeFromProject(page, fixture, shot) {
  const { focusTarget, filter, mode, route } = await projectIssue(page, fixture);
  const path = issuePath(fixture);
  await detail(page).getByRole('button', { name: '按名称选择标签' }).click();
  const picker = page.getByRole('dialog', { name: '选择标签' });
  const search = page.getByTestId('detail-label-search');
  const added = picker.getByTestId('detail-label-option-' + fixture.label.id);
  await search.fill(fixture.label.name);
  await expect(picker.getByRole('checkbox')).toHaveCount(1);
  await expect(added).toBeVisible();
  await search.press('Enter');
  await expect(added).toBeChecked();
  const labelResponse = await status(page, 'PATCH', path, () =>
    picker.getByRole('button', { name: '保存' }).click(),
  );
  assert.equal(labelResponse.status(), 200);
  const labeled = await labelResponse.json();
  assert.ok(labeled.labelIds.includes(fixture.label.id));
  await expect(detail(page).getByTestId('detail-label-values')).toContainText(fixture.label.name);
  const priorityResponse = await status(page, 'PATCH', path, () =>
    priority(page).selectOption('high'),
  );
  assert.equal(priorityResponse.status(), 200);
  assert.equal(priorityResponse.request().postDataJSON().version, labeled.version);
  const saved = await priorityResponse.json();
  assert.equal(saved.priority, 'high');
  assert.ok(saved.labelIds.includes(fixture.label.id));
  await expect(priority(page)).toHaveValue('high');
  await thread(page)
    .getByRole('textbox', { name: /写评论/ })
    .fill(rootText);
  const commentResponse = await status(page, 'POST', path + '/comments', () =>
    thread(page).getByRole('button', { name: '发送', exact: true }).click(),
  );
  assert.equal(commentResponse.status(), 201);
  const comment = await commentResponse.json();
  assert.equal(comment.authorId, fixture.owner.id);
  assert.equal(comment.parentId, null);
  assert.equal(comment.body, rootText);
  await expect(page.getByTestId('comment-' + comment.id)).toContainText(rootText);
  await shot('project-owner-detail');

  await detail(page).getByRole('button', { name: '关闭详情' }).press('Enter');
  await expect(detail(page)).toBeHidden();
  await expect(page).toHaveURL(route);
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(mode).toHaveAttribute('aria-pressed', 'true');
  try {
    await expect(focusTarget).toBeFocused();
    assert.ok(await focusTarget.evaluate((el) => el.matches(':focus-visible')));
  } finally {
    await shot('project-board-focus');
  }

  const history = page.locator('[data-side-section="progress"] [data-role="history"]');
  const point = history.locator('button[data-role="point"]').first();
  await expect(point).toBeVisible();
  const summary = history.locator('[data-role="table"] > summary');
  await summary.press('Enter');
  await expect(history.locator('tbody tr').first()).toBeVisible();
  await shot('project-progress');
  const activity = page.locator('a[data-activity-update]').filter({ hasText: fixture.update });
  const updateId = await activity.getAttribute('data-activity-update');
  assert.ok(updateId);
  await activity.press('Enter');
  await expect(page.locator(`article[data-update-id="${updateId}"]`)).toContainText(fixture.update);
  await shot('project-activity');
  await page.getByRole('link', { name: '返回项目动态' }).click();
  await expect(page.locator('[data-panel="updates"]')).toBeVisible();
  return { commentId: comment.id, issueVersion: saved.version, updateId, focusRestored: true };
}

export async function replyFromProject(page, fixture, written, shot) {
  const { entry, filter, route } = await projectIssue(page, fixture, 'list', true);
  const commentsPath = issuePath(fixture) + '/comments';
  const comment = page.getByTestId('comment-' + written.commentId);
  await expect(comment).toContainText(rootText);
  await page.reload();
  await expect(comment).toContainText(rootText);
  await expect(comment).toContainText(fixture.owner.name);
  await expect(thread(page).getByText(rootText, { exact: true })).toHaveCount(1);
  await expect(priority(page)).toHaveValue('high');
  await expect(detail(page).getByTestId('detail-label-values')).toContainText(fixture.label.name);
  await expect(comment).toContainText(rootText);
  await expect(comment.getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
  await comment.getByRole('button', { name: '回复', exact: true }).click();
  const editor = thread(page).getByRole('textbox', { name: /回复评论/ });
  await editor.fill(replyText);
  const posted = await status(page, 'POST', commentsPath, () => editor.press('Control+Enter'));
  assert.equal(posted.status(), 201);
  const reply = await posted.json();
  assert.equal(posted.request().postDataJSON().parentId, written.commentId);
  assert.equal(reply.parentId, written.commentId);
  assert.equal(reply.authorId, fixture.member.id);
  assert.equal(reply.body, replyText);
  await page.getByTestId('replies-' + written.commentId).click();
  await expect(page.getByTestId('comment-' + reply.id)).toContainText(replyText);
  await shot('project-member-reply');

  // Re-enter via the list so the following focus check has a live source element.
  await page.getByTestId('issue-detail').getByRole('button', { name: '关闭详情' }).click();
  await expect(page).toHaveURL(route);
  await entry.press('Enter');
  await detail(page).getByRole('button', { name: '关闭详情' }).press('Enter');
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  try {
    await expect(entry).toBeFocused();
    assert.ok(await entry.evaluate((el) => el.matches(':focus-visible')));
  } finally {
    await shot('project-list-focus');
  }
  return { replyId: reply.id, parentId: reply.parentId, focusRestored: true };
}

export async function readOnlyProject(page, fixture, written, shot) {
  await projectIssue(page, fixture, 'list', true);
  const control = priority(page);
  await expect(control).toHaveValue('high');
  const comment = thread(page).getByTestId('comment-' + written.commentId);
  await expect(comment).toContainText(rootText);
  let rejected = 'disabled';
  if (await control.isEnabled()) {
    const denied = await status(page, 'PATCH', issuePath(fixture), () => control.selectOption('urgent'));
    assert.equal(denied.status(), 403);
    rejected = 'HTTP 403';
  }
  await page.reload();
  await expect(control).toHaveValue('high');
  await expect(comment).toContainText(rootText);
  await shot('project-viewer-readonly');
  return { readOnly: true, rejected };
}

export async function openEmptyTeamProject(page, teamId, name, shot) {
  const picker = page.getByRole('combobox', { name: '切换团队' }).first();
  await picker.selectOption(teamId);
  await expect(picker).toHaveValue(teamId);
  await openTeamProjects(page, teamId);
  await page.locator('.projects-linear-row').filter({ hasText: name }).click();
  await page.locator('button[data-tab="issues"]').click();
  await expect(page.locator('[data-project-issue-scope]')).toHaveText('全部问题 · 0');
  await expect(page.locator('[data-project-issue-empty]')).toBeVisible();
  const history = page.locator('[data-side-section="progress"] [data-role="history"]');
  await expect(history).toHaveAttribute('data-state', 'no-history');
  await shot('project-other-team-empty');
  return { project: name, empty: true, noHistory: true };
}
