import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { SessionError } from '../src/features/auth/session.ts';

test('后台用户管理：列表渲染、搜索、角色修改、禁用、重置密码与删除', async () => {
  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = jsdom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.HTMLInputElement = window.HTMLInputElement as unknown as typeof HTMLInputElement;
  globalThis.HTMLSelectElement = window.HTMLSelectElement as unknown as typeof HTMLSelectElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.MouseEvent = window.MouseEvent as unknown as typeof MouseEvent;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.confirm = (() => true) as typeof confirm;
  window.confirm = (() => true) as typeof confirm;

  const { mountAdminUsers } = await import('../src/features/admin/AdminUsers.ts');
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  let items = [
    {
      id: 'u1',
      email: 'alice@example.com',
      name: 'Alice',
      role: 'user',
      status: 'active',
      disabledReason: null,
      lastLoginAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'u2',
      email: 'bob@example.com',
      name: 'Bob',
      role: 'admin',
      status: 'disabled',
      disabledReason: '违规',
      lastLoginAt: null,
      createdAt: '2026-01-02T00:00:00.000Z',
    },
  ];
  const fakeClient = {
    get: async (path: string) => {
      calls.push({ method: 'GET', path });
      assert.match(path, /^\/api\/admin\/users\?/);
      return { items, total: items.length, limit: 20, offset: 0 };
    },
    patch: async (path: string, body?: unknown) => {
      calls.push({ method: 'PATCH', path, body });
      return { user: items[0] };
    },
    post: async (path: string, body?: unknown) => {
      calls.push({ method: 'POST', path, body });
      return { temporaryPassword: 'Daex-temp-123456', email: 'alice@example.com' };
    },
    del: async (path: string) => {
      calls.push({ method: 'DELETE', path });
      items = items.filter((item) => !path.endsWith(item.id));
    },
  } as never;

  const host = window.document.querySelector<HTMLElement>('#root')!;
  const unmount = mountAdminUsers(host, fakeClient as never);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(host.textContent ?? '', /Alice/);
  assert.match(host.textContent ?? '', /Bob/);
  assert.match(host.textContent ?? '', /共 2 个用户/);

  // 搜索：250ms 防抖后带 q 请求
  const search = host.querySelector<HTMLInputElement>('[data-testid="admin-search"]')!;
  search.value = 'alice';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 320));
  assert.ok(calls.some((call) => call.method === 'GET' && call.path.includes('q=alice')));

  // 改角色
  const role = host.querySelector<HTMLSelectElement>('select[data-action="role"]')!;
  role.value = 'admin';
  role.dispatchEvent(new window.Event('change', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(
    calls.some(
      (call) => call.method === 'PATCH' && call.path === '/api/admin/users/u1' && (call.body as { role?: string }).role === 'admin',
    ),
  );

  // 禁用
  const toggle = host.querySelector<HTMLButtonElement>('button[data-action="toggle"]')!;
  toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(
    calls.some(
      (call) =>
        call.method === 'PATCH' &&
        call.path === '/api/admin/users/u1' &&
        (call.body as { disabled?: boolean }).disabled === true,
    ),
  );

  // 重置密码：显示一次性临时密码
  const reset = host.querySelector<HTMLButtonElement>('button[data-action="reset"]')!;
  reset.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(host.textContent ?? '', /临时密码（仅显示一次）：Daex-temp-123456/);
  assert.ok(calls.some((call) => call.method === 'POST' && call.path === '/api/admin/users/u1/reset-password'));

  // 删除：确认后发 DELETE，并重新加载列表
  const remove = host.querySelector<HTMLButtonElement>('button[data-action="delete"]')!;
  remove.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(calls.some((call) => call.method === 'DELETE' && call.path === '/api/admin/users/u1'));
  assert.match(host.textContent ?? '', /用户已删除/);
  assert.doesNotMatch(host.textContent ?? '', /alice@example\.com/);

  unmount();
  items = [];
});
test('后台用户管理：服务端拒绝普通用户时显示无权访问', async () => {
  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = jsdom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.Event = window.Event as unknown as typeof Event;

  const { mountAdminUsers } = await import('../src/features/admin/AdminUsers.ts');
  const calls: string[] = [];
  const client = {
    get: async (path: string) => {
      calls.push(path);
      throw new SessionError(403, '需要管理员权限');
    },
  } as never;

  const host = window.document.querySelector<HTMLElement>('#root')!;
  const unmount = mountAdminUsers(host, client as never);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(host.textContent ?? '', /无权访问/);
  assert.deepEqual(calls, ['/api/admin/users?limit=20&offset=0']);
  unmount();
});
