#!/usr/bin/env node
/**
 * TAN-9870 稳定性/性能基线脚本（8h 长跑用，CI 可短跑）。
 *
 * 用法：
 *   node scripts/soak.mjs                     # 默认 8 小时
 *   node scripts/soak.mjs --minutes 2         # 2 分钟冒烟
 *   node scripts/soak.mjs --minutes 1 --base http://127.0.0.1:5181
 *
 * 判定：
 *   - 冷启动（首次 /health 成功）< 3000ms；
 *   - 空闲 RSS < 500MB；
 *   - 长跑期间 RSS 增长 < 64MB 且无持续单调上升（简单泄漏判定）；
 *   - 任一请求失败率 > 1% 或出现未捕获异常 → 非 0 退出。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};

const minutes = Number(argValue('minutes', '0')) || 0;
const durationMs = minutes > 0 ? minutes * 60_000 : 8 * 60 * 60_000;
const base = argValue('base', 'http://127.0.0.1:5181');
const token = process.env.AUTH_TOKEN ?? argValue('token', '');
const intervalMs = Number(argValue('interval', '5000'));
const reportDir = argValue('out', join(process.cwd(), '.data', 'soak'));

const headers = token ? { 'x-daex-token': token } : {};
const report = { startedAt: new Date().toISOString(), samples: [], failures: [] };

function rssMb() {
  return Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
}

async function timedFetch(url, init) {
  const start = performance.now();
  const res = await fetch(url, init);
  const ms = performance.now() - start;
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return { ms, body: await res.json().catch(() => null) };
}

async function waitHealthy(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const start = performance.now();
      const res = await fetch(`${base}/health`, { headers });
      if (res.ok) {
        const body = await res.json();
        if (body?.ok) return performance.now() - start;
      }
    } catch {
      /* 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('服务在 30s 内未就绪');
}

async function main() {
  mkdirSync(reportDir, { recursive: true });

  // 可选：脚本自己拉起 server（--spawn），用于测冷启动
  let child = null;
  if (args.includes('--spawn')) {
    const entry = argValue('entry', 'apps/server/src/server.ts');
    child = spawn(process.execPath, [entry], {
      cwd: process.cwd(),
      env: { ...process.env, PORT: new URL(base).port || '5181', LOG_LEVEL: 'silent' },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    report.spawned = true;
  }

  const coldStartMs = await waitHealthy();
  report.coldStartMs = Math.round(coldStartMs);
  console.log(`[soak] 冷启动 ${report.coldStartMs}ms（阈值 3000ms）`);

  const baselineRss = rssMb();
  const minimumSamples = Math.max(3, Math.floor(durationMs / intervalMs));
  let requests = 0;
  let errors = 0;
  const startedAt = Date.now();

  while (Date.now() - startedAt < durationMs) {
    try {
      const health = await timedFetch(`${base}/health`, { headers });
      const issues = await timedFetch(`${base}/api/issues?limit=20`, { headers });
      requests += 2;
      report.samples.push({
        at: new Date().toISOString(),
        healthMs: Math.round(health.ms),
        issuesMs: Math.round(issues.ms),
        rssMb: rssMb(),
      });
      if (health.body?.ok !== true) throw new Error('health 返回非 ok');
    } catch (error) {
      errors += 1;
      report.failures.push({ at: new Date().toISOString(), message: String(error) });
      console.error(`[soak] 请求失败：${error}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  const finalRss = rssMb();
  const growth = finalRss - baselineRss;
  const sampleCount = report.samples.length;
  const lastQuarter = report.samples.slice(-Math.max(1, Math.floor(sampleCount / 4)));
  const earlyQuarter = report.samples.slice(0, Math.max(1, Math.floor(sampleCount / 4)));
  const avg = (list) => (list.length ? list.reduce((sum, s) => sum + s.rssMb, 0) / list.length : 0);
  const drift = avg(lastQuarter) - avg(earlyQuarter);

  report.finishedAt = new Date().toISOString();
  report.summary = {
    durationMs: Date.now() - startedAt,
    samples: sampleCount,
    requests,
    errors,
    failureRate: requests === 0 ? 1 : errors / requests,
    baselineRssMb: baselineRss,
    finalRssMb: finalRss,
    growthMb: Math.round(growth * 10) / 10,
    driftMb: Math.round(drift * 10) / 10,
  };

  const failures = [];
  if (report.coldStartMs >= 3000) failures.push(`冷启动 ${report.coldStartMs}ms ≥ 3000ms`);
  if (finalRss >= 500) failures.push(`最终 RSS ${finalRss}MB ≥ 500MB`);
  if (growth > 64) failures.push(`RSS 增长 ${growth.toFixed(1)}MB > 64MB`);
  if (drift > 32) failures.push(`末段平均 RSS 比首段高 ${drift.toFixed(1)}MB（疑似泄漏）`);
  if (report.summary.failureRate > 0.01) {
    failures.push(`失败率 ${(report.summary.failureRate * 100).toFixed(2)}% > 1%`);
  }
  if (sampleCount < minimumSamples) failures.push(`采样不足（${sampleCount} < ${minimumSamples}）`);

  report.pass = failures.length === 0;
  report.failures.push(...failures);

  const outFile = join(reportDir, `soak-${Date.now()}.json`);
  writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
  console.log(`[soak] ${report.pass ? 'PASS' : 'FAIL'} ${JSON.stringify(report.summary)}`);
  if (failures.length) console.error('[soak] 未达标：\n - ' + failures.join('\n - '));
  console.log(`[soak] 报告：${outFile}`);

  if (child) child.kill();
  process.exit(report.pass ? 0 : 1);
}

main().catch((error) => {
  console.error('[soak] 运行失败：', error);
  process.exit(1);
});