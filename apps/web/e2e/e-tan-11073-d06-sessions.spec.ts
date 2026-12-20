import { test, expect, type Page, type Route } from '@playwright/test';

/**
 * TAN-11073 (D06)：会话详情/运行侧栏真浏览器验收。
 *
 * 真实：Microsoft Edge + 本仓库服务 + 本地临时库（D06-01 用真实 API 读写）；
 * 模拟：D06-02..08 用 Playwright 固定响应构造断线、欠费、审批等分支，
 * 不冒充真实平台会话；所有凭据为占位值，输出不含 JWT / 平台凭据。
 */
const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token';
const headers = { 'x-daex-token': TOKEN };
const PLACEHOLDER_SECRET = 'd06-placeholder-secret-value';
const AGENT_ID = 'agent-d06';
const CONNECTION_ID = 'conn-d06';

interface MockState {
  session: Record<string, unknown>;
  runs: Array<Record<string, unknown>>;
  approvals: Array<Record<string, unknown>>;
  history: Array<Record<string, unknown>>;
  posts: Array<{ url: string; body: unknown }>;
  sessionFailures: number;
}

function baseState(): MockState {
  const now = new Date().toISOString();
  return {
    session: {
      id: CONNECTION_ID,
      agentId: AGENT_ID,
      agentName: 'D06 本地智能体',
      platformId: 'codex',
      deviceId: '本机-D06',
      cwd: '/tmp/daex-d06',
      accountRef: 'vault-ref-d06',
      sessionKey: 'session-d06',
      upstreamSessionId: 'upstream-d06',
      state: 'resumed',
      lastRunId: 'run-d06-a',
      lastJobId: 'job-d06-a',
      probeStatus: 'ready',
      probeDetail: '本地模拟探测通过',
      capabilities: { model: 'ready', mcp: 'ready', memory: 'unverified' },
      originalRun: {
        id: 'run-d06-a',
        issueId: 'issue-d06',
        state: 'running',
        exitCode: null,
        errorCode: null,
        errorMessage: null,
        startedAt: now,
        finishedAt: null,
        workdir: '/tmp/daex-d06',
      },
      recovery: { kind: 'ready', message: '已找到原任务与上游会话 ID。', actions: ['查看日志与结果'] },
    },
    runs: [
      {
        id: 'run-d06-a',
        issueId: 'issue-d06',
        agentId: AGENT_ID,
        state: 'running',
        exitCode: null,
        errorCode: null,
        errorMessage: null,
        log: '本地模拟运行日志',
        diff: null,
        startedAt: now,
        finishedAt: null,
        workdir: '/tmp/daex-d06',
      },
      {
        id: 'run-d06-b',
        issueId: 'issue-d06-b',
        agentId: AGENT_ID,
        state: 'running',
        exitCode: null,
        errorCode: null,
        errorMessage: null,
        log: '另一个运行的日志',
        diff: null,
        startedAt: now,
        finishedAt: null,
        workdir: '/tmp/daex-d06-b',
      },
    ],
    approvals: [
      {
        id: 'approval-d06',
        runId: 'run-d06-a',
        action: 'file.write',
        target: '/tmp/daex-d06/README.md',
        reason: '需要人工确认写入',
        status: 'pending',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    ],
    history: [
      { id: 'event-d06', runId: 'run-d06-a', jobId: 'job-d06-a', kind: 'resumed', detail: { mode: 'resume' }, createdAt: now },
    ],
    posts: [],
    sessionFailures: 0,
  };
}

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

function mockAgent(): Record<string, unknown> {
  return {
    id: AGENT_ID,
    name: 'D06 本地智能体',
    description: '本地 E2E 智能体',
    adapterType: 'codex',
    platformId: 'codex',
    command: 'codex',
    args: [],
    env: {},
    cwd: null,
    teamId: null,
    deviceId: '本机-D06',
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
  };
}

function jsonRoute(route: Route, body: unknown, status = 200): Promise<void> {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function installMocks(page: Page, state: MockState): Promise<void> {
  await page.route('**/api/agents', (route) => jsonRoute(route, { items: [mockAgent()] }));
  await page.route('**/api/agent-connections', (route) =>
    jsonRoute(route, {
      items: [
        {
          id: CONNECTION_ID,
          agentId: AGENT_ID,
          platformId: 'codex',
          deviceId: '本机-D06',
          accountRef: 'vault-ref-d06',
          sessionKey: 'session-d06',
          cwd: '/tmp/daex-d06',
          upstreamSessionId: 'upstream-d06',
          lastRunId: 'run-d06-a',
          lastJobId: 'job-d06-a',
          state: 'resumed',
          probeStatus: 'ready',
          probeDetail: '本地模拟探测通过',
          probedAt: new Date().toISOString(),
          capabilities: { model: 'ready', mcp: 'ready', memory: 'unverified' },
          agentName: 'D06 本地智能体',
          teamId: null,
          authorization: { accountRef: 'vault-ref-d06', configured: true },
        },
      ],
    }),
  );
  await page.route('**/api/agent-connections/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/api/agent-connections/', '');
    const [, action] = path.split('/');
    if (request.method() === 'POST') {
      let body: unknown;
      try {
        body = request.postDataJSON();
      } catch {
        body = {};
      }
      state.posts.push({ url: `${request.method()} ${new URL(request.url()).pathname}`, body });
      if (action === 'rebind') {
        state.session = { ...state.session, upstreamSessionId: (body as { upstreamSessionId?: string }).upstreamSessionId };
        state.session = {
          ...state.session,
          recovery: { kind: 'ready', message: '已重新绑定原会话。', actions: ['按原会话续接'] },
        };
      }
      if (action === 'resume-original') {
        state.session = { ...state.session, state: 'resumed' };
      }
      return jsonRoute(route, { ok: true });
    }
    if (action === 'session') {
      if (state.sessionFailures > 0) {
        state.sessionFailures -= 1;
        return jsonRoute(route, { error: { code: 'NOT_FOUND', message: '会话连接不存在或无权访问' } }, 404);
      }
      return jsonRoute(route, state.session);
    }
    if (action === 'history') return jsonRoute(route, { items: state.history });
    if (action === 'runs') return jsonRoute(route, { items: state.runs });
    return jsonRoute(route, { error: { code: 'NOT_FOUND', message: '未实现' } }, 404);
  });
  await page.route('**/api/runs/**', async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'POST') {
      let body: unknown;
      try {
        body = request.postDataJSON();
      } catch {
        body = {};
      }
      state.posts.push({ url: `${request.method()} ${pathname}`, body });
      const runId = pathname.split('/')[3];
      if (pathname.endsWith('/cancel')) {
        state.runs = state.runs.map((run) => (run.id === runId ? { ...run, state: 'canceled' } : run));
        return jsonRoute(route, { id: runId, state: 'canceled' });
      }
      if (pathname.endsWith('/approval')) {
        const decision = (body as { decision?: string }).decision ?? 'approved';
        state.approvals = state.approvals.map((item) => ({
          ...item,
          status: decision === 'rejected' ? 'rejected' : decision === 'session_allow' ? 'session_allow' : 'approved',
        }));
        return jsonRoute(route, { run: { id: runId, state: 'running' }, finalDecision: 'allow' });
      }
      return jsonRoute(route, { ok: true });
    }
    const runId = pathname.split('/')[3];
    const run = state.runs.find((item) => item.id === runId) ?? state.runs[0];
    if (pathname.endsWith('/events')) {
      return jsonRoute(route, {
        runId,
        events: [
          { seq: 1, type: 'status', payload: { status: 'running' }, at: new Date().toISOString() },
          { seq: 2, type: 'text', payload: { text: '本地模拟日志' }, at: new Date().toISOString() },
        ],
        lastSeq: 2,
      });
    }
    return jsonRoute(route, run ?? { error: { code: 'NOT_FOUND', message: 'run 不存在' } }, run ? 200 : 404);
  });
  await page.route('**/api/policy/approvals*', (route) => jsonRoute(route, { items: state.approvals }));
}

async function openRail(page: Page): Promise<void> {
  await page.goto('/#/agents');
  await expect(page.getByTestId('d03-workbench')).toBeVisible();
  await page.getByTestId('agent-connection-detail').first().click();
  await expect(page.getByTestId('d03-detail')).toBeVisible();
  await page.getByTestId('d06-open-session').click();
  await expect(page.getByTestId('d06-rail')).toBeVisible();
}

async function expectNoOverflow(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.overflowX), { timeout: 5000 })
    .toBe('false');
}

test('D06-01 真实接口：会话详情、历史、回执可读且不含占位凭据', async ({ request }) => {
  const created = await request.post('/api/agents', {
    headers,
    data: { name: `d06-agent-${Date.now()}`, adapterType: 'codex', command: 'codex' },
  });
  expect(created.ok()).toBeTruthy();
  const agent = (await created.json()) as { id: string };

  const saved = await request.post('/api/agent-connections/wizard', {
    headers,
    data: {
      agentId: agent.id,
      platformId: 'codex',
      mode: 'local',
      deviceId: '本机-D06-真实',
      sessionKey: 'd06-real-session',
      scope: 'personal',
      credential: PLACEHOLDER_SECRET,
    },
  });
  expect(saved.status()).toBe(201);
  const connection = (await saved.json()) as { id: string };
  const serialized = await saved.text();
  expect(serialized.includes(PLACEHOLDER_SECRET)).toBeFalsy();

  try {
    const session = await request.get(`/api/agent-connections/${connection.id}/session`, { headers });
    expect(session.status()).toBe(200);
    const body = (await session.json()) as Record<string, unknown>;
    expect(body['deviceId']).toBe('本机-D06-真实');
    expect(body['sessionKey']).toBe('d06-real-session');
    expect(body['originalRun']).toBeNull();
    expect((body['recovery'] as { kind: string }).kind).toBe('rebind-required');
    expect((await session.text()).includes(PLACEHOLDER_SECRET)).toBeFalsy();

    const history = await request.get(`/api/agent-connections/${connection.id}/history`, { headers });
    expect(history.status()).toBe(200);
    expect(Array.isArray(((await history.json()) as { items: unknown[] }).items)).toBeTruthy();
    const runs = await request.get(`/api/agent-connections/${connection.id}/runs`, { headers });
    expect(runs.status()).toBe(200);
    expect(((await runs.json()) as { items: unknown[] }).items).toEqual([]);
  } finally {
    await request.post('/api/dispatch/control', { headers, data: { scope: 'global', paused: false } });
  }
});

test('D06-02 详情：设备/cwd/会话 ID/回执/审批/日志/结果齐备', async ({ page }) => {
  await seedSession(page);
  await installMocks(page, baseState());
  await openRail(page);
  await expect(page.getByTestId('d06-rail')).toHaveAttribute('role', 'region');
  await expect(page.getByTestId('d06-identity-device')).toHaveText('本机-D06');
  await expect(page.getByTestId('d06-identity-cwd')).toHaveText('/tmp/daex-d06');
  await expect(page.getByTestId('d06-identity-session')).toHaveText('session-d06');
  await expect(page.getByTestId('d06-identity-upstream')).toHaveText('upstream-d06');
  await expect(page.getByTestId('d06-identity-receipt')).toContainText('run-d06-a');
  await expect(page.getByTestId('d06-original-run')).toContainText('run-d06-a');
  await expect(page.getByTestId('d06-approvals')).toContainText('file.write');
  await expect(page.getByTestId('d06-events')).toContainText('本地模拟日志');
  await expect(page.getByTestId('d06-history')).toContainText('resumed');
  await expect(page.getByTestId('d06-result')).toContainText('running');
  await page.screenshot({ path: 'docs/acceptance/screenshots/TAN-11073-1440.png', fullPage: true });
});

test('D06-03 取消只影响当前 run，不误伤另一个运行', async ({ page }) => {
  await seedSession(page);
  const state = baseState();
  await installMocks(page, state);
  await openRail(page);
  await expect(page.getByTestId('d06-run')).toHaveCount(2);
  await page.getByTestId('d06-run').filter({ hasText: 'run-d06-a' }).click();
  await page.getByTestId('d06-run-cancel').click();
  await expect(page.getByTestId('d06-notice')).toContainText('取消当前运行已完成');
  expect(state.posts.filter((post) => post.url === 'POST /api/runs/run-d06-a/cancel')).toHaveLength(1);
  expect(state.posts.some((post) => post.url.includes('/api/runs/run-d06-b/cancel'))).toBeFalsy();
  expect(state.posts.some((post) => post.url.includes('/api/agents/agent-d06/stop'))).toBeFalsy();
  await expect(page.getByTestId('d06-run').filter({ hasText: 'run-d06-a' })).toContainText('canceled');
  await expect(page.getByTestId('d06-run').filter({ hasText: 'run-d06-b' })).toContainText('running');
});

test('D06-04 审批：批准请求带上 approvalId 并刷新审批状态', async ({ page }) => {
  await seedSession(page);
  const state = baseState();
  await installMocks(page, state);
  await openRail(page);
  await page.getByTestId('d06-approve').click();
  await expect(page.getByTestId('d06-notice')).toContainText('提交审批已完成');
  expect(state.posts).toContainEqual({
    url: 'POST /api/runs/run-d06-a/approval',
    body: { decision: 'approved', approvalId: 'approval-d06' },
  });
  await expect(page.getByTestId('d06-approvals')).toContainText('approved');
});

test('D06-05 断线/找不到：查原任务 + 显式重绑，不新建同名会话', async ({ page }) => {
  await seedSession(page);
  const state = baseState();
  state.session = {
    ...state.session,
    upstreamSessionId: null,
    originalRun: null,
    recovery: {
      kind: 'run-missing',
      message: '未找到原任务；断线时请先查原任务，不要另开会话。',
      actions: ['点「查找原任务」重新查询', '仍找不到时重新绑定原会话'],
    },
  };
  await installMocks(page, state);
  await openRail(page);
  await expect(page.getByTestId('d06-recovery')).toHaveAttribute('data-kind', 'run-missing');
  await page.getByTestId('d06-lookup').click();
  await expect(page.getByTestId('d06-notice')).toContainText('查找原任务已完成');
  await page.getByTestId('d06-rebind-toggle').click();
  await page.getByTestId('d06-rebind-input').fill('upstream-recovered-d06');
  await page.getByTestId('d06-rebind-submit').click();
  await expect(page.getByTestId('d06-identity-upstream')).toHaveText('upstream-recovered-d06');
  expect(state.posts).toContainEqual({
    url: 'POST /api/agent-connections/conn-d06/rebind',
    body: { upstreamSessionId: 'upstream-recovered-d06' },
  });
  expect(state.posts.some((post) => post.url.includes('/wizard'))).toBeFalsy();
});

test('D06-06 欠费：明确额度操作并按原会话续接，不新建会话', async ({ page }) => {
  await seedSession(page);
  const state = baseState();
  state.session = {
    ...state.session,
    originalRun: { ...(state.session.originalRun as Record<string, unknown>), state: 'failed', errorCode: 'BUDGET_EXCEEDED', errorMessage: '额度不足' },
    recovery: {
      kind: 'quota-exhausted',
      message: '原任务因额度或欠费中断。请补足额度后按原会话恢复。',
      actions: ['前往模型连接/密钥设置补充额度或切换可用模型', '回到会话侧栏点「按原会话续接」，不会新建会话'],
    },
  };
  await installMocks(page, state);
  await openRail(page);
  await expect(page.getByTestId('d06-recovery')).toHaveAttribute('data-kind', 'quota-exhausted');
  await expect(page.getByTestId('d06-recovery')).toContainText('补充额度');
  await page.getByTestId('d06-quota-link').click();
  await expect(page).toHaveURL(/#\/settings\/providers/);
  await page.goBack();
  await expect(page.getByTestId('d03-workbench')).toBeVisible();
  await page.getByTestId('agent-connection-detail').first().click();
  await page.getByTestId('d06-open-session').click();
  await expect(page.getByTestId('d06-rail')).toBeVisible();
  await page.getByTestId('d06-resume').click();
  await expect(page.getByTestId('d06-notice')).toContainText('按原会话续接已完成');
  expect(state.posts.some((post) => post.url === 'POST /api/agent-connections/conn-d06/resume-original')).toBeTruthy();
  expect(state.posts.some((post) => post.url.includes('/wizard'))).toBeFalsy();
  expect(state.posts.some((post) => post.url.includes('/api/issues/') && post.url.includes('/run'))).toBeFalsy();
});

test('D06-07 键盘与读屏：Tab/Enter 完成流程，Escape 归还焦点', async ({ page }) => {
  await seedSession(page);
  const state = baseState();
  await installMocks(page, state);
  await page.goto('/#/agents');
  const trigger = page.getByTestId('d06-open-session');
  await page.getByTestId('agent-connection-detail').first().click();
  await trigger.focus();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  const close = page.getByTestId('d06-rail-close');
  await expect(close).toBeFocused();
  await expect(page.getByTestId('d06-rail')).toHaveAttribute('aria-label', '会话与运行侧栏');
  await expect(page.getByTestId('d06-notice')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('d06-rail')).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

test('D06-08 错误恢复与窄屏：失败后可重试，390px 无横向溢出', async ({ page }) => {
  await seedSession(page);
  const state = baseState();
  state.sessionFailures = 1;
  await installMocks(page, state);
  await openRail(page);
  await expect(page.getByTestId('d06-rail-error')).toContainText('会话连接不存在');
  await page.getByTestId('d06-lookup').click();
  await expect(page.getByTestId('d06-session-facts')).toBeVisible();
  await expect(page.getByTestId('d06-rail-error')).toHaveCount(0);
  expect(state.posts.some((post) => post.url.includes('/wizard'))).toBeFalsy();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByTestId('d03-workbench')).toBeVisible();
  await page.getByTestId('agent-connection-detail').first().click();
  await page.getByTestId('d06-open-session').click();
  await expect(page.getByTestId('d06-rail')).toBeVisible();
  await expectNoOverflow(page);
  await page.getByTestId('d06-rail').scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'docs/acceptance/screenshots/TAN-11073-390.png' });
});
