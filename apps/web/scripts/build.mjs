#!/usr/bin/env node
// web 构建：Tailwind CSS + esbuild 自包含 bundle（不依赖 esm.sh/CDN）。
//
// 注意：这里用 esbuild CLI（stdio 继承）而不是 JS API：JS API 会以管道 spawn
// 常驻 service，在受限沙箱/CI 里可能 EPERM；CLI + stdio:inherit 更稳。
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BUNDLE_BUDGETS, checkBundleBudgets, formatKiB } from './bundle-budget.mjs';

const root = resolve(import.meta.dirname, '..');
const isWindows = process.platform === 'win32';
const bin = (rel) => resolve(root, rel) + (isWindows ? '.cmd' : '');

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: command.endsWith('.cmd') });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

rmSync(resolve(root, 'dist'), { recursive: true, force: true });
mkdirSync(resolve(root, 'dist'), { recursive: true });
// Linear 资源（Inter 字体/空状态/图标）：CSS 以 ./assets/linear/... 引用，需随 dist 发布。
cpSync(resolve(root, 'src/assets/linear'), resolve(root, 'dist/assets/linear'), { recursive: true });

run(bin('../../node_modules/.bin/tailwindcss'), [
  '-i',
  'src/styles/input.css',
  '-o',
  'dist/styles.css',
  '--minify',
]);

// TAN-11227：重页面路由样式独立编译到 dist/styles/，由前端 ensureRouteStyle 按需挂载。
const routeStyles = readdirSync(resolve(root, 'src/styles/routes'))
  .filter((name) => name.endsWith('.css'))
  .sort();
mkdirSync(resolve(root, 'dist/styles'), { recursive: true });
for (const name of routeStyles) {
  run(bin('../../node_modules/.bin/tailwindcss'), [
    '-i',
    `src/styles/routes/${name}`,
    '-o',
    `dist/styles/${name}`,
    '--minify',
  ]);
}

const analyze = process.env.DAEX_WEB_ANALYZE === '1' || process.argv.includes('--analyze');
// 体积分析：DAEX_WEB_ANALYZE=1 pnpm --filter @daex/web run build
// （或 node scripts/build.mjs --analyze）会保留 dist/meta.json，并打印最大共享 chunk 的 Top 10 模块。
const metaPath = resolve(root, 'dist/meta.json');

const esbuildArgs = [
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
  `--metafile=${metaPath}`,
];
run(process.execPath, esbuildArgs);

if (!existsSync(metaPath)) throw new Error(`[web] esbuild 未生成 metafile：${metaPath}`);
const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
const { metrics, violations } = checkBundleBudgets(meta, BUNDLE_BUDGETS);
console.log(
  `[web] bundle budget: main.js ${formatKiB(metrics.mainBytes)}, `
  + `首屏静态 JS ${formatKiB(metrics.initialBytes)}（${metrics.initialFileCount} 个文件）, `
  + `最大非 React 共享 chunk ${formatKiB(metrics.maxNonReactShared.bytes)}`,
);
if (violations.length > 0) {
  console.error(`[web] bundle budget 超限：\n  - ${violations.join('\n  - ')}`);
  process.exit(1);
}

if (analyze) {
  const outputs = Object.entries(meta.outputs)
    .filter(([file]) => /(?:^|[\\/])chunks[\\/]chunk-[^\\/]+\.js$/.test(file))
    .sort((a, b) => b[1].bytes - a[1].bytes);
  for (const [file, info] of outputs.slice(0, 3)) {
    console.log(`[web] analyze ${file}: ${(info.bytes / 1024).toFixed(1)} KB`);
    const top = Object.entries(info.inputs)
      .sort((a, b) => b[1].bytesInOutput - a[1].bytesInOutput)
      .slice(0, 10);
    for (const [input, data] of top) {
      console.log(`[web]   ${(data.bytesInOutput / 1024).toFixed(1)} KB  ${input}`);
    }
  }
  console.log('[web] metafile: apps/web/dist/meta.json');
} else {
  rmSync(metaPath, { force: true });
}

const buildVersion = process.env.DAEX_BUILD_VERSION || Date.now().toString(36);
const indexHtml = readFileSync(resolve(root, 'index.html'), 'utf8')
  .replace('href="/styles.css"', `href="/styles.css?v=${buildVersion}"`)
  .replace('href="/assets/brand/workspace-shell.css"', `href="/assets/brand/workspace-shell.css?v=${buildVersion}"`)
  .replace('src="/main.js"', `src="/main.js?v=${buildVersion}"`);
writeFileSync(resolve(root, 'dist/index.html'), indexHtml, 'utf8');
cpSync(resolve(root, 'src/assets'), resolve(root, 'dist/assets'), { recursive: true, force: true });
console.log(`[web] build 完成：apps/web/dist（self-contained, v=${buildVersion}）`);
