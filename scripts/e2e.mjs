#!/usr/bin/env node
/**
 * E2E 运行器（TAN-9867 / M5-1）。
 *
 * 用法：
 *   node scripts/e2e.mjs                # 完整跑：构建 web → 起 server → Playwright
 *   node scripts/e2e.mjs --serve        # 只起 server（Playwright webServer 用）
 *   node scripts/e2e.mjs --no-build     # 跳过 web 构建（已构建过）
 *
 * 约束：全量运行 < 8 分钟；失败产物（trace/video/screenshot）在 apps/web/e2e-results。
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync as writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase, closeDatabase } from '../apps/server/src/db/client.ts';
import { migrateDatabase } from '../apps/server/src/db/migrate.ts';

const ROOT = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const value = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? (args[index + 1] ?? fallback) : fallback;
};

const PORT = Number(value('port', process.env.E2E_PORT ?? '5288'));
const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token';
const TIMEOUT_MS = 8 * 60_000;

/** 起内置 server（静态托管 dist + 临时 DB），前台运行供 webServer 使用。 */
async function serve() {
  const dbDir = process.env.E2E_DB_DIR ?? mkdtempSync(join(tmpdir(), 'daex-e2e-db-'));
  process.env.E2E_DB_DIR = dbDir;
  mkdirSync(dbDir, { recursive: true });

  ensureFakeAgent();
  await seedDatabase(join(dbDir, 'e2e.db'));

  const child = spawn(
    process.execPath,
    [join(ROOT, 'apps/server/src/server.ts')],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(PORT),
        HOST: '127.0.0.1',
        AUTH_TOKEN: TOKEN,
        DAEX_DB_PATH: join(dbDir, 'e2e.db'),
        DAEX_WEB_DIST: join(ROOT, 'apps/web/dist'),
        LOG_LEVEL: 'warn',
        NODE_ENV: 'production',
        // 自动派单在用例 B 里通过 API 打开，默认关闭避免干扰其它用例。
        DAEX_DISPATCH_LOOP: '0',
        // 仅 E2E：预先批准会话写操作（生产由 mcp-policy 弹确认卡）
        E2E_AUTO_APPROVE_CHAT: '1',
      },
      // stdout 不能接 Playwright 的管道：测试结束时管道关闭会让 pino 抛 EPIPE 把 server 打死。
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );

  const stop = () => {
    child.kill();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  child.on('exit', (code) => process.exit(code ?? 0));
}

/**
 * 假 agent CLI：run 执行器只支持 claude/codex 适配器，
 * 用一个“忽略参数、打印 marker、exit 0”的脚本代替真实模型 CLI。
 */
export function ensureFakeAgent() {
  const dir = join(tmpdir(), 'daex-e2e-bin');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, process.platform === 'win32' ? 'fake-agent.cmd' : 'fake-agent.sh');
  const body =
    process.platform === 'win32'
      ? '@echo e2e-run-marker\r\n@exit /b 0\r\n'
      : '#!/bin/sh\n# 排空 stdin：CodexAdapter 会写入 prompt，子进程立刻退出会 EPIPE\ncat >/dev/null 2>&1\necho e2e-run-marker\nexit 0\n';
  writeSync(file, body, { mode: 0o755 });
  try {
    chmodSync(file, 0o755);
  } catch {
    /* Windows 忽略 */
  }
  process.env.E2E_AGENT_BIN = file;
  return file;
}

/** 初始化 E2E 数据库：迁移 + 固定团队（用例可直接用 team-e2e）。 */
async function seedDatabase(dbPath) {
  const handle = openDatabase(dbPath);
  try {
    migrateDatabase(handle);
    handle.sqlite
      .prepare("INSERT OR IGNORE INTO teams (id, name, key) VALUES ('team-e2e','E2E','E2E')")
      .run();
  } finally {
    closeDatabase(handle);
  }
}

/** 完整流程：可选构建 → playwright test（带超时与失败产物检查）。 */
function runSuite() {
  ensureFakeAgent();
  const started = Date.now();
  // 测试进程与 --serve 子进程共用同一临时库，UI 用例可直接准备登录会话/团队成员。
  if (!process.env.E2E_DB_DIR) {
    process.env.E2E_DB_DIR = mkdtempSync(join(tmpdir(), 'daex-e2e-db-'));
  }
  // 生产模式的 server 要求显式密钥；E2E 固定一个便于准备 JWT。
  process.env.DAEX_AUTH_SECRET ??= `e2e-auth-secret-${TOKEN}-0123456789abcdef`;

  if (!has('--no-build')) {
    console.log('[e2e] 构建 web…');
    const build = spawnSync(process.execPath, [join(ROOT, 'apps/web/scripts/build.mjs')], {
      cwd: ROOT,
      stdio: 'inherit',
      env: process.env,
    });
    if (build.status !== 0) {
      console.error('[e2e] web 构建失败，退出码', build.status);
      process.exit(build.status ?? 1);
    }
  } else if (!existsSync(join(ROOT, 'apps/web/dist/index.html'))) {
    console.error('[e2e] apps/web/dist/index.html 不存在，先去掉 --no-build 构建一次');
    process.exit(1);
  }

  console.log('[e2e] 运行 Playwright 三条主路径…');
  const runner = spawnSync(
    process.execPath,
    [join(ROOT, 'node_modules/@playwright/test/cli.js'), 'test', '--config', 'apps/web/playwright.config.ts'],
    {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, E2E_PORT: String(PORT), E2E_TOKEN: TOKEN },
      timeout: TIMEOUT_MS,
    },
  );

  const elapsed = Math.round((Date.now() - started) / 1000);
  const resultsDir = join(ROOT, 'apps/web/e2e-results');
  if (runner.status !== 0) {
    console.error(`[e2e] 失败（${elapsed}s）。失败产物：${resultsDir}`);
    console.error('[e2e] 打开 trace：npx playwright show-trace apps/web/e2e-results/**/trace.zip');
  } else {
    console.log(`[e2e] 全绿（${elapsed}s，阈值 480s）`);
  }
  process.exit(runner.status ?? 1);
}

if (has('--serve')) {
  await serve();
} else {
  runSuite();
}