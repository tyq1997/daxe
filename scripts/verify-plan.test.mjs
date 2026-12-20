import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  awaitBuildSlot, discoverTests, normalizePackageManifest, olderVerifier, otherVerifiers,
  parallelism, planTests, retryableFailure, sensitive, testMarkers,
} from './verify-plan.mjs';

test('Windows 多层 pnpm 只识别独立验证入口', () => {
  const rows = ['cmd.exe', 'pnpm.exe', 'cmd.exe', 'pnpm.exe'].map(Name => ({ Name, CommandLine: 'pnpm run verify' }));
  rows.push({ Name: 'node.exe', ProcessId: 123, CommandLine: 'node scripts/verify.mjs' });
  assert.equal(otherVerifiers(rows, 123), 0);
  rows.push({ Name: 'node.exe', ProcessId: 456, CommandLine: 'node "D:\\other\\scripts\\verify.mjs"' });
  assert.equal(otherVerifiers(rows, 123), 1);
  rows[4].Started = '2026-12-18T02:00:00Z';
  rows[5].Started = '2026-12-18T02:01:00Z';
  assert.equal(olderVerifier(rows, 123), false);
  assert.equal(olderVerifier(rows, 456), true);
  for (const name of ['overlap', 'patrol-priority', 'handoff', 'patrol-selection', 'stuck', 'recovery', 'patrol']) {
    assert.ok(sensitive('apps/server/src/modules/automation-patrol/' + name + '.test.ts'));
  }
});

test('自动发现，纯用例跟随传递依赖失效，动态读取、脏目录保守处理', t => {
  const root = mkdtempSync(join(tmpdir(), 'verify-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
  git('init', '-q');
  const save = () => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'test');
  };
  const dir = 'apps/server/src/';
  mkdirSync(join(root, dir), { recursive: true });
  const write = (name, source) => writeFileSync(join(root, dir, name), source);
  write('math.ts', 'export const two = 2;');
  write('math.test.ts', "import {two} from './math.ts';");
  write('io.test.ts', "import { readFileSync } from 'node:fs';");
  const files = discoverTests(root);
  assert.deepEqual(files, [dir + 'io.test.ts', dir + 'math.test.ts']);
  save();
  const graph = planTests(root, files);
  assert.equal(graph.get(files[1]).batchable, true);
  assert.equal(graph.get(files[1]).dynamic, false);
  assert.equal(graph.get(files[0]).dynamic, true);
  assert.equal(graph.get(files[0]).batchable, false);
  const get = () => testMarkers(root, join(root, '.git'), files, graph, new Set());
  const initial = get();
  const { path, key } = initial.get(files[1]);
  writeFileSync(path, key);
  assert.equal(get().get(files[1]).hit, true);
  utimesSync(path, 1, 1);
  assert.equal(get().get(files[1]).hit, false);
  writeFileSync(path, 'bad-marker');
  assert.equal(get().get(files[1]).hit, false);
  write('unrelated.ts', 'export const x = 1;');
  assert.equal(get().size, 0);
  save();
  assert.equal(get().get(files[1]).key, initial.get(files[1]).key);
  assert.notEqual(get().get(files[0]).key, initial.get(files[0]).key);
  write('math.ts', 'export const two = 3;');
  save();
  assert.notEqual(get().get(files[1]).key, initial.get(files[1]).key);
});

test('缓存键解耦：改 package.json scripts/version、调度脚本与文档不击穿测试缓存，改真实依赖才失效', async t => {
  const root = mkdtempSync(join(tmpdir(), 'verify-plan-decouple-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
  git('init', '-q');
  const save = () => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'test');
  };
  mkdirSync(join(root, 'apps/server/src'), { recursive: true });
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', version: '0.2.32', scripts: { test: 'node a' } }));
  writeFileSync(join(root, 'apps/server/package.json'), JSON.stringify({ name: '@daex/server', version: '0.2.32', scripts: { test: 'node x' }, dependencies: { zod: '3.0.0' } }));
  writeFileSync(join(root, 'scripts/verify-plan.mjs'), '// scheduling v1\n');
  writeFileSync(join(root, 'docs/note.md'), 'hello\n');
  writeFileSync(join(root, 'apps/server/src/util.ts'), 'export const one = 1;\n');
  writeFileSync(join(root, 'apps/server/src/util.test.ts'),
    "import { mkdtempSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { one } from './util.ts';\nvoid mkdtempSync; void tmpdir; void one;\n");
  save();

  const file = 'apps/server/src/util.test.ts';
  const markerKey = () => {
    const graph = planTests(root, [file]);
    assert.equal(graph.get(file).dynamic, false, '仅使用 tmpdir 的测试应保留精确传递依赖');
    assert.equal(graph.get(file).batchable, true);
    return testMarkers(root, join(root, '.git'), [file], graph, new Set()).get(file).key;
  };
  const baseKey = markerKey();

  // 1) 改 version + scripts.test + 调度脚本 + 文档：均不得击穿测试缓存
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', version: '0.2.33', scripts: { test: 'node b' } }));
  writeFileSync(join(root, 'apps/server/package.json'), JSON.stringify({ name: '@daex/server', version: '0.2.33', scripts: { test: 'node x && node y' }, dependencies: { zod: '3.0.0' } }));
  writeFileSync(join(root, 'scripts/verify-plan.mjs'), '// scheduling v2: tuned sensitive list\n');
  writeFileSync(join(root, 'docs/note.md'), 'updated doc\n');
  save();
  assert.equal(markerKey(), baseKey, '非依赖字段、调度脚本与文档改动不得使测试缓存失效');

  // 2) 改真实 dependencies：必须失效
  writeFileSync(join(root, 'apps/server/package.json'), JSON.stringify({ name: '@daex/server', version: '0.2.33', scripts: { test: 'node x && node y' }, dependencies: { zod: '3.1.0' } }));
  save();
  assert.notEqual(markerKey(), baseKey, '真实依赖变更必须使测试缓存失效');

  // 3) 归一化函数校验与诊断优先不阻塞
  assert.deepEqual(
    normalizePackageManifest(JSON.stringify({ name: 'a', version: '1.0.0', scripts: { a: '1' }, dependencies: { b: '2', a: '1' } })),
    normalizePackageManifest(JSON.stringify({ name: 'a', version: '2.0.0', scripts: { a: '2' }, dependencies: { a: '1', b: '2' } })),
  );
  await awaitBuildSlot({ diagnostic: true });
});

test('低内存降并发，只重试有明确超时或内存证据的用例', () => {
  assert.equal(parallelism(512 * 1024 ** 2, 8), 1);
  assert.equal(parallelism(8 * 1024 ** 3, 8), 3);
  assert.equal(parallelism(8 * 1024 ** 3, 2), 1);
  assert.ok(retryableFailure('✖ failing tests:\n  AssertionError [ERR_ASSERTION]: 等待 done 超时：{}'));
  assert.ok(retryableFailure("  failureType: 'testTimeoutFailure'"));
  assert.ok(retryableFailure('AssertionError [ERR_ASSERTION]: Git 操作失败（fetch）：error launching git:'));
  assert.ok(!retryableFailure('✔ 等待执行超时\n✖ failing tests:\nAssertionError: regression'));
});
