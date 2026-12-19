import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const upgrade = fileURLToPath(new URL('../build/upgrade.ps1', import.meta.url));
const windows = { skip: process.platform !== 'win32' };
const files = ['daxe.exe', 'resources/app.asar', 'resources/server/dist/server.js',
  'resources/server/node_modules/zod/package.json', 'resources/web/index.html'];
const manifest = 'daxe.install-manifest';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'Daxe 升级 '));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const stage = join(root, 'test.tmp');
  const write = (name: string, data: string) => {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  };
  const read = (name: string) => readFileSync(join(root, name), 'utf8');
  const inventory = (extra: string) => [...files, extra].map((name) => 'F:' + name).join('\r\n');
  for (const file of [...files, 'obsolete.js']) write(file, 'old');
  for (const file of [...files, 'added.js']) write('test.tmp/new/' + file, 'new');
  write('resources/user.txt', 'keep');
  write(manifest, inventory('obsolete.js'));
  write('test.tmp/new/' + manifest, inventory('added.js'));
  write('test.tmp/new/resources/elevate.exe', 'helper');
  const run = (lock = false) => spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    (lock ? '$handle = [IO.File]::OpenRead($env:TEST_EXE); ' : '') +
      '& $env:TEST_UPGRADE $env:TEST_STAGE; exit $LASTEXITCODE',
  ], { encoding: 'utf8', env: { ...process.env, TEST_STAGE: stage, TEST_UPGRADE: upgrade, TEST_EXE: join(root, 'daxe.exe') } });
  return { root, read, write, run };
}

test('同目录更新替换程序，保留用户文件，只移除清单内废弃文件', windows, (t) => {
  const { root, read, run } = fixture(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  for (const file of [...files, 'added.js']) assert.equal(read(file), 'new');
  assert.equal(read('resources/elevate.exe'), 'helper');
  assert.equal(read('resources/user.txt'), 'keep');
  assert.equal(existsSync(join(root, 'obsolete.js')), false);
});

test('解压不完整时保留旧程序和依赖', windows, (t) => {
  const { root, read, run } = fixture(t);
  rmSync(join(root, 'test.tmp/new/added.js'));
  const result = run();
  assert.equal(result.status, 10, result.stderr);
  for (const file of files) assert.equal(read(file), 'old');
});

test('程序被占用时回滚依赖、清单及增删文件', windows, (t) => {
  const { root, read, run } = fixture(t);
  const result = run(true);
  assert.equal(result.status, 10, result.stderr);
  for (const file of [...files, 'obsolete.js']) assert.equal(read(file), 'old');
  assert.match(read(manifest), /obsolete/);
  assert.equal(existsSync(join(root, 'added.js')), false);
  assert.equal(read('resources/user.txt'), 'keep');
});
