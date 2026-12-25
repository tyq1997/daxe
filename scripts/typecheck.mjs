#!/usr/bin/env node
// 全仓类型检查：先编译 workspace 库（产出 d.ts），再对 app 层 --noEmit。
// 不用 `pnpm -r run typecheck`：那会为每个包 spawn 子进程，在受限环境（沙箱）里 EPERM。
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const isWindows = process.platform === 'win32';
const bin = (relPath) => resolve(root, relPath) + (isWindows ? '.cmd' : '');
const tsc = bin('node_modules/.bin/tsc');

const configs = [
  // 库先编译，app 层才能对 @daex/* 做类型解析。
  { config: 'packages/protocol/tsconfig.json', noEmit: false },
  { config: 'packages/core/tsconfig.json', noEmit: false },
  { config: 'packages/studio-core/tsconfig.json', noEmit: false },
  { config: 'packages/studio-templates/tsconfig.json', noEmit: false },
  { config: 'packages/adapters/tsconfig.json', noEmit: false },
  { config: 'packages/installer/tsconfig.json', noEmit: false },
  { config: 'packages/device-agent/tsconfig.json', noEmit: false },
  // 适配器与核心包测试的契约（TAN-9949：测试也必须过类型检查）。
  { config: 'packages/studio-core/tsconfig.test.json', noEmit: true },
  { config: 'packages/studio-templates/tsconfig.test.json', noEmit: true },
  { config: 'packages/adapters/tsconfig.test.json', noEmit: true },
  { config: 'packages/device-agent/tsconfig.test.json', noEmit: true },
  { config: 'apps/server/tsconfig.json', noEmit: true },
  { config: 'apps/web/tsconfig.json', noEmit: true },
];

let failed = false;
for (const { config, noEmit } of configs) {
  const args = ['-p', config];
  if (noEmit) args.push('--noEmit');
  const started = Date.now();
  const result = spawnSync(tsc, args, { cwd: root, stdio: 'inherit', shell: isWindows });
  if (result.status !== 0) {
    console.error(`\n✖ typecheck 失败：${config}`);
    failed = true;
    break;
  }
  console.log(`✔ ${config}（${Date.now() - started}ms）`);
}

if (failed) process.exit(1);
console.log('\ntypecheck PASS：库 + 适配器测试 + server + web');
