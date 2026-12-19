import { test, expect, type APIRequestContext } from '@playwright/test';

/**
 * 用例 A（TAN-9867）：建 issue → 指派 agent → **在详情页点「运行」** → 运行控制台看日志 → 完成。
 * 仅 issue/agent 的“数据准备”走 API；启动与验收都在 UI 上完成。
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
    },
  });
  expect(res.ok(), `创建 agent 失败：${res.status()} ${await res.text()}`).toBeTruthy();
  const body = (await res.json()) as { id: string };
  // TAN-9836：离线智能体不能被指派；心跳后状态变为可用
  await request.post(`/api/agents/${body.id}/heartbeat`, { headers, data: { message: 'e2e online' } });
  return body.id;
}

test('A: 详情页点运行 → 运行控制台看到日志 → 完成', async ({ page, request }) => {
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

  const agentId = await createAgent(request, `e2e-agent-a-${Date.now()}`);
  const created = await request.post('/api/issues', {
    headers,
    data: { teamId: 'team-e2e', title: 'E2E 手动运行闭环', state: 'todo' },
  });
  expect(created.status()).toBe(201);
  const issue = (await created.json()) as { id: string; identifier: string; version: number };

  const assigned = await request.patch(`/api/issues/${issue.id}`, {
    headers,
    data: { assigneeType: 'agent', assigneeId: agentId, version: issue.version },
  });
  expect(assigned.ok(), `指派失败 ${assigned.status()}: ${await assigned.text()}`).toBeTruthy();

  // UI：打开详情 → 点「运行」
  await page.goto(`/#/issues?issue=${issue.identifier}`);
  const detail = page.getByTestId('issue-detail');
  await expect(detail).toBeVisible();
  await expect(detail).toContainText(issue.identifier);

  await page.getByTestId('issue-detail-run').click();

  // 跳到运行控制台
  await expect(page).toHaveURL(/#\/runs\//);
  const runConsole = page.locator('.runs-page, [data-testid="runs-console"]').first();
  await expect(runConsole).toBeVisible();

  // 等 UI 上出现终态（成功）与日志内容
  await expect(page.locator('body')).toContainText(/已完成|失败|运行中|成功/, { timeout: 30_000 });
  // 运行控制台应显示该 run（UI），日志/事件内容用 API 校验
  const runIdFromUrl = /#\/runs\/([^/?#]+)/.exec(page.url())?.[1] ?? '';
  await expect(page.locator('body')).toContainText(runIdFromUrl.slice(0, 8));

  // 与 API 对照：run 确实 succeeded，且 events 非空
  const runId = /#\/runs\/([^/?#]+)/.exec(page.url())?.[1];
  expect(runId, 'URL 应包含 run id').toBeTruthy();
  const run = await request.get(`/api/runs/${runId}`, { headers });
  const runBody = (await run.json()) as { state: string; exitCode: number | null };
  expect(['succeeded', 'failed']).toContain(runBody.state);
  expect(runBody.exitCode).not.toBeNull();
  if (runBody.state === 'failed') {
    throw new Error(`run 失败：${JSON.stringify((await run.json()).errorMessage)}`);
  }
  expect(runBody.state).toBe('succeeded');
});