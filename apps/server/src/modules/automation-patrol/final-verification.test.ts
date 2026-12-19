import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import Fastify from 'fastify';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';
import { verifyDeliveries, type FinalVerification } from './final-verification.ts';
import { registerPatrolRoutes } from './routes.ts';
import { PatrolService } from './service.ts';

test('轮巡结束后手动校验最新 dev，隔离工作区、按仓库去重并保留已完成状态', { timeout: 120_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-final-'));
  const db = openDatabase(join(root, 'test.db'));
  const app = Fastify();
  const issues = new IssueService(db);
  const service = new PatrolService({ db, env: {}, metrics: fixtureMetrics, issues: () => issues,
    storageIssue: () => undefined, authorizeOwner: () => undefined, eligible: () => true });
  t.after(async () => {
    await service.close();
    await app.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  migrateDatabase(db);
  const repo = join(root, 'repo');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '--bare', 'remote.git');
  git('init', '--initial-branch=dev', repo);
  const run = (...args: string[]) => git('-C', repo, ...args);
  run('config', 'user.name', 'Test');
  run('config', 'user.email', 'test@example.test');
  run('remote', 'add', 'origin', join(root, 'remote.git'));
  const counter = join(root, 'checks.txt');
  const pkg = { name: 'fixture', version: '1.0.0', scripts: { verify: 'node check.cjs', test: 'exit 1' } };
  writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg));
  writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ name: pkg.name, version: pkg.version,
    lockfileVersion: 3, packages: { '': { name: pkg.name, version: pkg.version } } }));
  const publish = (content: string) => {
    writeFileSync(join(repo, 'check.cjs'), content);
    run('add', '.');
    run('commit', '-m', 'version');
    run('push', 'origin', 'dev');
    return run('rev-parse', 'HEAD');
  };
  const head = publish('process.exit(1)');
  const latest = publish("require('node:fs').appendFileSync(" + JSON.stringify(counter) + ",process.cwd()+'\\n')");
  writeFileSync(join(repo, 'check.cjs'), 'do not touch');
  db.sqlite.exec("INSERT INTO teams(id,name,key) VALUES ('team','测试','PAT'); INSERT INTO projects(id,name,slug,team_id) VALUES ('project','测试项目','test','team')");
  const create = (title: string) => issues.create({ teamId: 'team', projectId: 'project', title, state: 'todo' });
  const a = create('第一个事项'), b = create('第二个事项');
  db.sqlite.prepare('INSERT INTO automation_patrol_configs(id,team_id,owner_id,settings) VALUES (?,?,?,?)')
    .run('patrol-one', 'team', 'owner', JSON.stringify({ dispatch: { agentId: 'agent' }, projects: ['project'] }));
  const complete = (issue: typeof a) => {
    db.sqlite.prepare("UPDATE issues SET state='done' WHERE id=?").run(issue.id);
    db.sqlite.prepare('INSERT INTO automation_patrol_tasks(issue_id,team_id,project_id,phase,data) VALUES (?,?,?,?,?)')
      .run(issue.id, 'team', 'project', 'done', JSON.stringify({ issueId: issue.id, projectId: 'project', projectName: '测试项目',
        identifier: issue.identifier, title: issue.title, repairs: 0, phase: 'done', repository: repo, patrolId: 'patrol-one', head, mergedSha: head }));
  };
  let desktop = false;
  registerPatrolRoutes(app, { service: () => service, authorize: () => 'owner', desktop: () => desktop, dbPath: () => db.path });
  const url = '/api/automation/patrol/patrol-one';
  const start = () => app.inject({ method: 'POST', url: url + '/verify' });
  const read = async () => (await app.inject({ method: 'GET', url })).json().finalVerification;
  const finish = async () => {
    for (let i = 0; i < 850; i++) {
      const current = service.finalVerification(service.resolvePatrol('patrol-one'), service.tasksForPatrol('patrol-one'));
      if (current.report?.finishedAt) return current.report;
      await delay(100);
    }
    throw new Error('等待项目验证超时');
  };
  complete(a);
  assert.equal((await start()).statusCode, 403);
  desktop = true;
  assert.equal((await start()).statusCode, 409);
  complete(b);
  assert.equal((await read()).available, true);
  assert.equal((await read()).report, undefined);
  assert.equal((await app.inject({ method: 'POST', url: url + '/verify', payload: { command: 'x' } })).statusCode, 400);
  assert.equal((await start()).statusCode, 202);
  assert.equal((await start()).statusCode, 202);
  const report = await finish();
  assert.equal(report.status, 'passed', JSON.stringify(report));
  assert.equal(report.items.length, 1);
  assert.equal(report.items[0]?.sha, latest);
  assert.equal((await read()).report.status, 'passed');
  assert.equal(readFileSync(join(repo, 'check.cjs'), 'utf8'), 'do not touch');
  assert.equal(service.logs('patrol-one').filter(l => l.action === '开始一键验证').length, 1);
  await start();
  assert.equal((await finish()).items[0]?.cached, true);
  const executions = readFileSync(counter, 'utf8').trim().split('\n');
  assert.equal(executions.length, 1);
  assert.notEqual(executions[0], repo);
  publish('process.exit(1)');
  await start();
  assert.equal((await finish()).status, 'failed');
  assert.deepEqual(service.tasksForPatrol('patrol-one').map(task => task.phase), ['done', 'done']);
  const stale: FinalVerification = { status: 'running', items: [], startedAt: new Date().toISOString() };
  await verifyDeliveries([{ project: '测试项目', repo, head }], stale, new AbortController().signal, async () => {
    publish('process.exit(0)');
    return { mode: 'cold' };
  });
  assert.equal(stale.status, 'stale');
});
