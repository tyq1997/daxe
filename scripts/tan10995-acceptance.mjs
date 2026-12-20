#!/usr/bin/env node
/**
 * TAN-10995 收尾验收：真实服务 + 隔离账号 + 临时库。
 *
 * - 服务：apps/server/src/server.ts 同时托管 /api 与 apps/web/dist
 * - 账号：owner@t11003.local（由 scripts/tan11003-data.mjs 写入的隔离临时库）
 * - 动作：浏览器 UI 真正登录、邀请、改角色、标签新建/编辑/删除/筛选
 * - 证据：docs/linear-ui-replication/evidence-tan10995.json + 两种视口截图
 *
 * 用法：node scripts/tan10995-acceptance.mjs
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const ROOT = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.T10995_PORT ?? 5295);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = process.env.T10995_DB ?? 'C:/work/daex-tan-10995-data/fresh/e2e.db';
const STATIC_TOKEN = 'tan10995-token';
const TEAM_ID = 't11003-alpha';
const OWNER = { email: 'owner@t11003.local', password: 'T11003!Pass' };
const INVITE_EMAIL = 'invitee@tan10995.local';
const RUN_STAMP = Date.now().toString().slice(-6);
const LABEL = `tan10995-live-${RUN_STAMP}`;
const LABEL_EDITED = `${LABEL}-edit`;
const SHOT_DIR = join(ROOT, 'docs', 'linear-ui-replication', 'screenshots');
const EVIDENCE_PATH = join(ROOT, 'docs', 'linear-ui-replication', 'evidence-tan10995.json');

const evidence = {
  task: 'TAN-10995',
  generatedAt: new Date().toISOString(),
  mode: 'real-service / isolated-account / temp-db',
  baseUrl: BASE,
  dbPath: DB,
  checks: [],
  httpErrors: [],
  screenshots: [],
  notes: [],
};

function check(name, ok, detail = '') {
  const item = { name, ok: Boolean(ok), detail: String(detail).slice(0, 400) };
  evidence.checks.push(item);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
  return item.ok;
}

async function waitHealth() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('server /health timeout');
}

async function login(page) {
  await page.goto(`${BASE}/#/login`, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid="auth-email"]').waitFor({ timeout: 10_000 });
  const email = page.locator('[data-testid="auth-email"]');
  if (await email.count()) {
    await email.fill(OWNER.email);
    await page.locator('[data-testid="auth-password"]').fill(OWNER.password);
    await page.locator('[data-testid="auth-submit"]').click({ force: true });
    await page.waitForTimeout(1500);
  }
  const token = await page.evaluate(() => localStorage.getItem('daex.accessToken'));
  check(`真实账号登录 ${OWNER.email}`, Boolean(token), token ? 'JWT 已写入会话存储' : '未拿到 accessToken');

  // 首次启动向导会盖住列表；真实点击「跳过」，不改业务数据。
  const skip = page.locator('.onboarding__skip');
  if (await skip.count()) {
    await skip.click();
    await page.waitForTimeout(400);
  }
  return token;
}

async function goto(page, hash) {
  await page.goto(`${BASE}/#${hash}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);
  const skip = page.locator('.onboarding__skip');
  if (await skip.count()) {
    await skip.click();
    await page.waitForTimeout(500);
  }
}

async function teamSettingsFlow(page, token, viewport) {
  await goto(page, '/teams/settings');
  await page.locator('form.team-settings__invite').waitFor({ timeout: 15_000 });

  const avatars = await page.locator('.member-avatar').count();
  const badges = await page.locator('[class*="role-badge"]').count();
  check(`[${viewport}] 成员首字母头像`, avatars >= 2, `avatar=${avatars}`);
  check(`[${viewport}] 角色 badge 展示`, badges >= 2, `badge=${badges}`);

  // 邀请：真实点击团队设置页的邀请表单（修复后只有这一个 .team-settings__invite）
  await page.locator('input[name="invite-email"]').fill(INVITE_EMAIL);
  await page.locator('form.team-settings__invite button[type="submit"]').click();
  await page.waitForTimeout(900);
  const notice = await page.locator('.teams-notice').allTextContents();
  const invites = await page.locator('[data-testid="settings-invites"]').innerText();
  check(`[${viewport}] UI 邀请已提交`, notice.some((t) => t.includes(INVITE_EMAIL)), notice.join(' | ').slice(0, 200));
  check(`[${viewport}] 邀请列表可见`, invites.includes(INVITE_EMAIL), invites.slice(0, 200));

  if (token) {
    const res = await page.request.get(`${BASE}/api/teams/${TEAM_ID}/invites`, {
      headers: { 'x-daex-token': STATIC_TOKEN, authorization: `Bearer ${token}` },
    });
    const body = await res.json().catch(() => ({}));
    const found = (body.items ?? []).some((i) => i.email === INVITE_EMAIL);
    check(`[${viewport}] 邀请落库（GET /api/teams/:id/invites）`, res.ok() && found, `status=${res.status()} found=${found}`);
  }

  // 角色：真实切换成员角色，验证徽标随权限矩阵更新
  const select = page.locator(`select[aria-label="修改 t11003-member 的角色"]`);
  if (await select.count()) {
    await select.selectOption('admin');
    await page.waitForTimeout(900);
    check(
      `[${viewport}] 角色变更后 Lead 徽标`,
      (await page.locator('.role-badge--lead').count()) >= 1,
      `lead=${await page.locator('.role-badge--lead').count()}`,
    );
  } else {
    check(`[${viewport}] 角色选择器存在`, false, '未找到 t11003-member 的角色选择器');
  }

  const shot = join(SHOT_DIR, `tan10995-live-team-${viewport}.png`);
  await page.screenshot({ path: shot, fullPage: false });
  evidence.screenshots.push(shot);
  check(`[${viewport}] 团队页截图已保存`, true, shot);
}

async function labelsFlow(page, token, viewport, mutate) {
  await goto(page, '/issues/legacy');
  await page.locator('[data-testid="issue-view"]').waitFor({ timeout: 15_000 });

  // 字体与空态资源：走真实静态资源请求，不承担任何 fixture
  const font = await page.request.get(`${BASE}/assets/linear/fonts/InterVariable.woff2`);
  const empty = await page.request.get(`${BASE}/assets/linear/empty/IssuesEmptyStateIcon.svg`);
  const filterIcon = await page.request.get(`${BASE}/assets/linear/icons/FilterIcon.svg`);
  check(`[${viewport}] Inter 字体资源 200`, font.status() === 200, `status=${font.status()}`);
  check(`[${viewport}] 空状态 SVG 200`, empty.status() === 200, `status=${empty.status()}`);
  check(`[${viewport}] 筛选图标 SVG 200`, filterIcon.status() === 200, `status=${filterIcon.status()}`);
  const family = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
  check(`[${viewport}] body 计算字体含 Inter`, /Inter/i.test(family), family.slice(0, 120));

  await page.getByRole('button', { name: '标签管理' }).click();
  await page.locator('section[aria-label="标签管理"]').waitFor({ timeout: 10_000 });

  if (mutate) {
    // 新建
    await page.locator('input[aria-label="新标签名"]').fill(LABEL);
    await page.locator('.label-manager__form button[type="submit"]').click();
    await page.waitForTimeout(700);
    check(`[${viewport}] 标签新建`, (await page.getByText(LABEL, { exact: true }).count()) > 0);

    // 编辑
    await page.locator(`button[aria-label="编辑标签 ${LABEL}"]`).first().click();
    await page.locator(`input[aria-label="编辑标签名 ${LABEL}"]`).fill(LABEL_EDITED);
    await page.locator('.label-manager__save').click();
    await page.waitForTimeout(700);
    check(`[${viewport}] 标签编辑`, (await page.getByText(LABEL_EDITED, { exact: true }).count()) > 0);

    if (token) {
      const res = await page.request.get(`${BASE}/api/labels`, {
        headers: { 'x-daex-token': STATIC_TOKEN, 'x-daex-team': TEAM_ID, authorization: `Bearer ${token}` },
      });
      const body = await res.json().catch(() => ({}));
      const items = body.items ?? body.labels ?? [];
      check(`[${viewport}] 标签落库`, items.some((l) => l.name === LABEL_EDITED), `status=${res.status()} count=${items.length}`);
    }
  } else {
    check(`[${viewport}] 编辑后标签仍可见`, (await page.getByText(LABEL_EDITED, { exact: true }).count()) > 0);
  }

  // 从真实 API 按名称取 id：管理面板每行的 merge <select> 也含同名 option，DOM 文本筛选会选错行。
  let labelId = '';
  if (token) {
    const res = await page.request.get(`${BASE}/api/labels`, {
      headers: { 'x-daex-token': STATIC_TOKEN, 'x-daex-team': TEAM_ID, authorization: `Bearer ${token}` },
    });
    const items = await res.json().then((b) => b.items ?? b.labels ?? []).catch(() => []);
    labelId = items.find((l) => l.name === LABEL_EDITED)?.id ?? '';
  }
  check(`[${viewport}] 标签 id 可读`, Boolean(labelId), labelId);

  // 真实 UI 鼠标点击标签筛选入口；URL 由视图状态同步，刷新可还原
  let issueId = '';
  if (labelId) {
    if (mutate && token) {
      // 真实建一条事项并挂上该标签，用于验证删除后事项引用同步清理
      const created = await page.request.post(`${BASE}/api/issues`, {
        headers: {
          'x-daex-token': STATIC_TOKEN,
          'x-daex-team': TEAM_ID,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        data: { teamId: TEAM_ID, title: `tan10995-ref-${RUN_STAMP}`, state: 'todo' },
      });
      const body = await created.json().catch(() => ({}));
      issueId = body.id ?? body.item?.id ?? '';
      check(`[${viewport}] 测试事项已创建`, created.ok() && Boolean(issueId), `status=${created.status()} id=${issueId}`);
      if (issueId) {
        // 同 URL 的 hash goto 不会重载列表，必须真刷新才能看到刚写入库的事项
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(900);
        const skipAfter = page.locator('.onboarding__skip');
        if (await skipAfter.count()) await skipAfter.click();
        const row = page.locator(`[data-issue-id="${issueId}"]`);
        try {
          await row.waitFor({ timeout: 10_000 });
          await row.locator('button[aria-label="编辑标签"]').click();
          const box = page.locator(`.label-popover input[type="checkbox"][value="${labelId}"]`);
          if (await box.count()) {
            // 真实鼠标点击，并先断言 popover 没有被相邻虚拟行盖住（TAN-10995 收尾缺陷）。
            const covered = await box.evaluate((el) => {
              const rect = el.getBoundingClientRect();
              const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
              return !(hit === el || (hit instanceof Node && el.contains(hit)));
            });
            check(`[${viewport}] 标签选择器不被相邻行遮挡`, !covered);
            await box.click();
            await page.locator('.label-popover__save').click();
            await page.waitForTimeout(600);
          }
          check(`[${viewport}] 事项标签引用已建立`, (await row.locator(`[data-testid="label-filter-pill-${labelId}"]`).count()) > 0, `issue=${issueId}`);
        } catch (error) {
          check(`[${viewport}] 事项标签引用已建立`, false, String(error).slice(0, 200));
        }
      }
    }

    await page.locator('[data-testid="label-filter-toggle"]').click();
    const option = page.locator(`[data-testid="label-filter-option-${labelId}"]`);
    check(`[${viewport}] 标签筛选菜单可见`, (await option.count()) > 0, `options=${await page.locator('.label-filter__item').count()}`);
    if (await option.count()) await option.click();
    await page.waitForTimeout(400);
    const searched = await page.evaluate(() => location.search);
    check(`[${viewport}] 鼠标选择标签写入 URL`, searched.includes(`label=${encodeURIComponent(labelId)}`), searched);
    const chips = await page.locator('[data-testid="filter-chips"]').innerText().catch(() => '');
    check(`[${viewport}] 标签筛选 chip 生效`, chips.includes(labelId), chips.slice(0, 160));
    const footer = await page.locator('[data-testid="issue-footer"]').innerText().catch(() => '');
    check(`[${viewport}] 筛选后列表计数更新`, /筛选后\s*\d+\s*条/.test(footer), footer.slice(0, 160));

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    const reloaded = await page.evaluate(() => location.search);
    const chipsAfter = await page.locator('[data-testid="filter-chips"]').innerText().catch(() => '');
    check(`[${viewport}] 刷新后标签筛选保持`, reloaded.includes(`label=${encodeURIComponent(labelId)}`) && chipsAfter.includes(labelId), `${reloaded} | ${chipsAfter.slice(0, 80)}`);
    await page.locator('[data-testid="label-filter-toggle"]').click();
    const checked = await page.locator(`[data-testid="label-filter-option-${labelId}"]`).getAttribute('aria-checked');
    check(`[${viewport}] 刷新后筛选项仍选中`, checked === 'true', `aria-checked=${checked}`);

    await page.locator('[data-testid="label-filter-clear"]').click();
    await page.waitForTimeout(400);
    const cleared = await page.evaluate(() => location.search);
    const chipCount = await page.locator('[data-testid="filter-chips"]').count();
    check(`[${viewport}] 鼠标清除标签筛选`, !cleared.includes('label=') && chipCount === 0, `search=${cleared} chips=${chipCount}`);
    if (await page.locator('.label-filter__menu').count()) {
      await page.locator('[data-testid="label-filter-toggle"]').click();
    }
  }

  if (mutate && labelId) {
    // 删除：真实 UI 点击；不手动刷新就断言列表行、筛选选项与事项引用消失
    await page.getByRole('button', { name: '标签管理' }).click();
    await page.locator('section[aria-label="标签管理"]').waitFor({ timeout: 10_000 });
    const row = page.locator(`.label-manager__item[data-label-id="${labelId}"]`);
    check(`[${viewport}] 删除前标签行存在`, (await row.count()) === 1, `rows=${await page.locator('.label-manager__item').count()}`);
    await page.locator(`button[aria-label="删除标签 ${LABEL_EDITED}"]`).first().click();
    const detached = await row
      .waitFor({ state: 'detached', timeout: 6_000 })
      .then(() => true)
      .catch(() => false);
    check(`[${viewport}] 删除后即时移除管理面板行`, detached, `labelId=${labelId}`);

    await page.locator('[data-testid="label-filter-toggle"]').click();
    const staleOption = page.locator(`[data-testid="label-filter-option-${labelId}"]`);
    check(`[${viewport}] 过期筛选项消失`, (await staleOption.count()) === 0, `labelId=${labelId}`);
    await page.locator('[data-testid="label-filter-toggle"]').click();

    if (issueId) {
      const issueRow = page.locator(`[data-issue-id="${issueId}"]`);
      check(`[${viewport}] 事项标签引用同步清理`, (await issueRow.locator(`[data-testid="label-filter-pill-${labelId}"]`).count()) === 0, `issue=${issueId}`);
      await issueRow.locator('button[aria-label="编辑标签"]').click();
      const stalePicker = page.locator(`.label-popover input[type="checkbox"][value="${labelId}"]`);
      check(`[${viewport}] 事项选择器过期项消失`, (await stalePicker.count()) === 0, `labelId=${labelId}`);
      await issueRow.locator('button[aria-label="编辑标签"]').click({ force: true });
    }

    let apiGone = false;
    if (token) {
      const res = await page.request.get(`${BASE}/api/labels`, {
        headers: { 'x-daex-token': STATIC_TOKEN, 'x-daex-team': TEAM_ID, authorization: `Bearer ${token}` },
      });
      const body = await res.json().catch(() => ({}));
      apiGone = !(body.items ?? []).some((l) => l.id === labelId);
    }
    check(`[${viewport}] 标签删除（接口落库）`, apiGone, `labelId=${labelId}`);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    await page.getByRole('button', { name: '标签管理' }).click();
    await page.locator('section[aria-label="标签管理"]').waitFor({ timeout: 10_000 });
    const afterReload = await page.locator(`.label-manager__item[data-label-id="${labelId}"]`).count();
    check(`[${viewport}] 刷新后库与界面一致`, afterReload === 0 && !(await page.evaluate(() => location.search)).includes('label='), `rows=${afterReload}`);

    // 让第二个视口截图仍能展示同名标签
    await page.locator('input[aria-label="新标签名"]').fill(LABEL_EDITED);
    await page.locator('.label-manager__form button[type="submit"]').click();
    await page.waitForTimeout(700);
  }

  const shot = join(SHOT_DIR, `tan10995-live-labels-${viewport}.png`);
  await page.screenshot({ path: shot, fullPage: false });
  evidence.screenshots.push(shot);
  check(`[${viewport}] 标签页截图已保存`, true, shot);
}

async function main() {
  mkdirSync(SHOT_DIR, { recursive: true });
  const server = spawn(process.execPath, [join(ROOT, 'apps/server/src/server.ts')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      AUTH_TOKEN: STATIC_TOKEN,
      DAEX_AUTH_SECRET: 'tan10995-local-auth-secret-0123456789abcdef',
      DAEX_DB_PATH: DB,
      DAEX_WEB_DIST: join(ROOT, 'apps/web/dist'),
      DAEX_CYCLE_LOOP: '0',
      LOG_LEVEL: 'warn',
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => (log += d.toString()));
  server.stderr.on('data', (d) => (log += d.toString()));

  let browser;
  try {
    await waitHealth();
    browser = await chromium.launch({
      headless: true,
      channel: process.env.T10995_BROWSER ?? 'msedge',
      args: ['--no-sandbox'],
    });

    for (const vp of [
      { width: 1440, height: 900, name: '1440x900', mutate: true },
      { width: 1280, height: 800, name: '1280x800', mutate: false },
    ]) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      await context.addInitScript((token) => {
        localStorage.setItem('daex.token', token);
        localStorage.setItem('daex.currentTeamId', 't11003-alpha');
      }, STATIC_TOKEN);
      const page = await context.newPage();
      page.on('dialog', (dialog) => void dialog.accept());
      page.on('response', (res) => {
        if (res.status() >= 400) evidence.httpErrors.push(`${res.status()} ${res.url()}`);
        if (res.request().method() === 'DELETE' && res.url().includes('/api/labels/')) {
          evidence.notes.push(`labelDeleteUrl=${res.url()}`);
        }
      });
      const token = await login(page);
      await teamSettingsFlow(page, token, vp.name);
      await labelsFlow(page, token, vp.name, vp.mutate);
      await context.close();
    }
    const asset404 = evidence.httpErrors.filter((u) => /assets\/linear|\.woff2|\.svg/.test(u));
    check('全流程无资源 404', asset404.length === 0, asset404.join(' | ').slice(0, 300) || 'none');
  } catch (error) {
    evidence.notes.push(`runner error: ${error?.stack ?? String(error)}`);
    check('验收运行器完成', false, String(error?.message ?? error));
  } finally {
    if (browser) await browser.close();
    server.kill('SIGTERM');
    evidence.serverLogTail = log.slice(-600);
    writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, null, 2));
    console.log(`\n证据：${EVIDENCE_PATH}`);
    const failed = evidence.checks.filter((c) => !c.ok);
    console.log(`合计 ${evidence.checks.length} 项，通过 ${evidence.checks.length - failed.length}，失败 ${failed.length}`);
    if (failed.length) process.exitCode = 1;
  }
}

void main();
