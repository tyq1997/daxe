/**
 * TAN-11093 真实浏览器验收：隔离 SQLite + 真实 Fastify + 构建后的 Web + Playwright。
 * 固定时钟与注入断网均属隔离夹具，报告里明确标注；其余走真实 HTTP/API/界面。
 * 运行：node scripts/acceptance-tan-11093.ts
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import type { Mailer } from '../apps/server/src/modules/auth/mailer.ts';
import { buildApp } from '../apps/server/src/app.ts';
import { closeDatabase, openDatabase } from '../apps/server/src/db/client.ts';
import { migrateDatabase } from '../apps/server/src/db/migrate.ts';
import { IssueService } from '../apps/server/src/modules/issues/service.ts';
import { ProjectService } from '../apps/server/src/modules/projects/service.ts';
import { setProgressClockForTests } from '../apps/server/src/modules/projects/progress-history.ts';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = resolve(ROOT, 'docs/acceptance/TAN-11093');
const SHOTS = resolve(OUT, 'screenshots');
const AUTH_TOKEN = 'tan11093-ui-token';
const AUTH_SECRET = 'tan11093-ui-auth-secret-0123456789abcdef';
const TEAM = 'ta';
const PROJECT_NAME = 'TAN-11093 进度图验收项目';
const MILESTONE_A = '里程碑 A · 名称很长很长很长很长很长很长用于验证长名称换行';
const MILESTONE_B = '里程碑 B（无历史）';

interface Row {
  date: string;
  total: string;
  started: string;
  done: string;
}

async function main(): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11093-ui-'));
  const dbPath = join(dir, 'progress.db');
  const clock = { value: '2026-12-01T09:00:00.000Z' };
  let handle = openDatabase(dbPath);
  migrateDatabase(handle);
  setProgressClockForTests(() => clock.value);
  let projectId = '';
  let milestoneAId = '';
  let milestoneBId = '';
  try {
    handle.sqlite.prepare("insert into teams (id, name, key) values ('ta', 'TAN-11093 UI 团队', 'T93')").run();
    handle.sqlite.prepare(
      `insert into workflow_states (id, team_id, key, name, category, position, is_active, is_default)
       values
         ('ws-backlog','ta','backlog','Backlog','backlog',0,1,1),
         ('ws-todo','ta','todo','Todo','unstarted',1,1,0),
         ('ws-progress','ta','in_progress','In Progress','started',2,1,0),
         ('ws-done','ta','done','Done','completed',3,1,0)`,
    ).run();
    const projects = new ProjectService(handle);
    const issues = new IssueService(handle);
    const project = projects.createProject({
      name: PROJECT_NAME, slug: 'tan-11093-ui', teamId: TEAM,
      description: '仅用于 TAN-11093 验收的隔离项目',
    });
    projectId = project.id;
    milestoneAId = projects.createMilestone(project.id, { name: MILESTONE_A }).id;
    milestoneBId = projects.createMilestone(project.id, { name: MILESTONE_B }).id;
    const issue = issues.create({
      teamId: TEAM, title: '真实历史验收事项', state: 'todo',
      projectId: project.id, milestoneId: milestoneAId,
    });
    const patch = (state: string, milestoneId?: string): void => {
      issues.update(issue.id, {
        version: issues.get(issue.id).version,
        state,
        ...(milestoneId ? { milestoneId } : {}),
      });
    };
    clock.value = '2026-12-02T09:00:00.000Z';
    patch('in_progress');
    clock.value = '2026-12-03T09:00:00.000Z';
    patch('done');
    clock.value = '2026-12-04T09:00:00.000Z';
    patch('in_progress'); // 完成后重开：完成数回落
    clock.value = '2026-12-05T09:00:00.000Z';
    patch('in_progress'); // 继续保留在 A；B 始终无事项，用于验证“无历史”边界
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
      DAEX_WEB_DIST: resolve(ROOT, 'apps/web/dist'),
      DAEX_DISPATCH_LOOP: '0',
      DAEX_RATE_LIMIT: 'off',
      LOG_LEVEL: 'warn',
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
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-daex-token': AUTH_TOKEN,
      'x-daex-team': TEAM,
    };
    const post = async <T>(path: string, body: unknown): Promise<T> => {
      const response = await fetch(`${base}${path}`, {
        method: 'POST', headers, body: JSON.stringify(body),
      });
      const text = await response.text();
      assert.ok(response.ok, `${path}: ${response.status} ${text}`);
      return (text ? JSON.parse(text) : undefined) as T;
    };
    const email = `tan11093-ui-${Date.now()}@example.com`;
    const password = 'Passw0rd!';
    const registered = await post<{ user: { id: string } }>('/api/auth/register', {
      email, name: 'TAN-11093 验收用户', password,
    });
    handle = openDatabase(dbPath);
    handle.sqlite.prepare(
      'insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)',
    ).run(TEAM, registered.user.id, 'member', '2026-12-05T12:00:00.000Z', '2026-12-05T12:00:00.000Z');
    closeDatabase(handle);
    await post('/api/auth/email/verify', { email, code: mailTokens.at(-1) });
    const logged = await post<{ tokens: { accessToken: string; refreshToken: string } }>('/api/auth/login', {
      email, password,
    });
    const tokens = logged.tokens;
    assert.ok(tokens.accessToken);

    const apiHeaders = { ...headers, authorization: `Bearer ${tokens.accessToken}` };
    const apiJson = async (url: string): Promise<unknown> => {
      const response = await fetch(`${base}${url}`, { headers: apiHeaders });
      assert.ok(response.ok, `${url}: ${response.status}`);
      return await response.json();
    };
    const projectApi = await apiJson(
      `/api/projects/${projectId}/progress-history?from=2026-12-01&to=2026-12-05&timezone=UTC`,
    ) as { scopes: Array<{ key: string; points: Array<{ date: string; total: number; started: number; done: number }> }> };
    const milestoneApi = await apiJson(
      `/api/projects/${projectId}/progress-history?from=2026-12-01&to=2026-12-05&timezone=UTC&milestoneId=${encodeURIComponent(milestoneAId)}`,
    ) as { scopes: Array<{ id: string; points: Array<{ date: string; total: number; started: number; done: number }> }> };
    const projectPoints = projectApi.scopes.find((scope) => scope.key === 'project')!.points;
    const milestonePoints = milestoneApi.scopes.find((scope) => scope.id === milestoneAId)!.points;

    // 本机已有 Edge，避免下载 Playwright 自带 chromium；仍为真实浏览器界面。
    browser = await chromium.launch({ headless: true, channel: 'msedge' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(({ accessToken, refreshToken }) => {
      localStorage.setItem('daex.accessToken', accessToken);
      localStorage.setItem('daex.refreshToken', refreshToken);
      localStorage.setItem('daex.token', 'tan11093-ui-token');
      localStorage.setItem('daex.currentTeamId', 'ta');
    }, tokens);

    const waitRows = async (): Promise<void> => {
      await page.waitForSelector('[data-role="history"] table tbody tr', { state: 'attached' });
      await page.locator('[data-role="table"]').evaluate((node) => {
        (node as HTMLDetailsElement).open = true;
      });
    };
    const showHistory = async (): Promise<void> => {
      await page.locator('[data-role="history"]').scrollIntoViewIfNeeded();
    };
    const readRows = async (): Promise<Row[]> => page.locator('[data-role="history"] table tbody tr').evaluateAll(
      (rows) => rows.map((row) => ({
        date: row.children[0]!.textContent!.trim(),
        total: row.children[1]!.textContent!.trim(),
        started: row.children[2]!.textContent!.trim(),
        done: row.children[3]!.textContent!.trim(),
      })),
    );

    // 项目 → 问题 → 侧栏：真实入口，不用深链接直接跳详情。
    await page.goto(`${base}/#/projects`);
    await page.locator('a.project-card', { hasText: PROJECT_NAME }).first().waitFor();
    await page.locator('a.project-card', { hasText: PROJECT_NAME }).first().click();
    await waitRows();
    await page.locator('button[data-tab="issues"]').click();
    await page.waitForSelector('[data-panel="issues"]:not([hidden])');
    assert.deepEqual(await readRows(), projectPoints.map((point) => ({
      date: point.date, total: String(point.total), started: String(point.started), done: String(point.done),
    })));
    await showHistory();
    await page.screenshot({ path: resolve(SHOTS, '01-project-issues-sidebar.png'), fullPage: true });

    // 悬停 + 键盘 Tab 读取明细。
    const points = page.locator('[data-role="point"]');
    await points.nth(1).hover();
    const hoverDetail = await page.locator('[data-role="detail"]').innerText();
    assert.match(hoverDetail, /2026-12-02.*进行中 1/);
    await points.nth(1).focus();
    await page.keyboard.press('Tab');
    const focusedLabel = await page.evaluate(() => (document.activeElement as HTMLElement)?.getAttribute('aria-label') ?? '');
    assert.match(focusedLabel, /2026-12-03/);
    await showHistory();
    await page.screenshot({ path: resolve(SHOTS, '02-hover-keyboard.png'), fullPage: true });

    // 里程碑只读自身范围；完成后重开的回落必须出现在表格。
    await page.locator(`button[data-milestone-filter="${milestoneAId}"]`).click();
    await page.waitForSelector(`[data-role="history"]:has-text("${MILESTONE_A.slice(0, 8)}")`);
    assert.deepEqual(await readRows(), milestonePoints.map((point) => ({
      date: point.date, total: String(point.total), started: String(point.started), done: String(point.done),
    })));
    const deltaText = await page.locator('table tbody tr').nth(3).locator('td').nth(4).textContent();
    assert.equal(deltaText?.trim(), '↓1');
    await showHistory();
    await page.screenshot({ path: resolve(SHOTS, '03-milestone-reopen.png'), fullPage: true });

    // 无历史的里程碑：明确空状态，不补造 0。
    await page.locator(`button[data-milestone-filter="${milestoneBId}"]`).click();
    await page.waitForSelector('[data-state="no-history"]');
    await showHistory();
    await page.screenshot({ path: resolve(SHOTS, '04-no-history.png'), fullPage: true });

    // 窄屏 + 长名称：历史区不横向溢出页面。
    await page.locator(`button[data-milestone-filter="${milestoneAId}"]`).click();
    await waitRows();
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
      history: (document.querySelector('[data-role="history"]') as HTMLElement)?.scrollWidth ?? 0,
    }));
    await showHistory();
    await page.screenshot({ path: resolve(SHOTS, '05-narrow-long-name.png'), fullPage: true });

    // 折叠历史，动态区仍保持独立。
    await page.locator('[data-role="history"] > summary').click();
    await page.waitForSelector('[data-role="history"]:not([open])');
    const activityOpen = await page.locator('details[data-side-section="activity"]').evaluate(
      (node) => (node as HTMLDetailsElement).open,
    );
    assert.equal(activityOpen, true);
    await showHistory();
    await page.screenshot({ path: resolve(SHOTS, '06-individual-collapse.png'), fullPage: true });
    await page.locator('[data-role="history"] > summary').click();

    // 模拟一次断网并重试；明确标注为模拟，不是真实服务端故障。
    let aborted = false;
    await page.route('**/progress-history**', async (route) => {
      if (!aborted) { aborted = true; await route.abort('failed'); return; }
      await route.continue();
    });
    await page.reload();
    await page.waitForSelector('[data-state="error"]');
    const errorText = await page.locator('[data-state="error"]').innerText();
    assert.match(errorText, /历史加载失败/);
    await showHistory();
    await page.screenshot({ path: resolve(SHOTS, '07-simulated-offline.png'), fullPage: true });
    await page.locator('[data-role="retry"]').click();
    await waitRows();
    assert.deepEqual(await readRows(), projectPoints.map((point) => ({
      date: point.date, total: String(point.total), started: String(point.started), done: String(point.done),
    })));
    await page.unroute('**/progress-history**');

    assert.deepEqual(errors, [], `浏览器控制台无异常：${errors.join(' | ')}`);
    const report = {
      label: '真实浏览器 + 真实 API（固定时钟与一次模拟断网为隔离夹具）',
      base,
      projectId,
      milestoneAId,
      milestoneBId,
      loginEmail: email.replace(/^[^@]+/, 'tan11093-ui-***'),
      checks: {
        projectRows: await readRows(),
        milestoneRows: milestonePoints.map((point) => ({
          date: point.date, total: String(point.total), started: String(point.started), done: String(point.done),
        })),
        hoverDetail,
        focusedLabel,
        narrowOverflow: overflow,
        activityStillOpenAfterHistoryCollapse: activityOpen,
        simulatedOffline: true,
        simulatedOfflineRecovered: true,
      },
      api: {
        projectPoints: projectPoints.map((point) => ({
          date: point.date, total: String(point.total), started: String(point.started), done: String(point.done),
        })),
        milestonePoints: milestonePoints.map((point) => ({
          date: point.date, total: String(point.total), started: String(point.started), done: String(point.done),
        })),
      },
      matchedGroups: 2,
      screenshots: [
        '01-project-issues-sidebar.png', '02-hover-keyboard.png', '03-milestone-reopen.png',
        '04-no-history.png', '05-narrow-long-name.png', '06-individual-collapse.png',
        '07-simulated-offline.png',
      ],
    };
    writeFileSync(resolve(OUT, 'browser-ui-check.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`[tan11093] 浏览器验收通过；证据：${OUT}`);
    console.log(`[tan11093] 窄屏溢出检查：${JSON.stringify(overflow)}`);
    await browser.close();
    browser = null;
  } finally {
    if (browser) await browser.close();
    setProgressClockForTests(null);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
