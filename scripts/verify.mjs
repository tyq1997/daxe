#!/usr/bin/env node
// 一键校验：串行 typecheck → lint → copy-check → test → build；任一步失败立即以非 0 退出。
// 通过各 workspace 的 .bin shim 调用工具，避免依赖全局 PATH。
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  awaitBuildSlot, discoverTests, memoryBudget, parallelism, planTests,
  resourceFailure, retryableFailure, sensitive, testMarkers, waitForBenchmark, waitForMemory,
} from './verify-plan.mjs';
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const isWindows = process.platform === 'win32';
const shell = isWindows;
/**
 * 受影响范围（逗号分隔的顶层目录，如 `apps/web,packages/core`）。
 * 由轮巡按「本次合并改动的文件」传入：只跑命中这些前缀的测试，
 * 避免一个只改 web 的交付也全量跑完所有端测试。未设置时保持全量行为。
 * 变量名不用 DAEX_ 前缀——下面会把所有 DAEX_* 从测试环境里剔掉。
 */
const scopePrefixes = (process.env['VERIFY_SCOPE'] ?? '')
  .split(',')
  .map((entry) => entry.trim().replace(/\\/g, '/').replace(/\/+$/, ''))
  .filter(Boolean);
const scoped = scopePrefixes.length > 0;
/** 测试文件属于哪个范围：取顶层两段（apps/web、packages/core…）。 */
function testScope(file) {
  const parts = file.replace(/\\/g, '/').split('/');
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}
// 跨端契约测试（例如 web 用例直接启动 server）不能仅随所属端复用。
const integrationFiles = new Set();
function inScope(file) {
  if (!scoped) return true;
  const own = testScope(file);
  return scopePrefixes.includes(own) || integrationFiles.has(file);
}
// 测试固定使用 test 环境：宿主可能是 Electron（ELECTRON_RUN_AS_NODE=1）或 NODE_ENV=production，
// 会让 React 走生产构建、桌面分支误开，导致与测试夹具无关的失败。
const testEnv = { ...process.env, NODE_ENV: 'test', GOMAXPROCS: process.env.GOMAXPROCS ?? '2' };
delete testEnv.ELECTRON_RUN_AS_NODE;
// 测试进程不得继承桌面/生产数据目录，否则未显式注入 env 的用例会写到真实库。
for (const key of Object.keys(testEnv)) {
  if (key.startsWith('DAEX_')) delete testEnv[key];
}

function bin(relPath) {
  const target = resolve(root, relPath);
  return isWindows ? `${target}.cmd` : target;
}

function trackedDirtyFiles() {
  try {
    return execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000,
    }).trim();
  } catch {
    return '';
  }
}

const tsc = bin('node_modules/.bin/tsc');
const eslint = bin('node_modules/.bin/eslint');

// 按工作区依赖拓扑分层并行 typecheck，保持严格构建顺序同时缩短等待。
const typecheckWaves = [
  [
    { config: 'packages/protocol/tsconfig.json', build: true },
    { config: 'packages/studio-core/tsconfig.json', build: true },
    { config: 'packages/device-agent/tsconfig.json', build: true },
    { config: 'packages/installer/tsconfig.json', build: true },
    { config: 'packages/mcp-server/tsconfig.json', build: true },
    { config: 'apps/desktop/tsconfig.json', build: false, noEmit: true },
  ],
  [
    { config: 'packages/core/tsconfig.json', build: true },
    { config: 'packages/studio-core/tsconfig.test.json', build: false, noEmit: true },
    { config: 'packages/studio-templates/tsconfig.json', build: true },
  ],
  [
    { config: 'packages/adapters/tsconfig.json', build: true },
    { config: 'packages/studio-templates/tsconfig.test.json', build: false, noEmit: true },
    { config: 'apps/web/tsconfig.json', build: false, noEmit: true },
  ],
  [
    { config: 'apps/server/tsconfig.json', build: true },
    { config: 'packages/adapters/tsconfig.test.json', build: false },
  ],
];

const steps = [
  { name: 'typecheck', runs: [] },
  {
    name: 'lint',
    runs: [{ command: eslint, args: ['.', '--cache', '--cache-strategy', 'content', '--cache-location', 'node_modules/.cache/daxe/eslint'] }],
  },
  {
    name: 'copy-check',
    // 可见文案护栏：用户可见的英文 Issue/Issues 必须在 PR 阶段被拦住。
    runs: [{ command: process.execPath, args: ['apps/web/scripts/scan-visible-issue.ts'] }],
  },
  {
    name: 'test',
    runs: discoverTests(root).map(file => ({ command: process.execPath, args: [file] })),
  },
  {
    name: 'build',
    runs: [
      { command: process.execPath, args: ['packages/core/scripts/copy-assets.mjs'] },
      { command: process.execPath, args: ['scripts/build.mjs'], cwd: resolve(root, 'apps/web') },
    ],
  },
];

// 诊断只允许从本次脚本注册的命令中选择文件，绝不把日志拼接成命令行。
const testRuns = steps.find(step => step.name === 'test').runs;
const crossAppRef = (source, app) =>
  new RegExp(`(?:from\\s+|import\\s*\\(|require\\s*\\(|join\\s*\\(|resolve\\s*\\()[^\\n;]*(?:['"\`][^'"\`]*(?:apps\\/${app}\\/|\\/${app}\\/src\\/|\\/${app}\\/dist\\/|@daex\\/${app})|['"\`]${app}['"\`]\\s*,)`).test(source);
if (scoped || process.env.VERIFY_MODULE_CACHE) {
  for (const run of testRuns) {
    const file = run.args.at(-1);
    if (!file.startsWith('apps/')) continue;
    try {
      const source = readFileSync(resolve(root, file), 'utf8');
      if (['server', 'web', 'desktop'].some(app => testScope(file) !== 'apps/' + app && crossAppRef(source, app))) {
        integrationFiles.add(file);
      }
    } catch { integrationFiles.add(file); }
  }
}
let targets;
try {
  const list = JSON.parse(process.env.VERIFY_FAILED_FILES ?? '[]');
  if (Array.isArray(list) && list.length && list.every(file => testRuns.some(run => run.args.at(-1) === file))) {
    targets = new Set(list);
  }
} catch { /* 未知/旧版清单走完整验证 */ }
const docsOnly = !targets && scopePrefixes.length === 1 && scopePrefixes[0] === 'docs-only';
const diagnostic = Boolean(targets || process.env.VERIFY_PRIORITY === 'diagnostic');
const cache = !targets && !docsOnly && process.env.VERIFY_MODULE_CACHE;
delete testEnv.VERIFY_FAILED_FILES;
delete testEnv.VERIFY_MODULE_CACHE;
delete testEnv.VERIFY_SCOPE;
delete testEnv.VERIFY_PRIORITY;

// 始终启用 Node 字节码编译缓存（位于 node_modules/.cache/daxe 或外部缓存目录），
// 既不污染 Git，又让重复启动的测试进程显著提速。
testEnv.NODE_COMPILE_CACHE = cache
  ? resolve(cache, 'node-compile')
  : resolve(root, 'node_modules/.cache/daxe/node-compile');

// Only legacy suites with long-lived handles require this flag.
const forceExit = new Set([
  'apps/server/src/modules/chat/and16-cloud-stream.test.ts',
  'apps/server/src/modules/chat/and17-cloud-bridge.test.ts',
  'apps/server/src/modules/chat/cloud-bridge.test.ts',
  'apps/server/src/modules/cloud/desktop-auto-cloud.test.ts',
  'apps/server/src/modules/comments/comments.test.ts',
  'apps/server/src/modules/notifications/and13-notifications.test.ts',
  'apps/server/src/modules/sync/tan11175-sync-contract.test.ts',
  'apps/server/src/modules/sync/tan11178-auto-sync.test.ts',
  'apps/web/test/agent-form-codex.test.ts',
  'apps/web/test/agent-form-superagent.test.ts',
  'apps/web/test/and13-inbox-api.test.ts',
  'apps/web/test/auth-page-dom.test.ts',
  'apps/web/test/chat-context-dom.test.ts',
  'apps/web/test/chat-context-route.test.ts',
  'apps/web/test/chat-page.test.ts',
  'apps/web/test/chat-split-page.test.ts',
  'apps/web/test/comments-inbox-dom.test.ts',
  'apps/web/test/comments-receipt-202.test.ts',
  'apps/web/test/comments-thread-ux.test.ts',
  'apps/web/test/inbox-dom.test.ts',
  'apps/web/test/issue-board-dom.test.ts',
  'apps/web/test/issue-detail-switch.test.ts',
  'apps/web/test/issue-template-dialog.test.ts',
  'apps/web/test/issue-template-settings.test.ts',
  'apps/web/test/labels-ui-integration.test.ts',
  'apps/web/test/navigation.test.ts',
  'apps/web/test/team-hierarchy.test.ts',
  'apps/web/test/teams-page.test.ts',
]);

async function runAsyncCommand(command, args, cwd = root) {
  return new Promise(resolveRun => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        shell: command.endsWith('.cmd') ? shell : false,
        env: process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolveRun({ status: null, error, output: error.message });
      return;
    }
    let output = '';
    const append = chunk => { output = (output + chunk).slice(-64_000); };
    child.stdout?.setEncoding('utf8').on('data', append);
    child.stderr?.setEncoding('utf8').on('data', append);
    child.once('error', error => resolveRun({ status: null, error, output }));
    child.on('close', status => resolveRun({ status, output }));
  });
}

async function runTypecheck() {
  mkdirSync(resolve(root, 'node_modules/.cache/daxe'), { recursive: true });
  for (const wave of typecheckWaves) {
    const jobs = wave
      .filter(item => !targets || item.build)
      .map(item => {
        const args = ['-p', item.config];
        if (item.noEmit) {
          const id = item.config.replaceAll('/', '-');
          args.push('--noEmit', '--incremental', '--tsBuildInfoFile', 'node_modules/.cache/daxe/' + id + '.tsbuildinfo');
        } else if (targets) {
          args.push('--noCheck');
        }
        return { item, args };
      });
    if (!jobs.length) continue;
    const limit = diagnostic ? 1 : parallelism(memoryBudget());
    let index = 0;
    let firstFailure = null;
    const worker = async () => {
      while (index < jobs.length && !firstFailure) {
        const job = jobs[index++];
        const result = await runAsyncCommand(tsc, job.args);
        if (result.status !== 0) {
          firstFailure = { job, result };
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, () => worker()));
    if (firstFailure) {
      const { job, result } = firstFailure;
      if (result.output.trim()) process.stderr.write(result.output + '\n');
      if (result.error?.syscall?.startsWith('spawn')) console.error('DAXE_VERIFICATION_RESOURCE_LIMIT=spawn');
      console.error(`\n✖ typecheck 失败（${job.item.config}，退出码 ${result.status ?? 'null'}）`);
      return false;
    }
  }
  return true;
}

const startedAll = Date.now();
let failed = null;

if (!docsOnly) await awaitBuildSlot({ diagnostic });
for (const step of steps) {
  if (docsOnly && step.name !== 'copy-check') continue;
  // 新工作树仍需编译工作区依赖。诊断只缩小测试集合，结果不能充当合并验收。
  if (targets && !['typecheck', 'test'].includes(step.name)) continue;
  await waitForMemory();
  const started = Date.now();
  console.log(`\n▶ ${step.name} …`);
  if (step.name === 'typecheck') {
    if (!await runTypecheck()) {
      failed = step.name;
      break;
    }
  } else if (step.name === 'test') {
    const trackedCleanBefore = trackedDirtyFiles() === '';
    const queue = [...new Map(step.runs.map(run => [JSON.stringify(run), run])).values()];
    // 范围过滤：只保留属于受影响目录的测试文件。scripts/ 与根目录的检查
    // （迁移编号、文案等）始终执行——它们便宜且与全局一致性相关。
    if (targets) {
      const selected = queue.filter(run => targets.has(run.args.at(-1)));
      if (!selected.length) throw new Error('基线复测未命中已登记用例');
      queue.splice(0, queue.length, ...selected);
      console.log('基线复测', [...targets]);
    } else if (scoped) {
      const before = queue.length;
      const kept = queue.filter((run) => {
        const file = run.args.at(-1) ?? '';
        if (file.startsWith('scripts/') || file.startsWith('tests/') || !file.includes('/')) return true;
        return inScope(file);
      });
      queue.length = 0;
      queue.push(...kept);
      console.log(`范围校验：${scopePrefixes.join(', ')} · 测试 ${before} → ${queue.length} 个`);
      if (queue.length === 0) throw new Error('范围校验没有命中任何测试用例');
    }
    const files = queue.map(run => run.args.at(-1));
    const graph = planTests(root, files);
    const markers = testMarkers(root, cache, files, graph, integrationFiles);
    const pending = files.filter(file => !markers.get(file)?.hit);
    const serialized = pending.filter(sensitive);
    const batches = [];
    const groups = new Map();
    for (const file of pending) {
      if (sensitive(file)) continue;
      if (!graph.get(file)?.batchable || forceExit.has(file) || targets) { batches.push([file]); continue; }
      const app = testScope(file);
      let batch = groups.get(app);
      if (!batch || batch.length >= 8) {
        batch = [];
        groups.set(app, batch);
        batches.push(batch);
      }
      batch.push(file);
    }
    console.log('测试计划：命中 %d/%d，独占 %d，普通批次 %d', files.length - pending.length, files.length, serialized.length, batches.length);

    // 仅当未命中缓存的待测用例包含 web 或跨端集成用例时才编译测试页，避免热缓存空跑 tsc。
    const needsWeb = pending.some(file => file.startsWith('apps/web/') || integrationFiles.has(file));
    if (needsWeb) {
      const webBuild = mkdtempSync(resolve(tmpdir(), 'daxe-test-web-'));
      process.on('exit', () => rmSync(webBuild, { recursive: true, force: true, maxRetries: 3 }));
      const built = spawnSync(tsc, ['-p', 'apps/web/tsconfig.json', '--outDir', isWindows ? '"' + webBuild + '"' : webBuild, '--declaration', 'false', '--sourceMap', 'false', '--noCheck'], {
        cwd: root, shell, stdio: 'inherit', env: testEnv,
      });
      if (built.status !== 0) throw new Error('测试页面编译失败');
      testEnv.DAEX_TEST_WEB_BUILD = webBuild;
    }

    const failures = [];
    const retry = [];
    async function runTest(batch, finalAttempt = false) {
      await waitForMemory();
      const file = batch[0];
      const result = await new Promise(resolveRun => {
        const args = ['--import', 'tsx', '--test', '--experimental-test-isolation=none',
          ...(forceExit.has(file) ? ['--test-force-exit'] : []), ...batch];
        const failedSpawn = error => resolveRun({ code: -1, output: error.message, spawnError: error.code ?? 'UNKNOWN' });
        let child;
        try {
          child = spawn(process.execPath, args, {
            cwd: root, shell: false,
            env: file.startsWith('apps/web/') ? { ...testEnv, TSX_TSCONFIG_PATH: resolve(root, 'apps/web/tsconfig.json') } : testEnv,
            windowsHide: true, timeout: 420_000, stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (error) { failedSpawn(error); return; }
        child.once('error', failedSpawn);
        let output = '';
        const log = data => { output = (output + data).slice(-24000); };
        child.stdout.setEncoding('utf8').on('data', log);
        child.stderr.setEncoding('utf8').on('data', log);
        child.on('close', (code, signal) => resolveRun({ code, signal, output }));
      });
      if (result.code !== 0) {
        if (batch.length > 1 && !result.spawnError) {
          console.warn('批次失败，逐文件定位', batch);
          for (const single of batch) await runTest([single]);
          return;
        }
        if (!finalAttempt && !targets && (result.spawnError || retryableFailure(result.output))) {
          console.warn('超时或系统资源不足，独占复测', file);
          retry.push(file);
          return;
        }
        const resource = result.spawnError ? 'spawn' : resourceFailure(result.output);
        if (resource) console.error('DAXE_VERIFICATION_RESOURCE_LIMIT=' + resource);
        failures.push(file);
        console.error('✖', file, result.signal ?? '', '\n' + result.output);
        return;
      }
      for (const passed of batch) {
        console.log('✔', passed);
        const marker = markers.get(passed);
        if (marker) {
          try {
            mkdirSync(cache, { recursive: true });
            writeFileSync(marker.path, marker.key);
          } catch { /* 缓存不可写不影响测试 */ }
        }
      }
    }
    for (const file of serialized) {
      if (file.endsWith('/sync/sync.test.ts')) await waitForBenchmark();
      await runTest([file]);
    }
    const running = new Set();
    while (batches.length) {
      const limit = diagnostic ? 1 : parallelism(memoryBudget());
      if (running.size >= limit) { await Promise.race(running); continue; }
      const work = runTest(batches.shift()).finally(() => running.delete(work));
      running.add(work);
    }
    await Promise.all(running);
    for (const file of retry) await runTest([file], true);
    if (failures.length) {
      console.error('DAXE_FAILED_FILES=' + JSON.stringify(failures));
      console.error('失败用例', failures);
      failed = step.name;
      break;
    }
    if (trackedCleanBefore) {
      const dirtyTracked = trackedDirtyFiles();
      if (dirtyTracked) {
        console.error('✖ 测试改写了受 Git 跟踪的文件，请将测试产物写入独立临时目录：\n' + dirtyTracked);
        failed = step.name;
        break;
      }
    }
  } else for (const run of step.runs) {
    const result = spawnSync(run.command, run.args, {
      cwd: run.cwd ?? root,
      stdio: 'inherit',
      shell: run.command.endsWith('.cmd') ? shell : false,
      env: process.env,
    });
    if (result.status !== 0) {
      if (result.error?.syscall?.startsWith('spawn')) console.error('DAXE_VERIFICATION_RESOURCE_LIMIT=spawn');
      console.error(`\n✖ ${step.name} 失败（退出码 ${result.status ?? 'null'}）`);
      failed = step.name;
      break;
    }
  }
  if (failed) break;
  console.log(`✔ ${step.name} 通过（${Date.now() - started}ms）`);
}

const total = Date.now() - startedAll;
if (failed) {
  console.error(`\nverify FAILED：${failed}（总耗时 ${total}ms）`);
  process.exit(1);
}
console.log(`\nverify PASS：${targets ? '基线复测' : docsOnly ? '文档检查' : 'typecheck + lint + test + build'} 通过（${total}ms）`);
