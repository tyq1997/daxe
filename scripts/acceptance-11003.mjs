#!/usr/bin/env node
/**
 * TAN-11003 浏览器验收运行器。
 *
 * 对 fresh / upgrade 两套独立 SQLite，启动 dev server + 构建好的 web，
 * 跑 Playwright 核心链路（可选同时跑 dev 既有 a/b/c 链路），并保存 HTTP 证据。
 *
 * 用法：
 *   node scripts/acceptance-11003.mjs --mode both --port 5288
 *   node scripts/acceptance-11003.mjs --mode fresh --existing
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { E2E_TEAM, TEAMS, USERS, prepareDataset } from './tan11003-data.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const AUTH_TOKEN = 't11003-token';
const AUTH_SECRET = 't11003-local-auth-secret-0123456789abcdef';
const DEFAULT_PORT = 5288;
const DEFAULT_ROOT = join(ROOT, '.data', 'tan-11003');
const DEFAULT_OUT = join(ROOT, 'docs', 'acceptance', 'TAN-11003', 'artifacts');

/** dev 既有 a/b/c 用例复用同一个假 agent CLI，避免触发真实模型。 */
function ensureFakeAgent() {
  const dir = join(tmpdir(), 'daex-e2e-bin');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, process.platform === 'win32' ? 'fake-agent.cmd' : 'fake-agent.sh');
  const body =
    process.platform === 'win32'
      ? '@echo e2e-run-marker\r\n@exit /b 0\r\n'
      : '#!/bin/sh\ncat >/dev/null 2>&1\necho e2e-run-marker\nexit 0\n';
  writeFileSync(file, body, { mode: 0o755 });
  try {
    chmodSync(file, 0o755);
  } catch {
    // Windows 忽略
  }
  process.env.E2E_AGENT_BIN = file;
}

function parseArgs() {
  const args = process.argv.slice(2);
  const value = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : fallback;
  };
  return {
    mode: value('mode', 'both'),
    port: Number(value('port', DEFAULT_PORT)),
    root: resolve(value('root', DEFAULT_ROOT)),
    out: resolve(value('out', DEFAULT_OUT)),
    existing: args.includes('--existing'),
    noBuild: args.includes('--no-build'),
  };
}

function buildWeb() {
  console.log('[tan11003] 构建 web…');
  const result = spawnSync(process.execPath, [join(ROOT, 'apps/web/scripts/build.mjs')], {
    cwd: join(ROOT, 'apps/web'),
    stdio: 'inherit',
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

async function waitHealth(baseUrl) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      // 服务尚未起来
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  throw new Error(`server 未在 60s 内通过 /health：${baseUrl}`);
}

function startServer(dbPath, port) {
  const child = spawn(
    process.execPath,
    [join(ROOT, 'apps/server/src/server.ts')],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        AUTH_TOKEN,
        DAEX_AUTH_SECRET: AUTH_SECRET,
        DAEX_DB_PATH: dbPath,
        DAEX_WEB_DIST: join(ROOT, 'apps/web/dist'),
        LOG_LEVEL: 'warn',
        NODE_ENV: 'production',
        DAEX_DISPATCH_LOOP: '0',
        // 验收脚本会密集读同一 issue；关闭 HTTP 限流但保留 auth 自身限流。
        DAEX_RATE_LIMIT: 'off',
        E2E_AUTO_APPROVE_CHAT: '1',
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  return child;
}

async function captureHttpEvidence(baseUrl, manifest, outDir) {
  const owner = manifest.users.find((user) => user.role === 'owner');
  const member = manifest.users.find((user) => user.role === 'member');
  const login = async (user) => {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: user.email, password: user.password }),
    });
    if (!response.ok) throw new Error(`登录失败 ${user.email}: ${response.status}`);
    return (await response.json()).tokens.accessToken;
  };
  const ownerToken = await login(owner);
  const memberToken = await login(member);
  const call = async (label, path, token) => {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    const body = await response.json().catch(() => ({}));
    return { label, path, status: response.status, body };
  };
  const evidence = {
    capturedAt: new Date().toISOString(),
    health: await call('health', '/health'),
    ownerTeams: await call('owner teams', '/api/teams', ownerToken),
    memberTeams: await call('member teams', '/api/teams', memberToken),
    ownerProjects: await call('owner projects', '/api/projects', ownerToken),
    ownerIssues: await call('owner issues', '/api/issues?limit=20', ownerToken),
    inbox: await call('member inbox', `/api/inbox?userId=${member.id}`, memberToken),
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'http-evidence.json'), JSON.stringify(evidence, null, 2));
  return evidence;
}

function runPlaywright(options, env) {
  const cli = join(ROOT, 'node_modules/@playwright/test/cli.js');
  const args = [cli, 'test', '--config', 'apps/web/playwright.config.ts'];
  if (!options.existing) args.push('apps/web/e2e/d-tan-11003-core-workflow.spec.ts');
  console.log(`[tan11003] Playwright${options.existing ? '（全部 dev 链路）' : '（核心链路）'}…`);
  return spawnSync(process.execPath, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env,
    timeout: 8 * 60_000,
  });
}

async function runMode(mode, options) {
  const dbPath = join(options.root, mode, 'e2e.db');
  const outDir = join(options.out, mode);
  mkdirSync(outDir, { recursive: true });
  // 每次验收都从零构建，避免上一次失败留下的项目/事项污染空态断言。
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
  const prepared = await prepareDataset(mode, dbPath, options.root);
  const manifest = JSON.parse(readFileSync(join(options.root, 'manifest.json'), 'utf8'));
  writeFileSync(
    join(outDir, 'dataset.json'),
    JSON.stringify(
      {
        mode,
        prepared,
        teams: manifest.teams,
        infrastructureTeam: manifest.infrastructureTeam,
        users: manifest.users.map((user) => ({
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        })),
      },
      null,
      2,
    ),
  );

  const port = options.port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = startServer(dbPath, port);
  try {
    await waitHealth(baseUrl);
    await captureHttpEvidence(baseUrl, manifest, outDir);
    const result = runPlaywright(options, {
      ...process.env,
      E2E_NO_SERVER: '1',
      E2E_BASE_URL: baseUrl,
      E2E_PORT: String(port),
      E2E_TOKEN: AUTH_TOKEN,
      PLAYWRIGHT_CHANNEL: 'chromium',
      T11003_MODE: mode,
      T11003_MANIFEST: join(options.root, 'manifest.json'),
    });
    // Playwright 的 trace/video 体积大且含临时 token，不入库；关键截图由 spec 直接写到 artifacts。
    return { mode, dbPath, outDir, status: result.status ?? 1 };
  } finally {
    server.kill();
  }
}

async function main() {
  const options = parseArgs();
  mkdirSync(options.root, { recursive: true });
  mkdirSync(options.out, { recursive: true });
  writeFileSync(
    join(options.root, 'manifest.json'),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        baseline: 'origin/dev 88e18e9',
        teams: TEAMS,
        infrastructureTeam: E2E_TEAM,
        users: USERS,
      },
      null,
      2,
    ),
  );
  ensureFakeAgent();
  if (!options.noBuild) buildWeb();
  else if (!existsSync(join(ROOT, 'apps/web/dist/index.html'))) {
    throw new Error('apps/web/dist/index.html 不存在，不能 --no-build');
  }
  const modes = options.mode === 'both' ? ['fresh', 'upgrade'] : [options.mode];
  const results = [];
  for (const mode of modes) results.push(await runMode(mode, options));
  writeFileSync(
    join(options.out, 'run-summary.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), options, results }, null, 2),
  );
  const failed = results.filter((item) => item.status !== 0);
  console.log(
    failed.length === 0
      ? `[tan11003] 完成：${results.map((item) => item.mode).join(', ')} 全绿`
      : `[tan11003] 失败：${failed.map((item) => item.mode).join(', ')}`,
  );
  process.exit(failed.length === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
