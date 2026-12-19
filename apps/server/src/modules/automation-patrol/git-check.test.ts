import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mergeDev, PatrolMergeTestFailure } from './repository.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('默认合并只检查 Git，拒绝遗留冲突标记且补验不调用项目脚本', async t => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-git-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'), scratch = join(root, 'scratch');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.test');
  const fail = 'node -e "process.exit(1)"';
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { verify: fail, test: fail, build: fail } }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  const base = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'code.txt'), '<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> other\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'unresolved markers');
  await assert.rejects(mergeDev(repo, scratch, base, git(repo, 'rev-parse', 'HEAD')), PatrolMergeTestFailure);
  assert.equal(git(remote, 'rev-parse', 'dev'), base);
  writeFileSync(join(repo, 'code.txt'), 'resolved\n');
  git(repo, 'commit', '-am', 'fix');
  const head = git(repo, 'rev-parse', 'HEAD');
  const result = await mergeDev(repo, scratch, base, head, undefined, undefined, false, undefined, {
    withBuildSlot: async () => assert.fail('不占用构建名额'),
  });
  assert.ok(result.merged);
  assert.equal(git(remote, 'rev-parse', 'dev'), result.merged);
  assert.equal((await mergeDev(repo, scratch, base, head)).merged, result.merged);
});
