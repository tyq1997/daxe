import { chromium } from 'playwright';

const now = new Date().toISOString();
const issues = [
  { id: 'i1', identifier: 'TAN-1', title: 'Linear 风格待办卡片', state: 'todo', priority: 'high', assigneeType: 'agent', assigneeId: 'w2', labelIds: ['l1'], projectId: 'daxe', version: 1, updatedAt: now, createdAt: now },
  { id: 'i2', identifier: 'TAN-2', title: '项目里程碑概览', state: 'in_progress', priority: 'medium', assigneeType: 'user', assigneeId: 'u1', labelIds: ['l2'], projectId: 'daxe', version: 1, updatedAt: now, createdAt: now },
  { id: 'i3', identifier: 'TAN-3', title: '已完成事项', state: 'done', priority: 'low', assigneeType: null, assigneeId: null, labelIds: [], projectId: 'daxe', version: 1, updatedAt: now, createdAt: now },
];
const labels = [
  { id: 'l1', name: 'UI', color: '#B4457A', description: null, teamId: null, issueCount: 1, createdAt: now, updatedAt: now, version: 1 },
  { id: 'l2', name: 'Feature', color: '#BB87FC', description: null, teamId: null, issueCount: 1, createdAt: now, updatedAt: now, version: 1 },
];
const project = {
  id: 'daxe', name: 'daxe', slug: 'daxe', description: '本地优先的多智能体协同工作台。', state: 'in_progress',
  priority: 'high', health: 'on_track', leadId: 'u1', startAt: '2026-11-26', targetAt: '2027-05-31', version: 1,
  issueCounts: { total: 261, done: 258, canceled: 0 }, progressPercent: 99,
  milestones: [
    { id: 'm1', projectId: 'daxe', name: 'M1 Linear 核心工作区', description: null, position: 0, version: 1, progressPercent: 100, overdue: false, targetAt: '2026-12-17', state: 'done', issueCounts: { total: 10, done: 10 } },
    { id: 'm2', projectId: 'daxe', name: 'M2 多智能体运行时', description: null, position: 1, version: 1, progressPercent: 70, overdue: false, targetAt: '2027-01-07', state: 'in_progress', issueCounts: { total: 10, done: 7 } },
  ],
};

const browser = await chromium.connectOverCDP('http://127.0.0.1:9264');
const page = browser.contexts()[0].pages()[0];

await page.route('**/api/**', async (route) => {
  const url = route.request().url();
  let body = { items: [], nextCursor: null };
  if (/\/api\/projects\/daxe\/updates/.test(url)) body = { items: [{ id: 'up1', projectId: 'daxe', body: 'M2 运行时已完成 70%，本周继续接 DSH。', health: 'on_track', authorId: 'u1', createdAt: now, updatedAt: now, version: 1 }] };
  else if (/\/api\/issues(\?|$)/.test(url)) body = { items: issues, nextCursor: null };
  else if (/\/api\/projects\/daxe\/issues/.test(url)) body = issues;
  else if (/\/api\/projects\/daxe/.test(url)) body = project;
  else if (/\/api\/projects(\?|$)/.test(url)) body = [project];
  else if (url.includes('/api/labels')) body = { items: labels };
  else if (url.includes('/api/teams/t1/members')) body = { items: [{ userId: 'u1', name: 'Tab', role: 'owner' }, { userId: 'u2', name: '云猫 W2', role: 'member' }] };
  else if (url.includes('/api/teams')) body = { items: [{ id: 't1', name: 'daxe', key: 'TAN' }] };
  else if (url.includes('/api/agents')) body = { items: [{ id: 'w2', name: '云猫 W2' }] };
  else if (url.includes('/api/issues/')) body = { ok: true };
  await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
});

async function prepare() {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await page.goto('http://127.0.0.1:8088/', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.setItem('daex.accessToken', 'test');
    localStorage.setItem('daex.refreshToken', 'test');
    localStorage.setItem('daex.skipAuth', '1');
    localStorage.setItem('daex.onboarding.v1', JSON.stringify({ completed: true, skipped: true, step: 0 }));
    localStorage.setItem('daex.shell.theme.v2', 'light');
    localStorage.setItem('daex.currentTeamId', 't1');
  });
}

for (const [width, height] of [[1440, 900], [1280, 800]]) {
  await page.setViewportSize({ width, height });
  await prepare();

  await page.evaluate(() => { location.hash = '#/issues'; });
  await page.waitForTimeout(900);
  await page.screenshot({ path: `D:/dshWorkSpace/linear-issues-list-${width}x${height}.png` });
  await page.screenshot({ path: `D:/dshWorkSpace/linear-issues-list-${width}x${height}.png` });
  await page.getByText('看板', { exact: true }).first().click();
  await page.waitForTimeout(700);
  await page.screenshot({ path: `D:/dshWorkSpace/linear-issues-${width}x${height}.png` });

  await page.evaluate(() => { location.hash = '#/projects'; });
  await page.waitForTimeout(800);
  await page.screenshot({ path: `D:/dshWorkSpace/linear-projects-${width}x${height}.png` });

  await page.evaluate(() => { location.hash = '#/project/daxe'; });
  await page.waitForTimeout(900);
  await page.screenshot({ path: `D:/dshWorkSpace/linear-project-detail-${width}x${height}.png` });
  await page.getByRole('button', { name: '动态' }).click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `D:/dshWorkSpace/linear-project-updates-${width}x${height}.png` });
}

await browser.close();
console.log('screenshots done');
