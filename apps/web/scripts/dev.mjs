#!/usr/bin/env node
// web 开发入口：先构建（tsc + Tailwind），再启动 5180 静态服务。
// 这样 clean checkout 直接 `pnpm --filter web dev` 也能 200，而不依赖已有的 dist。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

const build = spawnSync(process.execPath, ['scripts/build.mjs'], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
});
if (build.status !== 0) {
  process.exit(build.status ?? 1);
}

// 干净 checkout 的硬校验：构建必须真的产出 index.html，避免静态服务空启动后 404。
if (!existsSync(resolve(root, 'dist/index.html'))) {
  console.error('[web] build 未产出 dist/index.html，拒绝启动静态服务');
  process.exit(1);
}

const server = spawn(process.execPath, ['scripts/dev-server.mjs'], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.kill());
}
server.on('exit', (code) => process.exit(code ?? 0));
