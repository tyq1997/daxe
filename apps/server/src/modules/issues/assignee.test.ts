import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents, teams } from '../../db/schema.ts';
import {
  AssigneeError,
  assigneeMatches,
  assertAssignee,
  isAgentAssignable,
  parseAssigneeFilter,
} from './assignee.ts';

const AUTH = 'assignee-token';

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-assignee-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟
    }
  });
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  handle.db.insert(teams).values({ id: 'team-dcl', name: 'Daex', key: 'DCL' }).run();
  handle.db
    .insert(agents)
    .values({ id: 'agent-idle', name: 'Idle Agent', enabled: true, status: 'online' })
    .run();
  handle.db
    .insert(agents)
    .values({ id: 'agent-offline', name: 'Offline Agent', enabled: true, status: 'offline' })
    .run();
  handle.db
    .insert(agents)
    .values({ id: 'agent-disabled', name: 'Disabled Agent', enabled: false, status: 'online' })
    .run();
  closeDatabase(handle);
  return path;
}

test('parseAssigneeFilter：me / unassigned / agent:<id> / user:<id> / 裸 id', () => {
  assert.deepEqual(parseAssigneeFilter('me'), { kind: 'me' });
  assert.deepEqual(parseAssigneeFilter('UNASSIGNED'), { kind: 'unassigned' });
  assert.deepEqual(parseAssigneeFilter('agent:a1'), { kind: 'typed', type: 'agent', id: 'a1' });
  assert.deepEqual(parseAssigneeFilter('user:u1'), { kind: 'typed', type: 'user', id: 'u1' });
  assert.deepEqual(parseAssigneeFilter('a1'), { kind: 'id', id: 'a1' });
  assert.equal(parseAssigneeFilter(''), null);
  assert.throws(() => parseAssigneeFilter('agent:'), AssigneeError);
  assert.throws(() => parseAssigneeFilter('a:b:c'), AssigneeError);
});

test('assigneeMatches：unassigned / me / typed / id', () => {
  const agentIssue = { assigneeType: 'agent', assigneeId: 'a1' };
  const meIssue = { assigneeType: 'user', assigneeId: 'u1' };
  const emptyIssue = { assigneeType: null, assigneeId: null };

  assert.equal(assigneeMatches(emptyIssue, { kind: 'unassigned' }), true);
  assert.equal(assigneeMatches(agentIssue, { kind: 'unassigned' }), false);
  assert.equal(assigneeMatches(meIssue, { kind: 'me' }, 'u1'), true);
  assert.equal(assigneeMatches(meIssue, { kind: 'me' }, 'u2'), false);
  assert.equal(assigneeMatches(agentIssue, { kind: 'typed', type: 'agent', id: 'a1' }), true);
  assert.equal(assigneeMatches(agentIssue, { kind: 'typed', type: 'user', id: 'a1' }), false);
  assert.equal(assigneeMatches(agentIssue, { kind: 'id', id: 'a1' }), true);
});

test('isAgentAssignable：禁用或离线不可选；error 仍可选', () => {
  assert.equal(isAgentAssignable({ enabled: true, status: 'online' }), true);
  assert.equal(isAgentAssignable({ enabled: true, status: 'working' }), true);
  assert.equal(isAgentAssignable({ enabled: true, status: 'error' }), true);
  assert.equal(isAgentAssignable({ enabled: true, status: 'offline' }), false);
  assert.equal(isAgentAssignable({ enabled: false, status: 'online' }), false);
  assert.equal(isAgentAssignable({ enabled: true, status: 'paused' }), false);
});

test('assertAssignee：存在/启用/在线校验，用户与取消指派放行', (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    // 放行
    assertAssignee(handle, { assigneeType: 'agent', assigneeId: 'agent-idle' });
    assertAssignee(handle, { assigneeType: 'user', assigneeId: 'u1' });
    assertAssignee(handle, { assigneeType: null, assigneeId: null });
    assertAssignee(handle, {});
    // 拒绝
    assert.throws(
      () => assertAssignee(handle, { assigneeType: 'agent', assigneeId: 'missing' }),
      AssigneeError,
    );
    assert.throws(
      () => assertAssignee(handle, { assigneeType: 'agent', assigneeId: 'agent-offline' }),
      AssigneeError,
    );
    assert.throws(
      () => assertAssignee(handle, { assigneeType: 'agent', assigneeId: 'agent-disabled' }),
      AssigneeError,
    );
  } finally {
    closeDatabase(handle);
  }
});

test('HTTP：指派给空闲智能体成功并可按 assignee 过滤；离线/禁用 400；活动含操作者与变更', async (t) => {
  const path = tempDb(t);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path } });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const created = await app.inject({
    method: 'POST',
    url: '/api/issues',
    headers,
    payload: {
      teamId: 'team-dcl',
      title: '指派给智能体',
      assigneeType: 'agent',
      assigneeId: 'agent-idle',
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const issue = created.json() as {
    id: string;
    version: number;
    assigneeType: string;
    assigneeId: string;
  };
  assert.equal(issue.assigneeType, 'agent');
  assert.equal(issue.assigneeId, 'agent-idle');

  // 验收 1：该 issue 出现在此智能体的已指派列表
  const listed = await app.inject({
    method: 'GET',
    url: '/api/issues?assigneeType=agent&assigneeId=agent-idle&limit=100',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.ok(
    (listed.json().items as Array<{ id: string }>).some((item) => item.id === issue.id),
    '应出现在 agent-idle 的已指派列表',
  );

  // 离线/禁用：不可指派（400）
  for (const agentId of ['agent-offline', 'agent-disabled']) {
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers,
      payload: {
        teamId: 'team-dcl',
        title: '非法指派',
        assigneeType: 'agent',
        assigneeId: agentId,
      },
    });
    assert.equal(rejected.statusCode, 400, `${agentId}: ${rejected.body}`);
  }

  // 改派 + 取消指派：活动记录含操作者与 assignee 变更
  const updated = await app.inject({
    method: 'PATCH',
    url: `/api/issues/${issue.id}`,
    headers: { ...headers, 'x-daex-actor-type': 'agent', 'x-daex-actor-id': 'agent-actor' },
    payload: { version: issue.version, assigneeType: null, assigneeId: null },
  });
  assert.equal(updated.statusCode, 200, updated.body);

  const activities = await app.inject({
    method: 'GET',
    url: `/api/issues/${issue.id}/activities`,
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(activities.statusCode, 200, activities.body);
  const items = activities.json().items as Array<{
    actorId: string;
    changes?: Array<{ field: string }>;
  }>;
  assert.ok(
    items.some((item) => item.actorId === 'agent-actor'),
    '活动应记录操作者',
  );
  assert.ok(
    items.some((item) => (item.changes ?? []).some((change) => change.field === 'assigneeId')),
    '活动应记录 assignee 变更',
  );
});


test('桌面 Codex 空闲且没有心跳时可指派，CLI 缺失后显示离线并拒绝指派', async (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  handle.db.insert(agents).values({
    id: 'agent-local-codex', name: 'Codex CLI', enabled: true, status: 'offline',
    adapterType: 'codex', command: process.execPath, health: 'unknown',
  }).run();
  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path,
      ELECTRON_RUN_AS_NODE: '1', DAEX_BOOTSTRAP_DEFAULT_TEAM: '1',
    },
  });
  t.after(async () => { await app.close(); closeDatabase(handle); });
  const headers = { 'x-daex-token': AUTH };
  const status = async () => {
    const response = await app.inject({ url: '/api/agents/status', headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().items.find((agent: { agentId: string }) => agent.agentId === 'agent-local-codex')?.status;
  };
  assert.equal(await status(), 'idle');
  const created = await app.inject({
    method: 'POST', url: '/api/issues', headers, payload: { teamId: 'team-dcl', title: '本机 Codex 可指派' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const issue = created.json() as { id: string; version: number };
  const assign = (version: number) => app.inject({
    method: 'PATCH', url: `/api/issues/${issue.id}`, headers,
    payload: { version, assigneeType: 'agent', assigneeId: 'agent-local-codex' },
  });
  const accepted = await assign(issue.version);
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(accepted.json().assigneeId, 'agent-local-codex');

  handle.sqlite.prepare('UPDATE agents SET command = ? WHERE id = ?').run(join(path, 'missing-cli'), 'agent-local-codex');
  assert.equal(await status(), 'offline');
  const denied = await assign(accepted.json().version);
  assert.equal(denied.statusCode, 400, denied.body);
  assert.match(denied.json().error.message, /离线.*Codex CLI/);
});
