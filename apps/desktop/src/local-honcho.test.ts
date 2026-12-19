import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { promisify } from 'node:util';

test('TAN-11226 默认启动不拉起本机 Honcho/WSL，仅用户显式 opt-in 后才允许', async () => {
  const { shouldAutoStartLocalHoncho } = await import('./local-honcho.ts');
  const base = { platform: 'win32' as const, testMode: false, optedIn: false, disabled: false };
  assert.equal(shouldAutoStartLocalHoncho(base), false, '全新安装默认走内置 SQLite 引擎');
  assert.equal(shouldAutoStartLocalHoncho({ ...base, optedIn: true }), true, '用户显式启用本地 Honcho 后才启动');
  assert.equal(shouldAutoStartLocalHoncho({ ...base, optedIn: true, envBaseUrl: 'https://honcho.example' }), false);
  assert.equal(shouldAutoStartLocalHoncho({ ...base, optedIn: true, disabled: true }), false);
  assert.equal(shouldAutoStartLocalHoncho({ ...base, optedIn: true, testMode: true }), false);
  assert.equal(shouldAutoStartLocalHoncho({ ...base, optedIn: true, platform: 'linux' }), false);
});

test('Windows 冷启动先保持 WSL 运行，等待 Honcho 就绪，运行中断开后自动恢复', async (t) => {
  if (process.platform !== 'win32' || process.env.DAEX_HONCHO_BASE_URL ||
      !existsSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe'))) return t.skip('仅适用于 Windows 本地记忆');
  const keepers: Array<EventEmitter & { stdin: PassThrough }> = [];
  t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), unref() {} });
    keepers.push(child);
    return child;
  });
  const waiting = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  let starts = 0;
  let failStart = false;
  const exec = Object.assign(() => {}, {
    [promisify.custom]: async (_exe: string, args: string[], options: { timeout: number }) => {
      if (args.includes('--list')) return { stdout: 'test-ubuntu\n' };
      if (args.includes('sh')) {
        assert.ok(options.timeout > 17_000, '安装检测须容许 WSL 冷启动');
        waiting.resolve();
        await ready.promise;
        return { stdout: 'ready\n' };
      }
      if (args.at(-1) === 'start') {
        starts++;
        if (failStart) throw new Error('service unavailable');
        return { stdout: '' };
      }
      assert.equal(args.at(-1), 'token');
      return { stdout: 'test.fixture.signature' };
    },
  });
  // execFile exposes a custom promisified method as well as its callback form.
  const originalExec = childProcess.execFile;
  Object.assign(childProcess, { execFile: exec });
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = originalExec;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  let check!: () => Promise<void>;
  t.mock.method(globalThis, 'setInterval', (callback: typeof check) => {
    check = callback;
    return { unref() {} };
  });
  let misses = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: misses-- > 0 ? 'unavailable' : 'ok' }));
  const { localHonchoEnvironment } = await import('./local-honcho.ts');
  let stop!: () => void;
  const options = { packaged: false, installedAt: tmpdir(), scriptsDir: tmpdir(), distroOverride: 'test-ubuntu',
    onStop: (dispose: () => void) => { stop = dispose; } };
  const boot = localHonchoEnvironment(options);
  await waiting.promise;
  assert.equal(keepers.length, 1);
  assert.equal(starts, 0);
  ready.resolve();
  assert.equal((await boot).DAEX_HONCHO_BASE_URL, 'http://127.0.0.1:38742');
  assert.equal(starts, 1);
  keepers[0]!.emit('close');
  misses = 1;
  await check();
  assert.equal(keepers.length, 2);
  assert.equal(starts, 2);
  stop();
  assert.equal(keepers[1]!.stdin.destroyed, true);
  await check();
  assert.equal(starts, 2);
  failStart = true;
  await assert.rejects(localHonchoEnvironment(options), /本机记忆启动失败/);
  assert.equal(keepers.at(-1)!.stdin.destroyed, true);
});
