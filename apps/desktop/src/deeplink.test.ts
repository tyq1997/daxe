import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildHashUrl,
  deepLinkToForward,
  findDeepLinkArg,
  parseDeepLink,
  shouldStartNewInstance,
} from './deeplink.ts';

test('parseDeepLink：daex://issue/DCL-1 → #/issue/DCL-1', () => {
  const route = parseDeepLink('daex://issue/DCL-1');
  assert.deepEqual(route, { kind: 'issue', identifier: 'DCL-1', hash: '#/issue/DCL-1' });
});

test('parseDeepLink：兼容三斜杠、编码与设置页', () => {
  assert.equal(parseDeepLink('daex:///issue/DCL-42').hash, '#/issue/DCL-42');
  assert.equal(parseDeepLink('daex://issue/DCL%2F1').identifier, 'DCL/1');
  assert.equal(parseDeepLink('daex://settings/usage').hash, '#/settings/usage');
  assert.equal(parseDeepLink('daex://settings').hash, '#/settings/providers');
});

test('parseDeepLink：非 daex/空路径返回 unknown（不能注入任意 URL）', () => {
  assert.equal(parseDeepLink('https://example.com/issue/DCL-1').kind, 'unknown');
  assert.equal(parseDeepLink('daex://').kind, 'unknown');
  assert.equal(parseDeepLink('daex://issue').kind, 'unknown');
  assert.equal(parseDeepLink('not a url').hash, null);
});

test('findDeepLinkArg：Windows 命令行里挑出深链', () => {
  const argv = ['daxe.exe', '--flag', 'daex://issue/DCL-1', '--other'];
  assert.equal(findDeepLinkArg(argv), 'daex://issue/DCL-1');
  assert.equal(findDeepLinkArg(['daxe.exe']), null);
  assert.equal(findDeepLinkArg(['DAEX://ISSUE/DCL-2']), 'DAEX://ISSUE/DCL-2');
});

test('单实例：拿到锁才启动；第二个实例转发深链', () => {
  assert.equal(shouldStartNewInstance(true), true);
  assert.equal(shouldStartNewInstance(false), false);
  assert.equal(deepLinkToForward(true, ['daxe.exe', 'daex://issue/DCL-1']), null);
  assert.equal(deepLinkToForward(false, ['daxe.exe', 'daex://issue/DCL-1']), 'daex://issue/DCL-1');
});

test('buildHashUrl：保留 origin/路径，只替换 hash', () => {
  assert.equal(
    buildHashUrl('#/settings/usage', 'http://127.0.0.1:4321/index.html'),
    'http://127.0.0.1:4321/index.html#/settings/usage',
  );
  assert.equal(buildHashUrl('#/issue/DCL-1'), 'http://127.0.0.1/#/issue/DCL-1');
});
