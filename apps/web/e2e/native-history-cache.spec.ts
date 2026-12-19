import { test, expect } from '@playwright/test';

test('原生会话在同一窗口复用历史和分页，手动刷新、活动变化和账号切换可重新读取', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('daex.skipAuth', '1');
    localStorage.setItem('daex.onboarding.v1', JSON.stringify({ completed: true, skipped: true }));
  });
  const reads: string[] = [];
  let version = 1;
  let content = '首次读取';
  const sessions = () => ['alpha', 'beta'].map((id) => ({
    id, title: id, cwd: '', updatedAt: new Date((id === 'alpha' ? version : 1) * 1000).toISOString(),
  }));
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const prefix = '/api/chat/native/sample/sessions';
    let body: unknown = { items: [] };
    if (url.pathname === '/api/agents') {
      body = { items: [{ id: 'sample', name: '测试智能体', adapterType: 'codex', enabled: true }] };
    } else if (url.pathname === prefix) {
      body = { mode: 'native', canCreate: true, canSend: false, detail: '', items: sessions() };
    } else if (url.pathname.startsWith(prefix + '/')) {
      const id = url.pathname.slice(prefix.length + 1);
      const older = url.searchParams.has('cursor');
      reads.push(older ? id + '-older' : id);
      const text = older ? '更早的消息' : id === 'alpha' ? content : '另一条会话';
      body = { session: sessions().find((s) => s.id === id), busy: false,
        historyCursor: !older && id === 'alpha' ? 'earlier' : undefined,
        messages: [{ id: id + (older ? '-older' : ''), role: 'user', status: 'done', content: text, createdAt: new Date(0).toISOString() }] };
    }
    await route.fulfill({ json: body });
  });
  await page.goto('/#/chat?agent=sample');
  const select = (id: string) => page.getByRole('button', { name: new RegExp(id) }).click();
  const visible = (text: string) => expect(page.getByText(text, { exact: true })).toBeVisible();
  await select('alpha');
  await visible(content);
  await page.getByRole('button', { name: '加载更早的消息' }).click();
  await visible('更早的消息');
  await select('beta');
  await visible('另一条会话');
  await select('alpha');
  await visible('更早的消息');
  await page.evaluate(() => { location.hash = '#/agents'; });
  await expect(page.getByRole('heading', { name: '智能体工作台' })).toBeVisible();
  await page.evaluate(() => { location.hash = '#/chat?agent=sample'; });
  await visible(content);
  await visible('更早的消息');
  expect(reads).toEqual(['alpha', 'alpha-older', 'beta']);

  content = '手动更新';
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await visible(content);
  expect(reads.filter((id) => id === 'alpha')).toHaveLength(2);
  content = '桌面端更新';
  version++;
  await expect(page.getByText(content, { exact: true })).toBeVisible({ timeout: 22000 });
  expect(reads.filter((id) => id === 'alpha')).toHaveLength(3);

  content = '新身份的记录';
  await page.evaluate(() => window.dispatchEvent(new Event('daex:auth-changed')));
  await visible(content);
  await expect(page.getByText('更早的消息', { exact: true })).toHaveCount(0);
  await page.reload();
  await visible(content);
  expect(reads.filter((id) => id === 'alpha')).toHaveLength(5);
});
