import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ADMIN_HOME_HASH,
  ADMIN_HOST,
  ADMIN_LOGIN_HASH,
  ADMIN_PREVIEW_STORAGE_KEY,
  canUseAdminRoute,
  isAdminAllowedHash,
  isAdminHost,
  isAdminSite,
  resolveAdminHostRedirect,
} from '../src/lib/admin-host.ts';

test('管理后台主机入口隔离：仅 admin 子域/本机允许，主站拒绝', () => {
  assert.equal(isAdminHost(ADMIN_HOST), true);
  assert.equal(isAdminHost('ADMIN.DAXE.ONLINE'), true);
  assert.equal(isAdminHost('www.daxe.online'), false);
  assert.equal(isAdminHost('daxe.online'), false);

  assert.equal(canUseAdminRoute('admin.daxe.online'), true);
  assert.equal(canUseAdminRoute('www.daxe.online'), false);
  assert.equal(canUseAdminRoute('daxe.online'), false);
  // 本机开发/测试放行
  assert.equal(canUseAdminRoute('localhost'), true);
  assert.equal(canUseAdminRoute('127.0.0.1'), true);
  assert.equal(canUseAdminRoute('[::1]'), true);

  // 任意其他域名（含主站仿冒子域）都不放行
  assert.equal(canUseAdminRoute('admin.daxe.online.evil.test'), false);
});

test('admin.daxe.online 路由守卫：#/admin/home 为首页，取消注册，未登录自动跳 #/login', () => {
  assert.equal(ADMIN_HOME_HASH, '#/admin/home');
  assert.equal(isAdminAllowedHash('#/admin/home'), true);
  assert.equal(isAdminAllowedHash('#/admin/users'), true);
  assert.equal(isAdminAllowedHash('#/admin/messages?userId=u1'), true);
  assert.equal(isAdminAllowedHash('#/admin/feedback'), true);
  assert.equal(isAdminAllowedHash('#/register'), false);
  assert.equal(isAdminAllowedHash('#/issues'), false);

  // 未登录：打开首页、用户管理、消息、注册等任意路径均跳 #/login；已在 #/login 放行
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '', false), ADMIN_LOGIN_HASH);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/', false), ADMIN_LOGIN_HASH);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/home', false), ADMIN_LOGIN_HASH);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/admin/home', false), ADMIN_LOGIN_HASH);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/admin/users', false), ADMIN_LOGIN_HASH);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/admin/messages', false), ADMIN_LOGIN_HASH);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/register', false), ADMIN_LOGIN_HASH);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/login', false), null);

  // 已登录：打开空路径、#/home、注册页或非后台路径自动跳首页 #/admin/home；后台路由与 #/login 放行
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '', true), ADMIN_HOME_HASH);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/', true), ADMIN_HOME_HASH);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/home', true), ADMIN_HOME_HASH);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/register', true), ADMIN_HOME_HASH);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/issues', true), ADMIN_HOME_HASH);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/admin/home', true), null);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/admin/users', true), null);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/admin/messages?userId=1', true), null);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/admin/feedback', true), null);
  assert.equal(resolveAdminHostRedirect(ADMIN_HOST, '#/login', true), null);

  // 非 admin 子域不受影响
  assert.equal(resolveAdminHostRedirect('www.daxe.online', '#/register', false), null);
  assert.equal(resolveAdminHostRedirect('localhost', '#/register', false), null);

  // 本地 Studio 预览通过 forceAdminSite 复用同一套守卫
  assert.equal(resolveAdminHostRedirect('127.0.0.1', '#/register', false, true), ADMIN_LOGIN_HASH);
  assert.equal(resolveAdminHostRedirect('127.0.0.1', '#/admin/users', false, true), ADMIN_LOGIN_HASH);
  assert.equal(resolveAdminHostRedirect('127.0.0.1', '', true, true), ADMIN_HOME_HASH);
  assert.equal(resolveAdminHostRedirect('127.0.0.1', '#/register', true, true), ADMIN_HOME_HASH);
});

test('isAdminSite：支持 admin.daxe.online 以及本机 ?admin=1 会话态预览', () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };

  assert.equal(isAdminSite({ hostname: ADMIN_HOST, search: '' }, storage), true);
  assert.equal(isAdminSite({ hostname: 'www.daxe.online', search: '?admin=1' }, storage), false);
  assert.equal(isAdminSite({ hostname: '127.0.0.1', search: '' }, storage), false);

  // 本机带上 ?admin=1 后开启并记住在当前会话
  assert.equal(isAdminSite({ hostname: '127.0.0.1', search: '?admin=1' }, storage), true);
  assert.equal(map.get(ADMIN_PREVIEW_STORAGE_KEY), '1');
  assert.equal(isAdminSite({ hostname: '127.0.0.1', search: '' }, storage), true);

  // ?admin=0 可退出本地预览态
  assert.equal(isAdminSite({ hostname: '127.0.0.1', search: '?admin=0' }, storage), false);
  assert.equal(map.has(ADMIN_PREVIEW_STORAGE_KEY), false);
});