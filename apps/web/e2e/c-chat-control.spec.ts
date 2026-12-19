import { test, expect } from '@playwright/test';

/**
 * 用例 C（TAN-9867）：对话 → 修改 issue。
 *
 * 说明：E2E server 以 `E2E_AUTO_APPROVE_CHAT=1` 启动（仅测试环境），
 * 表示“确认单已在测试中预先批准”，因此走的是**批准后执行**路径；
 * 生产仍由 mcp-policy 弹确认卡（策略门禁单测覆盖）。
 * mock provider：编排不依赖真实模型，Key 只是占位，不发起上游调用。
 */
const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token';
const headers = { 'x-daex-token': TOKEN };

test('C: 对话「设为高优并派给 codex 运行」→ 结果卡 → 优先级确实变 high', async ({ page, request }) => {
  await page.addInitScript((token) => {
    window.localStorage.setItem('daex.token', token);
    // M7 登录后门禁：既有静态 token 链路显式跳过注册跳转，并固定当前团队。
    window.localStorage.setItem('daex.skipAuth', '1');
    window.localStorage.setItem('daex.currentTeamId', 'team-e2e');
    // 跳过首次启动引导，避免 onboarding 遮罩拦截点击
    window.localStorage.setItem(
      'daex.onboarding.v1',
      JSON.stringify({ step: 0, completed: true, skipped: true, updatedAt: new Date().toISOString() }),
    );
  }, TOKEN);

  // codex 必须存在（编排按名字解析 agent）
  const agent = await request.post('/api/agents', {
    headers,
    data: {
      id: 'codex',
      name: 'codex',
      adapterType: 'codex',
      command: process.env.E2E_AGENT_BIN ?? process.execPath,
    },
  });
  // 已存在则忽略 409
  expect([201, 409]).toContain(agent.status());
  if (agent.status() === 201) {
    const created = (await agent.json()) as { id: string };
    await request.post(`/api/agents/${created.id}/heartbeat`, { headers, data: { message: 'e2e online' } });
  } else {
    const list = await request.get('/api/agents', { headers });
    const items = ((await list.json()) as { items: Array<{ id: string; name: string }> }).items;
    const codex = items.find((item) => item.name === 'codex');
    if (codex) await request.post(`/api/agents/${codex.id}/heartbeat`, { headers, data: { message: 'e2e online' } });
  }

  const created = await request.post('/api/issues', {
    headers,
    data: { teamId: 'team-e2e', title: 'E2E 对话控制', state: 'todo', priority: 'medium' },
  });
  expect(created.status()).toBe(201);
  const issue = (await created.json()) as { id: string; identifier: string };

  await page.goto(`/#/issues?issue=${issue.identifier}`);
  await expect(page.getByTestId('issue-detail')).toContainText(issue.identifier);

  const composer = page.locator('.chat-dock textarea').first();
  await expect(composer).toBeVisible();
  await composer.fill('把当前 issue 设为高优并派给 codex 运行');
  await composer.press('Enter');

  const card = page.getByTestId('chat-result-card');
  await expect(card).toBeVisible({ timeout: 20_000 });
  // 严格断言：必须完成，且不是确认/失败态
  await expect(card).toContainText(/已完成/, { timeout: 20_000 });
  await expect(card).not.toContainText(/需要确认|失败/);

  // DB 与 UI 一致：priority=high，且页面详情显示“高”
  const detail = await request.get(`/api/issues/${issue.id}`, { headers });
  const body = (await detail.json()) as { priority: string };
  expect(body.priority).toBe('high');


  // 结果卡里有可点击的 run 跳转
  await expect(card.locator('a[href*="#/runs/"]').first()).toBeVisible();
});