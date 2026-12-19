import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import {
  closeVerificationTrees, computeDependencyFingerprint, conflictPreflight,
  normalizePackageManifest, verifyMergedProject, withRepositoryWorktree,
} from './repository.ts';
import {
  fingerprintHash, readVerificationCacheStats, runCachedVerification, verificationCacheKey,
  type VerificationFingerprint,
} from './verification-cache.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('验证专用工作树跨提交保留依赖，清除旧产物；工作区清单变化触发重装', { timeout: 150_000 }, async t => {
  const { root, worktree: repo, cacheDir } = makeFixture(t);
  git(repo, 'init', '--initial-branch=dev');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.test');
  git(repo, 'remote', 'add', 'origin', repo);
  const lane = join(root, 'checks');
  mkdirSync(join(repo, 'scripts'));
  mkdirSync(join(repo, 'apps/server'), { recursive: true });
  writeFileSync(join(repo, '.gitattributes'), '* text=auto eol=lf\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\ndist/\n');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    name: 'reuse', packageManager: 'pnpm@10.34.9', scripts: { verify: 'node scripts/verify.mjs' },
  }));
  writeFileSync(join(repo, 'pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n");
  writeFileSync(join(repo, 'scripts/verify.mjs'), [
    "import { existsSync, mkdirSync, writeFileSync } from 'node:fs';",
    "if (existsSync('dist/old')) throw new Error('stale build');",
    "mkdirSync('dist', { recursive: true }); writeFileSync('dist/old','');",
    // Simulate the two pnpm sentinels without downloading a real compiler.
    "mkdirSync('node_modules/.bin', { recursive: true }); writeFileSync('node_modules/.modules.yaml','');",
    "writeFileSync('node_modules/.bin/tsc',''); writeFileSync('node_modules/.bin/tsc.cmd','');",
  ].join('\n'));
  const check = async (file: string) => {
    writeFileSync(join(repo, file), '{}');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', file);
    const base = git(repo, 'rev-parse', 'HEAD');
    return withRepositoryWorktree(repo, lane, base, async dir => ({
      dir, report: await verifyMergedProject(dir, base, undefined, { cacheDir }),
    }));
  };
  const first = await check('one.txt');
  const second = await check('two.txt');
  assert.equal(second.dir, first.dir);
  assert.equal(second.report.mode, 'cold');
  assert.equal(second.report.installMs, 0);
  assert.equal(second.report.reusedInstall, true);
  const third = await check('apps/server/package.json');
  assert.ok(third.report.installMs > 0);
  assert.notEqual(third.dir, repo);
  // 仅修改子包 scripts / version（不改依赖字段）应继续复用依赖安装，避免 0 复用退化。
  const depBefore = await computeDependencyFingerprint(repo);
  writeFileSync(join(repo, 'apps/server/package.json'), JSON.stringify({
    version: '0.2.33', scripts: { test: 'node --test extra.test.ts' },
  }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'scripts-only');
  const scriptsBase = git(repo, 'rev-parse', 'HEAD');
  assert.equal(await computeDependencyFingerprint(repo), depBefore, '仅改 scripts/version 不应改变依赖指纹');
  const fourth = await withRepositoryWorktree(repo, lane, scriptsBase, async dir => ({
    dir, report: await verifyMergedProject(dir, scriptsBase, undefined, { cacheDir }),
  }));
  assert.equal(fourth.dir, third.dir);
  assert.equal(fourth.report.installMs, 0);
  assert.equal(fourth.report.reusedInstall, true);
  assert.deepEqual(
    normalizePackageManifest(JSON.stringify({ name: 'x', version: '1', scripts: { a: '1' }, dependencies: { z: '1' } })),
    normalizePackageManifest(JSON.stringify({ name: 'x', version: '2', scripts: { a: '2' }, dependencies: { z: '1' } })),
  );
  await closeVerificationTrees(lane);
  assert.equal(existsSync(fourth.dir), false);
  assert.equal(existsSync(repo), true);
});

const baseFingerprint = (): VerificationFingerprint => ({
  repository: 'example/daxe', base: 'a'.repeat(40), delivery: 'b'.repeat(40), tree: 'c'.repeat(40),
  dependencies: 'pnpm-lock.yaml=deadbeef', toolchain: 'pnpm@10.34.9;node@v24', platform: 'win32-x64',
  command: 'pnpm install --frozen-lockfile && pnpm run verify', verifier: 'test@1',
});

function makeFixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'daxe-vcache-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const worktree = join(root, 'worktree');
  const cacheDir = join(root, 'cache');
  mkdirSync(worktree, { recursive: true });
  return { root, worktree, cacheDir };
}

function inputOf(fixture: ReturnType<typeof makeFixture>, run: () => Promise<{ installMs: number; verifyMs: number }>,
  overrides: Partial<Parameters<typeof runCachedVerification>[0]> = {}) {
  const fingerprint = (overrides.fingerprint as VerificationFingerprint | undefined) ?? baseFingerprint();
  return {
    cacheDir: fixture.cacheDir, key: verificationCacheKey(fingerprint), fingerprint,
    repository: fingerprint['repository']!, base: fingerprint['base']!, delivery: fingerprint['delivery']!,
    merged: 'd'.repeat(40), tree: fingerprint['tree']!, command: fingerprint['command']!,
    toolchain: fingerprint['toolchain']!, root: fixture.worktree, artifactPaths: ['dist'],
    ttlMs: 5 * 60_000, lockWaitMs: 1_000, lockStaleMs: 60_000, run,
    ...overrides,
  };
}

const buildDist = (worktree: string, text = 'compiled') => {
  mkdirSync(join(worktree, 'dist'), { recursive: true });
  writeFileSync(join(worktree, 'dist', 'out.txt'), text);
};

test('同一指纹先冷后热：跳过重复执行、恢复增量产物并记录命中率', async (t) => {
  const fixture = makeFixture(t);
  let runs = 0;
  const run = async () => {
    runs += 1;
    await delay(30);
    buildDist(fixture.worktree);
    return { installMs: 7, verifyMs: 22 };
  };
  const first = await runCachedVerification(inputOf(fixture, run));
  assert.equal(first.mode, 'cold');
  assert.equal(runs, 1);
  assert.equal(first.installMs, 7);
  assert.equal(first.verifyMs, 22);
  assert.ok(first.artifacts && first.artifacts.files === 1);
  rmSync(join(fixture.worktree, 'dist'), { recursive: true, force: true });

  const second = await runCachedVerification(inputOf(fixture, run));
  assert.equal(second.mode, 'warm');
  assert.equal(runs, 1, '热命中不得再次执行验证');
  assert.equal(readFileSync(join(fixture.worktree, 'dist', 'out.txt'), 'utf8'), 'compiled');
  assert.ok(second.coldDurationMs && second.coldDurationMs > 0);
  assert.ok(second.durationMs < 1_000);

  const stats = await readVerificationCacheStats(fixture.cacheDir);
  assert.equal(stats.hits, 1);
  assert.equal(stats.misses, 1);
  assert.equal(stats.hitRate, 0.5);
  assert.equal(stats.cold.samples, 1);
  assert.equal(stats.warm.samples, 1);
  assert.equal(stats.repositories['example/daxe']?.hitRate, 0.5);
});

test('仓库/基线/交付/内容/依赖/工具链/平台/命令任一变化都会得到新键', () => {
  const base = baseFingerprint();
  const keys = [
    base,
    { ...base, repository: 'example/other' },
    { ...base, base: 'e'.repeat(40) },
    { ...base, delivery: 'f'.repeat(40) },
    { ...base, tree: '1'.repeat(40) },
    { ...base, dependencies: 'pnpm-lock.yaml=cafebabe' },
    { ...base, toolchain: 'pnpm@10.35.0;node@v24' },
    { ...base, platform: 'linux-x64' },
    { ...base, command: 'pnpm run test' },
  ].map(verificationCacheKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(verificationCacheKey(base), verificationCacheKey({ ...base }));
  assert.notEqual(fingerprintHash(base), fingerprintHash({ ...base, tree: '2'.repeat(40) }));
});

test('失败不写入缓存，下一次仍会真正执行', async (t) => {
  const fixture = makeFixture(t);
  let runs = 0;
  const run = async () => {
    runs += 1;
    buildDist(fixture.worktree, 'partial');
    throw new Error('verify failed');
  };
  await assert.rejects(() => runCachedVerification(inputOf(fixture, run)), /verify failed/);
  await assert.rejects(() => runCachedVerification(inputOf(fixture, run)), /verify failed/);
  assert.equal(runs, 2, '失败缓存命中会把失败当成功，必须禁止');
  const stats = await readVerificationCacheStats(fixture.cacheDir);
  assert.equal(stats.errors, 2);
  assert.equal(stats.hits, 0);
});

test('产物损坏或记录损坏时删除条目并回退冷启动', async (t) => {
  const fixture = makeFixture(t);
  let runs = 0;
  const run = async () => {
    runs += 1;
    buildDist(fixture.worktree, 'compiled-' + runs);
    return { installMs: 1, verifyMs: 1 };
  };
  const input = inputOf(fixture, run);
  await runCachedVerification(input);
  const artifact = join(fixture.cacheDir, 'entries', input.key.slice(0, 2), input.key, 'artifacts', 'dist', 'out.txt');
  assert.equal(readFileSync(artifact, 'utf8'), 'compiled-1');
  writeFileSync(artifact, 'corrupt');
  const second = await runCachedVerification(inputOf(fixture, run));
  assert.equal(second.mode, 'cold');
  assert.equal(runs, 2, '损坏产物必须重新验证，不能直接复用');
  assert.equal(readFileSync(join(fixture.worktree, 'dist', 'out.txt'), 'utf8'), 'compiled-2');

  const record = join(fixture.cacheDir, 'entries', input.key.slice(0, 2), input.key, 'record.json');
  writeFileSync(record, '{ not json');
  const third = await runCachedVerification(inputOf(fixture, run));
  assert.equal(third.mode, 'cold');
  assert.equal(runs, 3);
  const stats = await readVerificationCacheStats(fixture.cacheDir);
  assert.equal(stats.cold.samples, 3);
  assert.equal(stats.errors, 0);
});

test('过期条目按冷启动重跑', async (t) => {
  const fixture = makeFixture(t);
  let runs = 0;
  const run = async () => {
    runs += 1;
    buildDist(fixture.worktree);
    return { installMs: 1, verifyMs: 1 };
  };
  await runCachedVerification(inputOf(fixture, run, { ttlMs: 1 }));
  await delay(20);
  const second = await runCachedVerification(inputOf(fixture, run, { ttlMs: 1 }));
  assert.equal(second.mode, 'cold');
  assert.equal(runs, 2);
});

test('同一进程内相同请求合并为一次执行', async (t) => {
  const fixture = makeFixture(t);
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const run = async () => {
    runs += 1;
    await gate;
    buildDist(fixture.worktree);
    return { installMs: 2, verifyMs: 3 };
  };
  const first = runCachedVerification(inputOf(fixture, run));
  const second = runCachedVerification(inputOf(fixture, run));
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(runs, 1);
  assert.equal(a.mode, 'cold');
  assert.equal(b.mode, 'warm');
  assert.equal(b.reason, 'coalesced');
});

test('缓存写被占用时等待后回退为无缓存执行；过期锁可回收', async (t) => {
  const fixture = makeFixture(t);
  let runs = 0;
  const run = async () => {
    runs += 1;
    buildDist(fixture.worktree);
    return { installMs: 1, verifyMs: 1 };
  };
  const input = inputOf(fixture, run);
  const lock = join(fixture.cacheDir, 'locks', input.key + '.lock');
  mkdirSync(lock, { recursive: true });
  const bypass = await runCachedVerification(inputOf(fixture, run, { lockWaitMs: 50 }));
  assert.equal(bypass.mode, 'bypass');
  assert.equal(runs, 1);
  assert.equal(bypass.reason, '并发写锁被占用');

  const old = new Date(Date.now() - 2 * 60 * 60_000);
  utimesSync(lock, old, old);
  const recovered = await runCachedVerification(inputOf(fixture, run, { lockStaleMs: 60_000 }));
  assert.equal(recovered.mode, 'cold');
  assert.equal(runs, 2, '崩溃留下的过期锁不应永久阻塞缓存写入');
});

test('缓存记录不保存环境变量或凭据明文，只保存指纹哈希', async (t) => {
  const fixture = makeFixture(t);
  const fingerprint: VerificationFingerprint = { ...baseFingerprint(), token: 'secret-sentinel' };
  const input = inputOf(fixture, async () => {
    buildDist(fixture.worktree);
    return { installMs: 1, verifyMs: 1 };
  }, { fingerprint });
  await runCachedVerification(input);
  const record = readFileSync(join(fixture.cacheDir, 'entries', input.key.slice(0, 2), input.key, 'record.json'), 'utf8');
  assert.ok(!record.includes('secret-sentinel'));
  assert.equal(JSON.parse(record).fingerprintHash, fingerprintHash(fingerprint));
});

test('verifyMergedProject 对相同提交冷/热复用，依赖变化后失效', { timeout: 180_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-vcache-repo-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const repo = join(root, 'repo');
  const counter = join(root, 'runs.txt');
  const script = join(root, 'verify.cjs');
  writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'run\\n')\n`);
  mkdirSync(repo);
  git(repo, 'init', '--initial-branch=dev');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.test');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    name: 'cache-fixture', version: '1.0.0', packageManager: 'pnpm@10.34.9',
    scripts: { verify: `node ${JSON.stringify(script.replaceAll('\\', '/'))}` },
  }, null, 2));
  writeFileSync(join(repo, 'pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n");
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'baseline');
  git(repo, 'remote', 'add', 'origin', 'https://example.test/daxe-cache-fixture.git');
  const base = git(repo, 'rev-parse', 'HEAD');
  const cacheDir = join(root, 'cache');
  const runs = () => {
    try { return readFileSync(counter, 'utf8').trim().split('\n').filter(Boolean).length; }
    catch { return 0; }
  };

  const first = await verifyMergedProject(repo, base, undefined, { cacheDir });
  assert.equal(first.mode, 'cold');
  assert.equal(runs(), 1);
  const second = await verifyMergedProject(repo, base, undefined, { cacheDir });
  assert.equal(second.mode, 'warm');
  assert.equal(runs(), 1, '相同提交热命中不得重复跑 verify');

  // 只改锁文件注释：内容指纹变化，但依赖解析仍合法，能验证“依赖变化必须失效”。
  writeFileSync(join(repo, 'pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n# dependency-cache-invalidation\n");
  git(repo, 'add', 'pnpm-lock.yaml');
  git(repo, 'commit', '-m', 'change dependency lockfile');
  const third = await verifyMergedProject(repo, base, undefined, { cacheDir });
  assert.equal(third.mode, 'cold', '锁文件变化必须让缓存失效');
  assert.equal(runs(), 2);
  assert.notEqual(third.key, first.key);
});

test('排队期间预检实际冲突，不改动开发目录或分支', async t => {
  const { worktree: repo } = makeFixture(t);
  git(repo, 'init', '--initial-branch=dev');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.test');
  const commit = (text: string) => {
    writeFileSync(join(repo, 'hot file.ts'), text);
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', text);
    return git(repo, 'rev-parse', 'HEAD');
  };
  const base = commit('initial');
  const first = commit('first');
  git(repo, 'checkout', '-b', 'second', base);
  const second = commit('second');
  const version = /(\d+)\.(\d+)/.exec(git(repo, 'version'));
  if (!version || Number(version[1]) * 100 + Number(version[2]) < 238) return t.skip('Git 不支持 merge-tree --write-tree');
  assert.deepEqual(await conflictPreflight(repo, first, second), ['hot file.ts']);
  assert.equal(await conflictPreflight(repo, base, second), undefined);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), second);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});
