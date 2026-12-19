import assert from 'node:assert/strict';
import test from 'node:test';
import { ADMIN_HOST, canUseAdminRoute, isAdminHost } from '../src/lib/admin-host.ts';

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