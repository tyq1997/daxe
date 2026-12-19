import { test, expect, type APIRequestContext } from '@playwright/test';

/**
 * 用例 B（TAN-9867）：开启自动处理 → 3 条 Todo 全部被消费成 run → 暂停后不再新增。
 * run 的启动由 dispatcher.tick 完成（引擎行为）；UI 断言运行控制台里 3 条 run 及终态。
 */
const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token';
const headers = { 'x-daex-token': TOKEN };

async function createAgent(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post('/api/agents', {
    headers,
    data: {
      name,
      adapterType: 'codex',
      command: process.env.E2E_AGENT_BIN ?? process.execPath,
      // 3 条并发消费需要容量 ≥3，否则第二条要等第一条结束才被 claim。
      maxConcurrentRuns: 3,
    },
  });
  expect(res.ok()).toBeTruthy();
  const created = (await res.json()) as { id: string };
  await request.post(`/api/agents/${created.id}/heartbeat`, { headers, data: { message: 'e2e online' } });
  return created.id;
}

test('B: 自动处理消费 3 条 Todo（UI 可见终态）→ 暂停后不再新增', async ({ page, request }) => {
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

  const agentId = await createAgent(request, `e2e-agent-b-${Date.now()}`);
  const mode = await request.put(`/api/agents/${agentId}/auto-mode`, {
    headers,
    data: { mode: 'all' },
  });
  expect(mode.ok(), `设置自动模式失败：${mode.status()} ${await mode.text()}`).toBeTruthy();

  const issueIds: string[] = [];
  const identifiers: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    const created = await request.post('/api/issues', {
      headers,
      data: {
        teamId: 'team-e2e',
        title: `E2E 自动处理 ${index + 1}`,
        state: 'todo',
        assigneeType: 'agent',
        assigneeId: agentId,
      },
    });
    expect(created.status(), `创建 issue 失败: ${await created.text()}`).toBe(201);
    const body = (await created.json()) as { id: string; identifier: string };
    issueIds.push(body.id);
    identifiers.push(body.identifier);
  }

  // 触发调度（tick 是服务端行为，无 UI 按钮；用例断言其结果在 UI 上可见）
  // 轮询触发 tick：容量释放/重试后继续领单，直到 3 条都有 run。
  await expect
    .poll(
      async () => {
        await request.post('/api/dispatch/tick', { headers, data: {} });
        const res = await request.get('/api/runs?limit=100', { headers });
        const body = (await res.json()) as { items: Array<{ issueId: string }> };
        return issueIds.filter((id) => body.items.some((run) => run.issueId === id)).length;
      },
      { timeout: 60_000, intervals: [500, 1_000] },
    )
    .toBe(3);

  // 3 条都应启动并跑到终态
  await expect
    .poll(
      async () => {
        const res = await request.get('/api/runs?limit=100', { headers });
        const body = (await res.json()) as { items: Array<{ issueId: string; state: string }> };
        return issueIds.filter((id) =>
          body.items.some((run) => run.issueId === id && ['succeeded', 'failed'].includes(run.state)),
        ).length;
      },
      { timeout: 45_000, intervals: [250, 500, 1_000] },
    )
    .toBe(3);

  // UI：运行控制台能看到这 3 条 run 且为已完成
  await page.goto('/#/runs');
  await expect(page.locator('body')).toContainText(/运行/, { timeout: 20_000 });
  const rows = page.locator('.runs-table tbody tr');
  await expect(rows.first()).toBeVisible();
  await expect.poll(async () => rows.count(), { timeout: 20_000 }).toBeGreaterThanOrEqual(3);
  await expect(page.locator('body')).toContainText(/成功|已完成|succeeded/);

  // 暂停该 agent：新 Todo 不再被消费
  const paused = await request.post('/api/dispatch/control', {
    headers,
    data: { scope: 'agent', refId: agentId, paused: true },
  });
  expect(paused.ok()).toBeTruthy();

  const created = await request.post('/api/issues', {
    headers,
    data: {
      teamId: 'team-e2e',
      title: 'E2E 暂停后不应派单',
      state: 'todo',
      assigneeType: 'agent',
      assigneeId: agentId,
    },
  });
  const pausedIssue = (await created.json()) as { id: string; identifier: string };

  await request.post('/api/dispatch/tick', { headers, data: {} });
  await page.waitForTimeout(1_000);

  const runsAfter = await request.get('/api/runs?limit=100', { headers });
  const runsAfterBody = (await runsAfter.json()) as { items: Array<{ issueId: string }> };
  expect(runsAfterBody.items.some((run) => run.issueId === pausedIssue.id)).toBe(false);

  // UI 仍能渲染运行列表（数据量断言以 API 为准，避免分页/其它用例干扰）
  await page.reload();
  await expect(page.locator('.runs-table tbody tr').first()).toBeVisible({ timeout: 20_000 });

  // 最终 API 复核：3 条都在终态，暂停后的第 4 条没有任何 run
  const finalRuns = await request.get('/api/runs?limit=100', { headers });
  const finalBody = (await finalRuns.json()) as { items: Array<{ issueId: string; state: string }> };
  for (const id of issueIds) {
    const run = finalBody.items.find((item) => item.issueId === id);
    expect(run, `issue ${id} 应有 run`).toBeTruthy();
    expect(['succeeded', 'failed']).toContain(run!.state);
  }
  expect(finalBody.items.some((item) => item.issueId === pausedIssue.id)).toBe(false);
  void identifiers;
});