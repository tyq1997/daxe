/**
 * TAN-11128：派单模型的「指定 / 自动」语义。
 *
 * 回归事故：自动选型的 model 也曾被渲染成「使用派单指定模型 X。无法使用该模型时报告失败，
 * 不要切换模型。」，远程 Worker 本机没有该模型名时据此直接放弃，一个文件都没建。
 * 自动选型只是 Daxe 的偏好，不能对执行端构成死命令；只有用户显式指定才是硬约束。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents, issues, teams } from '../../db/schema.ts';
import { RunService } from '../runs/service.ts';
import { DispatcherService } from './service.ts';

interface Harness {
  handle: DbHandle;
  dispatcher: DispatcherService;
}

function setup(t: TestContext): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'daex-model-selection-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  t.after(() => closeDatabase(handle));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  handle.db.insert(teams).values({ id: 'team-1', name: 'Team', key: 'MDS' }).run();
  handle.db.insert(agents).values({
    id: 'agent-1', name: 'Remote', adapterType: 'external', scope: 'remote', teamId: 'team-1',
    maxConcurrentRuns: 2,
  }).run();
  handle.sqlite.prepare('UPDATE agents SET auto_process_mode = ? WHERE id = ?').run('assigned', 'agent-1');

  const runService = new RunService(handle, {
    executor: async () => ({ exitCode: 0, stdout: 'ok' }),
    runsDir: join(dir, 'runs'),
    defaultTimeoutMs: 5_000,
  });
  const dispatcher = new DispatcherService(handle, {
    runService,
    config: { backoffBaseMs: 0, leaseMs: 1_000, leaseExpireMs: 5_000 },
  });
  return { handle, dispatcher };
}

function addIssue(handle: DbHandle, id: string): void {
  handle.db.insert(issues).values({
    id, identifier: `MDS-${id}`, title: `issue ${id}`, state: 'todo', priority: 'low',
    assigneeType: 'agent', assigneeId: 'agent-1', creatorType: 'user', creatorId: 'u1',
    teamId: 'team-1', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }).run();
}

/** 登记一条待领派单（模拟 deliverToAgent 写入的 offer）。 */
function offer(handle: DbHandle, issueId: string, model: string | null, selection: string | null): void {
  handle.sqlite.prepare(
    `INSERT INTO schedule_dispatches (id, config_id, issue_id, agent_id, status, created_at, model_id, model_selection)
     VALUES (?, 'cfg-1', ?, 'agent-1', 'pending', ?, ?, ?)`,
  ).run(`offer-${issueId}`, issueId, '2026-12-12T00:00:00.000Z', model, selection);
}

test('自动选型：不下死命令，允许换成本机可用模型', (t) => {
  const { handle, dispatcher } = setup(t);
  addIssue(handle, 'auto');
  offer(handle, 'auto', 'deepseek-v4-1-flash', 'automatic');

  const task = dispatcher.claimExternal('agent-1', 'team-1');
  assert.ok(task, '应能领取');
  const prompt = task.issue.promptText as string;
  assert.match(prompt, /自动选型/, '必须标明是自动选型');
  assert.match(prompt, /改用本机可用的模型/, '必须允许换模型');
  assert.doesNotMatch(prompt, /不要切换模型/, '自动选型不得出现死命令');
  // 任务正文仍要完整下发。
  assert.match(prompt, /MDS-auto|issue auto/, '任务正文不能被模型指令挤掉');
});

test('用户指定：保留「不许换模型」的硬约束', (t) => {
  const { handle, dispatcher } = setup(t);
  addIssue(handle, 'user');
  offer(handle, 'user', 'deepseek-v4-1-flash', 'user');

  const task = dispatcher.claimExternal('agent-1', 'team-1');
  assert.ok(task);
  const prompt = task.issue.promptText as string;
  assert.match(prompt, /使用派单指定模型/);
  assert.match(prompt, /不要切换模型/);
});

test('历史数据无来源列：按自动选型处理，旧单不再被卡死', (t) => {
  const { handle, dispatcher } = setup(t);
  addIssue(handle, 'legacy');
  offer(handle, 'legacy', 'deepseek-v4-1-flash', null);

  const task = dispatcher.claimExternal('agent-1', 'team-1');
  assert.ok(task);
  const prompt = task.issue.promptText as string;
  assert.doesNotMatch(prompt, /不要切换模型/, '无来源信息时不得下死命令');
  assert.match(prompt, /改用本机可用的模型/);
});

test('未指定模型：不加任何模型指令', (t) => {
  const { handle, dispatcher } = setup(t);
  addIssue(handle, 'nomodel');
  offer(handle, 'nomodel', null, null);

  const task = dispatcher.claimExternal('agent-1', 'team-1');
  assert.ok(task);
  const prompt = task.issue.promptText as string;
  assert.doesNotMatch(prompt, /指定模型|建议模型/, '无模型时不应出现模型指令');
});
