import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { setProgressClockForTests } from './progress-history.ts';
import { ProjectService } from './service.ts';

const AUTH_TOKEN = 'tan11092-coverage-token';
const AUTH_SECRET = 'tan11092-coverage-local-auth-secret-0123456789abcdef';

interface CoverageResponse {
  coverageStart: string | null;
  partialCoverage: boolean;
  coverageNote: string | null;
  scopes: Array<{
    key: string;
    coverageStart: string | null;
    partialCoverage: boolean;
    points: Array<{ date: string }>;
  }>;
}

/** 实际 HTTP 响应：跨项目移动后，A/B 的根与 scope 覆盖日必须各自按影响本范围的事件计算。 */
test('TAN-11092 返修 API：跨项目移动的覆盖日期与实际响应', async (t) => {
  const clock = { value: '2026-12-01T09:00:00.000Z' };
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11092-coverage-'));
  const dbPath = join(dir, 'progress.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  setProgressClockForTests(() => clock.value);
  let projectA = '';
  let projectB = '';
  let milestoneN1 = '';
  try {
    handle.sqlite
      .prepare("insert into teams (id, name, key) values ('ta', 'Team A', 'TA')")
      .run();
    handle.sqlite
      .prepare(
        `insert into workflow_states (id, team_id, key, name, category, position, is_active, is_default)
         values
           ('ws-todo', 'ta', 'todo', 'Todo', 'unstarted', 0, 1, 1),
           ('ws-progress', 'ta', 'in_progress', 'In Progress', 'started', 1, 1, 0),
           ('ws-done', 'ta', 'done', 'Done', 'completed', 2, 1, 0)`,
      )
      .run();
    const projects = new ProjectService(handle);
    const issues = new IssueService(handle);
    const a = projects.createProject({ name: 'A', slug: 'coverage-a', teamId: 'ta' });
    projectA = a.id;
    projects.createMilestone(a.id, { name: 'M1' });
    const b = projects.createProject({ name: 'B', slug: 'coverage-b', teamId: 'ta' });
    projectB = b.id;
    milestoneN1 = projects.createMilestone(b.id, { name: 'N1' }).id;
    const issue = issues.create({
      teamId: 'ta', title: '覆盖样本', state: 'done', projectId: a.id,
    });
    clock.value = '2026-12-02T09:00:00.000Z';
    issues.update(issue.id, { version: issues.get(issue.id).version, projectId: b.id });
    clock.value = '2026-12-02T10:00:00.000Z';
    issues.update(issue.id, { version: issues.get(issue.id).version, milestoneId: milestoneN1 });
    clock.value = '2026-12-02T12:00:00.000Z';
    closeDatabase(handle);
  } finally {
    setProgressClockForTests(null);
  }

  const app = buildApp({
    env: {
      AUTH_TOKEN, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath,
      DAEX_AUTH_SECRET: AUTH_SECRET, DAEX_DISPATCH_LOOP: '0', DAEX_RATE_LIMIT: 'off',
    },
    auth: { secret: AUTH_SECRET },
  });
  const apiClock = { value: '2026-12-02T12:00:00.000Z' };
  setProgressClockForTests(() => apiClock.value);
  t.after(async () => {
    setProgressClockForTests(null);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const headers = { 'x-daex-token': AUTH_TOKEN, 'content-type': 'application/json' };
  const range = 'from=2026-12-01&to=2026-12-03&timezone=UTC';

  const aResponse = await app.inject({
    method: 'GET', url: `/api/projects/${projectA}/progress-history?${range}`, headers,
  });
  assert.equal(aResponse.statusCode, 200, aResponse.body);
  const aBody = aResponse.json() as CoverageResponse;
  assert.equal(aBody.coverageStart, '2026-12-01');
  assert.equal(aBody.scopes[0]!.coverageStart, '2026-12-01');
  assert.equal(aBody.partialCoverage, false);

  const bResponse = await app.inject({
    method: 'GET', url: `/api/projects/${projectB}/progress-history?${range}&milestoneId=${milestoneN1}`, headers,
  });
  assert.equal(bResponse.statusCode, 200, bResponse.body);
  const bBody = bResponse.json() as CoverageResponse;
  assert.equal(bBody.coverageStart, '2026-12-02', 'B 不能继承进入本项目之前的事件');
  assert.equal(bBody.scopes[0]!.coverageStart, '2026-12-02');
  assert.equal(bBody.partialCoverage, false);

  const outDir = join(dir, 'acceptance');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'progress-history-coverage-A.json'), `${JSON.stringify(aBody, null, 2)}\n`);
  writeFileSync(join(outDir, 'progress-history-coverage-B.json'), `${JSON.stringify(bBody, null, 2)}\n`);
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, 'progress-history-coverage-A.json'), 'utf8')), aBody);
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, 'progress-history-coverage-B.json'), 'utf8')), bBody);
  t.diagnostic(`A/B 覆盖日期响应样例已写入临时目录 ${outDir}`);
});
