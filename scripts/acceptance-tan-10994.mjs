#!/usr/bin/env node
/**
 * TAN-10994 项目页收尾验收（真实服务 + 真实浏览器 + 隔离 SQLite）。
 *
 * 用法：
 *   node scripts/acceptance-tan-10994.mjs --mode both --port 5294 \
 *     --root C:/work/daex-tan-10994-evidence/db \
 *     --out  C:/work/daex-tan-10994-evidence/screenshots
 *
 * fresh：用当前迁移链建库；upgrade：先迁到 0028 写入旧项目/里程碑/事项，再升级到当前链。
 * 截图固定为 1440x900 与 1280x800 视口，不使用 mock/fixture。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { prepareDataset, TEAMS, USERS } from './tan11003-data.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const AUTH_TOKEN = 't10994-token';
const AUTH_SECRET = 't10994-local-auth-secret-0123456789abcdef';
const DEFAULT_PORT = 5294;
const DEFAULT_ROOT = join(ROOT, '.data', 'tan-10994');
const DEFAULT_OUT = join(ROOT, 'docs', 'acceptance', 'TAN-10994', 'artifacts');
const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
];
const CACHED_CHROMIUM = 'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1148/chrome-win/chrome.exe';

function parseArgs() {
  const args = process.argv.slice(2);
  const value = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : fallback;
  };
  return {
    mode: value('mode', 'both'),
    port: Number(value('port', DEFAULT_PORT)),
    root: resolve(value('root', DEFAULT_ROOT)),
    out: resolve(value('out', DEFAULT_OUT)),
  };
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function wait(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

async function pickPort(start) {
  for (let port = start; port < start + 100; port += 1) {
    const available = await new Promise((done) => {
      const probe = createServer();
      probe.once('error', () => done(false));
      probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)));
    });
    if (available) return port;
  }
  throw new Error(`端口 ${start}-${start + 99} 均被占用`);
}

async function waitHealth(baseUrl) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      // 服务尚未就绪
    }
    await wait(250);
  }
  throw new Error(`server 未在 60s 内通过 /health：${baseUrl}`);
}

function startServer(dbPath, port, logPath) {
  mkdirSync(resolve(logPath, '..'), { recursive: true });
  const logFd = openSync(logPath, 'w');
  const child = spawn(process.execPath, [join(ROOT, 'apps/server/src/server.ts')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      AUTH_TOKEN,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_DB_PATH: dbPath,
      DAEX_WEB_DIST: join(ROOT, 'apps/web/dist'),
      LOG_LEVEL: 'warn',
      NODE_ENV: 'production',
      DAEX_DISPATCH_LOOP: '0',
      DAEX_RATE_LIMIT: 'off',
    },
    stdio: ['ignore', logFd, logFd],
  });
  return child;
}

async function login(baseUrl, user) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: user.email, password: user.password }),
  });
  expect(response.ok, `登录 ${user.email} 失败：${response.status}`);
  const body = await response.json();
  return body.tokens;
}

function apiHeaders(tokens, teamId) {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${tokens.accessToken}`,
    'x-daex-token': AUTH_TOKEN,
    'x-daex-team': teamId,
  };
}

async function apiCall(baseUrl, path, tokens, teamId, init = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { ...apiHeaders(tokens, teamId), ...(init.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, ok: response.ok, body };
}

async function installSession(context, tokens, teamId) {
  await context.addInitScript(
    (input) => {
      localStorage.setItem('daex.token', input.token);
      localStorage.setItem('daex.accessToken', input.accessToken);
      localStorage.setItem('daex.refreshToken', input.refreshToken);
      localStorage.setItem('daex.currentTeamId', input.teamId);
      localStorage.setItem(
        'daex.onboarding.v1',
        JSON.stringify({ step: 0, completed: true, skipped: true, updatedAt: new Date().toISOString() }),
      );
    },
    {
      token: AUTH_TOKEN,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      teamId,
    },
  );
}

async function waitForOptions(page, selector, min, label, timeout = 20_000) {
  try {
    await page.waitForFunction(
      ({ sel, expected }) => document.querySelectorAll(sel).length >= expected,
      { sel: selector, expected: min },
      { timeout },
    );
  } catch {
    const count = await page.locator(selector).count();
    throw new Error(`${label} 选项加载超时：期望至少 ${min} 个，实际 ${count} 个（${selector}）`);
  }
}

async function waitForText(page, selector, text, timeout = 20_000) {
  const locator = page.locator(selector).first();
  await locator.waitFor({ state: 'visible', timeout });
  await page.waitForFunction(
    ({ sel, expected }) => (document.querySelector(sel)?.textContent ?? '').includes(expected),
    { sel: selector, expected: text },
    { timeout },
  );
  return (await locator.textContent())?.trim() ?? '';
}

async function shot(page, outDir, mode, viewport, name, screenshots) {
  const dir = join(outDir, mode, `${viewport.width}x${viewport.height}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.png`);
  await page.screenshot({ path, fullPage: false });
  const png = readFileSync(path);
  const actual = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  expect(actual.width === viewport.width && actual.height === viewport.height,
    `截图尺寸错误：${path} 实际 ${actual.width}x${actual.height}`);
  screenshots.push({ path, ...actual });
  return path;
}

async function createProjectViaUi(page, owner, member, projectName, m1Name, labelId) {
  await page.goto('#/projects');
  await page.locator('.projects-new').first().click();
  const dialog = page.locator('#create-project-dialog');
  await dialog.waitFor({ state: 'visible' });
  await dialog.locator('input[name="name"]').fill(projectName);
  await dialog.locator('input[name="summary"]').fill('TAN-10994 收尾验收项目');
  await dialog.locator('select[name="priority"]').selectOption('high');
  await waitForOptions(page, '#create-project-dialog select[name="leadId"] option', 2, '负责人');
  await dialog.locator('select[name="leadId"]').selectOption(owner.id);
  await dialog.locator('select[name="memberIds"]').selectOption([owner.id, member.id]);
  await dialog.locator('input[name="startAt"]').fill('2026-12-01');
  await dialog.locator('input[name="targetAt"]').fill('2026-12-20');
  await dialog.locator('select[name="teamIds"]').selectOption([TEAMS[0].id, TEAMS[1].id]);
  await dialog.locator('select[name="primaryTeamId"]').selectOption(TEAMS[0].id);
  await waitForOptions(page, '#create-project-dialog select[name="labelIds"] option', 1, '项目标签');
  await dialog.locator('select[name="labelIds"]').selectOption(labelId);
  await dialog.locator('.create-project-milestone-add').click();
  await dialog.locator('input[name="milestoneName"]').fill(m1Name);
  await dialog.locator('input[name="milestoneTargetAt"]').fill('2026-12-12');
  await dialog.locator('button[type="submit"]').click();
  await dialog.waitFor({ state: 'hidden', timeout: 40_000 });
  await page.locator('.projects-linear-row').filter({ hasText: projectName }).waitFor({ timeout: 20_000 });
  return page.locator('.projects-linear-row').filter({ hasText: projectName }).getAttribute('data-project-id');
}

async function openDetail(page, projectId) {
  await page.goto(`#/project/${projectId}`);
  await page.locator('.project-detail__hero h1').waitFor({ state: 'visible', timeout: 20_000 });
}

async function runMode(mode, options, browser) {
  const port = await pickPort(options.port + (mode === 'upgrade' ? 1 : 0));
  const baseUrl = `http://127.0.0.1:${port}`;
  const dbPath = join(options.root, mode, 'e2e.db');
  const modeOut = join(options.out, mode);
  mkdirSync(modeOut, { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });

  const prepared = await prepareDataset(mode, dbPath, options.root);
  const server = startServer(dbPath, port, join(modeOut, 'server.log'));
  await wait(500);
  expect(server.exitCode === null, `server 启动失败，详见 ${join(modeOut, 'server.log')}`);
  const checks = [];
  const screenshots = [];
  const evidence = { mode, dbPath, port, prepared, checks, screenshots, api: {} };
  const check = async (name, fn) => {
    try {
      const detail = await fn();
      checks.push({ name, status: 'PASS', detail: detail ?? null });
      console.log(`[TAN-10994] PASS ${mode} ${name}`);
      return detail;
    } catch (error) {
      checks.push({ name, status: 'FAIL', error: error instanceof Error ? error.message : String(error) });
      console.error(`[TAN-10994] FAIL ${mode} ${name}: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  };

  try {
    await waitHealth(baseUrl);
    const owner = USERS.find((user) => user.role === 'owner');
    const member = USERS.find((user) => user.role === 'member');
    const teamA = TEAMS[0];
    const tokens = await login(baseUrl, owner);
    // 项目标签是 TAN-11015 的独立作用域，验收数据脚本只种了事项标签，这里用真实 API 建两个项目标签。
    const labelIds = [];
    await check('准备两个真实项目标签', async () => {
      for (const [name, color] of [['验收-bug', '#EB5757'], ['验收-feature', '#5E6AD2']]) {
        const created = await apiCall(baseUrl, '/api/project-labels', tokens, teamA.id, {
          method: 'POST',
          body: JSON.stringify({ name, color, teamId: teamA.id }),
        });
        expect(created.ok, `创建项目标签失败：${created.status} ${JSON.stringify(created.body)}`);
        labelIds.push(created.body.id);
      }
      return labelIds;
    });
    const stamp = Date.now().toString(36);
    const projectName = `TAN-10994 验收项目 ${mode} ${stamp}`;
    const m1Name = `M1-${mode}-${stamp}`;
    const m2Name = `M2-${mode}-${stamp}`;
    const updateBody = `TAN-10994 ${mode} 动态持久化验收 ${stamp}`;
    const targetDate = '2026-12-20';

    const contexts = [];
    const pages = [];
    for (const viewport of VIEWPORTS) {
      const context = await browser.newContext({ baseURL: baseUrl, viewport });
      await installSession(context, tokens, teamA.id);
      contexts.push(context);
      pages.push(await context.newPage());
    }
    const widePage = pages[0];

    let projectId = null;
    await check('创建项目（真实 UI，含优先级/负责人/成员/日期/标签/里程碑）', async () => {
      projectId = await createProjectViaUi(widePage, owner, member, projectName, m1Name, labelIds[0]);
      expect(projectId, '项目行缺少 data-project-id');
      return { projectId };
    });
    if (!projectId) throw new Error('项目创建失败，无法继续项目页验收');

    let detail = null;
    let m1Id = null;
    let doneIssue = null;
    let movingIssue = null;
    await check('通过真实 API 建两条事项并写入项目/里程碑', async () => {
      detail = (await apiCall(baseUrl, `/api/projects/${projectId}`, tokens, teamA.id)).body;
      m1Id = detail.milestones.find((item) => item.name === m1Name)?.id;
      expect(m1Id, '创建弹窗里程碑未持久化');
      const create = async (title, state, milestoneId) => {
        const result = await apiCall(baseUrl, '/api/issues', tokens, teamA.id, {
          method: 'POST',
          body: JSON.stringify({
            teamId: teamA.id,
            title,
            state,
            projectId,
            ...(milestoneId ? { milestoneId } : {}),
          }),
        });
        expect(result.ok, `创建事项失败：${result.status} ${JSON.stringify(result.body)}`);
        return result.body;
      };
      doneIssue = await create(`${mode}-已完成事项-${stamp}`, 'done', m1Id);
      movingIssue = await create(`${mode}-待移动事项-${stamp}`, 'todo', null);
      return { doneIssue: doneIssue.id, movingIssue: movingIssue.id, milestoneId: m1Id };
    });

    await check('详情里程碑创建、重排与 Progress 更新', async () => {
      await openDetail(widePage, projectId);
      await widePage.locator('[data-add-milestone]').click();
      const form = widePage.locator('form.project-milestone-create');
      await form.locator('input[name="name"]').fill(m2Name);
      await form.locator('input[name="targetAt"]').fill('2026-12-28');
      await form.locator('button[type="submit"]').click();
      await waitForText(widePage, '.project-milestones', m2Name);
      const second = widePage.locator('.project-milestone').filter({ hasText: m2Name });
      await second.locator('[data-milestone-action="up"]').click();
      await widePage.waitForFunction(
        () => document.querySelector('.project-milestone .project-milestone__head strong')?.textContent?.includes('M2-'),
        null,
        { timeout: 20_000 },
      );
      const refreshed = (await apiCall(baseUrl, `/api/projects/${projectId}`, tokens, teamA.id)).body;
      expect(refreshed.milestones[0]?.name === m2Name, `重排后 API 顺序错误：${refreshed.milestones.map((m) => m.name).join(',')}`);
      expect(refreshed.progressPercent === 50, `项目进度应为 50%，实际 ${refreshed.progressPercent}`);
      evidence.api.detailAfterMilestones = refreshed;
      return { order: refreshed.milestones.map((item) => item.name), progressPercent: refreshed.progressPercent };
    });

    await check('问题 tab 展示分组、移动事项并持久化', async () => {
      await widePage.locator('button[data-tab="issues"]').click();
      const panel = widePage.locator('[data-panel="issues"]');
      expect(await panel.isVisible(), '问题 tab 未显示');
      await panel.locator('.project-issue-row').filter({ hasText: movingIssue.title }).waitFor({ timeout: 20_000 });
      const row = panel.locator('.project-issue-row').filter({ hasText: movingIssue.title });
      await row.locator('select[data-milestone-move]').selectOption(m1Id);
      await widePage.waitForFunction(
        ({ issueId, expected }) => {
          const node = document.querySelector(`.project-issue-row[data-issue-id="${issueId}"] select[data-milestone-move]`);
          return node?.value === expected;
        },
        { issueId: movingIssue.id, expected: m1Id },
        { timeout: 20_000 },
      );
      const issue = (await apiCall(baseUrl, `/api/issues/${movingIssue.id}`, tokens, teamA.id)).body;
      expect(issue.milestoneId === m1Id, `事项移动未落库：${issue.milestoneId}`);
      evidence.api.movedIssue = issue;
      return { issueId: issue.id, milestoneId: issue.milestoneId };
    });

    await check('问题 tab 事项链接可打开详情', async () => {
      await widePage.locator('button[data-tab="issues"]').click();
      const identifiers = await widePage.locator('[data-panel="issues"] .project-issue-id').allTextContents();
      expect(identifiers.length > 0, '问题 tab 没有可点击事项');
      const link = widePage.locator('.project-issue-row a').first();
      const href = await link.getAttribute('href');
      await link.click();
      await widePage.getByTestId('issue-detail').waitFor({ state: 'visible', timeout: 15_000 });
      const detailText = (await widePage.getByTestId('issue-detail').textContent()) ?? '';
      const opened = identifiers.find((identifier) => detailText.includes(identifier.trim()));
      expect(opened, `详情抽屉未显示问题 tab 的事项标识：${detailText.slice(0, 200)}`);
      await openDetail(widePage, projectId);
      return { href, identifier: opened };
    });

    await check('动态 tab 发布健康度并同步概览/列表', async () => {
      await openDetail(widePage, projectId);
      await widePage.locator('button[data-tab="updates"]').click();
      const form = widePage.locator('form.project-update-form');
      await form.locator('textarea').fill(updateBody);
      await form.locator('select').selectOption('at_risk');
      await form.locator('button[type="submit"]').click();
      await waitForText(widePage, '.project-update-form__status', '已发布', 30_000);
      await waitForText(widePage, '.project-update-list', updateBody, 20_000);
      const refreshed = (await apiCall(baseUrl, `/api/projects/${projectId}`, tokens, teamA.id)).body;
      expect(refreshed.health === 'at_risk', `健康度未回写：${refreshed.health}`);
      evidence.api.detailAfterUpdate = refreshed;
      return { health: refreshed.health, updateBody };
    });

    await check('属性/成员/标签编辑后刷新保持一致', async () => {
      await openDetail(widePage, projectId);
      await widePage.locator('.project-edit-labels').click();
      const labelDialog = widePage.locator('#project-label-edit');
      await labelDialog.locator('input[name="labelIds"]').first().waitFor({ state: 'visible', timeout: 20_000 });
      const boxes = labelDialog.locator('input[name="labelIds"]');
      const count = await boxes.count();
      for (let index = 0; index < count; index += 1) {
        const box = boxes.nth(index);
        if (!(await box.isChecked())) await box.check();
      }
      await labelDialog.locator('button[type="submit"]').click();
      await labelDialog.waitFor({ state: 'detached', timeout: 30_000 });
      await widePage.waitForLoadState('domcontentloaded');
      await waitForText(widePage, '.project-properties', '验收团队 A', 20_000).catch(() => {});
      await openDetail(widePage, projectId);
      await waitForText(widePage, '[data-project-labels]', 'feature', 20_000);

      await widePage.locator('.project-edit-members').click();
      const memberDialog = widePage.locator('#project-member-dialog');
      await waitForOptions(widePage, '#project-member-dialog select[name="leadId"] option', 2, '成员负责人候选');
      await memberDialog.locator('select[name="leadId"]').selectOption(member.id);
      await memberDialog.locator('button[type="submit"]').click();
      await memberDialog.waitFor({ state: 'detached', timeout: 30_000 });
      await widePage.waitForLoadState('domcontentloaded');
      await openDetail(widePage, projectId);
      await waitForText(widePage, '.project-properties', '验收成员', 20_000);
      const refreshed = (await apiCall(baseUrl, `/api/projects/${projectId}`, tokens, teamA.id)).body;
      expect(refreshed.leadId === member.id, `负责人未落库：${refreshed.leadId}`);
      expect((refreshed.labels ?? []).length >= 2, `项目标签数量不足：${(refreshed.labels ?? []).length}`);
      evidence.api.detailAfterProperties = refreshed;
      return { leadId: refreshed.leadId, labels: (refreshed.labels ?? []).map((label) => label.name) };
    });

    await check('项目表格 health/priority/lead/date/count/status', async () => {
      await widePage.goto('#/projects');
      const row = widePage.locator(`.projects-linear-row[data-project-id="${projectId}"]`);
      await row.waitFor({ state: 'visible', timeout: 20_000 });
      await widePage.waitForFunction(
        ({ id }) => (document.querySelector(`.projects-linear-row[data-project-id="${id}"] .projects-linear-row__lead`)?.textContent ?? '').includes('验收成员'),
        { id: projectId },
        { timeout: 20_000 },
      );
      const cells = await row.evaluate((node) => [...node.children].map((child) => child.textContent?.trim() ?? ''));
      expect(cells.length === 7, `表格列数量错误：${cells.length}`);
      expect(cells[1].includes('有风险'), `健康度列错误：${cells[1]}`);
      expect(cells[2].includes('high'), `优先级列错误：${cells[2]}`);
      expect(cells[3].includes('验收成员'), `负责人列错误：${cells[3]}`);
      expect(cells[4].includes(targetDate), `目标日期列错误：${cells[4]}`);
      expect(cells[5].includes('1/2'), `问题数错误：${cells[5]}`);
      expect(cells[6].length > 0 && cells[6] !== '—', `状态列为空：${cells[6]}`);
      return { cells };
    });

    if (mode === 'upgrade') {
      await check('旧库升级：旧项目/里程碑/事项保留且可见', async () => {
        const legacy = (await apiCall(baseUrl, '/api/projects/t11003-legacy-project', tokens, teamA.id)).body;
        expect((legacy.milestones ?? []).some((item) => item.name === '升级前里程碑'), '旧里程碑丢失');
        expect((legacy.issueCounts?.total ?? 0) >= 1, '旧事项计数丢失');
        const issue = (await apiCall(baseUrl, '/api/issues/t11003-legacy-issue', tokens, teamA.id)).body;
        expect(issue.title === '升级前事项', '旧事项丢失');
        evidence.api.legacyProject = legacy;
        evidence.api.legacyIssue = issue;
        await openDetail(widePage, 't11003-legacy-project');
        await waitForText(widePage, '.project-detail__hero', '升级前保留项目');
        await waitForText(widePage, '.project-milestones', '升级前里程碑');
        return { project: legacy.name, milestone: '升级前里程碑', issue: issue.title };
      });
    }

    // 两个视口都从真实服务回读；先 1440x900，后 1280x800。
    for (const [index, viewport] of VIEWPORTS.entries()) {
      const page = pages[index];
      const label = `${viewport.width}x${viewport.height}`;
      await check(`${label} 列表/详情/三 tab 持久化回读`, async () => {
        await page.goto('#/projects');
        await page.locator(`.projects-linear-row[data-project-id="${projectId}"]`).waitFor({ state: 'visible', timeout: 20_000 });
        await shot(page, options.out, mode, viewport, '01-project-list', screenshots);
        const row = page.locator(`.projects-linear-row[data-project-id="${projectId}"]`);
        await row.click();
        await page.locator('.project-detail__hero h1').waitFor({ state: 'visible', timeout: 20_000 });
        await waitForText(page, '.project-milestones', m2Name, 20_000);
        await waitForText(page, '.project-properties', '有风险', 20_000);
        await shot(page, options.out, mode, viewport, '02-overview', screenshots);
        await page.locator('button[data-tab="updates"]').click();
        await waitForText(page, '[data-panel="updates"]', updateBody, 20_000);
        await shot(page, options.out, mode, viewport, '03-updates', screenshots);
        await page.locator('button[data-tab="issues"]').click();
        await page.locator('[data-panel="issues"] .project-issue-row').first().waitFor({ state: 'visible', timeout: 20_000 });
        await shot(page, options.out, mode, viewport, '04-issues', screenshots);
        await page.reload();
        await page.locator('.project-detail__hero h1').waitFor({ state: 'visible', timeout: 20_000 });
        await waitForText(page, '.project-milestones', m2Name, 20_000);
        await waitForText(page, '.project-properties', '有风险', 20_000);
        await shot(page, options.out, mode, viewport, '05-after-refresh', screenshots);
        if (mode === 'upgrade') {
          await openDetail(page, 't11003-legacy-project');
          await waitForText(page, '.project-milestones', '升级前里程碑', 20_000);
          await shot(page, options.out, mode, viewport, '06-legacy-upgrade', screenshots);
        }
        return { label, projectId };
      });
    }

    evidence.projectId = projectId;
    evidence.projectName = projectName;
    evidence.milestones = { m1Name, m2Name };
    evidence.updateBody = updateBody;
    evidence.users = USERS.map(({ password: _password, ...user }) => user);
    await Promise.all(contexts.map((context) => context.close()));
  } finally {
    server.kill();
    writeFileSync(join(modeOut, 'summary.json'), JSON.stringify(evidence, null, 2));
  }
  return evidence;
}

async function main() {
  const options = parseArgs();
  mkdirSync(options.root, { recursive: true });
  mkdirSync(options.out, { recursive: true });
  expect(existsSync(join(ROOT, 'apps/web/dist/index.html')), 'apps/web/dist 不存在，请先构建 web');

  const executablePath = process.env.E2E_CHROME_PATH
    || (existsSync(CACHED_CHROMIUM) ? CACHED_CHROMIUM : undefined);
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });
  const modes = options.mode === 'both' ? ['fresh', 'upgrade'] : [options.mode];
  const results = [];
  try {
    for (const mode of modes) results.push(await runMode(mode, options, browser));
  } finally {
    await browser.close();
  }
  const checks = results.flatMap((result) => result.checks);
  const screenshots = results.flatMap((result) => result.screenshots);
  writeFileSync(join(options.out, 'summary.json'), JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
  const failed = checks.filter((item) => item.status !== 'PASS');
  console.log(`[TAN-10994] checks ${checks.length - failed.length}/${checks.length} PASS；screenshots ${screenshots.length}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('[TAN-10994] 验收运行器失败：', error);
  process.exit(1);
});
