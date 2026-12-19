#!/usr/bin/env node
/**
 * 迁移编号撞车自动重编号。
 *
 * 合并后 `apps/server/drizzle/` 里同一编号出现多个迁移文件时（比如两个 0082_*），
 * 把冲突一方的文件顺延到下一个可用编号，并同步 `down/` 回滚脚本和全仓引用
 * （测试里的迁移期望列表、文档等），避免合并冲突后还要手工改号。
 *
 * 用法：
 *   node scripts/renumber-migrations.mjs [--root <目录>] [--base <git-ref>] [--dry-run]
 *   --base origin/dev  基线里已有的文件保留原号，只顺延基线里没有的新迁移。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { migrationNumber, planMigrationRenumber } from './migration-numbers.mjs';

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const dryRun = process.argv.includes('--dry-run');
const root = resolve(arg('--root') ?? '.');
// 默认以 origin/dev 为基线：只顺延 base 之外的新候选迁移，绝不动基线里已有的历史编号。
const base = arg('--base') ?? 'origin/dev';
const drizzleDir = join(root, 'apps/server/drizzle');
const downDir = join(drizzleDir, 'down');

function git(args, allowFail = false) {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    if (allowFail) return '';
    throw error;
  }
}

if (!existsSync(drizzleDir)) {
  console.error(`找不到迁移目录：${drizzleDir}`);
  process.exit(2);
}

const names = readdirSync(drizzleDir)
  .filter((name) => migrationNumber(name) !== undefined)
  .sort();
if (!git(['rev-parse', '--verify', base + '^{commit}'], true).trim()) {
  console.error(`无法解析基线 ${base}：请在仓库里用 --base 指定可用的基线（默认 origin/dev）。`);
  process.exit(2);
}
const baseNames = [];
const listing = git(['ls-tree', '--name-only', base, 'apps/server/drizzle/']);
for (const line of listing.split(/\r?\n/)) {
  const name = line.split('/').pop();
  if (name && migrationNumber(name) !== undefined) baseNames.push(name);
}

// 只顺延 base 之外的新候选迁移，基线里已有的历史编号保持不动。
const renames = planMigrationRenumber(names, { base: baseNames });
if (renames.length === 0) {
  console.log('没有重复编号的迁移文件。');
  process.exit(0);
}

for (const { from, to } of renames) console.log(`${from} → ${to}`);
if (dryRun) process.exit(0);

for (const { from, to } of renames) {
  renameSync(join(drizzleDir, from), join(drizzleDir, to));
  if (existsSync(join(downDir, from))) renameSync(join(downDir, from), join(downDir, to));
}

const files = git(['ls-files', '-z', '--', 'apps', 'packages', 'scripts', 'docs'], true)
  .split('\0')
  .filter(Boolean);
for (const file of files) {
  const full = join(root, file);
  if (!existsSync(full)) continue;
  const before = readFileSync(full, 'utf8');
  let next = before;
  for (const { from, to } of renames) next = next.split(from).join(to);
  if (next !== before) {
    writeFileSync(full, next);
    console.log(`更新引用：${file}`);
  }
}
