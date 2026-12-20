#!/usr/bin/env node
// TAN-11165 验收：对同一提交分别跑冷启动与热命中，输出耗时、命中率与缓存目录。
// 用法：node --import tsx scripts/acceptance-tan-11165.mjs [commit] [cacheDir]
// 冷启动走真实 pnpm install + pnpm run verify；热命中按相同指纹复用完整验证结果。
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verifyMergedProject } from '../apps/server/src/modules/automation-patrol/repository.ts';
import { readVerificationCacheStats } from '../apps/server/src/modules/automation-patrol/verification-cache.ts';

const root = resolve(import.meta.dirname, '..');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.longpaths=true', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commit = (process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'HEAD');
const sha = git(root, 'rev-parse', '--verify', commit + '^{commit}');
const cacheDir = resolve(process.argv[3] || join(tmpdir(), 'daxe-tan11165-cache-' + Date.now()));
const workRoot = mkdtempSync(join(tmpdir(), 'daxe-tan11165-work-'));
const worktree = join(workRoot, 'git');
let created = false;

const seconds = (ms) => ((ms ?? 0) / 1000).toFixed(1) + 's';
try {
  mkdirSync(cacheDir, { recursive: true });
  git(root, 'worktree', 'add', '--detach', worktree, sha);
  created = true;
  console.log(JSON.stringify({ event: 'start', sha, cacheDir, worktree }));

  const coldStarted = Date.now();
  const cold = await verifyMergedProject(worktree, sha, undefined, { cacheDir });
  console.log(JSON.stringify({
    event: 'cold', mode: cold.mode, key: cold.key, durationMs: cold.durationMs,
    coldSeconds: seconds(cold.durationMs), installSeconds: seconds(cold.installMs),
    verifySeconds: seconds(cold.verifyMs), artifacts: cold.artifacts,
    wallSeconds: seconds(Date.now() - coldStarted),
  }));
  if (cold.mode !== 'cold') throw new Error('首次运行应为冷启动，实际为 ' + cold.mode);

  const warmStarted = Date.now();
  const warm = await verifyMergedProject(worktree, sha, undefined, { cacheDir });
  console.log(JSON.stringify({
    event: 'warm', mode: warm.mode, key: warm.key, durationMs: warm.durationMs,
    warmSeconds: seconds(warm.durationMs), coldDurationSeconds: seconds(warm.coldDurationMs),
    speedup: warm.durationMs > 0 ? (cold.durationMs / warm.durationMs).toFixed(1) + 'x' : 'n/a',
    wallSeconds: seconds(Date.now() - warmStarted),
  }));
  if (warm.mode !== 'warm') throw new Error('第二次相同提交应命中缓存，实际为 ' + warm.mode);

  const stats = await readVerificationCacheStats(cacheDir);
  console.log(JSON.stringify({
    event: 'stats', hitRate: stats.hitRate, hits: stats.hits, misses: stats.misses,
    cold: stats.cold, warm: stats.warm, metrics: join(cacheDir, 'metrics.jsonl'),
  }));
  console.log(JSON.stringify({ event: 'pass', sha, coldSeconds: seconds(cold.durationMs), warmSeconds: seconds(warm.durationMs) }));
} finally {
  if (created) git(root, 'worktree', 'remove', '--force', worktree);
  rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
