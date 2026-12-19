import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildHealth, assertNonEmpty } from './index.ts';

test('buildHealth 返回协议版本与 ok=true', () => {
  const health = buildHealth({ service: 'server' });
  assert.equal(health.ok, true);
  assert.equal(health.service, 'server');
  assert.match(health.version, /^\d+\.\d+\.\d+$/);
});

test('assertNonEmpty 拒绝空白字符串', () => {
  assert.equal(assertNonEmpty('  daex  ', 'name'), 'daex');
  assert.throws(() => assertNonEmpty('   ', 'name'), /name 不能为空/);
});
