import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import type { Mailer } from '../../server/src/modules/auth/mailer.ts';
import { buildApp } from '../../server/src/app.ts';
import { closeDatabase, openDatabase } from '../../server/src/db/client.ts';
import { migrateDatabase } from '../../server/src/db/migrate.ts';
import { IssueService } from '../../server/src/modules/issues/service.ts';
import { ProjectService } from '../../server/src/modules/projects/service.ts';
import { setProgressClockForTests } from '../../server/src/modules/projects/progress-history.ts';
import { createApiClient } from '../src/lib/api.ts';
import { ProjectsApi } from '../src/features/projects/api.ts';
import { createProjectProgressChart } from '../src/features/projects/progress-history-controller.ts';

/**
 * TAN-11093 真实联调：隔离 SQLite + 真实 Fastify HTTP + 真实登录客户端 + 真实 DOM 渲染。
 * 时钟固定仅为可重放夹具；数值由服务端 progress-history 产生，前端不做任何推算。
 */
const AUTH_TOKEN = 'tan11093-token';
const AUTH_SECRET = 'tan11093-local-auth-secret-0123456789abcdef';
const TEAM = 'ta';

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
  url: 'http://localhost/',
});
const { window } = dom;
globalThis.window = window as unknown as Window & typeof globalThis;
globalThis.document = window.document as unknown as Document;
globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
globalThis.Event = window.Event as unknown as typeof Event;
globalThis.location = window.location as unknown as Location;
globalThis.history = window.history as unknown as History;

interface UiRow {
  date: string;
  total: number;
  started: number;
  done: number;
}

function readRows(host: HTMLElement): UiRow[] {
  return [...host.querySelectorAll<HTMLTableRowElement>('table tbody tr')].map((row) => ({
    date: row.children[0]!.textContent!.trim(),
    total: Number(row.children[1]!.textContent),
    started: Number(row.children[2]!.textContent),
    done: Number(row.children[3]!.textContent),
  }));
}

async function waitForRows(host: HTMLElement, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (host.querySelector('table tbody tr')) return;
    await new Promise((done) => setTimeout(done, 15));
  }
  throw new Error(`历史表格未在 ${timeoutMs}ms 内出现：${host.textContent ?? ''}`);
}

test('真实 API JSON 与界面三组以上数值一致，里程碑只读自身范围', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11093-'));
  const dbPath = join(dir, 'progress.db');
  const clock = { value: '2026-12-01T09:00:00.000Z' };
  let handle = openDatabase(dbPath);
  migrateDatabase(handle);
  setProgressClockForTests(() => clock.value);
  let projectId = '';
  let milestoneA = '';
  let milestoneB = '';
  try {
    handle.sqlite
      .prepare("insert into teams (id, name, key) values ('ta', 'TAN-11093 测试团队', 'T93')")
      .run();
    handle.sqlite
      .prepare(
        `insert into workflow_states (id, team_id, key, name, category, position, is_active, is_default)
         values
           ('ws-backlog', 'ta', 'backlog', 'Backlog', 'backlog', 0, 1, 1),
           ('ws-todo', 'ta', 'todo', 'Todo', 'unstarted', 1, 1, 0),
           ('ws-progress', 'ta', 'in_progress', 'In Progress', 'started', 2, 1, 0),
           ('ws-done', 'ta', 'done', 'Done', 'completed', 3, 1, 0)`,
      )
      .run();
    const projects = new ProjectService(handle);
    const issues = new IssueService(handle);
    const project = projects.createProject({
      name: 'TAN-11093 实测项目', slug: 'tan-11093-live', teamId: TEAM,
    });
    projectId = project.id;
    milestoneA = projects.createMilestone(project.id, { name: '里程碑 A' }).id;
    milestoneB = projects.createMilestone(project.id, { name: '里程碑 B' }).id;
    const issue = issues.create({
      teamId: TEAM, title: '真实历史事项', state: 'todo',
      projectId: project.id, milestoneId: milestoneA,
    });
    const patch = (state: string, milestoneId?: string): void => {
      const version = issues.get(issue.id).version;
      issues.update(issue.id, {
        version,
        state,
        ...(milestoneId ? { milestoneId } : {}),
      });
    };
    clock.value = '2026-12-02T09:00:00.000Z';
    patch('in_progress');
    clock.value = '2026-12-03T09:00:00.000Z';
    patch('done');
    clock.value = '2026-12-04T09:00:00.000Z';
    patch('in_progress'); // 完成后重开：done 必须回落
    clock.value = '2026-12-05T09:00:00.000Z';
    patch('in_progress', milestoneB); // A→B 移出，A 当天实测为 0
    clock.value = '2026-12-05T12:00:00.000Z';
  } finally {
    setProgressClockForTests(null);
    closeDatabase(handle);
  }

  const mailTokens: string[] = [];
  const mailer: Mailer = {
    async sendPasswordReset() {},
    async sendEmailVerification(mail) { mailTokens.push(mail.token); },
  };
  const app = buildApp({
    env: {
      AUTH_TOKEN,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_DB_PATH: dbPath,
      DAEX_DISPATCH_LOOP: '0',
      DAEX_RATE_LIMIT: 'off',
      LOG_LEVEL: 'silent',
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
  setProgressClockForTests(() => '2026-12-05T12:00:00.000Z');
  t.after(async () => {
    setProgressClockForTests(null);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  let accessToken = '';
  const client = createApiClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: () => AUTH_TOKEN,
    bearerToken: () => accessToken,
    headers: { 'x-daex-team': TEAM },
    onError: () => {},
  });
  const email = `tan11093-${Date.now()}@example.com`;
  const password = 'Passw0rd!';
  const registered = await client.post<{ user: { id: string } }>('/api/auth/register', {
    email, name: 'TAN-11093 登录用户', password,
  });
  assert.ok(registered.user.id);
  handle = openDatabase(dbPath);
  handle.sqlite
    .prepare('insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)')
    .run(TEAM, registered.user.id, 'member', '2026-12-05T12:00:00.000Z', '2026-12-05T12:00:00.000Z');
  closeDatabase(handle);
  await client.post('/api/auth/email/verify', { email, code: mailTokens.at(-1) });
  const logged = await client.post<{ tokens: { accessToken: string } }>('/api/auth/login', {
    email, password,
  });
  accessToken = logged.tokens.accessToken;
  assert.ok(accessToken, '真实登录必须返回 accessToken');

  const api = new ProjectsApi(client);
  const query = { from: '2026-12-01', to: '2026-12-05', timezone: 'UTC' };
  const projectHistory = await api.progressHistory(projectId, query);
  const milestoneHistory = await api.progressHistory(projectId, { ...query, milestoneId: milestoneA });
  const projectScope = projectHistory.scopes.find((scope) => scope.key === 'project')!;
  const milestoneScope = milestoneHistory.scopes.find((scope) => scope.id === milestoneA)!;
  assert.ok(projectScope.points.length >= 3);
  assert.equal(projectScope.points.at(-1)!.done, 0, '重开后完成数回落');
  assert.equal(milestoneScope.name, '里程碑 A');
  assert.equal(milestoneScope.points.at(-1)!.total, 0, '移出里程碑 A 后实测为 0');

  const root = window.document.querySelector<HTMLElement>('#app')!;
  root.innerHTML = '';
  const panel = window.document.createElement('div');
  root.append(panel);
  const controller = createProjectProgressChart(panel, {
    api,
    projectId,
    timezone: 'UTC',
    days: 5,
    now: () => new Date('2026-12-05T12:00:00.000Z'),
  });

  controller.setScope('');
  await waitForRows(panel);
  const projectRows = readRows(panel);
  assert.deepEqual(projectRows, projectScope.points.map((point) => ({
    date: point.date, total: point.total, started: point.started, done: point.done,
  })));
  assert.ok(projectRows.length >= 3, '至少三组界面数值需要逐一核对');

  controller.setScope(milestoneA);
  await waitForRows(panel);
  const milestoneRows = readRows(panel);
  assert.deepEqual(milestoneRows, milestoneScope.points.map((point) => ({
    date: point.date, total: point.total, started: point.started, done: point.done,
  })));
  assert.match(panel.textContent ?? '', /里程碑 A/);
  assert.doesNotMatch(panel.querySelector('[data-role="detail"]')?.textContent ?? '', /里程碑 B/);
  controller.dispose();

  const outDir = join(dir, 'acceptance');
  mkdirSync(outDir, { recursive: true });
  const evidence = {
    label: '真实 Fastify + SQLite + 登录客户端（固定时钟夹具，非生产数据）',
    projectId,
    milestoneA,
    milestoneB,
    loginEmail: email.replace(/^[^@]+/, 'tan11093-***'),
    api: { project: projectHistory, milestone: milestoneHistory },
    ui: { projectRows, milestoneRows },
    matchedGroups: projectRows.length + milestoneRows.length,
  };
  writeFileSync(join(outDir, 'progress-history-real.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, 'progress-history-real.json'), 'utf8')), evidence);
  t.diagnostic(`真实 API/UI 对照已写入临时目录 ${join(outDir, 'progress-history-real.json')}`);
});
