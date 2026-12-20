import assert from 'node:assert/strict';
import {
  projectIssue,
  replyFromProject,
  writeFromProject,
} from './acceptance-tan-ux08-project-flow.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  chromium,
  expect,
  type Browser,
  type Locator,
  type Page,
  type Response,
} from '@playwright/test';
import {
  labels,
  names,
  otherTeam,
  root,
  startFixture,
  team,
} from './acceptance-tan-ux08-web.fixture.ts';

type Fixture = Awaited<ReturnType<typeof startFixture>>;
type User = Fixture['owner'];
type MemberSession = Pick<Awaited<ReturnType<typeof login>>, 'page' | 'accessToken'>;
type Comment = {
  id: string;
  authorId: string;
  authorName: string;
  body: string;
  parentId: string | null;
};
type Issue = { id: string; priority: string; labelIds: string[]; version: number };
type Point = { date: string; total: number; started: number; done: number };
type History = { scopes: Array<{ key: string; id: string; points: Point[] }> };
type Http = { method: string; path: string; status: number; request?: unknown; response?: unknown };
type Check = {
  id: string;
  entry: string;
  steps: string;
  expected: string;
  status: string;
  actual?: unknown;
  screenshot?: string;
};

const channel = process.env.PLAYWRIGHT_CHANNEL ?? 'msedge';
const out = resolve(process.env.UX08_OUT ?? join(root, '.data/tan-11097'));
const exp = expect.configure({ timeout: 5_000 });
const desktop = { width: 1440, height: 900 };
const narrow = { width: 390, height: 844 };
const rootComment = '甲通过事项详情提交的根评论。';
const replyComment = '乙刷新读回后的二级回复。';
const priority = 'high';
const projectFlow = process.argv.includes('--project-flow');
const slowIdentity = process.argv.includes('--slow-comment-identity');
const plannedBrowserChecks = slowIdentity ? 1 : projectFlow ? 4 : 18;
const checks: Check[] = [];
const pageErrors: Array<{ actor: string; message: string }> = [];
const httpOnly = process.argv.includes('--http-only');
let browserVersion: string | undefined;
let startupFailure: string | undefined;

function commit(): string {
  const baseline = process.env.UX08_BASELINE;
  if (baseline) {
    assert.match(baseline, /^[0-9a-f]{40}$/);
    return baseline;
  }
  return execFileSync(
    'git',
    ['-c', 'safe.directory=' + root.replaceAll('\\', '/'), 'rev-parse', 'HEAD'],
    {
      cwd: root,
      encoding: 'utf8',
    },
  ).trim();
}

function match(method: string, path: string) {
  return (response: Response) =>
    response.request().method() === method && new URL(response.url()).pathname === path;
}

async function actionResponse(
  page: Page,
  predicate: (response: Response) => boolean,
  action: () => Promise<unknown>,
) {
  const [response] = await Promise.all([
    page.waitForResponse(predicate, { timeout: 7_000 }),
    action(),
  ]);
  return response;
}

function http(response: Response, body?: unknown, request?: unknown): Http {
  const url = new URL(response.url());
  return {
    method: response.request().method(),
    path: url.pathname + url.search,
    status: response.status(),
    ...(request !== undefined ? { request } : {}),
    ...(body !== undefined ? { response: body } : {}),
  };
}

async function check(
  page: Page,
  [id, entry, steps, expected]: [string, string, string, string],
  run: (evidence: Record<string, unknown>) => Promise<void>,
  successShot = false,
) {
  const row: Check = { id, entry, steps, expected, status: 'failed' };
  const evidence: Record<string, unknown> = {};
  checks.push(row);
  try {
    await run(evidence);
    row.status = 'passed';
  } catch (error) {
    evidence['error'] = error instanceof Error ? error.message : String(error);
    evidence['route'] = new URL(page.url()).hash;
  }
  row.actual = evidence;
  if (successShot || row.status === 'failed') {
    const name = id + '-' + row.status + '.png';
    try {
      await page.screenshot({ path: join(out, name), timeout: 4_000, animations: 'disabled' });
      row.screenshot = name;
    } catch {
      // DOM 与 HTTP 证据仍保留。
    }
  }
  console.log(row.status + ' ' + id + ' ' + expected);
  return row.status === 'passed';
}

async function login(browser: Browser, fixture: Fixture, user: User) {
  const context = await browser.newContext({ viewport: desktop, timezoneId: 'UTC' });
  await context.addInitScript(
    ({ origin, gate }) => {
      if (location.origin !== origin) return;
      localStorage.setItem('daex.token', gate);
    },
    { origin: fixture.base, gate: fixture.gate },
  );
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  page.on('pageerror', (error) => pageErrors.push({ actor: user.role, message: error.message }));
  await page.goto(fixture.base + '/#/login');
  await page.getByTestId('auth-email').fill(user.email);
  await page.getByTestId('auth-password').fill(user.password);
  const response = await actionResponse(page, match('POST', '/api/auth/login'), () =>
    page.getByTestId('auth-submit').click(),
  );
  assert.equal(response.status(), 200, '隔离账号 ' + user.role + ' 应通过浏览器登录');
  const { tokens } = (await response.json()) as { tokens: { accessToken: string } };
  await exp(page).toHaveURL(/#\/issues/);
  const group = user.role === 'outsider' ? otherTeam : team;
  await exp(teamNav(page, group.id, 'issues')).toBeVisible();
  return { page, login: { actor: user.role, ...http(response) }, accessToken: tokens.accessToken };
}

function teamNav(page: Page, teamId: string, section: 'issues' | 'projects') {
  return page.locator(
    'a[data-nav-scope="team"][data-nav-key="' + section + '"][href*="' + teamId + '"]',
  );
}

function detail(page: Page) {
  return page.getByTestId('issue-detail');
}
function thread(page: Page) {
  return detail(page).getByTestId('comment-thread');
}
function composer(page: Page) {
  return thread(page).getByRole('textbox', { name: /写评论/ });
}
function listRow(page: Page, title: string) {
  return page.locator('.lw-row').filter({ hasText: title });
}
function projectLayout(page: Page, mode: string) {
  return page.locator('[data-issue-layout="' + mode + '"]');
}
function milestoneFilter(page: Page, id: string) {
  return page.locator('button[data-milestone-filter="' + id + '"]');
}
function side(page: Page, name: string) {
  return page.locator('details[data-side-section="' + name + '"]');
}
function history(page: Page) {
  return page.locator('[data-role="history"]');
}

async function openTeamList(page: Page) {
  await teamNav(page, team.id, 'issues').click();
  await page
    .getByRole('group', { name: '事项显示方式' })
    .getByRole('button', { name: '列表' })
    .click();
}

async function openIssue(page: Page, title: string, keyboard = false) {
  const row = listRow(page, title);
  if (keyboard) await row.press('Enter');
  else await row.click();
  await exp(detail(page).getByRole('textbox', { name: '标题', exact: true })).toHaveValue(title);
}

async function closeIssue(page: Page) {
  await detail(page).getByRole('button', { name: '关闭详情' }).click();
  await exp(detail(page)).toBeHidden();
}

async function shownLabels(page: Page, expected: string[]) {
  const values = detail(page).getByTestId('detail-label-values');
  await exp(values.locator('.detail-label-value__name')).toHaveText(expected);
}

function issueFields(issue: Issue) {
  return {
    id: issue.id,
    priority: issue.priority,
    labelIds: issue.labelIds,
    version: issue.version,
  };
}

function commentFields(comment: Comment) {
  return {
    id: comment.id,
    authorId: comment.authorId,
    authorName: comment.authorName,
    body: comment.body,
    parentId: comment.parentId,
  };
}

async function saveIssue(
  page: Page,
  path: string,
  action: () => Promise<unknown>,
  evidence: Record<string, unknown>,
) {
  const response = await actionResponse(page, match('PATCH', path), action);
  const request = response.request().postDataJSON() as Issue;
  evidence['http'] = http(response, undefined, {
    version: request.version,
    priority: request.priority,
    labelIds: request.labelIds,
  });
  assert.equal(response.status(), 200);
  const saved = issueFields((await response.json()) as Issue);
  evidence['http'] = http(response, saved, evidence['http'] && (evidence['http'] as Http).request);
  assert.equal(saved.version, request.version + 1);
  return { saved, request };
}

async function sendComment(
  page: Page,
  path: string,
  action: () => Promise<unknown>,
  evidence: Record<string, unknown>,
) {
  const response = await actionResponse(page, match('POST', path), action);
  const { body, parentId } = response.request().postDataJSON() as Comment;
  evidence['http'] = http(response, undefined, { body, parentId: parentId ?? null });
  assert.equal(response.status(), 201);
  const saved = commentFields((await response.json()) as Comment);
  evidence['http'] = http(response, saved, { body, parentId: parentId ?? null });
  assert.equal(saved.body, body);
  assert.equal(saved.parentId, parentId ?? null);
  return saved;
}

async function sessionGet<T>(session: MemberSession, fixture: Fixture, path: string) {
  // 用浏览器已登录的成员身份发起独立请求，读取服务端提交状态。
  const response = await session.page.request.get(fixture.base + path, {
    headers: {
      authorization: 'Bearer ' + session.accessToken,
      'x-daex-team': team.id,
      'x-daex-token': fixture.gate,
    },
    timeout: 7_000,
    maxRedirects: 0,
  });
  try {
    const status = response.status();
    assert.equal(status, 200, '登录成员 GET ' + path);
    return { method: 'GET', path, status, response: (await response.json()) as T };
  } finally {
    await response.dispose();
  }
}

async function readIssueAfterRefresh(session: MemberSession, fixture: Fixture, path: string) {
  await session.page.reload();
  const [issue, comments] = await Promise.all([
    sessionGet<Issue>(session, fixture, path),
    sessionGet<{ items: Comment[] }>(session, fixture, path + '/comments'),
  ]);
  const { items } = comments.response;
  return {
    issue: { ...issue, response: issueFields(issue.response) },
    comments: { ...comments, response: items.map(commentFields) },
    items,
  };
}

async function expandRootReplies(page: Page, rootId: string) {
  const group = thread(page)
    .locator('.comment-group')
    .filter({ has: page.getByTestId('comment-' + rootId) });
  const toggle = group.getByTestId('replies-' + rootId);
  await exp(toggle).toHaveAccessibleName('显示 1 条回复');
  await exp(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await exp(toggle).toHaveAttribute('aria-expanded', 'true');
  return group;
}

async function slowCommentIdentity(browser: Browser, fixture: Fixture) {
  const owner = await login(browser, fixture, fixture.owner);
  const page = owner.page;
  await openTeamList(page);
  await check(
    page,
    [
      'slow-comment-identity',
      '登录负责人 → 团队事项列表 → 事项详情',
      '延后真实账号响应，在等待中尝试键盘提交，再放行并写入评论',
      '等待中保留只读评论，禁止编辑或发送；放行真实身份后可正常写入',
    ],
    async (actual) => {
      const authPath = '**/api/auth/me';
      let releaseIdentity!: () => void;
      const pendingIdentity = new Promise<void>((resolve) => { releaseIdentity = resolve; });
      let responseHeld = false;
      await page.route(authPath, async (route) => {
        const response = await route.fetch();
        responseHeld = response.status() === 200;
        await pendingIdentity;
        await route.fulfill({ response });
      });
      try {
        await openIssue(page, names.primary);
        await exp.poll(() => responseHeld).toBe(true);
        await exp(thread(page).getByRole('status')).toContainText('正在加载评论账号');
        await exp(composer(page)).toBeDisabled();
        await exp(thread(page).getByRole('button', { name: '发送', exact: true })).toBeDisabled();
        await page.keyboard.press('Control+Enter');
        await exp(composer(page)).toHaveValue('');
        await thread(page).screenshot({ path: join(out, 'comment-identity-loading.png') });
      } finally {
        releaseIdentity();
        await page.unrouteAll({ behavior: 'wait' });
      }
      await exp(composer(page)).toBeEnabled();
      await composer(page).fill(rootComment);
      const path = '/api/issues/' + fixture.primary.id + '/comments';
      const saved = await sendComment(
        page, path,
        () => thread(page).getByRole('button', { name: '发送', exact: true }).click(),
        actual,
      );
      assert.equal(saved.authorId, fixture.owner.id);
      await exp(page.getByTestId('comment-' + saved.id)).toContainText(rootComment);
      await exp(composer(page)).toHaveValue('');
      const visible = await sessionGet<{ items: Comment[] }>(owner, fixture, path);
      assert.equal(visible.response.items.filter((entry) => entry.body === rootComment).length, 1);
      actual['responseHeld'] = responseHeld;
    },
    true,
  );
}

async function issues(browser: Browser, fixture: Fixture) {
  const owner = await login(browser, fixture, fixture.owner);
  const member = await login(browser, fixture, fixture.member);
  const outsider = await login(browser, fixture, fixture.outsider);
  const a = owner.page;
  const b = member.page;
  const x = outsider.page;
  const path = '/api/issues/' + fixture.primary.id;
  let issueUrl = '';
  let root: Comment | undefined;
  let reply: Comment | undefined;
  await check(
    a,
    [
      '01-team-list',
      '登录页 → 团队 → 事项',
      '三个独立浏览器上下文提交登录表单，甲乙切到列表并打开甲事项',
      '同团队两位成员打开同一事项，乙以 Enter 打开',
    ],
    async (actual) => {
      actual['login'] = [owner.login, member.login, outsider.login];
      await openTeamList(a);
      await openTeamList(b);
      await openIssue(a, names.primary);
      issueUrl = a.url();
      await openIssue(b, names.primary, true);
      assert.equal(new URL(b.url()).hash, new URL(issueUrl).hash);
      actual['route'] = new URL(issueUrl).hash;
      await shownLabels(a, [names.initialLabel]);
      await exp(detail(a).getByRole('combobox', { name: '优先级' })).toHaveValue('none');
    },
  );
  await check(
    a,
    [
      '02-label-write',
      '团队事项甲 → 属性 → 标签',
      '展开按名称选择，搜索新增标签并用键盘选中',
      '显示两个标签名称，PATCH 带版本并读回两个标签 ID',
    ],
    async (actual) => {
      await detail(a).getByRole('button', { name: '按名称选择标签' }).click();
      const search = a.getByTestId('detail-label-search');
      await search.fill(names.addedLabel);
      const option = a.getByTestId('detail-label-option-' + labels.added);
      await exp(option).toHaveAccessibleName(new RegExp(names.addedLabel));
      await search.press('Enter');
      await exp(option).toBeChecked();
      const save = a
        .getByRole('dialog', { name: '选择标签' })
        .getByRole('button', { name: '保存' });
      const { saved } = await saveIssue(a, path, () => save.click(), actual);
      assert.deepEqual([...saved.labelIds].sort(), [labels.added, labels.initial]);
      await shownLabels(
        a,
        saved.labelIds.map((id) => (id === labels.initial ? names.initialLabel : names.addedLabel)),
      );
    },
  );
  await check(
    a,
    [
      '03-priority-write',
      '团队事项甲 → 属性 → 优先级',
      '选择高优先级，核对真实 PATCH 的提交版本，刷新详情并用同一会话发起 GET',
      'PATCH 和独立 GET 均为 high 且版本一致，刷新后详情控件显示高优先级',
    ],
    async (actual) => {
      const select = detail(a).getByRole('combobox', { name: '优先级' });
      const { saved, request } = await saveIssue(
        a,
        path,
        () => select.selectOption(priority),
        actual,
      );
      assert.equal(request.priority, priority);
      assert.equal(saved.priority, priority);
      await exp(select).toHaveValue(priority);
      await a.reload();
      const refreshed = await sessionGet<Issue>(owner, fixture, path);
      const committed = issueFields(refreshed.response);
      actual['read'] = { ...refreshed, response: committed };
      assert.equal(committed.id, saved.id);
      assert.equal(committed.priority, priority);
      assert.equal(committed.version, saved.version);
      await exp(select).toHaveValue(priority);
      actual['uiPriorityAfterRefresh'] = await select.inputValue();
    },
  );
  await check(
    a,
    [
      '04-root-comment',
      '甲 → 事项甲详情 → 评论',
      '填写中文评论，点击发送并读取真实响应',
      '根评论显示甲的名称，parentId 为空，输入框清空',
    ],
    async (actual) => {
      await composer(a).fill(rootComment);
      root = await sendComment(
        a,
        path + '/comments',
        () => thread(a).getByRole('button', { name: '发送', exact: true }).click(),
        actual,
      );
      assert.equal(root.authorId, fixture.owner.id);
      assert.equal(root.parentId, null);
      const comment = a.getByTestId('comment-' + root.id);
      await exp(comment).toContainText(fixture.owner.name);
      await exp(comment).toContainText(rootComment);
      await exp(composer(a)).toHaveValue('');
    },
    true,
  );
  await check(
    b,
    [
      '05-member-read',
      '乙 → 已打开的事项甲详情',
      '乙在独立会话刷新，等待事项和评论 GET 并核对界面',
      '乙读回高优先级、标签和甲的根评论，看不到甲评论的编辑入口',
    ],
    async (actual) => {
      const read = await readIssueAfterRefresh(member, fixture, path);
      actual['http'] = [read.issue, read.comments];
      const issue = read.issue.response;
      assert.deepEqual([...issue.labelIds].sort(), [labels.added, labels.initial]);
      assert.equal(issue.priority, priority);
      await shownLabels(
        b,
        issue.labelIds.map((id) => (id === labels.initial ? names.initialLabel : names.addedLabel)),
      );
      await exp(detail(b).getByRole('combobox', { name: '优先级' })).toHaveValue(priority);
      const item = read.items.find((comment) => comment.body === rootComment);
      assert.ok(item, 'GET 应读回甲的根评论');
      const comment = b.getByTestId('comment-' + item.id);
      await exp(comment).toContainText(fixture.owner.name);
      await exp(comment.getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
      root = item;
    },
  );
  await check(
    b,
    [
      '06-reply-write',
      '乙 → 事项甲详情 → 甲的根评论',
      '点击回复，输入中文并用 Ctrl+Enter 发送，再展开该根评论的回复',
      '请求和响应 parentId 均指向根评论，组内显示乙的名称和回复正文',
    ],
    async (actual) => {
      assert.ok(root, '发送回复依赖甲的根评论');
      const comment = b.getByTestId('comment-' + root.id);
      await comment.getByRole('button', { name: '回复', exact: true }).click();
      const editor = thread(b).getByRole('textbox', { name: /回复评论/ });
      await editor.fill(replyComment);
      reply = await sendComment(b, path + '/comments', () => editor.press('Control+Enter'), actual);
      assert.equal(reply.authorId, fixture.member.id);
      assert.equal(reply.parentId, root.id);
      const group = await expandRootReplies(b, root.id);
      const rendered = group.getByTestId('comment-' + reply.id);
      await exp(rendered).toBeVisible();
      await exp(rendered).toContainText(fixture.member.name);
      await exp(rendered).toContainText(replyComment);
      await exp(rendered.getByRole('button', { name: '回复', exact: true })).toHaveCount(0);
      actual['expandedRootId'] = root.id;
      actual['renderedReply'] = await rendered.innerText();
    },
  );
  await check(
    a,
    [
      '07-reply-read',
      '甲 → 已打开的事项甲详情 → 回复线程',
      '甲刷新并展开根评论的回复',
      'GET 包含正确 parentId，回复显示在根评论组内',
    ],
    async (actual) => {
      assert.ok(root && reply, '读回依赖已保存根评论及回复');
      const read = await readIssueAfterRefresh(owner, fixture, path);
      actual['http'] = read.comments;
      assert.deepEqual(
        read.items.map(({ id, parentId }) => [id, parentId]),
        [
          [root.id, null],
          [reply.id, root.id],
        ],
      );
      const group = await expandRootReplies(a, root.id);
      const rendered = group.getByTestId('comment-' + reply.id);
      await exp(rendered).toBeVisible();
      await exp(rendered).toContainText(fixture.member.name);
      await exp(rendered).toContainText(replyComment);
    },
    true,
  );
  await check(
    a,
    [
      '08-draft-isolation',
      '甲 → 团队事项列表 → 甲/乙事项',
      '在甲写草稿，切到乙写另一草稿，再按甲→乙重开并刷新乙',
      '两事项只显示各自草稿，乙刷新后仍保留，草稿未作为评论写入',
    ],
    async (actual) => {
      const draftA = '只属于事项甲的未发送草稿';
      const draftB = '只属于事项乙的未发送草稿';
      await composer(a).fill(draftA);
      await closeIssue(a);
      await openIssue(a, names.secondary);
      await exp(composer(a)).toHaveValue('');
      await composer(a).fill(draftB);
      await closeIssue(a);
      await openIssue(a, names.primary);
      await exp(composer(a)).toHaveValue(draftA);
      actual['primaryDraft'] = await composer(a).inputValue();
      await closeIssue(a);
      await openIssue(a, names.secondary);
      await exp(composer(a)).toHaveValue(draftB);
      const read = await readIssueAfterRefresh(
        owner,
        fixture,
        '/api/issues/' + fixture.secondary.id,
      );
      await exp(composer(a)).toHaveValue(draftB);
      assert.deepEqual(read.items, []);
      actual['secondaryDraftAfterRefresh'] = await composer(a).inputValue();
      actual['http'] = read.comments;
    },
  );
  await check(
    x,
    [
      '09-outsider-ui',
      '非成员 → 自己的团队 → 事项',
      '确认没有目标团队入口，再打开由甲从团队事项获得的详情地址',
      '目标列表和详情内容不出现，界面明确提示无权访问',
    ],
    async (actual) => {
      assert.ok(issueUrl, '应先通过正常团队入口取得详情地址');
      await exp(teamNav(x, team.id, 'issues')).toHaveCount(0);
      await x.goto(issueUrl);
      await exp(detail(x)).toHaveCount(0);
      await exp(listRow(x, names.primary)).toHaveCount(0);
      const denial = x.getByText(/无权|没有权限|无访问权|无法访问|访问受限|未找到|不可用/).first();
      await exp(denial).toBeVisible();
      actual['message'] = await denial.innerText();
    },
    true,
  );
  await check(
    x,
    [
      '10-outsider-http',
      '非成员浏览器会话 → 当前事项接口',
      '使用该用户的浏览器 JWT 读取事项和评论，并尝试更新优先级',
      '真实权限策略返回 403 或隐匿资源的 404，甲刷新后优先级和评论数量保持原值',
    ],
    async (actual) => {
      if (await detail(a).isVisible()) await closeIssue(a);
      await openIssue(a, names.primary);
      const before = await readIssueAfterRefresh(owner, fixture, path);
      const current = before.issue.response;
      const responses = await x.evaluate(
        async ({ path, token, teamId, version, gate }) => {
          const h = {
            'content-type': 'application/json',
            authorization: 'Bearer ' + token,
            'x-daex-team': teamId,
            'x-daex-token': gate,
          };
          const result = [];
          for (const [method, endpoint] of [
            ['GET', path],
            ['GET', path + '/comments'],
            ['PATCH', path],
          ]) {
            const response = await fetch(endpoint, {
              method,
              headers: h,
              ...(method === 'PATCH'
                ? { body: JSON.stringify({ priority: 'urgent', version }) }
                : {}),
            });
            const payload = await response.json();
            result.push({
              method,
              path: endpoint,
              status: response.status,
              errorCode: payload.error?.code,
            });
          }
          return result;
        },
        {
          path,
          token: outsider.accessToken,
          teamId: team.id,
          version: current.version,
          gate: fixture.gate,
        },
      );
      actual['http'] = responses;
      const read = await readIssueAfterRefresh(owner, fixture, path);
      actual['authorizedReadback'] = [read.issue, read.comments];
      for (const response of responses)
        assert.ok([403, 404].includes(response.status), JSON.stringify(response));
      assert.deepEqual(read.issue.response, before.issue.response);
      assert.deepEqual(read.items, before.items);
    },
  );
  return a;
}

async function openProject(page: Page) {
  const navToggle = page.getByRole('button', { name: '打开导航' });
  if (await navToggle.isVisible()) await navToggle.click();
  await teamNav(page, team.id, 'projects').click();
  const scrim = page.locator('#scrim.is-open');
  if (await scrim.isVisible()) await scrim.click({ position: { x: 375, y: 100 } });
  await page.locator('a.project-card').filter({ hasText: names.project }).click();
  await exp(page.getByRole('heading', { name: names.project, exact: true })).toBeVisible();
  await page.locator('button[data-tab="issues"]').click();
}

async function openState(section: Locator, expected: boolean) {
  await exp
    .poll(() => section.evaluate((node) => (node as HTMLDetailsElement).open))
    .toBe(expected);
}

async function textGeometry(locator: Locator) {
  await locator.scrollIntoViewIfNeeded();
  return locator.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const lines = [...range.getClientRects()].filter((rect) => rect.width > 0);
    const viewport = document.documentElement.clientWidth;
    const outside = lines.some((line) => line.left < -1 || line.right > viewport + 1);
    let clipped = false;
    for (
      let parent: Element | null = node;
      parent && parent !== document.body;
      parent = parent.parentElement
    ) {
      const css = getComputedStyle(parent);
      const box = parent.getBoundingClientRect();
      if (/hidden|clip/.test(css.overflowX)) {
        clipped ||= lines.some((line) => line.left < box.left - 1 || line.right > box.right + 1);
      }
      if (/hidden|clip/.test(css.overflowY)) {
        clipped ||= lines.some((line) => line.top < box.top - 1 || line.bottom > box.bottom + 1);
      }
    }
    return {
      text: node.textContent?.trim(),
      lines: lines.length,
      outside,
      clipped,
      viewport,
      documentWidth: document.documentElement.scrollWidth,
    };
  });
}

async function projectChecks(page: Page, fixture: Fixture) {
  if (await detail(page).isVisible()) await closeIssue(page);
  const projectPath = '/api/projects/' + fixture.project.id;
  const scope = page.locator('[data-project-issue-scope]');
  const list = page.locator('[data-project-issue-list]');
  const board = page.locator('[data-project-board]');
  const primaryCard = board.getByTestId('board-card-' + fixture.primary.id);
  const secondaryCard = board.getByTestId('board-card-' + fixture.secondary.id);
  const milestone = milestoneFilter(page, fixture.milestone.id);
  const empty = milestoneFilter(page, fixture.empty.id);
  const activity = side(page, 'activity');
  const progress = side(page, 'progress');
  const milestones = side(page, 'milestones');
  const sameUpdate = activity.locator('a[data-activity-update]').filter({ hasText: names.update });
  const historyPath = projectPath + '/progress-history';
  const historyResponse = (id: string) => (response: Response) =>
    match('GET', historyPath)(response) &&
    new URL(response.url()).searchParams.get('milestoneId') === id;

  await check(
    page,
    [
      '11-project-layouts',
      '团队导航 → 项目 → 长名称项目 → 问题',
      '选指定里程碑，切卡片→列表→卡片并刷新',
      '同一事项在两种布局可见，其他范围不出现，刷新保留范围和布局',
    ],
    async (actual) => {
      await openProject(page);
      const response = await actionResponse(page, historyResponse(fixture.milestone.id), () =>
        milestone.click(),
      );
      assert.equal(response.status(), 200);
      const { scopes } = (await response.json()) as History;
      const requested = scopes.find((item) => item.id === fixture.milestone.id);
      assert.ok(requested, '里程碑进度接口返回当前范围');
      actual['http'] = http(response, requested);
      await exp(milestone).toHaveAttribute('aria-pressed', 'true');
      await exp(scope).toHaveText(names.milestone + ' · 1');
      await projectLayout(page, 'board').click();
      await exp(primaryCard).toContainText(names.primary);
      await exp(secondaryCard).toHaveCount(0);
      await projectLayout(page, 'list').click();
      await exp(list.getByRole('link', { name: new RegExp(names.primary) })).toBeVisible();
      await exp(list.getByRole('link', { name: new RegExp(names.secondary) })).toBeHidden();
      await exp(board).toBeHidden();
      await projectLayout(page, 'board').click();
      await page.reload();
      await exp(primaryCard).toBeVisible();
      await exp(projectLayout(page, 'board')).toHaveAttribute('aria-pressed', 'true');
      await exp(milestone).toHaveAttribute('aria-pressed', 'true');
      actual['routeAfterRefresh'] = new URL(page.url()).hash;
    },
    true,
  );

  await check(
    page,
    [
      '12-chart-keyboard',
      '项目问题 → 指定里程碑 → 侧栏进度',
      '展开趋势明细并对照真实范围响应，用 Tab 移动日期点',
      '表格与 API 逐日一致，键盘可读到日期和计数，完成后重开时完成数回落',
    ],
    async (actual) => {
      const response = await actionResponse(page, historyResponse(fixture.milestone.id), () =>
        page.reload(),
      );
      assert.equal(response.status(), 200);
      const { scopes } = (await response.json()) as History;
      const range = scopes.find((item) => item.id === fixture.milestone.id);
      assert.ok(range);
      actual['http'] = http(response, range);
      const points = history(page).locator('button[data-role="point"]');
      await exp(points).toHaveCount(range.points.length);
      const [startedDay, doneDay, reopenedDay] = fixture.historyDates;
      const recent = range.points
        .filter((point) => fixture.historyDates.includes(point.date))
        .map(({ date, total, started, done }) => ({ date, total, started, done }));
      assert.deepEqual(recent, [
        { date: startedDay, total: 1, started: 1, done: 0 },
        { date: doneDay, total: 1, started: 0, done: 1 },
        { date: reopenedDay, total: 1, started: 1, done: 0 },
      ]);
      const start = range.points.findIndex((item) => item.date === startedDay);
      assert.ok(start >= 0);
      await points.nth(start).focus();
      await page.keyboard.press('Tab');
      await exp(points.nth(start + 1)).toBeFocused();
      const label = await points.nth(start + 1).getAttribute('aria-label');
      const tooltip = history(page).locator('[data-role="detail"]');
      await exp(tooltip).toContainText(doneDay!);
      await exp(tooltip).toContainText(/已完成\s*1/);
      assert.ok(label?.includes(doneDay!));
      actual['keyboard'] = { label, detail: await tooltip.innerText() };
      const table = history(page).locator('[data-role="table"]');
      await table.locator('summary').press('Enter');
      const rows = table.locator('tbody tr');
      await exp(rows).toHaveCount(range.points.length);
      const dom = await rows.evaluateAll((items) =>
        items.map((row) => [...row.children].slice(0, 4).map((cell) => cell.textContent?.trim())),
      );
      assert.deepEqual(
        dom,
        range.points.map(({ date, total, started, done }) => [
          date,
          String(total),
          String(started),
          String(done),
        ]),
      );
      actual['rows'] = dom;
    },
    true,
  );

  await check(
    page,
    [
      '13-empty-milestone',
      '项目问题 → 侧栏里程碑',
      '切换零事项里程碑，再切无里程碑并清除筛选',
      '空范围无事项与历史，选择「无里程碑」后「未分配」只含事项乙，清除后显示两条事项',
    ],
    async (actual) => {
      const response = await actionResponse(page, historyResponse(fixture.empty.id), () =>
        empty.click(),
      );
      assert.equal(response.status(), 200);
      const { scopes } = (await response.json()) as History;
      const range = scopes.find((item) => item.id === fixture.empty.id);
      actual['http'] = http(response, range);
      assert.deepEqual(range?.points, []);
      await exp(scope).toHaveText(names.empty + ' · 0');
      await exp(page.locator('[data-project-issue-empty]')).toHaveText('当前范围没有问题');
      await exp(page.locator('[data-project-issue-empty]')).toBeVisible();
      await exp(history(page)).toHaveAttribute('data-state', 'no-history');
      await exp(history(page).locator('.project-history-empty')).toBeVisible();
      await projectLayout(page, 'list').click();
      await exp(list).toBeHidden();
      actual['emptyScope'] = await scope.innerText();
      const unassigned = milestones.getByRole('button', {
        name: '无里程碑',
        exact: true,
      });
      await unassigned.click();
      await exp(unassigned).toHaveAttribute('aria-pressed', 'true');
      await exp(scope).toHaveText('未分配 · 1');
      await exp(list.getByRole('link')).toHaveCount(1);
      await exp(list.getByRole('link', { name: new RegExp(names.secondary) })).toBeVisible();
      await exp(list.getByRole('link', { name: new RegExp(names.primary) })).toBeHidden();
      actual['unassignedScope'] = await scope.innerText();
      await page.getByRole('button', { name: '清除筛选' }).click();
      await exp(unassigned).toHaveAttribute('aria-pressed', 'false');
      await exp(scope).toHaveText('全部问题 · 2');
      await exp(list.getByRole('link')).toHaveCount(2);
      await exp(list.getByRole('link', { name: new RegExp(names.primary) })).toBeVisible();
      await exp(list.getByRole('link', { name: new RegExp(names.secondary) })).toBeVisible();
      actual['clearedScope'] = await scope.innerText();
    },
  );

  await check(
    page,
    [
      '14-sidebar-collapse',
      '项目问题 → 右侧进度和动态',
      '分别通过键盘折叠和展开进度、动态',
      '一个区域折叠时另两个区域继续展开，原有控件可操作',
    ],
    async (actual) => {
      const progressSummary = progress.locator(':scope > summary');
      const activitySummary = activity.locator(':scope > summary');
      await openState(progress, true);
      await openState(activity, true);
      await progressSummary.press('Enter');
      await openState(progress, false);
      await openState(activity, true);
      await openState(milestones, true);
      await exp(sameUpdate).toBeVisible();
      actual['openAfterProgressCollapse'] = { progress: false, activity: true, milestones: true };
      await progressSummary.press('Enter');
      await openState(progress, true);
      await activitySummary.press('Enter');
      await openState(activity, false);
      await openState(progress, true);
      await openState(milestones, true);
      await exp(progress.locator('[data-project-progress-summary]')).toBeVisible();
      await exp(history(page).locator('button[data-role="point"]').first()).toBeVisible();
      actual['openAfterActivityCollapse'] = { progress: true, activity: false, milestones: true };
      await activitySummary.press('Enter');
      await openState(activity, true);
      await exp(sameUpdate).toBeVisible();
    },
    true,
  );

  await check(
    page,
    [
      '15-activity-link',
      '项目侧栏 → 动态摘要',
      '按 Enter 激活长中文摘要，核对原动态和返回入口',
      '稳定更新 ID 指向同一原记录，显示完整正文和作者，可返回动态列表',
    ],
    async (actual) => {
      await exp(sameUpdate).toBeVisible();
      const updateId = await sameUpdate.getAttribute('data-activity-update');
      assert.ok(updateId);
      await sameUpdate.press('Enter');
      const article = page.locator('article[data-update-id="' + updateId + '"]');
      await exp(article).toContainText(names.update);
      await exp(article).toContainText(fixture.owner.name);
      await exp(article).toHaveClass(/is-focused/);
      const route = new URL(page.url()).hash;
      assert.equal(new URLSearchParams(route.split('?')[1]).get('update'), updateId);
      actual['route'] = route;
      actual['updateId'] = updateId;
      await page.getByRole('link', { name: '返回项目动态' }).click();
      await exp(page.locator('[data-panel="updates"]')).toBeVisible();
      await exp(article).toBeVisible();
    },
  );

  for (const viewport of [desktop, narrow]) {
    await page.setViewportSize(viewport);
    await check(
      page,
      [
        '16-project-' + viewport.width,
        '团队项目 → 长名称项目 → 问题侧栏',
        '读取标题、里程碑和关键操作，点击指定与空里程碑、列表/卡片、进度明细与查看全部动态',
        '关键文字可读，目标可点击，文档不横向溢出',
      ],
      async (actual) => {
        await openProject(page);
        const heading = page.getByRole('heading', { name: names.project, exact: true });
        await milestone.click();
        await exp(scope).toHaveText(names.milestone + ' · 1');
        await empty.click();
        await exp(scope).toHaveText(names.empty + ' · 0');
        await milestone.click();
        await projectLayout(page, 'list').click();
        await exp(list.getByRole('link', { name: new RegExp(names.primary) })).toBeVisible();
        await projectLayout(page, 'board').click();
        await exp(primaryCard.getByRole('button', { name: names.primary })).toBeVisible();
        const summary = history(page).locator('[data-role="table"] > summary');
        await exp(summary).toBeVisible();
        await summary.click();
        await exp(history(page).locator('tbody tr').first()).toBeVisible();
        const allUpdates = activity.getByRole('button', { name: '查看全部动态' });
        const geometry = {
          title: await textGeometry(heading),
          milestone: await textGeometry(milestone.locator('.project-side-filter__name')),
          progressDetails: await textGeometry(summary),
          allUpdates: await textGeometry(allUpdates),
        };
        actual['geometry'] = geometry;
        await allUpdates.click();
        await exp(page.locator('[data-panel="updates"]')).toBeVisible();
        await exp(
          page.locator('[data-panel="updates"]').getByText(names.update, { exact: true }),
        ).toBeVisible();
        for (const [key, metric] of Object.entries(geometry)) {
          assert.ok(
            metric.lines > 0 && !metric.outside && !metric.clipped,
            key + ' 的文字超出可见区域',
          );
          assert.ok(metric.documentWidth <= metric.viewport, key + ' 处文档横向溢出');
        }
      },
      true,
    );
  }
  await check(
    page,
    [
      '18-page-exceptions',
      '上述浏览器会话',
      '检查 Playwright pageerror',
      '页面 JavaScript 无未捕获异常',
    ],
    async (actual) => {
      actual['pageErrors'] = pageErrors;
      assert.deepEqual(pageErrors, []);
    },
  );
}

async function integratedProjectChecks(browser: Browser, fixture: Fixture) {
  const owner = await login(browser, fixture, fixture.owner);
  const member = await login(browser, fixture, fixture.member);
  assert.ok(fixture.viewer && fixture.emptyProject);
  const viewer = await login(browser, fixture, fixture.viewer);
  const emptyProject = fixture.emptyProject;
  const project = {
    ...fixture,
    label: { id: labels.added, name: names.addedLabel },
    update: names.update,
  };
  const capture = (page: Page) => (name: string) =>
    page.screenshot({ path: join(out, name + '.png') });
  let written: Awaited<ReturnType<typeof writeFromProject>> | undefined;
  await check(
    owner.page,
    [
      'project-owner',
      '团队项目 → 指定里程碑 → 看板卡片',
      '更改标签和优先级，发送根评论，关闭后查看进度及动态',
      '写入成功，回到同一筛选和卡片焦点，进度明细与原动态可见',
    ],
    async (actual) => {
      written = await writeFromProject(owner.page, project, capture(owner.page));
      actual['result'] = written;
    },
    true,
  );
  await check(
    member.page,
    [
      'project-member',
      '另一会话 → 团队项目 → 指定里程碑 → 列表事项',
      '按 Enter 打开，刷新读回，Ctrl+Enter 回复，再从列表打开关闭',
      '读回属性和根评论，回复关联正确，焦点返回事项链接',
    ],
    async (actual) => {
      assert.ok(written, '依赖负责人路径写入成功');
      actual['result'] = await replyFromProject(
        member.page,
        project,
        written,
        capture(member.page),
      );
    },
    true,
  );
  await check(
    viewer.page,
    [
      'project-viewer',
      '只读身份 → 团队项目 → 列表事项',
      '读取详情，若优先级控件可用则尝试更改并刷新',
      '只读身份可见详情；更改入口禁用或写入返回 403，刷新后值和版本保持不变',
    ],
    async (actual) => {
      await projectIssue(viewer.page, project, 'list', true);
      const priorityControl = detail(viewer.page).getByRole('combobox', { name: '优先级' });
      const issuePath = '/api/issues/' + fixture.primary.id;
      const result = await sessionGet<Issue>(viewer, fixture, issuePath);
      assert.equal(result.status, 200);
      actual['directHttpRead'] = { status: result.status, version: result.response.version };
      if (await priorityControl.isEnabled()) {
        const denied = await actionResponse(viewer.page, match('PATCH', issuePath), () =>
          priorityControl.selectOption(result.response.priority === 'urgent' ? 'low' : 'urgent'),
        );
        assert.equal(denied.status(), 403);
        actual['uiWriteStatus'] = denied.status();
      } else {
        actual['uiWriteControl'] = 'disabled';
      }
      await viewer.page.reload();
      await exp(priorityControl).toHaveValue(result.response.priority);
      const refreshed = await sessionGet<Issue>(viewer, fixture, issuePath);
      assert.equal(refreshed.response.version, result.response.version);
    },
    true,
  );
  await check(
    owner.page,
    [
      'project-empty',
      '负责人 → 切换团队 → 另一团队项目',
      '切换团队，进入整个空项目并打开问题页',
      '另一团队项目无事项和历史',
    ],
    async (actual) => {
      const picker = owner.page.getByRole('combobox', { name: '切换团队' }).first();
      await picker.selectOption(otherTeam.id);
      await exp(picker).toHaveValue(otherTeam.id);
      await teamNav(owner.page, otherTeam.id, 'projects').click();
      await owner.page
        .locator('.projects-linear-row')
        .filter({ hasText: emptyProject.name })
        .click();
      await owner.page.locator('button[data-tab="issues"]').click();
      await exp(owner.page.locator('[data-project-issue-scope]')).toHaveText('全部问题 · 0');
      await exp(owner.page.locator('[data-project-issue-empty]')).toBeVisible();
      await exp(history(owner.page)).toHaveAttribute('data-state', 'no-history');
      await capture(owner.page)('project-empty');
      actual['emptyProject'] = emptyProject.name;
    },
    true,
  );
}

async function checkHttp(fixture: Fixture, evidence: Array<{ actor: string } & Http>) {
  const loginHeaders = { 'content-type': 'application/json', 'x-daex-token': fixture.gate };
  const loginApi = async (user: User) => {
    const response = await fetch(fixture.base + '/api/auth/login', {
      method: 'POST',
      headers: loginHeaders,
      body: JSON.stringify({ email: user.email, password: user.password }),
    });
    evidence.push({
      actor: user.role,
      method: 'POST',
      path: '/api/auth/login',
      status: response.status,
    });
    assert.equal(response.status, 200);
    const { tokens } = (await response.json()) as { tokens: { accessToken: string } };
    return {
      ...loginHeaders,
      authorization: 'Bearer ' + tokens.accessToken,
      'x-daex-team': team.id,
    };
  };
  const owner = await loginApi(fixture.owner);
  const member = await loginApi(fixture.member);
  const outsider = await loginApi(fixture.outsider);
  const issue = '/api/issues/' + fixture.primary.id;
  const comments = issue + '/comments';
  const project = '/api/projects/' + fixture.project.id;

  async function request<T>(
    actor: string,
    auth: Record<string, string>,
    method: string,
    path: string,
    status: number,
    fields: (value: T) => unknown,
    body?: object,
  ): Promise<T> {
    const response = await fetch(fixture.base + path, {
      method,
      headers: auth,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const result = (await response.json()) as T;
    const row: Http = { method, path, status: response.status, request: body };
    evidence.push({
      actor,
      ...row,
      response:
        response.status === status
          ? fields(result)
          : (result as { error?: { code?: string } }).error?.code,
    });
    assert.equal(response.status, status, actor + ' ' + method + ' ' + path);
    return result;
  }

  const original = await request('owner', owner, 'GET', issue, 200, issueFields);
  const patch = { version: original.version, priority, labelIds: [labels.initial, labels.added] };
  const saved = await request('owner', owner, 'PATCH', issue, 200, issueFields, patch);
  const persisted = await request('member', member, 'GET', issue, 200, issueFields);
  assert.equal(persisted.priority, priority);
  assert.deepEqual([...persisted.labelIds].sort(), [...patch.labelIds].sort());
  assert.deepEqual(issueFields(persisted), issueFields(saved));

  const first = await request('owner', owner, 'POST', comments, 201, commentFields, {
    body: 'HTTP 核查根评论',
  });
  const second = await request('member', member, 'POST', comments, 201, commentFields, {
    body: 'HTTP 核查二级回复',
    parentId: first.id,
  });
  const persistedComments = await request(
    'owner',
    owner,
    'GET',
    comments,
    200,
    (value: { items: Comment[] }) => value.items.map(commentFields),
  );
  assert.deepEqual(persistedComments.items.map(commentFields), [first, second].map(commentFields));
  assert.equal(first.authorId, fixture.owner.id);
  assert.equal(second.authorId, fixture.member.id);
  assert.equal(second.parentId, first.id);

  const denial = ({ error }: { error: { code: string } }) => error.code;
  await request('outsider', outsider, 'GET', issue, 403, denial);
  await request('outsider', outsider, 'GET', comments, 403, denial);
  await request('outsider', outsider, 'PATCH', issue, 403, denial, {
    version: saved.version,
    priority: 'urgent',
  });
  const after = await request('member', member, 'GET', issue, 200, issueFields);
  assert.deepEqual(issueFields(after), issueFields(persisted));

  const [firstDay, , lastDay] = fixture.historyDates;
  const historyQuery =
    project +
    '/progress-history?from=' +
    firstDay +
    '&to=' +
    lastDay +
    '&timezone=UTC&milestoneId=';
  for (const id of [fixture.milestone.id, fixture.empty.id]) {
    const history = await request(
      'member',
      member,
      'GET',
      historyQuery + id,
      200,
      (value: History) => value.scopes,
    );
    const scope = history.scopes.find((item) => item.id === id);
    assert.ok(scope);
    const done = scope.points.map((point) => point.done);
    assert.deepEqual(done, id === fixture.empty.id ? [] : [0, 1, 0]);
  }
}

async function main() {
  const baseline = commit();
  mkdirSync(out, { recursive: true });
  const report = () => {
    const counts = {
      passed: checks.filter((check) => check.status === 'passed').length,
      failed: checks.filter((check) => check.status === 'failed').length,
    };
    writeFileSync(
      join(out, 'browser-evidence.json'),
      JSON.stringify(
        {
          baseline,
          channel,
          browserVersion,
          node: process.version,
          viewports: [desktop, narrow],
          configuration:
            'loopback Fastify, fresh temporary SQLite, separate member and outsider browser contexts',
          counts: { ...counts, notRun: plannedBrowserChecks - checks.length },
          startupFailure,
          checks,
        },
        null,
        2,
      ) + '\n',
    );
    console.log(JSON.stringify({ ...counts, evidence: out }));
    if (counts.failed || startupFailure || checks.length !== plannedBrowserChecks)
      process.exitCode = 1;
  };
  let fixture: Fixture | undefined;
  let browser: Browser | undefined;
  const httpEvidence: Array<{ actor: string } & Http> = [];
  try {
    assert.ok(
      existsSync(join(root, 'apps/web/dist/index.html')),
      '先运行 pnpm --filter @daex/web build',
    );
    fixture = await startFixture({ projectFlow });
    if (httpOnly) {
      await checkHttp(fixture, httpEvidence);
      return;
    }
    const endpoint = process.env.UX08_CDP;
    if (endpoint) {
      const url = new URL(endpoint);
      assert.equal(url.protocol, 'http:');
      assert.equal(url.hostname, '127.0.0.1');
      browser = await chromium.connectOverCDP(endpoint);
    } else {
      browser = await chromium.launch({ channel, headless: process.env.UX08_HEADED !== '1' });
    }
    browserVersion = browser.version();
    if (slowIdentity) {
      await slowCommentIdentity(browser, fixture);
    } else if (projectFlow) {
      await integratedProjectChecks(browser, fixture);
    } else {
      const page = await issues(browser, fixture);
      await projectChecks(page, fixture);
    }
  } catch (error) {
    startupFailure = (error instanceof Error ? error.message : String(error)).split('\n')[0];
    console.error(startupFailure);
  } finally {
    try {
      await browser?.close();
    } finally {
      try {
        await fixture?.close();
      } finally {
        if (httpOnly) {
          const result = {
            baseline,
            node: process.version,
            error: startupFailure,
            http: httpEvidence,
          };
          writeFileSync(join(out, 'http-evidence.json'), JSON.stringify(result, null, 2) + '\n');
          console.log(JSON.stringify({ requests: httpEvidence.length, evidence: out }));
          if (startupFailure) process.exitCode = 1;
        } else {
          report();
        }
      }
    }
  }
}

await main();
