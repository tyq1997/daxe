import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { Mailer } from '../auth/mailer.ts';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { ProjectService } from './service.ts';
import { setProgressClockForTests } from './progress-history.ts';

const AUTH_TOKEN = 'tan11092-token';
const AUTH_SECRET = 'tan11092-local-auth-secret-0123456789abcdef';

/** 真实 HTTP + SQLite：可重复请求、无权限隔离、有界参数与实际响应样例。 */
test('TAN-11092 API：固定时钟响应可重复，越权 404，日期边界 400', async (t) => {
  const clock = { value: '2026-12-01T09:00:00.000Z' };
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11092-'));
  const dbPath = join(dir, 'progress.db');
  const outPath = join(dir, 'acceptance', 'progress-history-response.json');
  let handle = openDatabase(dbPath);
  let projectId = '';
  migrateDatabase(handle);
  setProgressClockForTests(() => clock.value);
  try {
    handle.sqlite
      .prepare("insert into teams (id, name, key) values ('ta', 'Team A', 'TA'), ('tb', 'Team B', 'TB')")
      .run();
    handle.sqlite
      .prepare(
        `insert into workflow_states (id, team_id, key, name, category, position, is_active, is_default)
         values
           ('ws-backlog', 'ta', 'backlog', 'Backlog', 'backlog', 0, 1, 1),
           ('ws-todo', 'ta', 'todo', 'Todo', 'unstarted', 1, 1, 0),
           ('ws-progress', 'ta', 'in_progress', 'In Progress', 'started', 2, 1, 0),
           ('ws-done', 'ta', 'done', 'Done', 'completed', 3, 1, 0),
           ('ws-canceled', 'ta', 'canceled', 'Canceled', 'canceled', 4, 1, 0)`,
      )
      .run();
    const projects = new ProjectService(handle);
    const issues = new IssueService(handle);
    const project = projects.createProject({ name: 'TAN-11092 历史项目', slug: 'tan-11092-history', teamId: 'ta' });
    const milestone = projects.createMilestone(project.id, { name: 'M1' });
    const issue = issues.create({
      teamId: 'ta', title: 'API 样本事项', state: 'todo',
      projectId: project.id, milestoneId: milestone.id,
    });
    clock.value = '2026-12-02T09:00:00.000Z';
    issues.update(issue.id, { version: issues.get(issue.id).version, state: 'done' });
    projectId = project.id;
    closeDatabase(handle);
  } finally {
    setProgressClockForTests(null);
  }

  const mailTokens: string[] = [];
  const mailer: Mailer = {
    async sendPasswordReset() {},
    async sendEmailVerification(mail) { mailTokens.push(mail.token); },
  };
  const app = buildApp({
    env: {
      AUTH_TOKEN, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath,
      DAEX_AUTH_SECRET: AUTH_SECRET, DAEX_DISPATCH_LOOP: '0', DAEX_RATE_LIMIT: 'off',
    },
    auth: {
      secret: AUTH_SECRET,
      mailer,
      rateLimits: {
        register: { limit: 100, windowMs: 60_000 },
        'verify-email': { limit: 100, windowMs: 60_000 },
        login: { limit: 100, windowMs: 60_000 },
      },
    },
  });
  // 请求阶段也固定时钟，确保两次请求连 generatedAt 都完全一致。
  const apiClock = '2026-12-05T12:00:00.000Z';
  setProgressClockForTests(() => apiClock);
  t.after(async () => {
    setProgressClockForTests(null);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const base = { 'x-daex-token': AUTH_TOKEN, 'content-type': 'application/json' };
  const url = `/api/projects/${projectId}/progress-history?from=2026-12-01&to=2026-12-03&timezone=UTC`;
  const first = await app.inject({ method: 'GET', url, headers: base });
  assert.equal(first.statusCode, 200, first.body);
  const body = first.json() as {
    generatedAt: string;
    coverageStart: string | null;
    scopes: Array<{ key: string; points: Array<{ date: string; total: number; done: number }> }>;
  };
  assert.equal(body.coverageStart, '2026-12-01');
  assert.deepEqual(body.scopes[0]!.points.map((point) => [point.date, point.total, point.done]), [
    ['2026-12-01', 1, 0],
    ['2026-12-02', 1, 1],
    ['2026-12-03', 1, 1],
  ]);
  const second = await app.inject({ method: 'GET', url, headers: base });
  assert.equal(second.statusCode, 200, second.body);
  assert.equal(second.body, first.body, '相同固定数据与请求必须得到相同响应');

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(body, null, 2)}\n`);
  assert.deepEqual(JSON.parse(readFileSync(outPath, 'utf8')), body);
  t.diagnostic(`响应样例已写入临时目录 ${outPath}`);

  const email = `tan11092-${Date.now()}@example.com`;
  const register = await app.inject({
    method: 'POST', url: '/api/auth/register', headers: base,
    payload: { email, name: '外部成员', password: 'Passw0rd!' },
  });
  assert.equal(register.statusCode, 201, register.body);
  const userId = (register.json() as { user: { id: string } }).user.id;
  handle = openDatabase(dbPath);
  handle.sqlite
    .prepare('insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)')
    .run('tb', userId, 'member', apiClock, apiClock);
  closeDatabase(handle);
  const verified = await app.inject({
    method: 'POST', url: '/api/auth/email/verify', headers: base,
    payload: { email, code: mailTokens.at(-1) },
  });
  assert.equal(verified.statusCode, 200, verified.body);
  const logged = await app.inject({
    method: 'POST', url: '/api/auth/login', headers: base,
    payload: { email, password: 'Passw0rd!' },
  });
  assert.equal(logged.statusCode, 200, logged.body);
  const token = (logged.json() as { tokens: { accessToken: string } }).tokens.accessToken;
  const forbidden = await app.inject({
    method: 'GET', url, headers: {
      ...base, authorization: `Bearer ${token}`, 'x-daex-team': 'tb',
    },
  });
  assert.equal(forbidden.statusCode, 404, forbidden.body);

  const tooWide = await app.inject({
    method: 'GET',
    url: `/api/projects/${projectId}/progress-history?from=2026-12-01&to=2029-12-01&timezone=UTC`,
    headers: base,
  });
  assert.equal(tooWide.statusCode, 400, tooWide.body);
  const badZone = await app.inject({
    method: 'GET',
    url: `/api/projects/${projectId}/progress-history?from=2026-12-01&to=2026-12-03&timezone=Mars/Olympus`,
    headers: base,
  });
  assert.equal(badZone.statusCode, 400, badZone.body);
  handle = openDatabase(dbPath);
  try {
    assert.equal(
      (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM project_progress_events').get() as { count: number }).count,
      2,
      '两条事项写入应恰好追加两条状态事件',
    );
  } finally {
    closeDatabase(handle);
  }
});
