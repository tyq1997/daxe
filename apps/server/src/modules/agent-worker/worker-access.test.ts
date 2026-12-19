import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

/** 只生成随机占位公钥/账号引用；测试不读取任何真实凭据。 */
const placeholder = (prefix: string) => `${prefix}-${randomBytes(32).toString('hex')}`;

test('TAN-11074 双设备 Worker 注册、授权、撤销与历史可读', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-e01-worker-'));
  const path = join(dir, 'test.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  handle.sqlite
    .prepare("INSERT INTO teams (id, name, key) VALUES ('team-e01', 'E01', 'E01')")
    .run();
  handle.sqlite
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at)
       VALUES ('team-e01', 'local-user', 'owner', datetime('now'), datetime('now'))`,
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

  for (const id of ['worker-a', 'worker-b', 'worker-c']) {
    const created = await post('/api/agents', {
      id,
      name: id,
      teamId: 'team-e01',
      adapterType: 'external',
      platformId: 'doubao',
      autoProcessMode: 'assigned',
    });
    assert.equal(created.statusCode, 201, created.body);
  }
  const keys: Record<string, string> = {};
  for (const id of ['worker-a', 'worker-b', 'worker-c']) {
    const issued = await post(`/api/agents/${id}/worker-key`);
    assert.equal(issued.statusCode, 200, issued.body);
    keys[id] = issued.json().token as string;
  }
  const workerHeaders = (id: string): Record<string, string> => ({ authorization: `Bearer ${keys[id]}` });

  /** 真实走 /api/devices/pairing + /api/devices/pair，只使用运行时随机公钥。 */
  const pairDevice = async (name: string): Promise<{ id: string; token: string }> => {
    const pairing = await post('/api/devices/pairing');
    assert.equal(pairing.statusCode, 201, pairing.body);
    const paired = await app.inject({
      method: 'POST',
      url: '/api/devices/pair',
      payload: { code: pairing.json().code as string, name, publicKey: placeholder('pub') },
    });
    assert.equal(paired.statusCode, 201, paired.body);
    return { id: paired.json().device.id as string, token: paired.json().token as string };
  };
  const deviceA = await pairDevice('shared-cloud-device');
  const deviceB = await pairDevice('shared-cloud-device');
  assert.notEqual(deviceA.id, deviceB.id, '同名设备必须生成不同设备 ID');
  const devicesView = await get('/api/devices');
  assert.equal(
    devicesView.json().items.filter((item: { name: string }) => item.name === 'shared-cloud-device').length,
    2,
  );

  const register = (
    agentId: string,
    device: { id: string; token: string },
    accountRef: string,
    allowedDirs: string[],
    capabilities: string[],
    extra: Record<string, unknown> = {},
  ) => post('/api/agent-worker/register', {
    deviceId: device.id,
    deviceToken: device.token,
    accountRef,
    allowedDirs,
    capabilities,
    ...extra,
  }, workerHeaders(agentId));

  const accountA = placeholder('acct-a');
  const accountB = placeholder('acct-b');
  const regA = await register('worker-a', deviceA, accountA, ['/work/a'], ['dispatcher', 'mcp', 'honcho']);
  assert.equal(regA.statusCode, 201, regA.body);
  assert.equal(regA.json().deviceId, deviceA.id);
  assert.equal(regA.json().presence, 'online');
  const regB = await register('worker-b', deviceB, accountB, ['/work/b'], ['dispatcher', 'mcp', 'honcho']);
  assert.equal(regB.statusCode, 201, regB.body);
  assert.equal(regB.json().deviceId, deviceB.id);

  // 同名设备 + 不同账号/目录：精确按 deviceId 匹配，不能跨设备领取。
  const wrongDevice = await post('/api/agent-worker/claim', { deviceId: deviceB.id }, workerHeaders('worker-a'));
  assert.equal(wrongDevice.statusCode, 403, wrongDevice.body);
  assert.equal(wrongDevice.json().error.details.kind, 'device-not-registered');

  const wrongDir = await post('/api/agent-worker/claim', {
    deviceId: deviceA.id, cwd: '/work/b',
  }, workerHeaders('worker-a'));
  assert.equal(wrongDir.statusCode, 403, wrongDir.body);
  assert.equal(wrongDir.json().error.details.kind, 'directory-not-allowed');

  for (const [id, agentId] of [['issue-a', 'worker-a'], ['issue-b', 'worker-b'], ['issue-c', 'worker-a']] as const) {
    handle.sqlite.prepare(
      `INSERT INTO issues (id, identifier, title, description, state, creator_type, creator_id, team_id)
       VALUES (?, ?, ?, 'TAN-11074 验收事项', 'todo', 'user', 'test', 'team-e01')`,
    ).run(id, `${id.toUpperCase()}-1`, id);
    const assigned = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${id}`,
      headers: dashboard,
      payload: { version: 1, assigneeId: agentId, assigneeType: 'agent' },
    });
    assert.equal(assigned.statusCode, 200, assigned.body);
  }

  const claimA = await post('/api/agent-worker/claim', {
    deviceId: deviceA.id, cwd: '/work/a',
  }, workerHeaders('worker-a'));
  assert.equal(claimA.statusCode, 200, claimA.body);
  const runA = claimA.json().task.runId as string;
  assert.equal(claimA.json().task.issue.id, 'issue-a');
  const claimB = await post('/api/agent-worker/claim', {
    deviceId: deviceB.id, cwd: '/work/b',
  }, workerHeaders('worker-b'));
  assert.equal(claimB.statusCode, 200, claimB.body);
  const runB = claimB.json().task.runId as string;
  assert.equal(claimB.json().task.issue.id, 'issue-b');
  assert.notEqual(runA, runB);

  const reportA = await post('/api/agent-worker/report', {
    deviceId: deviceA.id, cwd: '/work/a', runId: runA,
    outcome: 'succeeded', summary: '已完成并附上验收记录',
  }, workerHeaders('worker-a'));
  assert.equal(reportA.statusCode, 200, reportA.body);
  await post('/api/agent-worker/report', {
    deviceId: deviceB.id, cwd: '/work/b', runId: runB,
    outcome: 'succeeded', summary: '另一台同名设备已完成',
  }, workerHeaders('worker-b'));

  const historyA = await get('/api/agent-worker/history', workerHeaders('worker-a'));
  assert.equal(historyA.statusCode, 200, historyA.body);
  const runIdsA = historyA.json().items.map((item: { runId: string | null }) => item.runId);
  assert.ok(runIdsA.includes(runA), 'A 设备的历史应包含自己的 run');
  assert.ok(!runIdsA.includes(runB), 'A 设备的历史不能包含 B 设备的 run');

  // 撤销后拒绝新任务，但已完成任务的历史仍可读。
  const revoke = await post(`/api/agent-worker/registrations/${regA.json().id}/revoke`);
  assert.equal(revoke.statusCode, 200, revoke.body);
  assert.equal(revoke.json().status, 'revoked');
  const afterRevoke = await post('/api/agent-worker/claim', {
    deviceId: deviceA.id, cwd: '/work/a',
  }, workerHeaders('worker-a'));
  assert.equal(afterRevoke.statusCode, 403, afterRevoke.body);
  assert.equal(afterRevoke.json().error.details.kind, 'worker-revoked');
  const historyAfterRevoke = await get('/api/agent-worker/history', workerHeaders('worker-a'));
  assert.ok(
    historyAfterRevoke.json().items.some((item: { runId: string | null; kind: string }) =>
      item.runId === runA && item.kind === 'task_completed'),
    '撤销后仍可读取已完成任务的回执',
  );
  const managerHistory = await get(`/api/agent-worker/registrations/${regA.json().id}/history`);
  assert.ok(managerHistory.json().items.some((item: { kind: string }) => item.kind === 'revoked'));

  // 掉线可见 + 重连：心跳超时由 sweep 置 offline，Worker 再次进入即恢复 online。
  handle.sqlite.prepare(
    `UPDATE agent_worker_registrations
        SET presence = 'online', last_heartbeat_at = '2000-01-01T00:00:00.000Z'
      WHERE agent_id = 'worker-b'`,
  ).run();
  const offline = await get('/api/agent-worker/status', workerHeaders('worker-b'));
  assert.equal(offline.statusCode, 200, offline.body);
  assert.equal(offline.json().items[0].presence, 'offline');
  const reconnect = await post('/api/agent-worker/reconnect', {
    deviceId: deviceB.id, cwd: '/work/b',
  }, workerHeaders('worker-b'));
  assert.equal(reconnect.statusCode, 200, reconnect.body);
  assert.equal(reconnect.json().registration.presence, 'online');

  // 未授权的平台能力：注册时只给 mcp，领取 dispatcher 能力任务必须拒绝。
  const regC = await register('worker-c', deviceB, placeholder('acct-c'), ['/work/c'], ['mcp']);
  assert.equal(regC.statusCode, 201, regC.body);
  const deniedCapability = await post('/api/agent-worker/claim', {
    deviceId: deviceB.id, cwd: '/work/c',
  }, workerHeaders('worker-c'));
  assert.equal(deniedCapability.statusCode, 403, deniedCapability.body);
  assert.equal(deniedCapability.json().error.details.kind, 'capability-not-granted');

  const mismatchedPlatform = await register('worker-c', deviceB, placeholder('acct-c2'), ['/work/c2'], ['mcp'], {
    platformId: 'codex',
  });
  assert.equal(mismatchedPlatform.statusCode, 403, mismatchedPlatform.body);
  assert.equal(mismatchedPlatform.json().error.details.kind, 'platform-mismatch');

  const registrations = await get('/api/agent-worker/registrations?teamId=team-e01');
  assert.equal(registrations.statusCode, 200, registrations.body);
  assert.equal(registrations.json().items.length, 3, '两台同名设备 + 第三台复用设备共三条注册');
});
