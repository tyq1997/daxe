/**
 * TAN-11039 [中转接入 A01] 旧客户端 SSE 兼容性实测。
 *
 * 全程使用临时 SQLite + 本地 mock 上游 + 本地 server：
 * - 不访问生产 43.142.98.233，不读写生产 .env / 数据库；
 * - 凭据在运行时随机生成，只在进程内使用，输出前统一脱敏；
 * - 退出时清理临时目录。
 *
 * 用法（仓库根目录）：node scripts/acceptance-tan11039.mjs
 * 证据输出：stdout + docs/acceptance/evidence/TAN-11039-dec04/sse-probe.txt
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const evidencePath = resolve(repoRoot, 'docs/acceptance/evidence/TAN-11039-dec04/sse-probe.txt');
const tmpRoot = mkdtempSync(join(repoRoot, '.tmp-tan11039-'));
const dbPath = join(tmpRoot, 'daex-test.db');
const masterKeyPath = join(tmpRoot, 'master.key');
const testToken = randomBytes(24).toString('hex');
const mockKey = `sk-mock-a01-${randomBytes(8).toString('hex')}`;
const lines = [];
const log = (line = '') => {
  lines.push(line);
  process.stdout.write(`${line}\n`);
};
const redact = (text) =>
  String(text)
    .split(testToken)
    .join('[REDACTED_TOKEN]')
    .split(mockKey)
    .join('[REDACTED_KEY]')
    .split(tmpRoot)
    .join('<TMP>');

let upstream;
let child;

async function freePort() {
  const probe = createServer();
  await new Promise((done) => probe.listen(0, '127.0.0.1', done));
  const port = probe.address().port;
  await new Promise((done) => probe.close(done));
  return port;
}

async function waitReady(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(800) });
      if (res.ok) return;
    } catch {
      // 服务尚未监听，继续轮询
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`本地 server 启动超时（${timeoutMs}ms）`);
}

try {
  // ---- 1. 临时数据库 + provider 配置（模拟上游，非真实平台） ----
  const { openDatabase, closeDatabase } = await import('../apps/server/src/db/client.ts');
  const { migrateDatabase } = await import('../apps/server/src/db/migrate.ts');
  const { SecretVault } = await import('../apps/server/src/modules/secrets/vault.ts');
  const { ProviderSettingsStore } = await import('../apps/server/src/modules/providers/settingsStore.ts');

  process.env['DAEX_MASTER_KEY_PATH'] = masterKeyPath;
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  new SecretVault(handle).create({ provider: 'openai', label: 'mock', secret: mockKey });
  new ProviderSettingsStore(handle).upsert('openai', {
    baseUrl: '', // 稍后填入 mock 上游地址
    model: 'mock-model',
    isDefault: true,
    status: 'ok',
  });
  closeDatabase(handle);

  // ---- 2. mock OpenAI 兼容上游（模拟，非真实模型服务） ----
  let capturedUpstream = null;
  let captureNext = false;
  const upstreamPort = await freePort();
  const chunk = (delta, finishReason = null, usage) => ({
    id: 'chatcmpl-upstream-mock',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'mock-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  });
  upstream = createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', async () => {
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (captureNext) {
        capturedUpstream = {
          method: req.method,
          url: req.url,
          contentType: req.headers['content-type'],
          authorization: '[REDACTED]',
          body,
        };
        captureNext = false;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      const frames = [
        chunk({ role: 'assistant', content: '' }),
        chunk({ content: 'SSE-' }),
        chunk({ content: 'OK' }),
        chunk({}, 'stop', { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 }),
      ];
      for (const frame of frames) {
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        await new Promise((r) => setTimeout(r, 40));
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((done) => upstream.listen(upstreamPort, '127.0.0.1', done));

  // 回填 mock 上游 baseUrl
  const handle2 = openDatabase(dbPath);
  new ProviderSettingsStore(handle2).upsert('openai', {
    baseUrl: `http://127.0.0.1:${upstreamPort}`,
  });
  closeDatabase(handle2);

  // ---- 3. 启动本地 Daxe server ----
  const serverPort = await freePort();
  const nodeVersion = process.version;
  child = spawn(process.execPath, ['apps/server/src/server.ts'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: String(serverPort),
      DAEX_DB_PATH: dbPath,
      DAEX_MASTER_KEY_PATH: masterKeyPath,
      AUTH_TOKEN: testToken,
      NODE_ENV: 'development',
      DAEX_CYCLE_LOOP: '0',
      DAEX_ALLOW_NO_AUTH: '',
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverStderr = '';
  child.stderr.on('data', (c) => {
    serverStderr += c.toString();
  });
  try {
    await waitReady(serverPort);
  } catch (error) {
    throw new Error(`${error.message}\nserver stderr（脱敏）: ${redact(serverStderr).slice(0, 1200)}`);
  }
  const base = `http://127.0.0.1:${serverPort}`;

  // ---- 4. 实测：旧客户端风格的 SSE 请求 ----
  const requestBody = {
    model: 'mock-model',
    messages: [{ role: 'user', content: 'TAN-11039 SSE probe' }],
    stream: true,
    // 旧客户端常见的额外字段，验证 passthrough 后是否被静默丢弃
    stream_options: { include_usage: false },
    temperature: 0.2,
    max_tokens: 64,
  };
  const t0 = Date.now();
  captureNext = true;
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-daex-token': testToken,
    },
    body: JSON.stringify(requestBody),
  });
  const responseHeaders = {
    status: res.status,
    'content-type': res.headers.get('content-type'),
    'x-daex-provider': res.headers.get('x-daex-provider'),
    'x-daex-model': res.headers.get('x-daex-model'),
    'x-daex-fallback': res.headers.get('x-daex-fallback'),
    'x-daex-routing-rule': res.headers.get('x-daex-routing-rule'),
  };
  const chunks = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).replace(/\r$/, '');
      buffer = buffer.slice(at + 1);
      if (line.length > 0) chunks.push({ atMs: Date.now() - t0, line });
    }
  }
  await reader.cancel().catch(() => undefined);

  // ---- 5. 附加探测：缺 token 401 / 匿名 GET /v1/models ----
  const unauthorized = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: 'x' }], stream: true }),
  });
  const unauthorizedBody = await unauthorized.text();
  const modelsRes = await fetch(`${base}/v1/models`);
  const modelsBody = await modelsRes.text();

  // 非流式直连分支的 GatewayError 是否被正确映射（历史上会落到 500）
  const badProviderRes = await fetch(`${base}/v1/chat/completions?provider=__missing__`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-daex-token': testToken },
    body: JSON.stringify({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    }),
  });
  const badProviderBody = await badProviderRes.text();

  // ---- 6. 输出脱敏证据 ----
  log('=== TAN-11039 旧客户端 SSE 实测证据（脱敏）===');
  log(`生成时间: ${new Date().toISOString()}`);
  log(`版本: package.json=0.2.2, node=${nodeVersion}, pnpm=10.34.9`);
  log(`基线: HEAD ${execGit(['rev-parse', 'HEAD'])} (${execGit(['rev-parse', '--abbrev-ref', 'HEAD'])})`);
  log('运行环境: 临时 SQLite（<TMP>/daex-test.db）+ 本地 mock 上游（模拟，非真实模型服务）+ 本地 server（127.0.0.1）');
  log('');
  log('--- 命令（等价形式，凭据已脱敏）---');
  log(`curl -N -i -X POST http://127.0.0.1:${serverPort}/v1/chat/completions \\`);
  log("  -H 'content-type: application/json' \\");
  log("  -H 'x-daex-token: [REDACTED_TOKEN]' \\");
  log(`  -d '${JSON.stringify(requestBody)}'`);
  log('');
  log('--- 上游实际收到的请求（证明字段白名单行为）---');
  log(redact(JSON.stringify(capturedUpstream, null, 2)));
  log('');
  log('--- 响应头 ---');
  log(redact(JSON.stringify(responseHeaders, null, 2)));
  log('');
  log('--- SSE 原始帧（逐行，含相对到达时间）---');
  for (const c of chunks) log(`[+${String(c.atMs).padStart(3, '0')}ms] ${redact(c.line)}`);
  log('');
  log('--- 附加探测 ---');
  log(`无 x-daex-token POST /v1/chat/completions -> ${unauthorized.status} ${redact(unauthorizedBody)}`);
  log(`匿名 GET /v1/models -> ${modelsRes.status} ${redact(modelsBody)}`);
  log(`非流式 ?provider=__missing__ -> ${badProviderRes.status} ${redact(badProviderBody)}`);
  if (serverStderr.trim()) log(`server stderr（脱敏）: ${redact(serverStderr.trim()).slice(0, 800)}`);
  log('');
  log('标注: 上游为本地 mock，属“模拟”证据；仅证明网关 SSE 字段/错误/鉴权行为，不代表任何真实平台已连通。');

  mkdirSync(resolve(evidencePath, '..'), { recursive: true });
  writeFileSync(evidencePath, `${lines.join('\n')}\n`, 'utf8');
} finally {
  if (child && !child.killed) child.kill('SIGTERM');
  if (upstream) await new Promise((done) => upstream.close(done)).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 300));
  rmSync(tmpRoot, { recursive: true, force: true });
}

function execGit(args) {
  // args 为字符串数组（execFileSync 不做 shell 分词）；仅记录分支/SHA，不输出配置或凭据。
  try {
    return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}
