#!/usr/bin/env node
// web 构建：Tailwind CSS + esbuild 自包含 bundle（不依赖 esm.sh/CDN）。
//
// 注意：这里用 esbuild CLI（stdio 继承）而不是 JS API：JS API 会以管道 spawn
// 常驻 service，在受限沙箱/CI 里可能 EPERM；CLI + stdio:inherit 更稳。
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const isWindows = process.platform === 'win32';
const bin = (rel) => resolve(root, rel) + (isWindows ? '.cmd' : '');

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: command.endsWith('.cmd') });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

rmSync(resolve(root, 'dist'), { recursive: true, force: true });
mkdirSync(resolve(root, 'dist'), { recursive: true });



run(bin('../../node_modules/.bin/tailwindcss'), [
  '-i',
  'src/styles/input.css',
  '-o',
  'dist/styles.css',
  '--minify',
]);

run(process.execPath, [
  resolve(root, '../../node_modules/esbuild/bin/esbuild'),
  'src/main.ts',
  '--bundle',
  '--outdir=dist',
  '--entry-names=[name]',
  '--format=esm',
  '--splitting',
  '--chunk-names=chunks/[name]-[hash]',
  '--platform=browser',
  '--target=chrome120',
  '--jsx=automatic',
  '--minify',
  '--log-level=info',
  '--define:process.env.NODE_ENV="production"',
]);

copyFileSync(resolve(root, 'index.html'), resolve(root, 'dist/index.html'));
cpSync(resolve(root, 'src/assets'), resolve(root, 'dist/assets'), { recursive: true, force: true });
console.log('[web] build 完成：apps/web/dist（self-contained）');
