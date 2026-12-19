import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { cloneTransport } from './clone-transport.ts';
import { provisionRepository } from './repository.ts';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

test('托管克隆失败不占用正式路径，旧版残缺目录隔离，并发仅重建一次，已有工作和其他远端受保护', async t => {
  const root = mkdtempSync(join(tmpdir(), 'patrol-rebuild-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  git(root, 'init', '--bare', remote);
  const reports: string[] = [];
  const prepare = () => provisionRepository(remote, root, 'team|project', line => reports.push(line));
  await assert.rejects(prepare());
  assert.deepEqual(readdirSync(join(root, 'daxe-projects')), []);
  git(root, 'init', '--initial-branch=dev', source);
  writeFileSync(join(source, 'demo'), 'baseline');
  git(source, 'add', 'demo');
  git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'test');
  git(source, 'push', remote, 'dev');
  const path = await prepare();
  const base = git(source, 'rev-parse', 'HEAD');
  assert.equal(git(path, 'rev-parse', 'origin/dev'), base);
  // Simulate the old Git-for-Windows interrupted-clone layout.
  assert.equal(dirname(path), join(root, 'daxe-projects'));
  rmSync(path, { recursive: true, force: true });
  git(root, 'init', path);
  rmSync(join(path, '.git', 'config'));
  writeFileSync(join(path, '.git', 'FETCH_HEAD'), '');
  writeFileSync(join(path, '.git', 'objects', 'pack', 'tmp_pack_interrupted'), '');
  writeFileSync(join(path, '.git', 'HEAD'), 'ref: refs/heads/.invalid\n');
  assert.deepEqual(await Promise.all([prepare(), prepare()]), [path, path]);
  assert.equal(reports.filter(r => r.includes('重建验证通过')).length, 1);
  const backup = readdirSync(dirname(path)).find(name => name.includes('.interrupted-'));
  assert.ok(backup && existsSync(join(dirname(path), backup, '.git', 'HEAD')));
  assert.equal(git(path, 'rev-parse', 'HEAD'), base);
  git(path, 'remote', 'remove', 'origin');
  await prepare();
  assert.equal(git(path, 'rev-parse', 'origin/dev'), base);
  writeFileSync(join(path, 'demo'), 'my changes');
  git(path, 'remote', 'set-url', 'origin', source);
  await assert.rejects(prepare(), /仓库保护/);
  git(path, 'remote', 'remove', 'origin');
  await assert.rejects(prepare(), /仓库保护/);
  assert.equal(readFileSync(join(path, 'demo'), 'utf8'), 'my changes');
  assert.equal(git(path, 'remote'), '');
  assert.equal(await provisionRepository(path, root, 'other'), realpathSync.native(path));
});

test('clone 滚动空闲时限，不吞进度，持续输出仍受硬超时限制', async () => {
  const run = (script: string, idle: number, max: number) =>
    cloneTransport(process.execPath, ['-e', script], process.cwd(), process.env, idle, max);
  const progress = 'setInterval(() => process.stderr.write("remote: progress\\r"), 100);';
  await run(progress + 'setTimeout(() => process.exit(0), 2200)', 1800, 10000);
  await assert.rejects(run('setInterval(() => {}, 100)', 500, 10000), /Git clone failed/);
  await assert.rejects(run(progress, 5000, 1200), /Git clone failed/);
});
