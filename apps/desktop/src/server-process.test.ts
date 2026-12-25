import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  buildServerSpawnArgs,
  generateToken,
  pickPort,
  preflightServerBundle,
  ServerPreflightError,
  serverEnv,
  startServer,
  startSupervisedServer,
  stopChild,
  type CloudSessionBridge,
  type CloudSessionTokens,
  type ServerRestartedInfo,
  type ServerRestartFailedInfo,
  type ServerUnexpectedExitInfo,
  waitForPort,
} from './server-process.ts';
import {
  nextStartupFailureState,
  parseStartupFailureState,
  startupDialogPlan,
  STARTUP_FAILURE_WINDOW_MS,
} from './server-startup-diagnostics.ts';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-desktop-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄释放延迟时忽略清理失败
    }
  });
  return dir;
}

/** 最小假 server：监听 PORT，收到 SIGTERM 干净退出（用于验证启停与无残留）。 */
function fakeServer(dir: string): string {
  const file = join(dir, 'fake-server.mjs');
  writeFileSync(
    file,
    `import { createServer } from 'node:http';
const port = Number(process.env.PORT);
const server = createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ ok: true, token: process.env.AUTH_TOKEN })); return; }
  if (req.url === '/ready') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ ok: true, ready: true })); return; }
  res.writeHead(404); res.end();
});
server.listen(port, '127.0.0.1');
const shutdown = () => server.close(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
    'utf8',
  );
  return file;
}

test('pickPort：返回可用的本地端口（两次分配通常不同）', async () => {
  const a = await pickPort();
  const b = await pickPort();
  assert.ok(a > 1024 && a < 65536, `端口越界：${a}`);
  assert.ok(b > 1024 && b < 65536, `端口越界：${b}`);
  assert.notEqual(a, b);
});

test('generateToken：64 位 hex，每次不同', () => {
  const token = generateToken();
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.notEqual(token, generateToken());
});

test('serverEnv：注入 PORT/AUTH_TOKEN/DAEX_DB_PATH，且不继承外部 AUTH_TOKEN', () => {
  const env = serverEnv({
    port: 4567,
    token: 'session-token',
    dbPath: '/tmp/daex.db',
    base: { AUTH_TOKEN: 'user-shell-token', PATH: '/bin', HOME: '/home/u' },
  });
  assert.equal(env['PORT'], '4567');
  assert.equal(env['AUTH_TOKEN'], 'session-token');
  assert.equal(env['DAEX_DB_PATH'], '/tmp/daex.db');
  assert.equal(env['DAEX_MIGRATION_BACKUP'], '1', '桌面升级前必须自动备份数据库');
  assert.equal(env['NODE_ENV'], 'production');
  assert.equal(env['DAEX_AUTH_API_BASE_URL'], 'https://www.daxe.online');
  assert.equal(env['DAEX_BOOTSTRAP_DEFAULT_TEAM'], '0');
  assert.ok((env['DAEX_AUTH_SECRET'] ?? '').length >= 32, '生产 server 必须带 JWT secret');
  assert.equal(env['PATH'], '/bin');
});

test('serverEnv：只有显式开启才注入内置测试团队', () => {
  const env = serverEnv({
    port: 4568,
    token: 'session-token',
    dbPath: '/tmp/daex.db',
    base: { DAEX_BOOTSTRAP_DEFAULT_TEAM: '1' },
  });
  assert.equal(env['DAEX_BOOTSTRAP_DEFAULT_TEAM'], '1');
});

test('waitForPort：无人监听时按超时报错', async () => {
  const port = await pickPort();
  await assert.rejects(() => waitForPort(port, 400), /启动超时/);
});

test('startServer/stop：随机端口 + token，健康检查可达，退出无残留', async (t) => {
  const dir = tempDir(t);
  const entry = fakeServer(dir);
  const server = await startServer({ entry, dbPath: join(dir, 'daex.db') });

  try {
    assert.ok(server.port > 1024);
    assert.match(server.token, /^[0-9a-f]{64}$/);
    const response = await fetch(`${server.baseUrl}/health`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { ok: boolean; token: string };
    assert.equal(body.ok, true);
    assert.equal(body.token, server.token, '子进程必须收到本次会话 token');
  } finally {
    await server.stop();
  }

  assert.ok(
    server.child.exitCode !== null || server.child.signalCode !== null,
    'stop 后子进程必须已退出',
  );
  await assert.rejects(() => fetch(`${server.baseUrl}/health`), '端口应已释放');
});

test('startServer：入口缺失时给出可读错误', async (t) => {
  const dir = tempDir(t);
  await assert.rejects(
    () => startServer({ entry: join(dir, 'missing.mjs') }),
    /找不到 server 入口/,
  );
});

test('startServer：server 启动即崩溃时报错且不留进程', async (t) => {
  const dir = tempDir(t);
  const entry = join(dir, 'crash.mjs');
  writeFileSync(entry, 'process.exit(3);\n', 'utf8');
  await assert.rejects(() => startServer({ entry, startupTimeoutMs: 800 }), /提前退出|启动超时/);
});

test('启动失败立即报告退出码与脱敏日志，包括分片输出的凭据', async (t) => {
  const dir = tempDir(t);
  const entry = join(dir, 'crash-log.mjs');
  const logPath = join(dir, 'logs', 'server.log');
  const secret = 'test-private-value-987654';
  writeFileSync(entry, `process.stderr.write('database failure ' + process.env.DAEX_TEST_SECRET.slice(0, 10));
setTimeout(() => { process.stderr.write(process.env.DAEX_TEST_SECRET.slice(10) + '\\n'); process.exit(17); }, 30);`);
  const started = Date.now();
  await assert.rejects(() => startServer({ entry, logPath, dbPath: join(dir, 'data', 'test.db'),
    startupTimeoutMs: 12000, extraEnv: { DAEX_TEST_SECRET: secret } }), (error: Error) => {
      assert.match(error.message, /code=17/);
      assert.match(error.message, /database failure \[redacted\]/);
      assert.match(error.message, /server\.log/);
      assert.ok(!error.message.includes(secret));
      return true;
    });
  assert.ok(Date.now() - started < 6000, '进程退出后不应继续等待启动超时');
  const log = readFileSync(logPath, 'utf8');
  assert.match(log, /database failure \[redacted\]/);
  assert.ok(!log.includes(secret));
});

test('数据目录不可用时直接报出目录错误', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'not-a-directory');
  writeFileSync(file, 'preserve');
  await assert.rejects(() => startServer({ entry: fakeServer(dir), dbPath: join(file, 'test.db') }), /数据目录无法写入/);
  assert.equal(readFileSync(file, 'utf8'), 'preserve');
});

test('运行程序缺失时保留 ENOENT，而不是等待启动超时', async (t) => {
  const dir = tempDir(t);
  await assert.rejects(() => startServer({ entry: fakeServer(dir), dbPath: join(dir, 'test.db'),
    execPath: join(dir, 'missing-runtime.exe') }), /无法启动内置服务.*ENOENT/);
});

test('stopChild：重复调用安全（已退出的进程）', async () => {
  const child = (await import('node:child_process')).spawn(
    process.execPath,
    ['-e', 'process.exit(0)'],
    { stdio: 'ignore' },
  );
  await new Promise((resolve) => child.once('exit', resolve));
  await stopChild(child);
  await stopChild(child);
  assert.equal(child.exitCode, 0);
});
test('端到端：桌面启动 real server（同源托管 web）后，页面调 /api/issues 返回 200', async (t) => {
  const root = join(import.meta.dirname, '../../..');
  const entry = join(root, 'apps/server/src/server.ts');
  const webDir = join(tempDir(t), 'web');
  mkdirSync(join(webDir, 'assets'), { recursive: true });
  writeFileSync(
    join(webDir, 'index.html'),
    '<!doctype html><html><body><div id="app">daex</div></body></html>',
    'utf8',
  );
  writeFileSync(join(webDir, 'assets/app.js'), 'console.log(1);', 'utf8');

  const server = await startServer({
    entry,
    dbPath: join(tempDir(t), 'daex.db'),
    extraEnv: { DAEX_WEB_DIST: webDir, DAEX_MASTER_KEY_PATH: join(tempDir(t), 'master.key') },
  });

  try {
    const index = await fetch(server.baseUrl + '/', { headers: { accept: 'text/html' } });
    assert.equal(index.status, 200);
    assert.match(await index.text(), /<div id="app">/);

    const asset = await fetch(server.baseUrl + '/assets/app.js');
    assert.equal(asset.status, 200);

    // 页面里的相对请求：同源 → 带本次会话 token 必须 200（此前 file:// 下会打不到/401）
    const issues = await fetch(server.baseUrl + '/api/issues', {
      headers: { 'x-daex-token': server.token, accept: 'application/json' },
    });
    const issuesText = await issues.text();
    assert.equal(issues.status, 200, issuesText);
    const body = JSON.parse(issuesText) as { items?: unknown[] };
    assert.ok(Array.isArray(body.items));
  } finally {
    await server.stop();
  }
});

test('云端会话只经主进程 IPC 通道读写，子进程拿不到明文落盘文件', async (t) => {
  const dir = tempDir(t);
  const entry = join(dir, 'cloud-session-server.mjs');
  writeFileSync(
    entry,
    `import { createServer } from 'node:http';
const port = Number(process.env.PORT);
const expectedAccess = 'ipc-cloud-access-token';
const expectedRefresh = 'ipc-cloud-refresh-token';
const expectedExpires = '2026-06-01T00:15:00.000Z';
const ask = (id, op, tokens) => new Promise((resolve) => {
  const onMessage = (message) => {
    if (message?.type !== 'daex:cloud-session-result' || message.id !== id) return;
    process.off('message', onMessage);
    resolve(message);
  };
  process.on('message', onMessage);
  process.send({ type: 'daex:cloud-session', id, op, ...(tokens ? { tokens } : {}) });
});
const server = createServer((req, res) => {
  if (req.url === '/ready') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ ok: true, ready: true })); return; }
  res.writeHead(404); res.end();
});
server.listen(port, '127.0.0.1');
setTimeout(async () => {
  const save = await ask('save-1', 'save', { accessToken: expectedAccess, refreshToken: expectedRefresh, expiresAt: expectedExpires });
  const load = await ask('load-1', 'load');
  const clear = await ask('clear-1', 'clear');
  const afterClear = await ask('load-2', 'load');
  process.send({ type: 'test:done', result: {
    saveOk: save.ok === true && save.op === 'save',
    loadOpMatches: load.op === 'load',
    accessMatches: load.tokens?.accessToken === expectedAccess,
    refreshMatches: load.tokens?.refreshToken === expectedRefresh,
    expiresMatches: load.tokens?.expiresAt === expectedExpires,
    clearOk: clear.ok === true && clear.op === 'clear',
    cleared: afterClear.ok === true && afterClear.op === 'load' && afterClear.tokens === undefined,
  }});
}, 800);
const shutdown = () => server.close(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
    'utf8',
  );
  const bridge: CloudSessionBridge & { tokens: CloudSessionTokens | null; saves: number; clears: number } = {
    tokens: null,
    saves: 0,
    clears: 0,
    async load() {
      return this.tokens ? { ...this.tokens } : null;
    },
    async save(tokens) {
      this.tokens = { ...tokens };
      this.saves += 1;
    },
    async clear() {
      this.tokens = null;
      this.clears += 1;
    },
  };
  const server = await startServer({
    entry,
    dbPath: join(dir, 'daex.db'),
    cloudSession: bridge,
  });
  try {
    const result = await new Promise<Record<string, boolean>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待子进程 IPC 结果超时')), 10_000);
      server.child.on('message', (message: unknown) => {
        if (!message || typeof message !== 'object') return;
        const record = message as { type?: string; result?: Record<string, boolean> };
        if (record.type !== 'test:done' || !record.result) return;
        clearTimeout(timer);
        resolve(record.result);
      });
    });
    assert.deepEqual(result, {
      saveOk: true,
      loadOpMatches: true,
      accessMatches: true,
      refreshMatches: true,
      expiresMatches: true,
      clearOk: true,
      cleared: true,
    });
    assert.equal(bridge.saves, 1);
    assert.equal(bridge.clears, 1);
    assert.equal(bridge.tokens, null);
  } finally {
    await server.stop();
  }
});

test('preflight：缺少 node_modules/zod 时返回明确错误码与中文诊断', (t) => {
  const dir = tempDir(t);
  const serverRoot = join(dir, 'resources', 'server');
  mkdirSync(join(serverRoot, 'dist'), { recursive: true });
  const entry = join(serverRoot, 'dist', 'server.js');
  writeFileSync(entry, '// server entry\n', 'utf8');
  writeFileSync(
    join(serverRoot, 'package.json'),
    JSON.stringify({ name: 'daxe-server-fixture', dependencies: { zod: '^4.6.7', fastify: '^5.12.8' } }),
    'utf8',
  );
  mkdirSync(join(serverRoot, 'node_modules', 'fastify'), { recursive: true });
  writeFileSync(join(serverRoot, 'node_modules', 'fastify', 'package.json'), '{"name":"fastify"}', 'utf8');

  const result = preflightServerBundle(entry, { mode: 'strict' });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'SERVER_DEPENDENCY_MISSING');
  assert.deepEqual(result.missingDependencies, ['zod']);
  assert.match(result.message, /zod/);
  assert.match(result.message, /重新下载完整安装包/);
  assert.equal(result.serverRoot, serverRoot);
});

test('preflight：依赖缺失时 startServer 直接失败且不再 spawn 子进程', async (t) => {
  const dir = tempDir(t);
  const serverRoot = join(dir, 'resources', 'server');
  mkdirSync(join(serverRoot, 'dist'), { recursive: true });
  const entry = join(serverRoot, 'dist', 'server.js');
  const marker = join(dir, 'spawned.txt');
  const fakeSource = readFileSync(fakeServer(dir), 'utf8');
  writeFileSync(
    entry,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'spawned');\n${fakeSource}`,
    'utf8',
  );
  writeFileSync(
    join(serverRoot, 'package.json'),
    JSON.stringify({ name: 'daxe-server-fixture', dependencies: { zod: '^4.6.7', fastify: '^5.12.8' } }),
    'utf8',
  );
  mkdirSync(join(serverRoot, 'node_modules', 'fastify'), { recursive: true });
  writeFileSync(join(serverRoot, 'node_modules', 'fastify', 'package.json'), '{"name":"fastify"}', 'utf8');

  const started = Date.now();
  await assert.rejects(
    () => startServer({
      entry,
      dbPath: join(dir, 'data', 'daex.db'),
      preflight: 'strict',
      startupTimeoutMs: 2_000,
    }),
    (error: Error) => {
      assert.ok(error instanceof ServerPreflightError, '必须抛出结构化预检错误');
      assert.equal(error.code, 'SERVER_DEPENDENCY_MISSING');
      assert.deepEqual(error.missingDependencies, ['zod']);
      assert.match(error.message, /zod/);
      return true;
    },
  );
  assert.equal(existsSync(marker), false, '预检失败不得拉起 server 子进程');
  assert.ok(Date.now() - started < 1_500, '预检失败必须立即返回，不等待启动超时');
});

test('preflight：完整产物通过校验并可正常启动', async (t) => {
  const dir = tempDir(t);
  const serverRoot = join(dir, 'resources', 'server');
  mkdirSync(join(serverRoot, 'dist'), { recursive: true });
  for (const name of ['zod', 'fastify']) {
    mkdirSync(join(serverRoot, 'node_modules', name), { recursive: true });
    writeFileSync(join(serverRoot, 'node_modules', name, 'package.json'), JSON.stringify({ name }), 'utf8');
  }
  writeFileSync(
    join(serverRoot, 'package.json'),
    JSON.stringify({ name: 'daxe-server-fixture', dependencies: { zod: '^4.6.7', fastify: '^5.12.8' } }),
    'utf8',
  );
  const entry = join(serverRoot, 'dist', 'server.js');
  writeFileSync(entry, readFileSync(fakeServer(dir), 'utf8'), 'utf8');

  const result = preflightServerBundle(entry, { mode: 'strict' });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.dependencyCheckSkipped, false);
    assert.ok(result.checkedDependencies.includes('zod'));
  }

  const server = await startServer({
    entry,
    dbPath: join(dir, 'daex.db'),
    preflight: 'strict',
    startupTimeoutMs: 10_000,
  });
  try {
    const response = await fetch(`${server.baseUrl}/health`);
    assert.equal(response.status, 200);
  } finally {
    await server.stop();
  }
});

test('启动诊断：依赖残缺时给出设计稿 1.3 的可恢复中文弹窗', () => {
  const plan = startupDialogPlan({
    code: 'SERVER_DEPENDENCY_MISSING',
    message: '内置服务运行依赖不完整：缺少 zod（D:\\daxe\\resources\\server）',
    missingDependencies: ['zod'],
    serverRoot: 'D:\\daxe\\resources\\server',
    entry: 'D:\\daxe\\resources\\server\\dist\\server.js',
    logPath: 'C:\\Users\\u\\AppData\\Roaming\\@daex\\desktop\\logs\\server.log',
    consecutiveFailures: 1,
  });
  assert.equal(plan.title, 'Daxe 本地服务启动失败（检测到运行依赖不完整）');
  assert.match(plan.message, /缺失依赖：zod/);
  assert.deepEqual(plan.buttons, ['打开日志目录', '前往官网重新下载完整包', '重试启动']);
  assert.deepEqual(plan.actions, ['open-logs', 'download', 'retry']);
  assert.equal(plan.defaultId, 1);
  assert.equal(plan.recovery, true);
  assert.match(plan.detail, /重新下载完整安装包/);
  assert.match(plan.detail, /server\.log/);
});

test('启动诊断：连续第 2 次失败升级为完整恢复指引，窗口外重新计数', () => {
  const first = nextStartupFailureState(null, { message: 'boom' }, 1_000);
  assert.equal(first.count, 1);
  const generic = startupDialogPlan({
    code: null,
    message: 'boom',
    logPath: 'C:\\logs\\server.log',
    consecutiveFailures: 1,
  });
  assert.equal(generic.recovery, false);
  assert.deepEqual(generic.buttons, ['重试启动', '打开日志目录', '退出']);

  const second = nextStartupFailureState(first, { message: 'boom' }, 2_000);
  assert.equal(second.count, 2);
  const recovery = startupDialogPlan({
    code: null,
    message: 'boom',
    logPath: 'C:\\logs\\server.log',
    consecutiveFailures: 2,
  });
  assert.equal(recovery.recovery, true, '第 2 次连续失败必须给出完整恢复指引');
  assert.match(recovery.title, /运行依赖不完整/);

  const reset = nextStartupFailureState(second, { message: 'boom' }, 2_000 + STARTUP_FAILURE_WINDOW_MS + 1);
  assert.equal(reset.count, 1);
});

test('启动诊断：失败计数文件解析容错', () => {
  assert.equal(parseStartupFailureState(null), null);
  assert.equal(parseStartupFailureState('not-json'), null);
  assert.deepEqual(
    parseStartupFailureState(JSON.stringify({ count: 2, lastAt: 5, code: 'SERVER_DEPENDENCY_MISSING', message: 'm' })),
    { count: 2, lastAt: 5, code: 'SERVER_DEPENDENCY_MISSING', message: 'm' },
  );
});

function crashableFakeServer(dir: string): string {
  const file = join(dir, 'crashable-server.mjs');
  writeFileSync(
    file,
    `import { createServer } from 'node:http';
const port = Number(process.env.PORT);
const server = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      token: process.env.AUTH_TOKEN,
      pid: process.pid,
      reportOnFatalError: process.report?.reportOnFatalError ?? false,
      reportDirectory: process.report?.directory ?? '',
    }));
    return;
  }
  if (req.url === '/ready') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ready: true }));
    return;
  }
  if (req.url === '/crash') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    setImmediate(() => process.exit(134));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, '127.0.0.1');
const shutdown = () => server.close(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
    'utf8',
  );
  return file;
}

test('buildServerSpawnArgs 与 startServer：支持开启 --report-on-fatalerror 及输出目录', async (t) => {
  assert.deepEqual(buildServerSpawnArgs('server.js'), ['server.js']);
  assert.deepEqual(buildServerSpawnArgs('server.js', { enableFatalReport: true }), [
    '--report-on-fatalerror',
    'server.js',
  ]);
  assert.deepEqual(
    buildServerSpawnArgs('server.js', { enableFatalReport: true, reportDirectory: '/tmp/reports' }),
    ['--report-on-fatalerror', '--report-directory=/tmp/reports', 'server.js'],
  );
  assert.deepEqual(
    buildServerSpawnArgs('server.js', { enableFatalReport: false, reportDirectory: '/tmp/reports' }),
    ['server.js'],
  );

  const dir = tempDir(t);
  const reportDir = join(dir, 'logs', 'crash-reports');
  const entry = crashableFakeServer(dir);
  const srv = await startServer({
    entry,
    dbPath: join(dir, 'daex.db'),
    enableFatalReport: true,
    reportDirectory: reportDir,
  });
  try {
    assert.equal(existsSync(reportDir), true, '应自动创建崩溃报告目录');
    const health = (await (await fetch(`${srv.baseUrl}/health`)).json()) as {
      ok: boolean;
      reportOnFatalError: boolean;
      reportDirectory: string;
    };
    assert.equal(health.ok, true);
    assert.equal(health.reportOnFatalError, true);
    assert.equal(health.reportDirectory, reportDir);
  } finally {
    await srv.stop();
  }
});

test('startSupervisedServer：异常退出后自动在原端口重启并复用同一 token', async (t) => {
  const dir = tempDir(t);
  const entry = crashableFakeServer(dir);
  const exits: ServerUnexpectedExitInfo[] = [];
  const restarts: ServerRestartedInfo[] = [];
  let resolveRestarted!: () => void;
  const restartedPromise = new Promise<void>((resolve) => {
    resolveRestarted = resolve;
  });

  const srv = await startSupervisedServer({
    entry,
    dbPath: join(dir, 'daex.db'),
    restartDelayMs: 50,
    onUnexpectedExit: (info) => exits.push(info),
    onRestarted: (info) => {
      restarts.push(info);
      resolveRestarted();
    },
  });

  const originalPort = srv.port;
  const originalToken = srv.token;
  const originalPid = srv.child.pid;

  try {
    await fetch(`${srv.baseUrl}/crash`);
    await Promise.race([
      restartedPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('等待自动重启超时')), 10_000),
      ),
    ]);

    assert.equal(exits.length, 1);
    assert.equal(exits[0]?.code, 134);
    assert.equal(exits[0]?.willRestart, true);
    assert.equal(restarts.length, 1);
    assert.equal(restarts[0]?.port, originalPort);
    assert.equal(restarts[0]?.portChanged, false);
    assert.equal(srv.token, originalToken);

    const health = (await (await fetch(`${srv.baseUrl}/health`)).json()) as {
      ok: boolean;
      token: string;
      pid: number;
    };
    assert.equal(health.ok, true);
    assert.equal(health.token, originalToken);
    assert.notEqual(health.pid, originalPid);
  } finally {
    await srv.stop();
  }

  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(exits.length, 1, '主动 stop 不应触发意外退出或再次重启');
  assert.equal(restarts.length, 1);
});

test('startSupervisedServer：短时间内连续崩溃触发熔断停止重启', async (t) => {
  const dir = tempDir(t);
  const entry = crashableFakeServer(dir);
  const exits: ServerUnexpectedExitInfo[] = [];
  const failures: ServerRestartFailedInfo[] = [];
  let waitNextRestart: (() => void) | null = null;
  let resolveExhausted!: () => void;
  const exhaustedPromise = new Promise<void>((resolve) => {
    resolveExhausted = resolve;
  });

  const srv = await startSupervisedServer({
    entry,
    dbPath: join(dir, 'daex.db'),
    maxRestartsInWindow: 2,
    restartWindowMs: 60_000,
    restartDelayMs: 30,
    onUnexpectedExit: (info) => exits.push(info),
    onRestarted: () => {
      waitNextRestart?.();
      waitNextRestart = null;
    },
    onRestartFailed: (info) => {
      failures.push(info);
      if (info.exhausted) resolveExhausted();
    },
  });

  const crashAndWaitRestart = async () => {
    const restarted = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待重启超时')), 10_000);
      waitNextRestart = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    await fetch(`${srv.baseUrl}/crash`);
    await restarted;
  };

  try {
    await crashAndWaitRestart(); // attempt 1
    await crashAndWaitRestart(); // attempt 2
    await fetch(`${srv.baseUrl}/crash`); // attempt 3 -> circuit breaker
    await Promise.race([
      exhaustedPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('等待熔断超时')), 10_000),
      ),
    ]);

    assert.equal(exits.length, 3);
    assert.equal(exits[2]?.willRestart, false);
    assert.equal(failures.length, 1);
    assert.equal(failures[0]?.exhausted, true);
  } finally {
    await srv.stop();
  }
});
