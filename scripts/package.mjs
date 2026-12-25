#!/usr/bin/env node
/**
 * 打包 daxe Windows 桌面安装包（NSIS）。
 *
 * 步骤：
 *   1. 编译 workspace（protocol/core/adapters/server/web）+ 桌面壳；
 *   2. 把 web 产物与 server 运行时依赖（pnpm deploy）放进 apps/desktop/stage；
 *   3. 调 electron-builder 出 NSIS 安装包；
 *   4. 打印产物路径与大小，并做基本冒烟（文件存在、> 30MB）。
 *
 * 前置：`pnpm install` 且 electron 二进制已下载（`pnpm rebuild electron`）。
 * CI/无网络环境可用 `--dir` 只产未压缩目录，跳过 NSIS。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, cpSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const desktop = join(root, 'apps/desktop');
const stage = join(desktop, 'stage');
const modeDirOnly = process.argv.includes('--dir');

function run(command, args, options = {}) {
  const safeCommand =
    process.platform === 'win32' && command.includes(' ') && !command.startsWith('"')
      ? `"${command}"`
      : command;
  const result = spawnSync(safeCommand, args, {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...options,
  });
  if (result.status !== 0) {
    throw new Error(`命令失败（exit ${result.status}）：${command} ${args.join(' ')}`);
  }
}

function pnpmBin() {
  // 优先用调用方显式指定的 pnpm；其次用当前 pnpm 的 npm_execpath。
  const override = process.env['DAEX_PNPM'];
  if (override) return override;
  if (process.env['npm_execpath']) return process.env['npm_execpath'];
  const probe = spawnSync('pnpm', ['--version'], {
    shell: process.platform === 'win32',
    encoding: 'utf8',
  });
  if (probe.status !== 0) {
    throw new Error(
      '找不到 pnpm：请用 `pnpm run package`，或设置 DAEX_PNPM 指向 pnpm 可执行文件。',
    );
  }
  return 'pnpm';
}

function pnpm(args) {
  const exec = pnpmBin();
  if (
    process.env['npm_execpath'] &&
    !process.env['DAEX_PNPM'] &&
    /\.(c|m)?js$/i.test(exec)
  ) {
    run(process.execPath, [exec, ...args]);
    return;
  }
  run(exec, args);
}

/**
 * TAN-11191：打包期完整性自检。
 * 更新/升级包一旦缺少 server.js 或 zod 等运行时依赖，安装后只会反复报
 * `Cannot find package 'zod'`；这里在出包前直接失败，避免产出坏包。
 */
function verifyServerBundle(serverDir, label) {
  const entry = join(serverDir, 'dist', 'server.js');
  if (!existsSync(entry)) {
    throw new Error(`[package] ${label} 缺少 dist/server.js，安装后将无法启动，已中止打包。`);
  }
  if (statSync(entry).size <= 0) {
    throw new Error(`[package] ${label} 的 dist/server.js 为空文件，安装后将无法启动，已中止打包。`);
  }
  const manifestPath = join(serverDir, 'package.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`[package] ${label} 缺少 package.json，无法确认运行时依赖，已中止打包。`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new Error(`[package] ${label} 的 package.json 损坏，已中止打包。`);
  }
  const declared = manifest && typeof manifest.dependencies === 'object' && !Array.isArray(manifest.dependencies)
    ? Object.keys(manifest.dependencies)
    : [];
  const required = [...new Set(['zod', 'fastify', ...declared])];
  const missing = required.filter((name) => {
    let current = serverDir;
    for (;;) {
      if (existsSync(join(current, 'node_modules', ...name.split('/'), 'package.json'))) return false;
      const parent = dirname(current);
      if (parent === current) return true;
      current = parent;
    }
  });
  if (missing.length > 0) {
    throw new Error(
      `[package] ${label} 运行时依赖不完整：缺少 ${missing.join('、')}。`
        + '安装后会报 Cannot find package，已中止打包；请先检查 pnpm deploy 产物。',
    );
  }
  console.log(`[package] ${label} 自检通过：dist/server.js + ${required.length} 个运行时依赖`);
}

console.log('[package] 1/4 编译 workspace…');
pnpm([
  '-r',
  '--filter',
  '@daex/installer',
  '--filter',
  '@daex/device-agent',
  '--filter',
  '@daex/protocol',
  '--filter',
  '@daex/core',
  '--filter',
  '@daex/studio-core',
  '--filter',
  '@daex/studio-templates',
  '--filter',
  '@daex/adapters',
  '--filter',
  '@daex/server',
  '--filter',
  '@daex/web',
  'run',
  'build',
]);
pnpm(['--filter', '@daex/desktop', 'run', 'build']);

console.log('[package] 2/4 组装 stage（web + server 运行时）…');
rmSync(stage, { recursive: true, force: true });
cpSync(join(root, 'apps/web/dist'), join(stage, 'web'), { recursive: true });

const deployDir = mkdtempSync(join(root, '.deploy-'));
try {
  pnpm([
    '--filter',
    '@daex/server',
    'deploy',
    '--prod',
    '--legacy',
    relative(root, deployDir),
  ]);
  cpSync(deployDir, join(stage, 'server'), { recursive: true });
} finally {
  rmSync(deployDir, { recursive: true, force: true });
}
cpSync(join(root, 'apps/server/dist'), join(stage, 'server/dist'), { recursive: true });
run(process.execPath, [join(root, 'scripts/prune-stage.mjs'), join(stage, 'server')]);
verifyServerBundle(join(stage, 'server'), 'stage/server');
run(process.execPath, [join(root, 'scripts/patch-nsis.mjs'), root]);

const electronBinary = join(root, 'node_modules/electron/dist/electron.exe');
if (!existsSync(electronBinary)) {
  console.error(
    '[package] 缺少 electron 二进制：先运行 `pnpm rebuild electron`（需要网络下载 ~100MB）。',
  );
  process.exit(2);
}

console.log(`[package] 3/4 electron-builder（${modeDirOnly ? '--dir' : 'NSIS'}）…`);
const builder = join(
  root,
  'node_modules/.bin',
  process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder',
);
run(
  builder,
  [
    '--win',
    ...(modeDirOnly ? ['--dir'] : ['nsis']),
    '--config',
    join(desktop, 'electron-builder.yml'),
  ],
  {
    cwd: desktop,
  },
);

const unpackedServer = join(desktop, 'dist/win-unpacked/resources/server');
if (existsSync(unpackedServer)) {
  verifyServerBundle(unpackedServer, 'win-unpacked/resources/server');
} else {
  console.warn('[package] 未找到 win-unpacked/resources/server，跳过安装目录二次自检。');
}

console.log('[package] 4/4 校验产物…');
if (modeDirOnly) {
  const unpacked = join(desktop, 'dist/win-unpacked/daxe.exe');
  if (!existsSync(unpacked)) throw new Error(`未找到 ${unpacked}`);
  console.log(
    `[package] OK：${unpacked}（${(statSync(unpacked).size / 1024 / 1024).toFixed(1)} MB）`,
  );
} else {
  const version = JSON.parse(
    await import('node:fs/promises').then((fs) => fs.readFile(join(root, 'package.json'), 'utf8')),
  ).version;
  const installer = join(desktop, 'dist', `daxe-${version}-x64-setup.exe`);
  if (!existsSync(installer)) throw new Error(`未找到安装包 ${installer}`);
  const sizeMb = statSync(installer).size / 1024 / 1024;
  if (sizeMb < 30)
    throw new Error(`安装包过小（${sizeMb.toFixed(1)}MB），可能缺少 server/web 资源`);
  console.log(`[package] OK：${installer}（${sizeMb.toFixed(1)} MB）`);
}
