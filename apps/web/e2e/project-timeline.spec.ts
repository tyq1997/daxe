import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { closeDatabase, openDatabase } from '../../server/src/db/client.ts';
import { hashPassword } from '../../server/src/modules/auth/password.ts';
import { signToken } from '../../server/src/modules/auth/tokens.ts';

/**
 * TAN-11018 返修：通过**正常项目列表入口**（#/projects → 时间线）验证日期保存链路。
 * 数据准备走 API/DB，所有被验收的交互都在真实浏览器 UI 上完成。
 * 无写权限用例需要 E2E_DB_DIR（scripts/e2e.mjs --serve 的临时库目录）来激活 viewer 账号。
 */
const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token';
const headers = { 'x-daex-token': TOKEN, 'content-type': 'application/json' };
const dbPath = process.env.E2E_DB_DIR ? join(process.env.E2E_DB_DIR, 'e2e.db') : '';

async function createProject(
  request: APIRequestContext,
  slug: string,
): Promise<{ id: string; name: string }> {
  const name = `时间线返修 ${slug}`;
  const created = await request.post('/api/projects', {
    headers,
    data: {
      name,
      slug,
      teamIds: ['team-e2e'],
      startAt: '2026-12-01T00:00:00.000Z',
      targetAt: '2026-12-04T00:00:00.000Z',
    },
  });
  expect(created.ok(), `创建项目失败：${created.status()} ${await created.text()}`).toBeTruthy();
  const body = (await created.json()) as { id: string };
  return { id: body.id, name };
}

/** 直接准备已验证用户 + 会话 + 团队角色，返回可用于 UI 的 JWT（数据准备，验收仍在 UI）。 */
async function createUser(email: string, role: 'admin' | 'viewer'): Promise<string> {
  const secret = process.env.DAEX_AUTH_SECRET;
  if (!secret) throw new Error('需要 DAEX_AUTH_SECRET 才能准备 E2E 用户');
  const userId = randomUUID();
  const sessionId = randomUUID();
  const at = new Date().toISOString();
  const jwt = signToken(
    { userId, sessionId, type: 'access', ttlSeconds: 3600 },
    secret,
  );
  const handle = openDatabase(dbPath);
  handle.sqlite.prepare(
    'INSERT INTO users (id,email,name,password_hash,email_verified,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
  ).run(userId, email, role === 'admin' ? 'Timeline Admin' : 'Timeline Viewer', await hashPassword('Passw0rd!'), 1, at, at);
  handle.sqlite.prepare(
    'INSERT INTO sessions (id,user_id,device_id,user_agent,ip,refresh_hash,created_at,last_seen_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run(sessionId, userId, null, null, null, randomUUID(), at, at, new Date(Date.now() + 3_600_000).toISOString());
  handle.sqlite.prepare(
    'INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)',
  ).run('team-e2e', userId, role, at, at);
  closeDatabase(handle);
  return jwt;
}

async function initPage(page: Page, accessToken: string): Promise<void> {
  await page.addInitScript(
    ({ token, jwt }) => {
      window.localStorage.setItem('daex.token', token);
      if (jwt) window.localStorage.setItem('daex.accessToken', jwt);
      window.localStorage.setItem('daex.onboarding.v1', JSON.stringify({
        step: 0, completed: true, skipped: true, updatedAt: new Date().toISOString(),
      }));
    },
    { token: TOKEN, jwt: accessToken },
  );
}

test('TAN-11018 返修：UI 保存日期 → 刷新后保留', async ({ page, request }) => {
  test.skip(!dbPath, '需要 E2E_DB_DIR 指向 e2e 临时库，以准备登录会话');
  const suffix = `${Date.now()}`;
  const jwt = await createUser(`timeline-admin-${suffix}@example.com`, 'admin');
  const project = await createProject(request, `timeline-save-${suffix}`);
  await initPage(page, jwt);

  await page.goto('/#/projects');
  await expect(page.locator(`.projects-linear-row[data-project-id="${project.id}"]`)).toBeVisible();
  await page.locator('[data-project-layout="timeline"]').click();

  const row = page.locator(`.projects-timeline-row[data-project-id="${project.id}"]`);
  await expect(row).toBeVisible();
  await row.locator('[data-edit-date]').click();
  await row.locator('[data-date-target]').fill('2026-12-06');
  await row.locator('[data-date-save]').click();

  await expect(page.locator('[data-timeline-status]')).toContainText('回读一致');
  await expect(row.locator('.projects-timeline-row__meta')).toContainText('2026-12-06');

  const saved = await request.get(`/api/projects/${project.id}`, { headers });
  expect((await saved.json() as { targetAt: string }).targetAt).toBe('2026-12-06T00:00:00.000Z');

  // 正常刷新：重新走 #/projects 列表 → 时间线，确认日期不是仅本地乐观草稿。
  await page.reload();
  await page.goto('/#/projects');
  await expect(page.locator(`.projects-linear-row[data-project-id="${project.id}"] [data-target-date]`)).toHaveText('2026-12-06');
  await page.locator('[data-project-layout="timeline"]').click();
  await expect(page.locator(`.projects-timeline-row[data-project-id="${project.id}"] .projects-timeline-row__meta`)).toContainText('2026-12-06');
});

test('TAN-11018 返修：无写权限用户在 UI 上看到只读反馈', async ({ page, request }) => {
  test.skip(!dbPath, '需要 E2E_DB_DIR 指向 e2e 临时库，以激活 viewer 账号');
  const suffix = `${Date.now()}`;
  const jwt = await createUser(`timeline-viewer-${suffix}@example.com`, 'viewer');
  const project = await createProject(request, `timeline-viewer-${suffix}`);

  // 服务端仍强制校验：viewer 直接写也必须被拒绝。
  const denied = await request.patch(`/api/projects/${project.id}`, {
    headers: { ...headers, authorization: `Bearer ${jwt}`, 'x-daex-team': 'team-e2e' },
    data: { version: 1, targetAt: '2026-12-09T00:00:00.000Z' },
  });
  expect(denied.status()).toBe(403);

  await initPage(page, jwt);
  await page.goto('/#/projects');
  const listRow = page.locator(`.projects-linear-row[data-project-id="${project.id}"]`);
  await expect(listRow).toBeVisible();
  await page.locator('[data-project-layout="timeline"]').click();

  const row = page.locator(`.projects-timeline-row[data-project-id="${project.id}"]`);
  await expect(row).toBeVisible();
  await expect(row.locator('[data-edit-date]')).toBeDisabled();
  await expect(row.locator('[data-edit-hint]')).toContainText('无日期编辑权限');
  await row.locator('[data-edit-hint]').click();
  await expect(page.locator('[data-timeline-status]')).toContainText('没有权限调整该项目的日期');
  await expect(row.locator('.projects-timeline-editor')).toHaveCount(0);
});
