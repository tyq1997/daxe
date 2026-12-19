import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { openDatabase, closeDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { DispatcherService } from '../dispatcher/service.ts';
import { detectIntent, handleUtterance } from './orchestrator.ts';

function setup(t: TestContext): { handle: DbHandle; dispatcher: DispatcherService } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-orch-'));
  const handle = openDatabase(join(dir, 'orch.db'));
  migrateDatabase(handle);
  handle.sqlite.prepare("insert into teams (id,name,key) values ('team-1','D','DCL')").run();
  const insertAgent = handle.sqlite.prepare(
    `insert into agents (id,name,status,capabilities,scope_project_ids,max_concurrent_runs,adapter_type)
     values (?,?,'offline','[]','[]',1,'custom')`,
  );
  insertAgent.run('codex', 'codex');
  insertAgent.run('claude', 'claude');
  t.after(() => {
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄未释放 */
    }
  });

  const dispatcher = new DispatcherService(handle, {
    runService: {
      start: () => ({ id: 'run-x' }),
      get: () => undefined,
    } as never,
  });
  return { handle, dispatcher };
}

function createIssue(handle: DbHandle, id: string, identifier: string, opts: { projectId?: string } = {}): void {
  handle.sqlite
    .prepare(
      `insert into issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,project_id,created_at,updated_at,version)
       values (?,?,?,'todo','medium','user','u1','team-1',?,?,?,1)`,
    )
    .run(id, identifier, `issue ${identifier}`, opts.projectId ?? null, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
}

test('意图识别：四类黄金用例 + 未知', () => {
  assert.equal(detectIntent('把当前 issue 设为高优并派给 codex 运行'), 'issue.prioritize_and_run');
  assert.equal(detectIntent('新建项目「支付」并拆 5 个 issue'), 'project.create_with_children');
  assert.equal(detectIntent('把这个项目的未指派 issue 都交给 codex 自动处理'), 'project.assign_unassigned');
  assert.equal(detectIntent('给 codex 开启自动处理并暂停其他智能体'), 'agent.enable_auto_pause_others');
  assert.equal(detectIntent('今天天气怎么样'), 'unknown');
});

test('验收 1：设为高优 + 派给 codex，运行记录与 DB 一致', (t) => {
  const { handle, dispatcher } = setup(t);
  createIssue(handle, 'issue-1', 'DCL-1');

  const result = handleUtterance(
    { handle, dispatcher, now: () => new Date('2026-02-01T00:00:00.000Z') },
    '把当前 issue 设为高优并派给 codex 运行',
    { issueId: 'issue-1' },
  );

  assert.equal(result.ok, true, result.message);
  const issue = handle.sqlite.prepare('SELECT priority FROM issues WHERE id = ?').get('issue-1') as {
    priority: string;
  };
  assert.equal(issue.priority, 'high');
  const run = handle.sqlite.prepare('SELECT agent_id, issue_id, status FROM runs LIMIT 1').get() as {
    agent_id: string;
    issue_id: string;
    status: string;
  };
  assert.equal(run.issue_id, 'issue-1');
  assert.equal(run.agent_id, 'codex');
  assert.equal(run.status, 'queued');
  assert.ok(result.steps.every((step) => step.link));
});

test('验收 2：新建项目并拆 5 个 issue，父子关系正确', (t) => {
  const { handle, dispatcher } = setup(t);
  const result = handleUtterance(
    { handle, dispatcher },
    '新建项目「支付」并拆 5 个 issue',
  );
  assert.equal(result.ok, true, result.message);

  const project = handle.sqlite.prepare('SELECT id, name FROM projects LIMIT 1').get() as {
    id: string;
    name: string;
  };
  assert.equal(project.name, '支付');

  const children = handle.sqlite
    .prepare('SELECT id FROM issues WHERE parent_id IS NOT NULL AND project_id = ?')
    .all(project.id) as Array<{ id: string }>;
  assert.equal(children.length, 5);

  const parents = handle.sqlite
    .prepare('SELECT id FROM issues WHERE parent_id IS NULL AND project_id = ?')
    .all(project.id) as Array<{ id: string }>;
  assert.equal(parents.length, 1, '一个父 issue');

  const linked = handle.sqlite
    .prepare('SELECT parent_id FROM issues WHERE parent_id = ?')
    .all(parents[0]!.id);
  assert.equal(linked.length, 5);
});

test('验收 3：项目未指派 issue 批量给 codex 并开启自动处理', (t) => {
  const { handle, dispatcher } = setup(t);
  const projectId = 'proj-1';
  handle.sqlite
    .prepare("insert into projects (id,name,slug,state) values ('proj-1','支付','pay','planned')")
    .run();
  createIssue(handle, 'issue-a', 'DCL-A', { projectId });
  createIssue(handle, 'issue-b', 'DCL-B', { projectId });

  const stub = Object.assign(Object.create(dispatcher) as typeof dispatcher, {
    tick: () => ({ claimed: 0, paused: false, blocked: 0 }),
  });
  const result = handleUtterance(stub ? { handle, dispatcher: stub } : { handle, dispatcher }, '把这个项目的未指派 issue 都交给 codex 自动处理', {
    projectId,
  });
  assert.equal(result.ok, true, result.message);

  const unassigned = handle.sqlite
    .prepare("SELECT count(*) AS n FROM issues WHERE project_id = ? AND assignee_id IS NULL")
    .get(projectId) as { n: number };
  assert.equal(unassigned.n, 0);

  const project = handle.sqlite
    .prepare('SELECT default_agent_id AS agent, auto_assign_new_issues AS auto FROM projects WHERE id = ?')
    .get(projectId) as { agent: string; auto: number };
  assert.equal(project.agent, 'codex');
  assert.equal(project.auto, 1);
  assert.equal(dispatcher.getAgentMode('codex')?.mode, 'all');
});

test('验收 4：开启自动处理并暂停其他智能体，可撤销', (t) => {
  const { handle, dispatcher } = setup(t);
  const result = handleUtterance(
    { handle, dispatcher },
    '给 codex 开启自动处理并暂停其他智能体',
  );
  assert.equal(result.ok, true, result.message);
  assert.equal(dispatcher.getAgentMode('codex')?.mode, 'all');
  assert.equal(dispatcher.isPaused('agent', 'claude'), true);

  assert.equal(result.undo(), true);
  const mode = dispatcher.getAgentMode('codex')?.mode;
  assert.equal(mode, 'off');
  assert.equal(dispatcher.getAgentMode('codex')?.mode, 'off');
});

test('验收 5：工具失败时对话不中断，返回原因与替代方案', (t) => {
  const { handle, dispatcher } = setup(t);
  const result = handleUtterance(
    { handle, dispatcher },
    '把当前 issue 设为高优并派给 codex 运行',
    { issueId: 'missing-issue' },
  );

  assert.equal(result.ok, false);
  assert.equal(result.intent, 'issue.prioritize_and_run');
  assert.ok(result.steps.some((step) => !step.ok && /issue 不存在/.test(step.error ?? '')));
  assert.ok(result.alternatives.length >= 1, '应给出替代方案');
  assert.match(result.message, /失败/);
});