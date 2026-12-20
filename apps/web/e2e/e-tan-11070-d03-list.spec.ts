import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * TAN-11070 (D03)：三页切换、筛选、连接详情与可恢复状态真浏览器验收。
 *
 * 真实接口：/api/agent-connections、/api/agents、/api/model-connections、/api/schedule/*；
 * 状态分支（401/429/断开/未验证/暂停）用 Playwright mock API 固定响应，所有断言
 * 与截图只含本机占位 token，不含 JWT、平台凭据或生产地址。
 */
const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token';
const headers = { 'x-daex-token': TOKEN };
const SHOT_DIR = fileURLToPath(new URL('../../../docs/acceptance/screenshots/', import.meta.url));

async function seedSession(page: Page): Promise<void> {
  await page.addInitScript((token: string) => {
    window.localStorage.setItem('daex.token', token);
    window.localStorage.setItem('daex.skipAuth', '1');
    window.localStorage.setItem(
      'daex.onboarding.v1',
      JSON.stringify({ step: 0, completed: true, skipped: true, updatedAt: new Date().toISOString() }),
    );
    window.localStorage.removeItem('daex.currentTeamId');
    window.localStorage.removeItem('daex.runRail.open');
  }, TOKEN);
}

async function mockJson(
  page: Page,
  pattern: string,
  body: unknown,
  status = 200,
): Promise<void> {
  await page.route(pattern, (route) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }),
  );
}

function mockAgent(id: string, name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name,
    description: '本地 E2E 智能体',
    adapterType: 'codex',
    platformId: 'codex',
    command: process.execPath,
    args: [],
    env: {},
    cwd: null,
    teamId: null,
    deviceId: '本机-01',
    scope: 'local',
    enabled: true,
    models: ['gpt-5-codex'],
    modelRef: 'gpt-5-codex',
    health: 'connected',
    healthDetail: null,
    lastHeartbeatAt: new Date().toISOString(),
    maxConcurrentRuns: 1,
    autoProcessMode: 'off',
    autoProcessLabels: [],
    envKeys: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    version: 1,
    ...overrides,
  };
}

function mockConnection(id: string, agentId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    agentId,
    platformId: 'codex',
    deviceId: '本机-01',
    accountRef: `vault-ref-${id}`,
    sessionKey: `session-${id}`,
    state: 'loaded',
    probeStatus: 'ready',
    probeDetail: '本地模拟探测通过',
    probedAt: new Date().toISOString(),
    capabilities: { model: 'ready', mcp: 'ready', memory: 'unverified' },
    agentName: '本地 E2E 智能体',
    teamId: null,
    authorization: { accountRef: `vault-ref-${id}`, configured: true },
    ...overrides,
  };
}

async function expectNoOverflow(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.overflowX), { timeout: 5000 })
    .toBe('false');
}

test('D03-01 真实接口冒烟：只读连接列表可用且不含凭据字段', async ({ request }) => {
  const response = await request.get('/api/agent-connections', { headers });
  expect(response.status(), '只读列表应为 200').toBe(200);
  const body = (await response.json()) as { items?: unknown[] };
  expect(Array.isArray(body.items)).toBeTruthy();
  const text = JSON.stringify(body);
  for (const forbidden of ['credential', 'secret', 'authorizationheader', 'bearer ']) {
    expect(text.toLocaleLowerCase().includes(forbidden), `响应不应包含 ${forbidden}`).toBeFalsy();
  }
  const forbiddenWrite = await request.post('/api/agent-connections', { headers, data: {} });
  expect(forbiddenWrite.status(), '不应提供写接口').toBe(404);
  const noJwtTeam = await request.get('/api/agent-connections', {
    headers: { ...headers, 'x-daex-team': 'team-e2e' },
  });
  expect(noJwtTeam.status(), '团队头无 JWT 必须 401').toBe(401);
});

test('旧模型连接和调度链接均回到智能体工作台', async ({ page }) => {
  await seedSession(page);
  await mockJson(page, '**/api/**', { items: [] });
  await mockJson(page, '**/api/agents', { items: [mockAgent('a', '测试智能体')] });
  await mockJson(page, '**/api/agent-connections', { items: [] });
  const removedRequests: string[] = [];
  page.on('request', (request) => {
    if (/\/api\/(model-connections|schedule\/|dispatch\/)/.test(request.url())) removedRequests.push(request.url());
  });
  for (const view of ['models', 'dispatch']) {
    await page.goto('/#/agents?view=' + view);
    await expect(page.getByTestId('agent-card')).toHaveCount(1);
    await expect(page.getByRole('link', { name: /^(模型连接|调度)$/ })).toHaveCount(0);
    await expect(page.getByTestId('d03-workbench')).toHaveAttribute('data-view', 'agents');
  }
  expect(removedRequests).toEqual([]);
});

test('D03-03 智能体列表：连接详情展示平台/设备/授权/模型/scope', async ({ page }) => {
  await seedSession(page);
  await mockJson(page, '**/api/agents', {
    items: [mockAgent('d03-agent-1', 'D03-详情智能体')],
  });
  await mockJson(page, '**/api/agent-connections', {
    items: [mockConnection('d03-conn-1', 'd03-agent-1')],
  });
  await page.goto('/#/agents');
  await expect(page.getByTestId('agent-card')).toHaveCount(1);
  await page.getByTestId('agent-connection-detail').click();
  const facts = page.getByTestId('d03-facts');
  await expect(facts).toContainText('平台');
  await expect(facts).toContainText('codex');
  await expect(facts).toContainText('连接设备');
  await expect(facts).toContainText('本机-01');
  await expect(facts).toContainText('授权');
  await expect(facts).toContainText('vault-re');
  await expect(facts).toContainText('模型');
  await expect(facts).toContainText('gpt-5-codex');
  await expect(facts).toContainText('scope');
  await expect(facts).toContainText('个人');
});

test('D03-04 初始空态与筛选空态可恢复', async ({ page }) => {
  await seedSession(page);
  await mockJson(page, '**/api/agents', { items: [] });
  await mockJson(page, '**/api/agent-connections', { items: [] });
  await page.goto('/#/agents');
  await expect(page.getByTestId('d03-empty')).toBeVisible();

  await page.unroute('**/api/agents');
  await page.unroute('**/api/agent-connections');
  await mockJson(page, '**/api/agents', {
    items: [mockAgent('d03-agent-filter', 'D03-筛选智能体')],
  });
  await mockJson(page, '**/api/agent-connections', { items: [] });
  await page.reload();
  await expect(page.getByTestId('agent-card')).toHaveCount(1);
  await page.getByTestId('d03-search').fill('不存在的名称');
  await expect(page.getByTestId('d03-filter-empty')).toBeVisible();
  await page.getByTestId('d03-clear-filters-empty').click();
  await expect(page.getByTestId('agent-card')).toHaveCount(1);
});

test('D03-05 断开与未验证状态有独立标记和恢复入口', async ({ page }) => {
  await seedSession(page);
  await mockJson(page, '**/api/agents', {
    items: [
      mockAgent('d03-unverified', 'D03-未验证'),
      mockAgent('d03-disconnected', 'D03-已断开'),
    ],
  });
  await mockJson(page, '**/api/agent-connections', {
    items: [
      mockConnection('d03-conn-unverified', 'd03-unverified', {
        probeStatus: 'unverified',
        probedAt: null,
        state: 'new',
      }),
      mockConnection('d03-conn-disconnected', 'd03-disconnected', { state: 'canceled' }),
    ],
  });
  let probed = 0;
  await page.route('**/api/agents/*/probe', (route) => {
    probed += 1;
    void route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('/#/agents');
  await page.getByTestId('d03-status').selectOption('未验证');
  await expect(page.getByTestId('agent-card')).toHaveCount(1);
  await page.locator('[data-testid="agent-connection-detail"][data-detail-agent-id="d03-unverified"]').click();
  await expect(page.getByTestId('d03-detail')).toContainText('未验证');
  await page.getByTestId('d03-recover').click();
  await expect.poll(() => probed).toBeGreaterThan(0);
  await page.getByTestId('d03-detail-close').click();
  await page.getByTestId('d03-status').selectOption('已断开');
  await expect(page.getByTestId('agent-card')).toHaveCount(1);
  await page.locator('[data-testid="agent-connection-detail"][data-detail-agent-id="d03-disconnected"]').click();
  await expect(page.getByTestId('d03-detail')).toContainText('已断开');
  await expect(page.getByTestId('d03-recover')).toBeVisible();
});

test('D03-07 401 状态：独立提示、重新登录与重试可恢复', async ({ page }) => {
  await seedSession(page);
  let attempts = 0;
  await page.route('**/api/agent-connections', (route) => {
    attempts += 1;
    if (attempts === 1) {
      void route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'UNAUTHORIZED', message: '登录状态已失效' } }),
      });
      return;
    }
    void route.fulfill({ status: 200, contentType: 'application/json', body: '{"items":[]}' });
  });
  await page.goto('/#/agents');
  await expect(page.getByTestId('d03-401')).toContainText('401');
  await expect(page.getByTestId('d03-401').getByRole('link', { name: '重新登录' })).toBeVisible();
  await page.getByTestId('d03-retry').click();
  await expect(page.getByTestId('d03-401')).toBeHidden();
  await expect(page.getByTestId('d03-workbench')).toBeVisible();
  await expect(page.getByTestId('d03-loading')).toBeHidden();
});

test('D03-08 429 状态：独立提示与重试可恢复', async ({ page }) => {
  await seedSession(page);
  await mockJson(page, '**/api/agent-connections', { items: [] });
  let attempts = 0;
  await page.route('**/api/agents', (route) => {
    attempts += 1;
    if (attempts <= 3) {
      void route.fulfill({
        status: 429,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'RATE_LIMITED', message: '上游限流，请稍后再试' } }),
      });
      return;
    }
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: [mockAgent('a-retry', '重试智能体')] }),
    });
  });
  await page.goto('/#/agents');
  await expect(page.getByTestId('d03-429')).toContainText('429');
  await page.getByTestId('d03-retry').click();
  await expect(page.getByTestId('agent-card')).toHaveCount(1);
});

test('D03-09 1440/390 宽度：三页布局无横向溢出并留存截图', async ({ page }) => {
  await seedSession(page);
  await mockJson(page, '**/api/agent-connections', {
    items: [mockConnection('d03-shot-conn', 'd03-shot-agent')],
  });
  await mockJson(page, '**/api/agents', {
    items: [mockAgent('d03-shot-agent', 'D03-截图智能体')],
  });
  mkdirSync(SHOT_DIR, { recursive: true });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/#/agents');
    await expect(page.getByTestId('d03-workbench')).toBeVisible();
    await expect(page.getByRole('heading', { name: '页面渲染失败' })).toHaveCount(0);
    await expectNoOverflow(page);
    await page.getByTestId('agent-connection-detail').click();
    await expect(page.getByTestId('d03-detail')).toBeVisible();
    await expectNoOverflow(page);
    await page.screenshot({ path: `${SHOT_DIR}TAN-11070-${width}.png` });
  }
});

test('D03-10 真实数据回退：未 mock 的工作台可加载服务返回的连接列表', async ({ page, request }) => {
  const createdName = `D03-真实-${Date.now()}`;
  const created = await request.post('/api/agents', {
    headers,
    data: { name: createdName, adapterType: 'codex', command: process.execPath },
  });
  expect(created.status()).toBe(201);
  await seedSession(page);
  await page.goto('/#/agents');
  await expect(page.getByTestId('d03-workbench')).toBeVisible();
  await expect(page.getByTestId('d03-loading')).toBeHidden();
  await expect(page.getByTestId('d03-error')).toHaveCount(0);
  await expect(page.getByTestId('agent-card').filter({ hasText: createdName })).toHaveCount(1);
});

test('连接明细 503 时保留真实注册表和新建表单，键盘可单独重试', async ({ page, request }, testInfo) => {
  const { buildApp } = await import('../../server/src/app.ts');
  const dir = mkdtempSync(join(tmpdir(), 'daxe-agents-retry-'));
  const mail = new Map<string, string>();
  const app = buildApp({
    env: {
      NODE_ENV: 'production', AUTH_TOKEN: TOKEN, DAEX_AUTH_SECRET: randomUUID(), LOG_LEVEL: 'silent',
      DATA_DIR: dir, DAEX_DB_PATH: join(dir, 'test.db'), DAEX_MASTER_KEY_PATH: join(dir, 'master.key'),
      DAEX_WEB_DIST: fileURLToPath(new URL('../dist/', import.meta.url)),
    },
    auth: { mailer: {
      async sendPasswordReset() {},
      async sendEmailVerification(message) { mail.set(message.to, message.token); },
      async sendTeamInvite(message) { mail.set(message.to, message.token); },
    } },
  });
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const post = async (path: string, data: object, status: number, extraHeaders: Record<string, string> = {}) => {
      const response = await request.post(origin + '/api/' + path, { headers: { ...headers, ...extraHeaders }, data });
      expect(response.status(), path).toBe(status);
      return response.json();
    };
    const password = 'E2e-Agent-Retry-11115!';
    const memberEmail = 'member@example.test';
    for (const name of ['owner', 'member']) {
      const email = name + '@example.test';
      await post('auth/register/request-code', { email }, 200);
      await post('auth/register/complete', { name, email, password, code: mail.get(email) }, 201);
    }
    const login = await post('auth/login', { email: 'owner@example.test', password }, 200);
    const owner = { authorization: 'Bearer ' + login.tokens.accessToken };
    const member = await post('auth/login', { email: memberEmail, password }, 200);
    const invitee = { authorization: 'Bearer ' + member.tokens.accessToken };
    const teamA = await post('teams', { name: '设计团队', key: 'DES' }, 201, owner);
    const teamB = await post('teams', { name: '研究团队', key: 'RES' }, 201, owner);
    for (const team of [teamA, teamB]) {
      await post(`teams/${team.id}/invites`, { email: memberEmail, role: 'member' }, 201, { ...owner, 'x-daex-team': team.id });
      await post('teams/invites/accept', { token: mail.get(memberEmail) }, 200, invitee);
    }
    const teamOwner = { ...owner, 'x-daex-team': teamA.id };
    const { id } = await post('agents', {
      name: '连接恢复', teamId: teamA.id, adapterType: 'custom', command: 'node', enabled: false,
    }, 201, teamOwner);
    await page.goto(origin + '/#/login');
    await page.getByTestId('auth-email').fill(memberEmail);
    await page.getByTestId('auth-password').fill(password);
    await page.getByTestId('auth-submit').click();
    await expect(page).toHaveURL(/#\/issues$/);
    const path = '**/api/agent-connections';
    await mockJson(page, path, { error: { code: 'UNAVAILABLE', message: '连接服务暂不可用' } }, 503);
    await page.goto(origin + '/#/agents');
    const registryRead = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/agents'
      && r.request().method() === 'GET' && r.request().headers()['x-daex-team'] === teamA.id);
    await page.locator('#team-switcher-root select').selectOption(teamA.id);
    const registry = await registryRead;
    expect(registry.status()).toBe(200);
    expect((await registry.json()).items).toContainEqual(expect.objectContaining({ id, enabled: false }));
    const card = page.locator(`[data-testid="agent-card"][data-agent-id="${id}"]`);
    const region = page.getByRole('region', { name: '连接明细' });
    await expect(region).toContainText('连接服务暂不可用');
    await expect(card.getByTestId('status-badge')).toHaveText('已暂停');
    await card.getByTestId('agent-connection-detail').press('Enter');
    await expect(page.getByTestId('d03-facts')).toContainText('未知');
    await expect(page.getByTestId('d06-open-session')).toBeDisabled();

    await page.getByTestId('agent-create').press('Enter');
    const platform = page.getByTestId('agent-platform-select');
    await expect(platform).toBeFocused();
    await platform.selectOption('codex');
    const name = page.getByTestId('agent-form').getByRole('textbox', { name: '名称', exact: true });
    await name.fill('待保存的校对助手');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('agent-form')).toHaveCount(0);
    await expect(page.getByTestId('agent-create')).toBeFocused();
    const reads: string[] = [];
    page.on('request', (r) => reads.push(new URL(r.url()).pathname));
    await page.unroute(path);
    const recovered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/agent-connections');
    await region.getByRole('button', { name: '重试连接明细' }).press('Enter');
    expect((await recovered).status()).toBe(200);
    await expect(region).toHaveCount(0);
    await expect(page.getByRole('heading', { name: '智能体工作台' })).toBeFocused();
    await expect(card).toBeVisible();
    await expect(page.getByTestId('d03-facts')).toContainText('尚无 C01 会话绑定');
    expect(reads).not.toContain('/api/agents');

    await post(`agents/${id}/enabled`, { enabled: true }, 200, teamOwner);
    await mockJson(page, path, { error: { message: '连接服务暂不可用' } }, 503);
    await page.reload();
    await expect(region).toBeVisible();
    await card.getByTestId('agent-connection-detail').press('Enter');
    await expect(page.getByTestId('d03-detail').locator('.d03-pill')).toHaveText('连接状态未知');
    await page.setViewportSize({ width: 1440, height: 900 });
    const theme = page.locator('#theme-toggle');
    if (await page.locator('html').getAttribute('data-theme') !== 'light') await theme.click();
    await testInfo.attach('连接明细异常-宽屏亮色', { body: await page.screenshot(), contentType: 'image/png' });
    await theme.click();
    await page.setViewportSize({ width: 390, height: 844 });
    await testInfo.attach('连接明细异常-窄屏暗色', { body: await page.screenshot(), contentType: 'image/png' });
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
