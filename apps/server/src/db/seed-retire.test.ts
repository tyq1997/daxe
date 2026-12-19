import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from './client.ts';
import { migrateDatabase } from './migrate.ts';
import { AgentService } from '../modules/agents/service.ts';
import { AgentStatusService } from '../modules/agents/status.ts';
import { ProjectAgentService } from '../modules/projects/agents.ts';
import { assertAssignee } from '../modules/issues/assignee.ts';

const DRIZZLE_DIR = resolve(import.meta.dirname, '../../drizzle');
const SEED_IDS = ['agent-orchestrator', 'agent-builder', 'agent-reviewer'] as const;

interface Ctx {
  handle: DbHandle;
  preMigrationDir: string;
}

function legacyDb(t: TestContext): Ctx {
  const dir = mkdtempSync(join(tmpdir(), 'daex-seed-retire-'));
  const preMigrationDir = join(dir, 'migrations-before-0030');
  mkdirSync(preMigrationDir);
  for (const file of readdirSync(DRIZZLE_DIR).filter((f) => f.endsWith('.sql') && f < '0030')) {
    copyFileSync(join(DRIZZLE_DIR, file), join(preMigrationDir, file));
  }
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle, preMigrationDir);
  t.after(() => closeDatabase(handle));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { handle, preMigrationDir };
}

/** 模拟一个尚未迁移、含三个系统预置实例 + 一个用户 Agent 的旧库。 */
function writeLegacyData(handle: DbHandle): void {
  const { sqlite } = handle;
  const now = '2026-11-20T00:00:00.000Z';
  const insertAgent = sqlite.prepare(
    `INSERT INTO agents (id, name, status, enabled, created_at, updated_at, version)
     VALUES (?, ?, ?, 1, ?, ?, 1)`,
  );
  insertAgent.run('agent-orchestrator', 'Orchestrator', 'online', now, now);
  insertAgent.run('agent-builder', 'Builder', 'busy', now, now);
  insertAgent.run('agent-reviewer', 'Reviewer', 'offline', now, now);
  insertAgent.run('agent-user', 'My Agent', 'online', now, now);

  sqlite.prepare(
    `INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES ('team-1','T','T',?,?,1)`,
  ).run(now, now);
  sqlite.prepare(
    `INSERT INTO projects (id, name, slug, state, default_agent_id, auto_assign_new_issues, team_id, created_at, updated_at, version)
     VALUES ('p1','P','p','in_progress','agent-orchestrator',1,'team-1',?,?,1)`,
  ).run(now, now);
  sqlite.prepare(
    `INSERT INTO project_agents (project_id, agent_id, role, created_at) VALUES ('p1','agent-builder','member',?)`,
  ).run(now);
  sqlite.prepare(
    `INSERT INTO project_agents (project_id, agent_id, role, created_at) VALUES ('p1','agent-user','member',?)`,
  ).run(now);

  const insertIssue = sqlite.prepare(
    `INSERT INTO issues (id, identifier, title, state, priority, assignee_type, assignee_id,
       creator_type, creator_id, project_id, team_id, created_at, updated_at, version)
     VALUES (?, ?, ?, ?, 'medium', 'agent', ?, 'user', 'u1', 'p1', 'team-1', ?, ?, 1)`,
  );
  insertIssue.run('i-open', 'T-1', '未完成', 'todo', 'agent-orchestrator', now, now);
  insertIssue.run('i-done', 'T-2', '已完成', 'done', 'agent-builder', now, now);

  sqlite.prepare(
    `INSERT INTO workflow_states (id, key, name, category, position, team_id, created_at, updated_at, version)
     VALUES ('s-todo','todo','Todo','unstarted',1,'team-1',?,?,1)`,
  ).run(now, now);
  sqlite.prepare(
    `INSERT INTO workflow_states (id, key, name, category, position, team_id, created_at, updated_at, version)
     VALUES ('s-done','done','Done','completed',2,'team-1',?,?,1)`,
  ).run(now, now);

  sqlite.prepare(
    `INSERT INTO runs (id, agent_id, issue_id, status, started_at) VALUES ('r1','agent-builder','i-done','succeeded',?)`,
  ).run(now);
  sqlite.prepare(
    `INSERT INTO comments (id, issue_id, author_type, author_id, body, created_at) VALUES ('c1','i-done','agent','agent-builder','历史评论',?)`,
  ).run(now);
  sqlite.prepare(
    `INSERT INTO activities (id, issue_id, actor_type, actor_id, kind, created_at) VALUES ('a1','i-done','agent','agent-builder','issue.state_changed',?)`,
  ).run(now);
  sqlite.prepare(
    `INSERT INTO dispatch_jobs (issue_id, agent_id, state) VALUES ('i-open','agent-orchestrator','queued')`,
  ).run();
  sqlite.prepare(
    `INSERT INTO dispatch_control (scope, ref_id, paused) VALUES ('agent','agent-orchestrator',0)`,
  ).run();
}

test('TAN-10996 升级迁移：系统预置退出活跃列表，用户 Agent 与历史完整保留', (t) => {
  const { handle } = legacyDb(t);
  writeLegacyData(handle);

  const applied = migrateDatabase(handle);
  assert.ok(applied.includes('0030_agent_seed_retire.sql'));

  const { sqlite } = handle;
  const rows = sqlite.prepare('SELECT id, seed_source, enabled, status FROM agents ORDER BY id').all() as Array<{
    id: string;
    seed_source: string | null;
    enabled: number;
    status: string;
  }>;
  for (const row of rows.filter((r) => (SEED_IDS as readonly string[]).includes(r.id))) {
    assert.equal(row.seed_source, 'seed', `${row.id} 应标记为退役种子`);
    assert.equal(row.enabled, 0);
    assert.equal(row.status, 'disabled');
  }
  const user = rows.find((r) => r.id === 'agent-user');
  assert.ok(user && user.seed_source === null && user.enabled === 1, '用户 Agent 不得被误伤');

  // 活跃注册表 / 状态面板 / 项目候选池 / 指派校验：都不再暴露预置实例。
  const service = new AgentService(handle);
  assert.deepEqual(service.list().map((a) => a.id), ['agent-user']);
  assert.deepEqual(new AgentStatusService(handle).list().map((s) => s.agentId), ['agent-user']);
  const projectAgents = new ProjectAgentService(handle);
  assert.deepEqual(projectAgents.list('p1').map((a) => a.agentId), ['agent-user']);
  assert.throws(
    () => assertAssignee(handle, { assigneeType: 'agent', assigneeId: 'agent-orchestrator' }),
    /智能体不存在/,
  );
  assert.doesNotThrow(() => assertAssignee(handle, { assigneeType: 'agent', assigneeId: 'agent-user' }));

  // 项目默认值与未完成指派已撤掉；终态事项的历史指派保留。
  const project = sqlite.prepare('SELECT default_agent_id, auto_assign_new_issues FROM projects WHERE id = ?').get('p1') as {
    default_agent_id: string | null;
    auto_assign_new_issues: number;
  };
  assert.equal(project.default_agent_id, null);
  assert.equal(project.auto_assign_new_issues, 0);
  const issues = sqlite.prepare('SELECT id, assignee_id FROM issues ORDER BY id').all() as Array<{
    id: string;
    assignee_id: string | null;
  }>;
  assert.equal(issues.find((i) => i.id === 'i-open')?.assignee_id, null, '未完成事项应可重新分配');
  assert.equal(issues.find((i) => i.id === 'i-done')?.assignee_id, 'agent-builder', '终态历史指派保留');

  // 历史运行 / 评论 / 审计未丢失，认领入口已撤掉。
  for (const [table, count] of [['runs', 1], ['comments', 1], ['activities', 1]] as const) {
    const row = sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    assert.equal(row.n, count, `${table} 历史应保留`);
  }
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM dispatch_jobs').get() as { n: number }).n, 0);
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM dispatch_control').get() as { n: number }).n, 0);
});

test('TAN-10996 重复迁移与重启：不重建预置、不重复清理、不误伤用户实例', (t) => {
  const { handle } = legacyDb(t);
  writeLegacyData(handle);
  migrateDatabase(handle);
  assert.deepEqual(migrateDatabase(handle), [], '重复迁移不应再应用任何文件');

  const { sqlite } = handle;
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM agents').get() as { n: number }).n, 4);
  assert.equal(
    (sqlite.prepare("SELECT COUNT(*) AS n FROM agents WHERE seed_source = 'seed'").get() as { n: number }).n,
    3,
  );

  const service = new AgentService(handle);
  assert.throws(
    () => service.setEnabled('agent-builder', true),
    /已退役/,
    '退役实例不能被重新启用',
  );
  assert.throws(
    () => service.update('agent-builder', { version: 1, name: 'Renamed' }),
    /已退役/,
    '退役实例不能通过 PATCH 复活',
  );
  assert.throws(
    () => service.remove('agent-builder'),
    /历史记录不可删除/,
    '退役实例的历史不能被 CASCADE 删除',
  );
  assert.deepEqual(service.list().map((a) => a.id), ['agent-user']);
});

test('TAN-10996 全新库：seed 只创建 Demo Agent，不写入系统预置实例', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-seed-fresh-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  t.after(() => closeDatabase(handle));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  migrateDatabase(handle);

  const rows = handle.sqlite.prepare('SELECT id FROM agents ORDER BY id').all() as Array<{ id: string }>;
  assert.deepEqual(rows, [], '安装/启动路径不应创建任何 Agent');
});
