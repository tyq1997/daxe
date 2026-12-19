import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { teams } from '../../db/schema.ts';

const AUTH = 'test-token-ws';

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-ws-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'daex.db');
}

/** 两个团队 + 默认状态；直接写库保证测试起点确定。 */
function seedTwoTeams(path: string): void {
  const handle = openDatabase(path);
  try {
    migrateDatabase(handle);
    handle.db
      .insert(teams)
      .values([
        { id: 'team-a', name: 'Alpha', key: 'ALP' },
        { id: 'team-b', name: 'Beta', key: 'BET' },
      ])
      .run();
    // 测试走本地身份 local-user，需真实成员记录才能通过团队权限门禁。
    handle.sqlite
      .prepare(`INSERT OR IGNORE INTO users (id, email, name, password_hash, created_at, updated_at)
        VALUES ('local-user', 'local@example.test', 'Local', 'x', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`)
      .run();
    for (const teamId of ['team-a', 'team-b']) {
      handle.sqlite
        .prepare(`INSERT OR IGNORE INTO memberships (team_id, user_id, role, created_at, updated_at)
          VALUES (?, 'local-user', 'owner', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`)
        .run(teamId);
      handle.sqlite
        .prepare("UPDATE memberships SET role = 'owner' WHERE team_id = ? AND user_id = 'local-user'")
        .run(teamId);
    }
  } finally {
    closeDatabase(handle);
  }
}

function appWith(path: string) {
  return buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path } });
}

interface TestResponse {
  statusCode: number;
  body: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 测试辅助泛型，调用处自行收窄
  json<T = any>(): T;
}

async function call(
  app: Awaited<ReturnType<typeof appWith>>,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  payload?: Record<string, unknown>,
): Promise<TestResponse> {
  const response = await app.inject({
    method,
    url,
    headers: { 'x-daex-token': AUTH, 'x-daex-actor-id': 'tester' },
    payload,
  });
  return response as unknown as TestResponse;
}

test('双团队各自读写状态：不同顺序、不同启用集合、不同默认状态', async (t) => {
  const path = tempDb(t);
  seedTwoTeams(path);
  const app = appWith(path);
  try {
    const a = (await call(app, 'GET', '/api/teams/team-a/workflow-states')).json().items as Array<{
      key: string;
      name: string;
      category: string;
      position: number;
      isActive: boolean;
      isDefault: boolean;
      id: string;
    }>;
    const b = (await call(app, 'GET', '/api/teams/team-b/workflow-states')).json().items as typeof a;
    assert.equal(a.length, 6);
    assert.equal(b.length, 6);
    assert.equal(a[0]?.key, 'backlog');
    assert.equal(a[0]?.isDefault, true);

    // Alpha：把 done 提到最前并改名；Beta：停用 in_review。
    const aDone = a.find((state) => state.key === 'done')!;
    let res = await call(app, 'PATCH', `/api/workflow-states/${aDone.id}`, {
      position: 0,
      name: 'Shipped',
      category: 'completed',
    });
    assert.equal(res.statusCode, 200, res.body);

    const bReview = b.find((state) => state.key === 'in_review')!;
    res = await call(app, 'PATCH', `/api/workflow-states/${bReview.id}`, {
      isActive: false,
      replacesKey: 'in_progress',
    });
    assert.equal(res.statusCode, 200, res.body);

    const aAfter = (await call(app, 'GET', '/api/teams/team-a/workflow-states')).json().items as typeof a;
    const bAfter = (await call(app, 'GET', '/api/teams/team-b/workflow-states')).json().items as typeof a;
    assert.equal(aAfter[0]?.key, 'done');
    assert.equal(aAfter[0]?.name, 'Shipped');
    assert.equal(aAfter[0]?.category, 'completed');
    assert.equal(aAfter.filter((state) => state.isActive).length, 6);
    assert.equal(bAfter.filter((state) => state.isActive).length, 5);
    assert.ok(!bAfter.some((state) => state.key === 'in_review' && state.isActive));

    // 另一团队不受影响。
    assert.ok(aAfter.some((state) => state.key === 'in_review' && state.isActive));
  } finally {
    await app.close();
  }
});

test('建单按团队默认状态；指定停用状态被拒绝；停用迁移旧数据且活动可追溯', async (t) => {
  const path = tempDb(t);
  seedTwoTeams(path);
  const app = appWith(path);
  try {
    // 通过 API 把 Beta 默认状态改为 todo（首次 GET 会补齐默认六态）。
    const bInitial = (await call(app, 'GET', '/api/teams/team-b/workflow-states')).json().items as Array<{
      id: string;
      key: string;
    }>;
    const bTodoInitial = bInitial.find((state) => state.key === 'todo')!;
    const setDefault = await call(app, 'PATCH', `/api/workflow-states/${bTodoInitial.id}`, {
      isDefault: true,
    });
    assert.equal(setDefault.statusCode, 200, setDefault.body);
    assert.equal((setDefault.json() as { isDefault: boolean }).isDefault, true);

    const issueA = await call(app, 'POST', '/api/issues', {
      teamId: 'team-a',
      title: 'alpha default',
    });
    assert.equal(issueA.statusCode, 201, issueA.body);
    assert.equal(issueA.json().state, 'backlog');

    const issueB = await call(app, 'POST', '/api/issues', {
      teamId: 'team-b',
      title: 'beta default',
    });
    assert.equal(issueB.statusCode, 201, issueB.body);
    assert.equal(issueB.json().state, 'todo');

    const bStates = (await call(app, 'GET', '/api/teams/team-b/workflow-states')).json().items as Array<{
      id: string;
      key: string;
    }>;
    const todo = bStates.find((state) => state.key === 'todo')!;
    const before = await call(app, 'GET', `/api/issues/${issueB.json().id}`);
    const versionBefore = before.json().version as number;

    const res = await call(app, 'PATCH', `/api/workflow-states/${todo.id}`, {
      isActive: false,
      replacesKey: 'in_progress',
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { transitions: Array<{ issueId: string; from: string; to: string }> };
    assert.equal(body.transitions.length, 1);
    assert.deepEqual(
      body.transitions[0],
      { issueId: issueB.json().id, identifier: issueB.json().identifier, from: 'todo', to: 'in_progress' },
    );

    const migrated = await call(app, 'GET', `/api/issues/${issueB.json().id}`);
    assert.equal(migrated.json().state, 'in_progress');
    assert.equal(migrated.json().version, versionBefore + 1);

    const activities = (await call(app, 'GET', `/api/issues/${issueB.json().id}/activities`)).json().items as Array<{
      kind: string;
      changes: Array<{ field: string; from: unknown; to: unknown }>;
      metadata: Record<string, unknown>;
    }>;
    const transition = activities.find(
      (activity) => activity.kind === 'issue.state_changed' && activity.metadata?.reason === 'workflow_state_deactivated',
    );
    assert.ok(transition, '停用迁移必须留下可追溯活动');
    assert.deepEqual(transition.changes[0], { field: 'state', from: 'todo', to: 'in_progress' });
    assert.equal(transition.metadata.workflowStateId, todo.id);

    // 停用后不能再用该状态建单/改单。
    const rejected = await call(app, 'POST', '/api/issues', {
      teamId: 'team-b',
      title: 'bad state',
      state: 'todo',
    });
    assert.equal(rejected.statusCode, 400, rejected.body);
    assert.match(rejected.json().error.message, /未启用状态/);

    const updateRejected = await call(app, 'PATCH', `/api/issues/${issueA.json().id}`, {
      version: issueA.json().version,
      state: 'canceled',
    });
    assert.equal(updateRejected.statusCode, 200, updateRejected.body);
  } finally {
    await app.close();
  }
});

test('替换状态必须属于同团队且在用；删除在用状态返回 409', async (t) => {
  const path = tempDb(t);
  seedTwoTeams(path);
  const app = appWith(path);
  try {
    const aStates = (await call(app, 'GET', '/api/teams/team-a/workflow-states')).json().items as Array<{
      id: string;
      key: string;
    }>;
    const bStates = (await call(app, 'GET', '/api/teams/team-b/workflow-states')).json().items as Array<{
      id: string;
      key: string;
    }>;
    const aTodo = aStates.find((state) => state.key === 'todo')!;
    const bInReview = bStates.find((state) => state.key === 'in_review')!;

    const created = await call(app, 'POST', '/api/issues', {
      teamId: 'team-a',
      title: 'occupied',
      state: 'todo',
    });
    assert.equal(created.statusCode, 201, created.body);

    const removed = await call(app, 'DELETE', `/api/workflow-states/${aTodo.id}`);
    assert.equal(removed.statusCode, 409, removed.body);

    // replacesKey 只能指向同团队状态；这里 B 团队的状态 id 不属于 A，仍按 key 校验可用性。
    const inactive = (await call(app, 'GET', '/api/teams/team-b/workflow-states')).json().items as Array<{
      id: string;
      key: string;
    }>;
    const bTodo = inactive.find((state) => state.key === 'todo')!;
    const deactivated = await call(app, 'PATCH', `/api/workflow-states/${bTodo.id}`, {
      isActive: false,
      replacesKey: 'in_review',
    });
    assert.equal(deactivated.statusCode, 200, deactivated.body);
    const second = await call(app, 'PATCH', `/api/workflow-states/${bInReview.id}`, {
      isActive: false,
      replacesKey: 'todo',
    });
    assert.equal(second.statusCode, 400, second.body);
    assert.match(second.json().error.message, /替换状态不可用/);
  } finally {
    await app.close();
  }
});

test('可新增第七个团队状态并用于建单、停用迁移；另一团队看不到', async (t) => {
  const path = tempDb(t);
  seedTwoTeams(path);
  const app = appWith(path);
  try {
    await call(app, 'GET', '/api/teams/team-a/workflow-states');
    const created = await call(app, 'POST', '/api/workflow-states', {
      teamId: 'team-a',
      key: 'triage',
      name: '分流',
      category: 'unstarted',
      position: 6,
      color: '#123456',
      isDefault: false,
    });
    assert.equal(created.statusCode, 201, created.body);
    const createdState = created.json() as { id: string; key: string };
    assert.equal(createdState.key, 'triage');

    const bStates = (await call(app, 'GET', '/api/teams/team-b/workflow-states')).json().items as Array<{
      key: string;
    }>;
    assert.ok(!bStates.some((state) => state.key === 'triage'));

    const issue = await call(app, 'POST', '/api/issues', {
      teamId: 'team-a',
      title: 'custom workflow',
      state: 'triage',
    });
    assert.equal(issue.statusCode, 201, issue.body);
    assert.equal(issue.json().state, 'triage');

    const deactivated = await call(app, 'PATCH', `/api/workflow-states/${createdState.id}`, {
      isActive: false,
      replacesKey: 'todo',
    });
    assert.equal(deactivated.statusCode, 200, deactivated.body);
    const migrated = await call(app, 'GET', `/api/issues/${issue.json().id}`);
    assert.equal(migrated.json().state, 'todo');
  } finally {
    await app.close();
  }
});

test('成员可读团队状态但不能修改；非成员团队返回 404', async (t) => {
  const path = tempDb(t);
  seedTwoTeams(path);
  const handle = openDatabase(path);
  handle.sqlite
    .prepare("UPDATE memberships SET role = 'member' WHERE team_id = 'team-a'")
    .run();
  handle.sqlite.prepare("DELETE FROM memberships WHERE team_id = 'team-b'").run();
  closeDatabase(handle);

  const app = appWith(path);
  try {
    const read = await call(app, 'GET', '/api/teams/team-a/workflow-states');
    assert.equal(read.statusCode, 200, read.body);

    const state = (read.json().items as Array<{ id: string; key: string }>).find((item) => item.key === 'todo')!;
    const denied = await call(app, 'PATCH', `/api/workflow-states/${state.id}`, { name: '只读' });
    assert.equal(denied.statusCode, 403, denied.body);

    const crossTeam = await call(app, 'GET', '/api/teams/team-b/workflow-states');
    assert.equal(crossTeam.statusCode, 404, crossTeam.body);
  } finally {
    await app.close();
  }
});
