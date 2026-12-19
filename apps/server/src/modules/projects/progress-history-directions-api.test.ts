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

const AUTH_TOKEN = 'tan11092-directions-token';
const AUTH_SECRET = 'tan11092-directions-local-auth-secret-0123456789abcdef';

interface Point {
  date: string;
  total: number;
  done: number;
  started: number;
  measurement: 'measured' | 'continued';
  measuredAt: string | null;
}
interface Response {
  scopes: Array<{ key: string; coverageStart: string | null; points: Point[] }>;
}

/**
 * 两个方向的实际 HTTP 响应：M1 → M2 与 M2 → M1。
 * 每次移动都必须同时刷新移出范围与移入范围的 measuredAt，且未来日不产出点。
 */
test('TAN-11092 返修 API：M1→M2 与 M2→M1 两个方向的实际响应', async (t) => {
  const clock = { value: '2026-12-01T09:00:00.000Z' };
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11092-directions-'));
  const dbPath = join(dir, 'progress.db');
  let handle = openDatabase(dbPath);
  migrateDatabase(handle);
  setProgressClockForTests(() => clock.value);
  let projectId = '';
  let m1 = '';
  let m2 = '';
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
           ('ws-done', 'ta', 'done', 'Done', 'completed', 2, 1, 0),
           ('ws-canceled', 'ta', 'canceled', 'Canceled', 'canceled', 3, 1, 0)`,
      )
      .run();
    const projects = new ProjectService(handle);
    const issues = new IssueService(handle);
    const project = projects.createProject({ name: '方向样本', slug: 'tan11092-directions', teamId: 'ta' });
    projectId = project.id;
    m1 = projects.createMilestone(project.id, { name: 'M1' }).id;
    m2 = projects.createMilestone(project.id, { name: 'M2' }).id;
    const issue = issues.create({
      teamId: 'ta', title: '方向样本事项', state: 'todo',
      projectId: project.id, milestoneId: m1,
    });
    clock.value = '2026-12-03T09:00:00.000Z';
    issues.update(issue.id, { version: issues.get(issue.id).version, milestoneId: m2 });
    clock.value = '2026-12-04T09:00:00.000Z';
    issues.update(issue.id, { version: issues.get(issue.id).version, milestoneId: m1 });
    clock.value = '2026-12-04T12:00:00.000Z';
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
  const apiClock = '2026-12-04T12:00:00.000Z';
  setProgressClockForTests(() => apiClock);
  t.after(async () => {
    setProgressClockForTests(null);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const headers = { 'x-daex-token': AUTH_TOKEN, 'content-type': 'application/json' };
  const query = 'from=2026-12-01&to=2026-12-06&timezone=UTC&groupBy=milestone';
  const url = `/api/projects/${projectId}/progress-history?${query}`;
  const response = await app.inject({ method: 'GET', url, headers });
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json() as Response;
  const m1Scope = body.scopes.find((scope) => scope.key === `milestone:${m1}`)!;
  const m2Scope = body.scopes.find((scope) => scope.key === `milestone:${m2}`)!;

  // 方向一：12-03 M1 → M2。M1 移出当天 total=0 但 measuredAt 必须是 12-03；M2 移入当天有值。
  assert.deepEqual(m1Scope.points.map((point) => [
    point.date, point.total, point.measurement, point.measuredAt,
  ]), [
    ['2026-12-01', 1, 'measured', '2026-12-01T09:00:00.000Z'],
    ['2026-12-02', 1, 'continued', '2026-12-01T09:00:00.000Z'],
    ['2026-12-03', 0, 'measured', '2026-12-03T09:00:00.000Z'],
    ['2026-12-04', 1, 'measured', '2026-12-04T09:00:00.000Z'],
  ]);
  assert.deepEqual(m2Scope.points.map((point) => [
    point.date, point.total, point.measurement, point.measuredAt,
  ]), [
    ['2026-12-03', 1, 'measured', '2026-12-03T09:00:00.000Z'],
    ['2026-12-04', 0, 'measured', '2026-12-04T09:00:00.000Z'],
  ]);
  assert.deepEqual(m1Scope.points.at(-1)!.date, '2026-12-04', '未来日 12-05/12-06 不得产出点');
  assert.deepEqual(m2Scope.points.at(-1)!.date, '2026-12-04');

  const outDir = join(dir, 'acceptance');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'progress-history-directions-response.json'), `${JSON.stringify(body, null, 2)}\n`);
  writeFileSync(join(outDir, 'progress-history-directions-summary.json'), `${JSON.stringify({
    milestoneM1: m1,
    milestoneM2: m2,
    moveOut: m1Scope.points.filter((point) => point.date === '2026-12-03'),
    moveIn: m2Scope.points.filter((point) => point.date === '2026-12-03'),
    moveBackOut: m2Scope.points.filter((point) => point.date === '2026-12-04'),
    moveBackIn: m1Scope.points.filter((point) => point.date === '2026-12-04'),
  }, null, 2)}\n`);
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, 'progress-history-directions-response.json'), 'utf8')), body);
  t.diagnostic(`两个方向的响应样例已写入临时目录 ${outDir}`);

  handle = openDatabase(dbPath);
  try {
    const events = handle.sqlite
      .prepare('SELECT seq, occurred_at, kind FROM project_progress_events ORDER BY occurred_at, seq')
      .all() as Array<{ seq: number; occurred_at: string; kind: string }>;
    assert.deepEqual(events.map((event) => [event.seq, event.occurred_at]), [
      [1, '2026-12-01T09:00:00.000Z'],
      [2, '2026-12-03T09:00:00.000Z'],
      [3, '2026-12-04T09:00:00.000Z'],
    ]);
  } finally {
    closeDatabase(handle);
  }
});
