import assert from 'node:assert/strict';
import test from 'node:test';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { ProjectAgentService } from './agents.ts';

function setup() {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  handle.sqlite.prepare("insert into teams (id, name, key) values ('team-1','T','DCL')").run();
  for (const id of ['agent-1', 'agent-2']) {
    handle.sqlite
      .prepare(
        "insert into agents (id, name, status, capabilities, scope_project_ids, max_concurrent_runs, adapter_type) values (?, ?, 'online', '[]', '[]', 2, 'custom')",
      )
      .run(id, id);
  }
  handle.sqlite
    .prepare("insert into projects (id, name, slug, state, auto_assign_new_issues) values ('p1','P','p1','planned',0)")
    .run();
  return { handle, agents: new ProjectAgentService(handle), issues: new IssueService(handle) };
}

function addIssue(handle: ReturnType<typeof openDatabase>, id: string, identifier: string) {
  handle.sqlite
    .prepare(
      `insert into issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, project_id, created_at, updated_at, version)
       values (?, ?, 'issue', 'todo', 'none', 'user', 'u1', 'team-1', 'p1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)`,
    )
    .run(id, identifier);
}

test('项目成员池：设置默认 agent/开关，默认必须在池内', () => {
  const { handle, agents } = setup();
  try {
    const saved = agents.set('p1', {
      defaultAgentId: 'agent-1',
      autoAssignNewIssues: true,
      agents: [{ agentId: 'agent-1', role: 'lead' }, { agentId: 'agent-2' }],
    });
    assert.equal(saved.defaultAgentId, 'agent-1');
    assert.equal(saved.autoAssignNewIssues, true);
    assert.deepEqual(saved.agents.map((item) => item.agentId), ['agent-1', 'agent-2']);
    assert.equal(saved.agents[0]?.role, 'lead');

    assert.throws(
      () =>
        agents.set('p1', {
          defaultAgentId: 'agent-2',
          autoAssignNewIssues: true,
          agents: [{ agentId: 'agent-1' }],
        }),
      /默认智能体必须在成员池中/,
    );
  } finally {
    closeDatabase(handle);
  }
});

test('继承：开启后新建 issue 自动带默认 agent，显式指派优先', () => {
  const { handle, agents, issues } = setup();
  try {
    agents.set('p1', {
      defaultAgentId: 'agent-1',
      autoAssignNewIssues: true,
      agents: [{ agentId: 'agent-1', role: 'lead' }],
    });
    const inherited = issues.create({ teamId: 'team-1', title: '继承', projectId: 'p1' });
    assert.equal(inherited.assigneeType, 'agent');
    assert.equal(inherited.assigneeId, 'agent-1');

    const explicit = issues.create({
      teamId: 'team-1',
      title: '显式',
      projectId: 'p1',
      assigneeType: 'user',
      assigneeId: 'u9',
    });
    assert.equal(explicit.assigneeType, 'user');
    assert.equal(explicit.assigneeId, 'u9');

    agents.set('p1', { defaultAgentId: 'agent-1', autoAssignNewIssues: false, agents: [{ agentId: 'agent-1' }] });
    const off = issues.create({ teamId: 'team-1', title: '关闭', projectId: 'p1' });
    assert.equal(off.assigneeId, null);
  } finally {
    closeDatabase(handle);
  }
});

test('批量指派：20 条未指派全部改派并写 activity', () => {
  const { handle, agents } = setup();
  try {
    agents.set('p1', {
      defaultAgentId: 'agent-1',
      autoAssignNewIssues: true,
      agents: [{ agentId: 'agent-1', role: 'lead' }],
    });
    for (let i = 0; i < 20; i += 1) addIssue(handle, `i${i}`, `DCL-${i + 1}`);
    const preview = agents.preview('p1');
    assert.equal(preview.total, 20);

    const result = agents.assign('p1', { type: 'user', id: 'u1' });
    assert.equal(result.assigned, 20);
    const rows = handle.sqlite
      .prepare("select count(*) as n from issues where project_id = 'p1' and assignee_id = 'agent-1'")
      .get() as { n: number };
    assert.equal(rows.n, 20);
    const activities = handle.sqlite
      .prepare("select count(*) as n from activities where kind = 'issue.assignee_changed'")
      .get() as { n: number };
    assert.equal(activities.n, 20);
  } finally {
    closeDatabase(handle);
  }
});

test('删除 agent：项目默认置空，不报错', () => {
  const { handle, agents } = setup();
  try {
    agents.set('p1', {
      defaultAgentId: 'agent-2',
      autoAssignNewIssues: true,
      agents: [{ agentId: 'agent-2', role: 'lead' }],
    });
    handle.sqlite.prepare("delete from agents where id = 'agent-2'").run();
    const row = handle.sqlite
      .prepare("select default_agent_id as d from projects where id = 'p1'")
      .get() as { d: string | null };
    assert.equal(row.d, null);
    assert.deepEqual(agents.list('p1'), []);
  } finally {
    closeDatabase(handle);
  }
});
test('路由 ACL：team A 访问 team B 项目返回 404，admin 可访问', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { buildApp } = await import('../../app.ts');
  const dir = mkdtempSync(join(tmpdir(), 'daex-proj-acl-'));
  const dbPath = join(dir, 'acl.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite.prepare("insert into teams (id,name,key) values ('team-a','A','TA')").run();
  handle.sqlite.prepare("insert into teams (id,name,key) values ('team-b','B','TB')").run();
  handle.sqlite
    .prepare(
      "insert into agents (id,name,status,capabilities,scope_project_ids,max_concurrent_runs,adapter_type) values ('agent-1','Hermes','online','[]','[]',1,'custom')",
    )
    .run();
  for (const [id, team] of [
    ['pa', 'team-a'],
    ['pb', 'team-b'],
  ]) {
    handle.sqlite
      .prepare("insert into projects (id,name,slug,state,team_id,auto_assign_new_issues) values (?,?,?,'planned',?,0)")
      .run(id, id, id, team);
    handle.sqlite
      .prepare("insert into project_agents (project_id,agent_id,role,created_at) values (?, 'agent-1', 'lead', ?)")
      .run(id, new Date().toISOString());
  }

  const app = buildApp({
    env: { AUTH_TOKEN: 'dev-token', LOG_LEVEL: 'silent', DB_PATH: dbPath },
    projects: {
      authorize: (request: { headers: Record<string, unknown> }) => {
        const kind = request.headers['x-test-role'];
        if (kind === 'admin') return { actorId: 'admin', teamId: null, admin: true };
        if (kind === 'team-a') return { actorId: 'u1', teamId: 'team-a', admin: false };
        return null;
      },
    } as never,
  });
  try {
    const own = await app.inject({
      method: 'GET',
      url: '/api/projects/pa/agents',
      headers: { 'x-test-role': 'team-a' },
    });
    assert.equal(own.statusCode, 200, own.body);
    assert.equal((own.json() as { items: Array<{ agentId: string }> }).items.length, 1);

    const foreign = await app.inject({
      method: 'GET',
      url: '/api/projects/pb/agents',
      headers: { 'x-test-role': 'team-a' },
    });
    assert.equal(foreign.statusCode, 404, '跨团队必须 404');

    const admin = await app.inject({
      method: 'GET',
      url: '/api/projects/pb/agents',
      headers: { 'x-test-role': 'admin' },
    });
    assert.equal(admin.statusCode, 200, admin.body);
  } finally {
    await app.close();
    closeDatabase(handle);
  }
});
