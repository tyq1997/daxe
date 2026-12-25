#!/usr/bin/env node
// 本地开发：启动自动检查更新（可跳过），构建 workspace 库与 web，并作为轻量守护进程同时拉起 web（5180）与 server（5181）。
// 收到 server 退出码 75（Web 一键更新请求）时，自动执行 git pull --ff-only、按需 install、重建并重启。
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import {
  EXIT_CODE_SELF_UPDATE,
  applySourceUpdate,
  checkSourceUpdate,
  writeSourceUpdateState,
} from './update.mjs';

const root = resolve(import.meta.dirname, '..');
const isWindows = process.platform === 'win32';
const tsc = resolve(root, 'node_modules/.bin/tsc') + (isWindows ? '.cmd' : '');
const statePath = resolve(root, '.data', 'source-update-state.json');
const dbPath =
  process.env.DAEX_DB_PATH?.trim() ||
  process.env.DB_PATH?.trim() ||
  resolve(root, '.data', 'daex.db');

function buildLibs() {
  for (const config of [
    'packages/protocol/tsconfig.json',
    'packages/core/tsconfig.json',
    'packages/adapters/tsconfig.json',
  ]) {
    const result = spawnSync(tsc, ['-p', config], {
      cwd: root,
      stdio: 'inherit',
      shell: isWindows,
    });
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
  const webBuild = spawnSync(process.execPath, ['scripts/build.mjs'], {
    cwd: resolve(root, 'apps/web'),
    stdio: 'inherit',
  });
  if (webBuild.status !== 0) process.exit(webBuild.status ?? 1);
}

function runStartupAutoUpdate() {
  const optOut =
    process.env.DAEX_AUTO_UPDATE === '0' || process.argv.includes('--no-update');
  if (optOut) {
    console.log('[daxe-update] 已按配置跳过启动自动更新（DAEX_AUTO_UPDATE=0 / --no-update）。');
    return;
  }

  console.log('[daxe-update] 正在检查源码更新（超时 5 秒自动跳过）…');
  const check = checkSourceUpdate({ root, fetchTimeoutMs: 5_000 });
  if (check.canApply) {
    const result = applySourceUpdate({
      root,
      skipFetch: true,
      skipBuild: true,
      onLog: (line) => console.log(line),
    });
    if (result.ok) {
      console.log(
        `[daxe-update] 启动自动更新完成：${result.previousCommit} -> ${result.currentCommit}`
          + (result.installedDeps ? '（已同步依赖）' : ''),
      );
      writeSourceUpdateState(statePath, { ...result.state, startupAutoUpdateFailed: false });
    } else {
      console.warn(`[daxe-update] 启动自动更新失败，已继续启动当前版本：${result.state.error}`);
      writeSourceUpdateState(statePath, { ...result.state, startupAutoUpdateFailed: true });
    }
    return;
  }

  if (check.status === 'error' || check.status === 'dirty' || check.status === 'diverged') {
    console.warn(`[daxe-update] ${check.error}，已继续启动当前版本（可在页面内一键更新或运行 pnpm daxe:update）。`);
    writeSourceUpdateState(statePath, { ...check, startupAutoUpdateFailed: true });
    return;
  }

  if (check.status === 'up-to-date') {
    console.log(`[daxe-update] 当前已是最新源码（${check.branch} @ ${check.currentCommit}）。`);
  } else if (check.status === 'skipped') {
    console.log(`[daxe-update] ${check.error}`);
  }
  writeSourceUpdateState(statePath, { ...check, startupAutoUpdateFailed: false });
}

function stopChild(child) {
  return new Promise((done) => {
    if (!child || child.exitCode !== null || child.killed) {
      done();
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      done();
    }, 3_000);
    child.once('exit', () => {
      clearTimeout(timer);
      done();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      done();
    }
  });
}

let stopping = false;
let activeChildren = [];

function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const child of activeChildren) {
    try {
      if (!child.killed) child.kill();
    } catch {
      // ignore
    }
  }
  setTimeout(() => process.exit(0), 150);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, shutdown);
}

async function runSession() {
  buildLibs();

  const serverChild = spawn(process.execPath, ['src/server.ts'], {
    cwd: resolve(root, 'apps/server'),
    stdio: 'inherit',
    env: {
      ...process.env,
      DAEX_DB_PATH: dbPath,
      DAEX_DEV_SUPERVISOR: '1',
      DAEX_REPO_ROOT: root,
      DAEX_SOURCE_UPDATE_STATE: statePath,
    },
  });
  const webChild = spawn(process.execPath, ['scripts/dev-server.mjs'], {
    cwd: resolve(root, 'apps/web'),
    stdio: 'inherit',
    env: process.env,
  });
  activeChildren = [serverChild, webChild];

  const exitCode = await new Promise((done) => {
    serverChild.once('exit', (code) => done(code ?? 0));
  });

  if (stopping) return;

  if (exitCode === EXIT_CODE_SELF_UPDATE) {
    console.log('[daxe-update] 收到界面一键更新请求，正在拉取最新代码并重启…');
    await stopChild(webChild);
    const result = applySourceUpdate({
      root,
      fetchTimeoutMs: 15_000,
      skipBuild: true,
      onLog: (line) => console.log(line),
    });
    writeSourceUpdateState(statePath, {
      ...result.state,
      startupAutoUpdateFailed: !result.ok,
    });
    if (!result.ok) {
      console.error(`[daxe-update] 一键更新失败，将重启当前版本：${result.state.error}`);
    } else if (result.applied) {
      console.log(`[daxe-update] 代码已更新：${result.previousCommit} -> ${result.currentCommit}，正在重建并重启…`);
    }
    await runSession();
    return;
  }

  await stopChild(webChild);
  process.exit(exitCode);
}

runStartupAutoUpdate();
void runSession();
