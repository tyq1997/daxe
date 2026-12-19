import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

/** TAN-11067：第三方 Worker 示例的完整生命周期，只使用运行时随机占位凭据。 */
const placeholder = (prefix: string) => `${prefix}-${randomBytes(24).toString('hex')}`;

async function startExampleWork(t: TestContext) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  await once(child, 'spawn');
  return { child, exited };
}

test('TAN-11067：第三方 Worker 创建→运行→停止→撤销，受限 cwd 与授权失败可复现', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-c12-third-party-'));
  const path = join(dir, 'test.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  handle.sqlite
    .prepare("INSERT INTO teams (id, name, key) VALUES ('team-c12', 'C12', 'C12')")
    .run();
  handle.sqlite
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at)
       VALUES ('team-c12', 'local-user', 'owner', datetime('now'), datetime('now'))`,
    )
    .run();

  const app = buildApp({
    dbHandle: handle,
    env: {
      NODE_ENV: 'test',
      AUTH_TOKEN: 'test-dashboard-token',
      LOG_LEVEL: 'silent',
      ELECTRON_RUN_AS_NODE: '1',
      DAEX_DB_PATH: path,
      DAEX_HONCHO_BASE_URL: 'http://127.0.0.1:1',
    },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true });
  });

  const dashboard = { 'x-daex-token': 'test-dashboard-token' } as Record<string, string>;
  const post = (
    url: string,
    payload: Record<string, unknown> = {},
    headers: Record<string, string> = dashboard,
  ) => app.inject({ method: 'POST', url, headers, payload });
  const get = (url: string, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'GET', url, headers });

  // 1. 创建：运行接入模式与 MCP 工具通道分开写入 adapterConfig.runtime。
  const created = await post('/api/agents', {
    id: 'third-party-c12',
    name: '第三方 Worker 示例',
    teamId: 'team-c12',
    adapterType: 'external',
    autoProcessMode: 'assigned',
    adapterConfig: {
      runtime: { accessMode: 'authorized-worker', mcpChannel: 'bridge' },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.deepEqual(created.json().adapterConfig.runtime, {
    accessMode: 'authorized-worker',
    mcpChannel: 'bridge',
  });
  const capabilities = await get('/api/agents/third-party-c12/capabilities');
  assert.equal(capabilities.statusCode, 200, capabilities.body);
  assert.equal(capabilities.json().connection, 'worker');

  // 2. 授权：worker key + 真实设备配对接口（公钥为随机占位值）。
  const issued = await post('/api/agents/third-party-c12/worker-key');
  assert.equal(issued.statusCode, 200, issued.body);
  const workerHeaders = { authorization: `Bearer ${issued.json().token as string}` };
  const pairing = await post('/api/devices/pairing');
  assert.equal(pairing.statusCode, 201, pairing.body);
  const paired = await post('/api/devices/pair', {
    code: pairing.json().code as string,
    name: 'c12-fake-worker-device',
    publicKey: placeholder('pub'),
  });
  assert.equal(paired.statusCode, 201, paired.body);
  const device = { id: paired.json().device.id as string, token: paired.json().token as string };
  const accountRef = placeholder('acct');
  const registered = await post(
    '/api/agent-worker/register',
    {
      deviceId: device.id,
      deviceToken: device.token,
      accountRef,
      allowedDirs: ['/work/c12'],
      capabilities: ['mcp', 'dispatcher', 'honcho'],
      platformId: 'workbuddy',
      version: 'fake-worker-1',
    },
    workerHeaders,
  );
  assert.equal(registered.statusCode, 201, registered.body);
  const registrationId = registered.json().id as string;

  // 3. 受限 cwd：授权目录之外领取任务必须给出明确错误。
  const deniedCwd = await post(
    '/api/agent-worker/claim',
    { deviceId: device.id, cwd: '/work/other' },
    workerHeaders,
  );
  assert.equal(deniedCwd.statusCode, 403, deniedCwd.body);
  assert.equal(deniedCwd.json().error.details.kind, 'directory-not-allowed');

  handle.sqlite
    .prepare(
      `INSERT INTO issues (id, identifier, title, description, state, creator_type, creator_id, team_id)
       VALUES ('issue-c12', 'C12-1', '第三方 Worker 示例事项', 'desc', 'todo', 'user', 'test', 'team-c12')`,
    )
    .run();
  const assigned = await app.inject({
    method: 'PATCH',
    url: '/api/issues/issue-c12',
    headers: dashboard,
    payload: { version: 1, assigneeId: 'third-party-c12', assigneeType: 'agent' },
  });
  assert.equal(assigned.statusCode, 200, assigned.body);

  // 旁证 Worker：同一团队另一个 Agent + 设备，领取另一事项，验证定向取消不波及其它运行。
  const bystanderCreated = await post('/api/agents', {
    id: 'third-party-bystander', name: '旁证 Worker', teamId: 'team-c12',
    adapterType: 'external', autoProcessMode: 'assigned',
    adapterConfig: { runtime: { accessMode: 'authorized-worker', mcpChannel: 'bridge' } },
  });
  assert.equal(bystanderCreated.statusCode, 201, bystanderCreated.body);
  const bystanderKey = await post('/api/agents/third-party-bystander/worker-key');
  assert.equal(bystanderKey.statusCode, 200, bystanderKey.body);
  const bystanderHeaders = { authorization: `Bearer ${bystanderKey.json().token as string}` };
  const bystanderPairing = await post('/api/devices/pairing');
  const bystanderPaired = await post('/api/devices/pair', {
    code: bystanderPairing.json().code as string,
    name: 'c12-bystander-device', publicKey: placeholder('pub'),
  });
  assert.equal(bystanderPaired.statusCode, 201, bystanderPaired.body);
  const bystanderDevice = {
    id: bystanderPaired.json().device.id as string,
    token: bystanderPaired.json().token as string,
  };
  const bystanderReg = await post('/api/agent-worker/register', {
    deviceId: bystanderDevice.id, deviceToken: bystanderDevice.token,
    accountRef: placeholder('acct-bystander'), allowedDirs: ['/work/c12'],
    capabilities: ['mcp', 'dispatcher', 'honcho'], platformId: 'workbuddy', version: 'fake-worker-1',
  }, bystanderHeaders);
  assert.equal(bystanderReg.statusCode, 201, bystanderReg.body);
  handle.sqlite.prepare(
    `INSERT INTO issues (id, identifier, title, description, state, creator_type, creator_id, team_id)
     VALUES ('issue-c12-bystander', 'C12-2', '旁证事项', 'desc', 'todo', 'user', 'test', 'team-c12')`,
  ).run();
  const bystanderAssigned = await app.inject({
    method: 'PATCH', url: '/api/issues/issue-c12-bystander', headers: dashboard,
    payload: { version: 1, assigneeId: 'third-party-bystander', assigneeType: 'agent' },
  });
  assert.equal(bystanderAssigned.statusCode, 200, bystanderAssigned.body);
  const bystanderClaimed = await post(
    '/api/agent-worker/claim',
    { deviceId: bystanderDevice.id, cwd: '/work/c12' },
    bystanderHeaders,
  );
  assert.equal(bystanderClaimed.statusCode, 200, bystanderClaimed.body);
  const bystanderRunId = bystanderClaimed.json().task.runId as string;
  assert.notEqual(bystanderRunId, undefined);

  // 4. 运行：claim 创建真实 run。
  const claimed = await post(
    '/api/agent-worker/claim',
    { deviceId: device.id, cwd: '/work/c12' },
    workerHeaders,
  );
  assert.equal(claimed.statusCode, 200, claimed.body);
  const runId = claimed.json().task.runId as string;
  assert.ok(runId, 'claim 应返回真实 runId');

  const targetWork = await startExampleWork(t);
  const bystanderWork = await startExampleWork(t);

  // 5. 停止：runs/cancel 先把「取消指令」定向写到目标 run 的事件流，服务端状态落 canceled。
  const canceled = await post(`/api/runs/${runId}/cancel`);
  assert.equal(canceled.statusCode, 200, canceled.body);
  assert.equal(canceled.json().state, 'canceled');
  const cancelRequest = handle.sqlite
    .prepare("SELECT type, payload FROM run_events WHERE run_id = ? AND type = 'cancel_request'")
    .get(runId) as { type: string; payload: string } | undefined;
  assert.ok(cancelRequest, '目标 run 必须存在 cancel_request 事件（真实下发而非只改服务端状态）');
  assert.ok(JSON.parse(cancelRequest.payload).requestedAt, '取消指令带下发时间');

  // 6. 目标 Worker 通过既有 heartbeat 回执路径读到停止指令；旁证 Worker 不受影响。
  const targetHeartbeat = await post(
    '/api/agent-worker/heartbeat',
    { deviceId: device.id, cwd: '/work/c12', runId },
    workerHeaders,
  );
  assert.equal(targetHeartbeat.statusCode, 200, targetHeartbeat.body);
  assert.equal(targetHeartbeat.json().cancelRequested, true);
  assert.ok(targetHeartbeat.json().cancelRequestedAt);
  const bystanderHeartbeat = await post(
    '/api/agent-worker/heartbeat',
    { deviceId: bystanderDevice.id, cwd: '/work/c12', runId: bystanderRunId },
    bystanderHeaders,
  );
  assert.equal(bystanderHeartbeat.statusCode, 200, bystanderHeartbeat.body);
  assert.notEqual(bystanderHeartbeat.json().cancelRequested, true, '旁证运行不能被取消');

  if (targetHeartbeat.json().cancelRequested) {
    assert.equal(targetWork.child.kill(), true, '目标 Worker 收到取消后停止由它启动的工作进程');
    await targetWork.exited;
  }
  assert.equal(bystanderWork.child.exitCode, null, '旁证工作进程保持运行');
  assert.equal(bystanderWork.child.signalCode, null, '旁证工作进程没有收到停止信号');

  // 7. 目标工作进程退出后再确认取消；迟到结果不能改写终态。
  const ack = await post('/api/agent-worker/report', {
    deviceId: device.id, cwd: '/work/c12', runId, outcome: 'canceled', summary: '已收到取消并停止子进程',
  }, workerHeaders);
  assert.equal(ack.statusCode, 200, ack.body);
  assert.equal(ack.json().acknowledged, true);
  assert.equal(ack.json().late, false);
  const late = await post('/api/agent-worker/report', {
    deviceId: device.id, cwd: '/work/c12', runId, outcome: 'succeeded', summary: '停止后才完成的迟到结果',
  }, workerHeaders);
  assert.equal(late.statusCode, 200, late.body);
  assert.equal(late.json().late, true);
  const finalRun = handle.sqlite.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as { status: string };
  assert.equal(finalRun.status, 'canceled', '迟到结果不能把已取消的 run 改回 succeeded');
  const lateEvent = handle.sqlite
    .prepare("SELECT type FROM run_events WHERE run_id = ? AND type = 'late_result'")
    .get(runId) as { type: string } | undefined;
  assert.ok(lateEvent, '迟到结果必须留可追溯事件');
  const doneEvents = handle.sqlite
    .prepare("SELECT payload FROM run_events WHERE run_id = ? AND type = 'done' AND json_extract(payload, '$.acknowledged') = 1")
    .all(runId) as Array<{ payload: string }>;
  assert.equal(doneEvents.length, 1, '停止确认回执幂等，不重复落库');

  // 8. 旁证 Worker 正常回报成功，事项照常推进，证明另一运行未被中断。
  const bystanderReport = await post('/api/agent-worker/report', {
    deviceId: bystanderDevice.id, cwd: '/work/c12', runId: bystanderRunId,
    outcome: 'succeeded', summary: '旁证运行独立完成',
  }, bystanderHeaders);
  assert.equal(bystanderReport.statusCode, 200, bystanderReport.body);
  assert.equal(bystanderReport.json().late, undefined);
  const bystanderRun = handle.sqlite
    .prepare('SELECT status FROM runs WHERE id = ?').get(bystanderRunId) as { status: string };
  assert.equal(bystanderRun.status, 'succeeded');

  // 9. Worker 可见回执：取消指令与停止确认都落在注册事件历史里。
  const stopHistory = await get('/api/agent-worker/history', workerHeaders);
  assert.equal(stopHistory.statusCode, 200, stopHistory.body);
  const kinds = (stopHistory.json().items as Array<{ runId: string | null; kind: string }>)
    .filter((item) => item.runId === runId).map((item) => item.kind);
  assert.ok(kinds.includes('cancel_requested'), '历史应含取消指令回执');
  assert.ok(kinds.includes('task_canceled'), '历史应含停止确认回执');
  assert.ok(kinds.includes('task_late_report'), '历史应含迟到结果回执');

  // 10. 撤销：新任务被拒，历史仍可读。
  const bystanderRequestCount = handle.sqlite
    .prepare("SELECT COUNT(*) AS n FROM run_events WHERE run_id = ? AND type = 'cancel_request'")
    .get(bystanderRunId) as { n: number };
  assert.equal(bystanderRequestCount.n, 0, '旁证 run 不能有取消指令');
  const revoked = await post(`/api/agent-worker/registrations/${registrationId}/revoke`);
  assert.equal(revoked.statusCode, 200, revoked.body);
  assert.equal(revoked.json().status, 'revoked');
  const afterRevoke = await post(
    '/api/agent-worker/claim',
    { deviceId: device.id, cwd: '/work/c12' },
    workerHeaders,
  );
  assert.equal(afterRevoke.statusCode, 403, afterRevoke.body);
  assert.equal(afterRevoke.json().error.details.kind, 'worker-revoked');
  const history = await get('/api/agent-worker/history', workerHeaders);
  assert.equal(history.statusCode, 200, history.body);
  assert.ok(
    history.json().items.some((item: { runId: string | null; kind: string }) => item.runId === runId),
    '撤销后仍可读取已归属本设备的运行历史',
  );
});
