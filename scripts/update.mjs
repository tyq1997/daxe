#!/usr/bin/env node
/**
 * 源码版 Daxe 自动更新核心模块（单一内核，被三层入口复用）：
 * - 启动自动更新：`scripts/dev.mjs` 启动前调用 checkSourceUpdate + applySourceUpdate
 * - Web 一键更新：`apps/server/src/modules/dev-update/routes.ts` 检查并通过退出码 75 交由 dev.mjs 更新重启
 * - CLI 兜底更新：`pnpm daxe:update` 直接执行本文件
 *
 * 安全原则：
 * - 绝不执行 `git reset --hard`；只允许 `--ff-only` 快进更新。
 * - 工作区脏或分支分叉时安全跳过并给出中文原因。
 * - 短超时 fetch，断网/超时绝不阻塞启动。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** dev.mjs 与 server.ts 约定：收到退出码 75 时触发更新并重新拉起服务。 */
export const EXIT_CODE_SELF_UPDATE = 75;

const DEFAULT_ROOT = resolve(import.meta.dirname, '..');
const MANIFEST_PATTERN = /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/;

function defaultRunGit(args, { cwd, timeoutMs = 15_000 } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return {
    status: result.status ?? (result.error ? 1 : 0),
    stdout: (result.stdout ?? '').toString(),
    stderr: (result.stderr ?? '').toString(),
    error: result.error,
  };
}

function defaultRunCommand(cmd, args, { cwd, timeoutMs = 300_000 } = {}) {
  const isWindows = process.platform === 'win32';
  const result = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    timeout: timeoutMs,
    shell: isWindows && cmd !== process.execPath,
    windowsHide: true,
    env: process.env,
  });
  return {
    status: result.status ?? (result.error ? 1 : 0),
    error: result.error,
  };
}

/** 读取仓库根 package.json 版本号。 */
export function readPackageVersion(root = DEFAULT_ROOT) {
  try {
    const raw = readFileSync(resolve(root, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed?.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** 读取上次启动/检查落盘的源码更新状态。 */
export function readSourceUpdateState(statePath) {
  if (!statePath) return null;
  try {
    if (!existsSync(statePath)) return null;
    const raw = readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** 写入源码更新状态（失败时静默忽略，不影响主流程）。 */
export function writeSourceUpdateState(statePath, state) {
  if (!statePath || !state) return;
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // 诊断状态写不进去也不得阻塞启动或更新。
  }
}

function baseStatus({ root, currentVersion, checkedAt }) {
  return {
    supported: true,
    status: 'up-to-date',
    reason: null,
    error: null,
    canApply: false,
    currentVersion,
    branch: '',
    upstream: null,
    currentCommit: '',
    remoteCommit: null,
    behindCount: 0,
    aheadCount: 0,
    dirty: false,
    commits: [],
    startupAutoUpdateFailed: false,
    checkedAt,
    repoRoot: root,
  };
}

/** 检查源码仓库是否存在可快进合并的远端更新。 */
export function checkSourceUpdate({
  root = DEFAULT_ROOT,
  fetchTimeoutMs = 5_000,
  skipFetch = false,
  runGit = defaultRunGit,
} = {}) {
  const checkedAt = new Date().toISOString();
  const currentVersion = readPackageVersion(root);
  const status = baseStatus({ root, currentVersion, checkedAt });

  if (!existsSync(resolve(root, '.git'))) {
    return {
      ...status,
      supported: false,
      status: 'unsupported',
      reason: 'not_git_repo',
      error: '当前运行目录不是 Git 源码仓库',
    };
  }

  const branchRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root });
  const branch = branchRes.status === 0 ? branchRes.stdout.trim() : '';
  const commitRes = runGit(['rev-parse', '--short', 'HEAD'], { cwd: root });
  const currentCommit = commitRes.status === 0 ? commitRes.stdout.trim() : '';
  const dirtyRes = runGit(['status', '--porcelain=v1'], { cwd: root });
  const dirty = dirtyRes.status === 0 ? dirtyRes.stdout.trim().length > 0 : false;

  status.branch = branch;
  status.currentCommit = currentCommit;
  status.dirty = dirty;

  if (!branch || branch === 'HEAD') {
    return {
      ...status,
      status: 'skipped',
      reason: 'no_upstream',
      error: '当前处于游离 HEAD 状态，已跳过自动更新',
    };
  }

  const upstreamRes = runGit(['rev-parse', '--abbrev-ref', '@{u}'], { cwd: root });
  const upstream = upstreamRes.status === 0 ? upstreamRes.stdout.trim() : '';
  if (!upstream) {
    return {
      ...status,
      status: 'skipped',
      reason: 'no_upstream',
      error: `当前分支 ${branch} 未跟踪远端分支，已跳过自动更新`,
    };
  }
  status.upstream = upstream;

  if (!skipFetch) {
    const fetchRes = runGit(['fetch', '--quiet'], { cwd: root, timeoutMs: fetchTimeoutMs });
    if (fetchRes.error?.code === 'ETIMEDOUT' || fetchRes.status !== 0) {
      const detail = fetchRes.error?.code === 'ETIMEDOUT'
        ? `连接远端仓库超时（>${Math.round(fetchTimeoutMs / 1000)}s）`
        : (fetchRes.stderr.trim() || fetchRes.error?.message || '无法连接远端仓库');
      return {
        ...status,
        status: 'error',
        reason: 'fetch_failed',
        error: `检查远端更新失败：${detail}`,
      };
    }
  }

  const remoteCommitRes = runGit(['rev-parse', '--short', '@{u}'], { cwd: root });
  status.remoteCommit = remoteCommitRes.status === 0 ? remoteCommitRes.stdout.trim() : null;

  const countRes = runGit(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], { cwd: root });
  if (countRes.status === 0) {
    const [aheadRaw = '0', behindRaw = '0'] = countRes.stdout.trim().split(/\s+/);
    status.aheadCount = Number.parseInt(aheadRaw, 10) || 0;
    status.behindCount = Number.parseInt(behindRaw, 10) || 0;
  }

  if (status.behindCount === 0) {
    return {
      ...status,
      status: 'up-to-date',
      canApply: false,
    };
  }

  const logRes = runGit(['log', '--oneline', '-n', '5', 'HEAD..@{u}'], { cwd: root });
  if (logRes.status === 0) {
    status.commits = logRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  if (dirty) {
    return {
      ...status,
      status: 'dirty',
      reason: 'dirty_worktree',
      canApply: false,
      error: '工作区存在未提交改动，已跳过自动更新',
    };
  }

  if (status.aheadCount > 0) {
    return {
      ...status,
      status: 'diverged',
      reason: 'diverged',
      canApply: false,
      error: '本地分支与远端已分叉，请手动处理后再更新',
    };
  }

  return {
    ...status,
    status: 'available',
    canApply: true,
  };
}

function buildWorkspace(root, runCommand, onLog) {
  const isWindows = process.platform === 'win32';
  const tsc = resolve(root, 'node_modules/.bin/tsc') + (isWindows ? '.cmd' : '');
  for (const config of [
    'packages/protocol/tsconfig.json',
    'packages/core/tsconfig.json',
    'packages/adapters/tsconfig.json',
  ]) {
    onLog?.(`[daxe-update] 构建 ${config}…`);
    const res = runCommand(tsc, ['-p', config], { cwd: root });
    if (res.status !== 0) {
      throw new Error(`构建 ${config} 失败（exit=${res.status}）`);
    }
  }
  onLog?.('[daxe-update] 构建 Web 前端 apps/web…');
  const webRes = runCommand(process.execPath, ['scripts/build.mjs'], { cwd: resolve(root, 'apps/web') });
  if (webRes.status !== 0) {
    throw new Error(`构建 apps/web 失败（exit=${webRes.status}）`);
  }
}

/**
 * 执行安全源码更新：检查 → git pull --ff-only → 按需 pnpm install → 重建。
 */
export function applySourceUpdate({
  root = DEFAULT_ROOT,
  fetchTimeoutMs = 15_000,
  skipBuild = false,
  skipFetch = false,
  runGit = defaultRunGit,
  runCommand = defaultRunCommand,
  onLog = (line) => console.log(line),
} = {}) {
  const check = checkSourceUpdate({ root, fetchTimeoutMs, skipFetch, runGit });
  if (!check.canApply) {
    return {
      ok: check.status === 'up-to-date',
      applied: false,
      previousCommit: check.currentCommit,
      currentCommit: check.currentCommit,
      previousVersion: check.currentVersion,
      currentVersion: check.currentVersion,
      installedDeps: false,
      state: check,
    };
  }

  const beforeFullRes = runGit(['rev-parse', 'HEAD'], { cwd: root });
  const beforeFull = beforeFullRes.status === 0 ? beforeFullRes.stdout.trim() : '';
  const previousCommit = check.currentCommit;
  const previousVersion = check.currentVersion;

  onLog?.(`[daxe-update] 发现 ${check.behindCount} 个新提交，正在执行 git pull --ff-only…`);
  const pullRes = runGit(['pull', '--ff-only'], { cwd: root, timeoutMs: 60_000 });
  if (pullRes.status !== 0) {
    const detail = pullRes.stderr.trim() || pullRes.stdout.trim() || pullRes.error?.message || '未知错误';
    return {
      ok: false,
      applied: false,
      previousCommit,
      currentCommit: previousCommit,
      previousVersion,
      currentVersion: previousVersion,
      installedDeps: false,
      state: {
        ...check,
        status: 'error',
        reason: 'pull_failed',
        canApply: false,
        startupAutoUpdateFailed: true,
        error: `拉取最新代码失败：${detail}`,
        checkedAt: new Date().toISOString(),
      },
    };
  }

  let installedDeps = false;
  if (beforeFull) {
    const diffRes = runGit(['diff', '--name-only', `${beforeFull}..HEAD`], { cwd: root });
    const changedFiles = diffRes.status === 0
      ? diffRes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      : [];
    if (changedFiles.some((file) => MANIFEST_PATTERN.test(file))) {
      onLog?.('[daxe-update] 检测到依赖清单变化，正在运行 pnpm install…');
      let installRes = runCommand('pnpm', ['install', '--frozen-lockfile'], { cwd: root });
      if (installRes.status !== 0) {
        onLog?.('[daxe-update] --frozen-lockfile 安装未通过，回退至 pnpm install…');
        installRes = runCommand('pnpm', ['install'], { cwd: root });
      }
      if (installRes.status !== 0) {
        return {
          ok: false,
          applied: true,
          previousCommit,
          currentCommit: (runGit(['rev-parse', '--short', 'HEAD'], { cwd: root }).stdout || '').trim(),
          previousVersion,
          currentVersion: readPackageVersion(root),
          installedDeps: false,
          state: {
            ...check,
            status: 'error',
            reason: 'install_failed',
            canApply: false,
            startupAutoUpdateFailed: true,
            error: '依赖安装失败，请手动执行 pnpm install 后重试',
            checkedAt: new Date().toISOString(),
          },
        };
      }
      installedDeps = true;
    }
  }

  if (!skipBuild) {
    try {
      buildWorkspace(root, runCommand, onLog);
    } catch (error) {
      return {
        ok: false,
        applied: true,
        previousCommit,
        currentCommit: (runGit(['rev-parse', '--short', 'HEAD'], { cwd: root }).stdout || '').trim(),
        previousVersion,
        currentVersion: readPackageVersion(root),
        installedDeps,
        state: {
          ...check,
          status: 'error',
          reason: 'build_failed',
          canApply: false,
          startupAutoUpdateFailed: true,
          error: error instanceof Error ? error.message : String(error),
          checkedAt: new Date().toISOString(),
        },
      };
    }
  }

  const currentCommit = (runGit(['rev-parse', '--short', 'HEAD'], { cwd: root }).stdout || '').trim() || previousCommit;
  const currentVersion = readPackageVersion(root);
  const nextState = {
    ...check,
    status: 'up-to-date',
    reason: null,
    error: null,
    canApply: false,
    currentCommit,
    remoteCommit: currentCommit,
    currentVersion,
    behindCount: 0,
    aheadCount: 0,
    commits: [],
    startupAutoUpdateFailed: false,
    checkedAt: new Date().toISOString(),
  };

  return {
    ok: true,
    applied: true,
    previousCommit,
    currentCommit,
    previousVersion,
    currentVersion,
    installedDeps,
    state: nextState,
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  const args = new Set(process.argv.slice(2));
  const json = args.has('--json');
  const checkOnly = args.has('--check');
  const statePath = resolve(DEFAULT_ROOT, '.data', 'source-update-state.json');

  if (checkOnly) {
    const status = checkSourceUpdate({ root: DEFAULT_ROOT, fetchTimeoutMs: 10_000 });
    writeSourceUpdateState(statePath, status);
    if (json) {
      console.log(JSON.stringify(status, null, 2));
    } else if (status.status === 'available') {
      console.log(`[daxe-update] 发现新提交（落后 ${status.behindCount} 个）：${status.currentCommit} -> ${status.remoteCommit}`);
      for (const line of status.commits) console.log(`  ${line}`);
      console.log('[daxe-update] 运行 `pnpm daxe:update` 即可自动更新。');
    } else if (status.status === 'up-to-date') {
      console.log(`[daxe-update] 当前已是最新版本（${status.branch || 'HEAD'} @ ${status.currentCommit}）。`);
    } else {
      console.log(`[daxe-update] ${status.error || status.status}`);
    }
    process.exit(status.status === 'error' ? 1 : 0);
  }

  const result = applySourceUpdate({
    root: DEFAULT_ROOT,
    fetchTimeoutMs: 15_000,
    onLog: (line) => {
      if (!json) console.log(line);
    },
  });
  writeSourceUpdateState(statePath, result.state);
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.applied && result.ok) {
    console.log(`[daxe-update] 更新完成：${result.previousCommit} -> ${result.currentCommit}（v${result.currentVersion}）${result.installedDeps ? '，已同步依赖' : ''}。`);
    console.log('[daxe-update] 如正在运行 `pnpm dev`，请重启以加载最新代码。');
  } else if (!result.applied && result.ok) {
    console.log(`[daxe-update] 当前已是最新版本（${result.currentCommit}），无需更新。`);
  } else {
    console.error(`[daxe-update] ${result.state.error || '更新失败'}`);
  }
  process.exit(result.ok ? 0 : 1);
}
