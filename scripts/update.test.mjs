import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applySourceUpdate, checkSourceUpdate } from './update.mjs';

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function createRepoPair(t) {
  const root = mkdtempSync(join(tmpdir(), 'daxe-update-test-'));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore Windows cleanup race
    }
  });
  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  const clone = join(root, 'clone');

  git(root, ['init', '--bare', remote]);
  git(root, ['clone', remote, seed]);
  git(seed, ['config', 'user.email', 'test@example.com']);
  git(seed, ['config', 'user.name', 'Test User']);
  writeFileSync(join(seed, 'package.json'), JSON.stringify({ name: 'daex', version: '0.2.38' }), 'utf8');
  writeFileSync(join(seed, 'hello.txt'), 'v1\n', 'utf8');
  git(seed, ['add', '.']);
  git(seed, ['commit', '-m', 'init']);
  git(seed, ['push', '-u', 'origin', 'HEAD:main']);

  git(root, ['clone', '-b', 'main', remote, clone]);
  git(clone, ['config', 'user.email', 'test@example.com']);
  git(clone, ['config', 'user.name', 'Test User']);

  return { remote, seed, clone };
}

test('checkSourceUpdate：无远端新提交时返回 up-to-date', (t) => {
  const { clone } = createRepoPair(t);
  const status = checkSourceUpdate({ root: clone, fetchTimeoutMs: 5_000 });
  assert.equal(status.supported, true);
  assert.equal(status.status, 'up-to-date');
  assert.equal(status.behindCount, 0);
  assert.equal(status.canApply, false);
});

test('checkSourceUpdate + applySourceUpdate：可快进更新并在清单变化时触发 pnpm install', (t) => {
  const { seed, clone } = createRepoPair(t);
  writeFileSync(join(seed, 'package.json'), JSON.stringify({ name: 'daex', version: '0.2.39' }), 'utf8');
  writeFileSync(join(seed, 'hello.txt'), 'v2\n', 'utf8');
  git(seed, ['add', '.']);
  git(seed, ['commit', '-m', 'bump to 0.2.39']);
  git(seed, ['push', 'origin', 'HEAD:main']);

  const check = checkSourceUpdate({ root: clone, fetchTimeoutMs: 5_000 });
  assert.equal(check.status, 'available');
  assert.equal(check.behindCount, 1);
  assert.equal(check.canApply, true);
  assert.match(check.commits[0] ?? '', /bump to 0\.2\.39/);

  const commands = [];
  const applied = applySourceUpdate({
    root: clone,
    skipFetch: true,
    skipBuild: true,
    onLog: () => {},
    runCommand: (cmd, args) => {
      commands.push([cmd, ...args].join(' '));
      return { status: 0 };
    },
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.installedDeps, true);
  assert.equal(applied.currentVersion, '0.2.39');
  assert.equal(readFileSync(join(clone, 'hello.txt'), 'utf8').trim(), 'v2');
  assert.deepEqual(commands, ['pnpm install --frozen-lockfile']);
});

test('checkSourceUpdate：工作区有未提交改动时跳过自动更新', (t) => {
  const { seed, clone } = createRepoPair(t);
  writeFileSync(join(seed, 'hello.txt'), 'v2\n', 'utf8');
  git(seed, ['add', 'hello.txt']);
  git(seed, ['commit', '-m', 'remote change']);
  git(seed, ['push', 'origin', 'HEAD:main']);

  writeFileSync(join(clone, 'hello.txt'), 'local dirty\n', 'utf8');
  const status = checkSourceUpdate({ root: clone, fetchTimeoutMs: 5_000 });
  assert.equal(status.status, 'dirty');
  assert.equal(status.dirty, true);
  assert.equal(status.canApply, false);
});

test('checkSourceUpdate：分支分叉时跳过自动更新', (t) => {
  const { seed, clone } = createRepoPair(t);
  writeFileSync(join(seed, 'remote.txt'), 'r\n', 'utf8');
  git(seed, ['add', 'remote.txt']);
  git(seed, ['commit', '-m', 'remote commit']);
  git(seed, ['push', 'origin', 'HEAD:main']);

  writeFileSync(join(clone, 'local.txt'), 'l\n', 'utf8');
  git(clone, ['add', 'local.txt']);
  git(clone, ['commit', '-m', 'local commit']);

  const status = checkSourceUpdate({ root: clone, fetchTimeoutMs: 5_000 });
  assert.equal(status.status, 'diverged');
  assert.equal(status.aheadCount, 1);
  assert.equal(status.behindCount, 1);
  assert.equal(status.canApply, false);
});

test('checkSourceUpdate：fetch 失败或超时时不抛异常并返回 error', (t) => {
  const { clone } = createRepoPair(t);
  const status = checkSourceUpdate({
    root: clone,
    fetchTimeoutMs: 1_000,
    runGit: (args) => {
      if (args[0] === 'fetch') return { status: 1, stdout: '', stderr: '', error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) };
      if (args[0] === 'rev-parse' && args[2] === 'HEAD') return { status: 0, stdout: 'main\n', stderr: '' };
      if (args[0] === 'rev-parse' && args[1] === '--short') return { status: 0, stdout: 'abc1234\n', stderr: '' };
      if (args[0] === 'rev-parse' && args[2] === '@{u}') return { status: 0, stdout: 'origin/main\n', stderr: '' };
      if (args[0] === 'status') return { status: 0, stdout: '', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(status.status, 'error');
  assert.equal(status.reason, 'fetch_failed');
  assert.equal(status.canApply, false);
  assert.match(status.error ?? '', /超时/);
});
