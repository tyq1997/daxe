#!/usr/bin/env node
// 本地开发：先构建 workspace 库与 web，再同时拉起 web（5180）与 server（5181）。
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const isWindows = process.platform === 'win32';
const tsc = resolve(root, 'node_modules/.bin/tsc') + (isWindows ? '.cmd' : '');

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

buildLibs();

const children = [
  spawn(process.execPath, ['src/server.ts'], {
    cwd: resolve(root, 'apps/server'),
    stdio: 'inherit',
    env: {
      ...process.env,
      DAEX_DB_PATH:
        process.env.DAEX_DB_PATH?.trim() ||
        process.env.DB_PATH?.trim() ||
        resolve(root, '.data', 'daex.db'),
    },
  }),
  spawn(process.execPath, ['scripts/dev-server.mjs'], {
    cwd: resolve(root, 'apps/web'),
    stdio: 'inherit',
    env: process.env,
  }),
];

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (!child.killed) child.kill();
  }
  setTimeout(() => process.exit(0), 100);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, shutdown);
}
