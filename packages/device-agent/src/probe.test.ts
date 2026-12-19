import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryProbeCache, parseVersion, probeAgents, probeOne } from './probe.ts';

test('parseVersion：提取语义版本，缺失返回 null', () => {
  assert.equal(parseVersion('codex 1.2.3'), '1.2.3');
  assert.equal(parseVersion('v2.0'), '2.0');
  assert.equal(parseVersion('   '), null);
});

test('probeOne：未安装 → missing；超时 → timeout；登录态可识别', async () => {
  const missing = await probeOne('codex', async () => {
    throw new Error('spawn codex ENOENT');
  });
  assert.equal(missing.status, 'missing');
  assert.equal(missing.installed, false);

  const timeout = await probeOne('claude', () => new Promise(() => undefined), 20);
  assert.equal(timeout.status, 'timeout');

  const loggedOut = await probeOne('dsh', async () => ({ stdout: 'dsh 0.9.0\nplease login' }));
  assert.equal(loggedOut.installed, true);
  assert.equal(loggedOut.status, 'logged-out');
});

test('probeAgents：并发探测 7 种本机 CLI，单个失败不影响其它', async () => {
  const items = await probeAgents(async (command) => {
    if (command === 'gemini') throw new Error('ENOENT');
    return { stdout: `${command} 1.0.0` };
  });
  assert.equal(items.length, 7);
  assert.equal(items.find((item) => item.kind === 'gemini')?.status, 'missing');
  assert.equal(items.find((item) => item.kind === 'codex')?.status, 'ok');
  assert.equal(items.find((item) => item.kind === 'antigravity')?.status, 'ok');
});

test('MemoryProbeCache：TTL 过期后失效', () => {
  let now = 0;
  const cache = new MemoryProbeCache(100, () => now);
  cache.set('d1', []);
  assert.ok(cache.get('d1'));
  now = 101;
  assert.equal(cache.get('d1'), undefined);
});
