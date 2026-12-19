import { test, expect, type Page } from '@playwright/test';

/**
 * TAN-11071 (D04)：添加连接向导真浏览器验收。
 *
 * 真实：本地 server + 临时 SQLite + vault 写入 + POST 保存 + 调度停用；
 * 模拟：GET 列表与上游测试响应（无真实平台账号/网关）；凭据为占位值。
 */
const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token';
const headers = { 'x-daex-token': TOKEN };
const MARKER = 'd04-e2e-placeholder-secret';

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

/** 只拦截 GET，保存请求必须走真实服务端。 */
async function mockGet(page: Page, pattern: string, body: unknown): Promise<void> {
  await page.route(pattern, (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      : route.continue(),
  );
}

async function mockEmptyLists(page: Page): Promise<void> {
  await mockGet(page, '**/api/agent-connections', { items: [] });
  await mockGet(page, '**/api/model-connections', { items: [] });
  await mockGet(page, '**/api/schedule/configs', { items: [] });
  await mockGet(page, '**/api/schedule/runs', { items: [] });
  await mockGet(page, '**/api/dispatch/status', { paused: false });
}

function capturePost(page: Page, path: string): { body: () => string; requestBody: () => string } {
  let responseBody = '';
  let requestBody = '';
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes(path)) {
      requestBody = request.postData() ?? '';
    }
  });
  page.on('response', (response) => {
    if (response.request().method() === 'POST' && response.url().includes(path)) {
      void response.text().then((text) => { responseBody = text; });
    }
  });
  return { body: () => responseBody, requestBody: () => requestBody };
}

async function expectFocus(page: Page, testId: string): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid')))
    .toBe(testId);
}

test('D04-01 模型服务端点保存凭据引用，未验证时停用调度', async ({ request }) => {
  const response = await request.post('/api/model-connections', {
    headers,
    data: {
      name: 'D04-E2E-模型网关', scope: 'personal', protocol: 'openai-compatible',
      baseUrl: 'https://api.example.test/v1', credential: MARKER,
      modelAliases: { default: 'placeholder-model' },
    },
  });
  expect(response.status()).toBe(201);
  expect(await response.text()).not.toContain(MARKER);
  const saved = await response.json() as {
    id: string; credentialRef: string; credential: { masked: string }; probe: { status: string }; scheduling: { paused: boolean };
  };
  expect(saved.credentialRef).toBeTruthy();
  expect(saved.credential.masked.endsWith(MARKER.slice(-4))).toBe(true);
  expect(saved.probe.status).toBe('untested');
  expect(saved.scheduling.paused).toBe(true);
  await request.post('/api/dispatch/control', { headers, data: { scope: 'global', paused: false } });
  await request.delete(`/api/model-connections/${saved.id}`, { headers });
});

test('D04-02 Agent 向导：绑定已有 Agent、不隐式创建、取消/返回与焦点归还', async ({ page, request }) => {
  await seedSession(page);
  const created = await request.post('/api/agents', {
    headers,
    data: { name: 'D04-E2E-Agent', adapterType: 'codex', command: process.execPath },
  });
  expect(created.status()).toBe(201);
  const agent = await created.json() as { id: string };
  await mockGet(page, '**/api/agents', {
    items: [{
      id: agent.id,
      name: 'D04-E2E-Agent',
      adapterType: 'codex',
      platformId: 'codex',
      deviceId: '本机-01',
      scope: 'local',
      enabled: true,
      health: 'connected',
      models: ['gpt-5-codex'],
      modelRef: 'gpt-5-codex',
      teamId: null,
    }],
  });
  await mockEmptyLists(page);
  const captured = capturePost(page, '/api/agent-connections/wizard');
  let agentCreateRequests = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/agents') agentCreateRequests += 1;
  });
  await page.route('**/api/agents/*/probe', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
  );

  await page.goto('/#/agents');
  await page.getByTestId('agent-card').filter({ hasText: 'D04-E2E-Agent' })
    .getByTestId('agent-connection-detail').click();
  const opener = page.getByRole('button', { name: '绑定现有会话' });
  await opener.press('Enter');
  await expectFocus(page, 'd04-session-key');
  await expect(page.getByTestId('d04-agent')).toHaveCount(0);
  await page.getByTestId('d04-mode').selectOption('cloud');
  await page.getByTestId('d04-session-key').fill('d04-e2e-session-cloud');
  await page.getByTestId('d04-credential').fill(MARKER);
  await page.getByTestId('d04-next').click();
  await expect(page.getByTestId('d04-review')).toContainText(agent.id);
  await page.getByTestId('d04-back').click();
  await expect(page.getByTestId('d04-session-key')).toHaveValue('d04-e2e-session-cloud');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('d04-dialog')).toHaveCount(0);
  await expect(opener).toBeFocused();
  expect(agentCreateRequests).toBe(0);

  await opener.press('Enter');
  await expect(page.getByTestId('d04-credential')).toBeEmpty();
  await page.getByTestId('d04-mode').selectOption('cloud');
  await page.getByTestId('d04-session-key').fill('d04-e2e-session-cloud');
  await page.getByTestId('d04-credential').fill(MARKER);
  await page.getByTestId('d04-test').click();
  await expect(page.getByTestId('d04-test-result')).toContainText('已提交连接探测');
  await page.getByTestId('d04-next').click();
  await expect(page.getByTestId('d04-review')).toContainText('云端');
  await page.getByTestId('d04-save').click();
  await expect(page.getByTestId('d04-result')).toBeVisible();
  await expect.poll(() => captured.body()).not.toBe('');
  expect(captured.body()).not.toContain(MARKER);
  expect(captured.requestBody()).toContain(MARKER);
  await expect(page.locator('body')).not.toContainText(MARKER);
  const saved = JSON.parse(captured.body()) as {
    id: string;
    credentialRef: string;
    masked: string;
    probeStatus: string;
    scheduling: { paused: boolean };
  };
  expect(saved.probeStatus).toBe('unverified');
  expect(saved.scheduling.paused).toBe(true);
  expect(saved.credentialRef).toBeTruthy();
  expect(saved.masked.endsWith(MARKER.slice(-4))).toBe(true);
  expect(agentCreateRequests).toBe(0, '向导不得隐式创建 Agent');
  const dispatch = await request.get('/api/dispatch/status', { headers });
  expect((await dispatch.json() as { paused: boolean }).paused).toBe(true);

  await page.getByTestId('d04-done').click();
  await expect(page.getByTestId('d04-dialog')).toHaveCount(0);
  await expectFocus(page, 'd04-add-connection');
  await request.post('/api/dispatch/control', { headers, data: { scope: 'global', paused: false } });
});
