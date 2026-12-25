import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { connect as netConnect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  classifyGenericWebChanges,
  classifyViteWebChanges,
  classifyViteWebFilePath,
  CompilerOutputParser,
  GenericWebAdapter,
  parseSafeCommandString,
  stripVitePortAndHostArgs,
  ViteWebAdapter,
} from './adapters/index.ts';
import {
  renderStudioBridgeScript,
  STUDIO_BRIDGE_REPORT_PATH,
  STUDIO_BRIDGE_SCRIPT_MARKER,
  STUDIO_BRIDGE_SCRIPT_PATH,
} from './bridge-script.ts';
import {
  DEFAULT_LOCAL_HOST,
  isPortAvailable,
  PortAllocator,
  waitForPortClosed,
} from './ports.ts';
import {
  injectBridgeIntoHtml,
  stripCspFrameAncestors,
  stripFrameBlockingHeaders,
  StudioPreviewProxy,
} from './preview-proxy.ts';
import { isPidAlive, killProcessTreeByPid } from './process-tree.ts';
import { StudioAdapterRegistry, type ExecutionContext, type StudioAdapter } from '@daex/studio-core';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { saveStudioDatabaseConfig } from './database.ts';
import { StudioRuntimeManager } from './runtime-manager.ts';
import {
  isSensitiveWorkspacePath,
  listWorkspaceTree,
  readWorkspaceFile,
  resolveStudioWorkspacePath,
  WorkspaceFileError,
  writeWorkspaceFile,
} from './workspace-files.ts';

function createTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟释放兜底
    }
  });
  return dir;
}

test('PortAllocator：并发分配无冲突、优先端口避让与释放回收', async () => {
  const allocator = new PortAllocator(DEFAULT_LOCAL_HOST);
  const occupied = createTcpServer();
  await new Promise<void>((resolve) => occupied.listen({ host: DEFAULT_LOCAL_HOST, port: 0 }, resolve));
  const occupiedAddr = occupied.address();
  assert.ok(occupiedAddr && typeof occupiedAddr !== 'string');
  const busyPort = occupiedAddr.port;

  try {
    assert.equal(await isPortAvailable(busyPort, DEFAULT_LOCAL_HOST), false);

    // 1. preferredPort 被占用时自动避让到其他空闲端口
    const fallback = await allocator.allocate({ preferredPort: busyPort });
    assert.notEqual(fallback, busyPort);
    assert.equal(allocator.isReserved(fallback), true);

    // 2. 并发申请 8 个端口互不重复
    const batch = await Promise.all(Array.from({ length: 8 }, () => allocator.allocate()));
    assert.equal(new Set(batch).size, 8);
    assert.equal(batch.includes(busyPort), false);
    assert.equal(batch.includes(fallback), false);

    // 3. 释放后再申请 preferredPort 可以命中
    allocator.release(fallback);
    const reused = await allocator.allocate({ preferredPort: fallback });
    assert.equal(reused, fallback);

    for (const p of batch) allocator.release(p);
    allocator.release(reused);
    assert.deepEqual(allocator.reservedPorts(), []);
  } finally {
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
  }
});

test('四级文件变更分类：L1_HMR / L2_RELOAD / L3_REINSTALL_RESTART / L4_FULL_BUILD', () => {
  assert.equal(classifyViteWebFilePath('src/App.tsx'), 'L1_HMR');
  assert.equal(classifyViteWebFilePath('src/styles/main.css'), 'L1_HMR');
  assert.equal(classifyViteWebFilePath('src/components/Button.jsx'), 'L1_HMR');
  assert.equal(classifyViteWebFilePath('public/logo.svg'), 'L1_HMR');

  assert.equal(classifyViteWebFilePath('vite.config.ts'), 'L2_RELOAD');
  assert.equal(classifyViteWebFilePath('vite.config.mjs'), 'L2_RELOAD');
  assert.equal(classifyViteWebFilePath('.env'), 'L2_RELOAD');
  assert.equal(classifyViteWebFilePath('.env.local'), 'L2_RELOAD');
  assert.equal(classifyViteWebFilePath('tsconfig.json'), 'L2_RELOAD');
  assert.equal(classifyViteWebFilePath('tailwind.config.ts'), 'L2_RELOAD');
  assert.equal(classifyViteWebFilePath('index.html'), 'L2_RELOAD');
  assert.equal(classifyViteWebFilePath('.daxe/project.yaml'), 'L2_RELOAD');

  assert.equal(classifyViteWebFilePath('package.json'), 'L3_REINSTALL_RESTART');
  assert.equal(classifyViteWebFilePath('pnpm-lock.yaml'), 'L3_REINSTALL_RESTART');
  assert.equal(classifyViteWebFilePath('package-lock.json'), 'L3_REINSTALL_RESTART');
  assert.equal(classifyViteWebFilePath('yarn.lock'), 'L3_REINSTALL_RESTART');
  assert.equal(classifyViteWebFilePath('bun.lockb'), 'L3_REINSTALL_RESTART');

  assert.equal(classifyViteWebFilePath('Dockerfile'), 'L4_FULL_BUILD');
  assert.equal(classifyViteWebFilePath('Cargo.toml'), 'L4_FULL_BUILD');
  assert.equal(classifyViteWebFilePath('assets/engine.wasm'), 'L4_FULL_BUILD');

  // 批量变更取最高级别
  assert.equal(
    classifyViteWebChanges([
      { path: 'src/App.tsx', kind: 'modify' },
      { path: 'src/index.css', kind: 'modify' },
    ]),
    'L1_HMR',
  );
  assert.equal(
    classifyViteWebChanges([
      { path: 'src/App.tsx', kind: 'modify' },
      { path: 'vite.config.ts', kind: 'modify' },
    ]),
    'L2_RELOAD',
  );
  assert.equal(
    classifyViteWebChanges([
      { path: 'src/App.tsx', kind: 'modify' },
      { path: 'vite.config.ts', kind: 'modify' },
      { path: 'package.json', kind: 'modify' },
    ]),
    'L3_REINSTALL_RESTART',
  );
  assert.equal(
    classifyViteWebChanges([
      { path: 'package.json', kind: 'modify' },
      { path: 'Dockerfile', kind: 'modify' },
    ]),
    'L4_FULL_BUILD',
  );

  // 静态目录模式下普通样式/脚本变更升级为 L2_RELOAD（触发整页刷新）
  assert.equal(
    classifyGenericWebChanges([{ path: 'styles.css', kind: 'modify' }], 'static'),
    'L2_RELOAD',
  );
  assert.equal(
    classifyGenericWebChanges([{ path: 'package.json', kind: 'modify' }], 'static'),
    'L3_REINSTALL_RESTART',
  );

  const viteAdapter = new ViteWebAdapter();
  const genericAdapter = new GenericWebAdapter();
  assert.equal(
    viteAdapter.classifyChange([{ path: 'src/Page.tsx', kind: 'modify' }]),
    'L1_HMR',
  );
  assert.equal(
    genericAdapter.classifyChange([{ path: 'package.json', kind: 'modify' }]),
    'L3_REINSTALL_RESTART',
  );
});

test('CompilerOutputParser：解析 TypeScript / Vite / esbuild / 打包错误并在 HMR 后清理', () => {
  const parser = new CompilerOutputParser({ projectRoot: 'C:\\proj', serviceId: 'web' });

  const ts1 = parser.feedLine('src/App.tsx(12,5): error TS2322: Type \'number\' is not assignable to type \'string\'.');
  assert.equal(ts1.diagnostic?.source, 'typescript');
  assert.equal(ts1.diagnostic?.code, 'TS2322');
  assert.equal(ts1.diagnostic?.file, 'src/App.tsx');
  assert.equal(ts1.diagnostic?.line, 12);
  assert.equal(ts1.diagnostic?.column, 5);

  const ts2 = parser.feedLine('src/main.ts:8:3 - warning TS6133: \'unused\' is declared but its value is never read.');
  assert.equal(ts2.diagnostic?.severity, 'warning');
  assert.equal(ts2.diagnostic?.code, 'TS6133');

  const pluginHeader = parser.feedLine('[plugin:vite:esbuild] Transform failed with 1 error:');
  assert.equal(pluginHeader.diagnostic, undefined);
  const esbuildLoc = parser.feedLine('C:\\proj\\src\\Broken.tsx:14:8: ERROR: Expected ";" but found "return"');
  assert.equal(esbuildLoc.diagnostic?.source, 'compiler');
  assert.equal(esbuildLoc.diagnostic?.file, 'src/Broken.tsx');
  assert.equal(esbuildLoc.diagnostic?.line, 14);
  assert.equal(esbuildLoc.diagnostic?.column, 8);

  const resolveErr = parser.feedLine('Failed to resolve import "./missing-mod" from "src/App.tsx". Does the file exist?');
  assert.equal(resolveErr.diagnostic?.source, 'bundler');
  assert.equal(resolveErr.diagnostic?.file, 'src/App.tsx');

  const resolvedWithTs = parser.feedLine('14:05:12 [vite] Internal server error: Transform failed with 1 error:');
  assert.equal(resolvedWithTs.diagnostic, undefined);
  const vite6Esbuild = parser.feedLine('C:\\proj\\src\\main.ts:3:22: ERROR: Unexpected end of file');
  assert.equal(vite6Esbuild.diagnostic?.source, 'compiler');
  assert.equal(vite6Esbuild.diagnostic?.file, 'src/main.ts');
  assert.equal(vite6Esbuild.diagnostic?.line, 3);

  const cleared = parser.feedLine('14:05:15 [vite] hmr update /src/App.tsx');
  assert.equal(cleared.clearCompilerErrors, true);
});

test('stripVitePortAndHostArgs：剥离用户自带 --port/-p/--host/--strictPort 并保留其他参数', () => {
  assert.deepEqual(
    stripVitePortAndHostArgs(['--port', '3000', '--host', '0.0.0.0', '--mode', 'staging']),
    ['--mode', 'staging'],
  );
  assert.deepEqual(
    stripVitePortAndHostArgs(['-p', '4173', '--host', '--open', '--strictPort']),
    ['--open'],
  );
  assert.deepEqual(
    stripVitePortAndHostArgs(['--port=5173', '-p=8080', '-p9000', '--host=localhost', '--config', 'vite.dev.ts']),
    ['--config', 'vite.dev.ts'],
  );
});

test('parseSafeCommandString：支持引号拆分并拦截 Shell 元字符', () => {
  assert.deepEqual(parseSafeCommandString('vite --port 5173 --host "127.0.0.1"'), {
    command: 'vite',
    args: ['--port', '5173', '--host', '127.0.0.1'],
  });
  assert.throws(() => parseSafeCommandString('npm run dev && whoami'), /元字符/);
  assert.throws(() => parseSafeCommandString('vite; rm -rf /'), /元字符/);
  assert.throws(() => parseSafeCommandString('vite --title "unclosed'), /未闭合/);
});

test('目录路径穿越防护、敏感文件拦截与安全文件树读取', (t) => {
  const root = createTempDir(t, 'daex-studio-fs-');
  mkdirSync(join(root, 'src', 'components'), { recursive: true });
  mkdirSync(join(root, '.daxe'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(join(root, '.git'), { recursive: true });

  writeFileSync(join(root, 'index.html'), '<h1>Hello Studio</h1>', 'utf8');
  writeFileSync(join(root, 'src', 'components', 'App.tsx'), 'export const App = () => null;', 'utf8');
  writeFileSync(join(root, '.daxe', 'project.yaml'), 'schemaVersion: 1\n', 'utf8');
  writeFileSync(join(root, '.env'), 'SECRET_KEY=top-secret', 'utf8');
  writeFileSync(join(root, '.env.example'), 'VITE_API_URL=http://localhost:5181', 'utf8');
  writeFileSync(join(root, 'private.key'), '-----BEGIN PRIVATE KEY-----', 'utf8');
  writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;', 'utf8');
  writeFileSync(join(root, '.git', 'config'), '[core]', 'utf8');
  writeFileSync(join(root, 'logo.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  // 1. 合法文件树：忽略 node_modules 和 .git，保留 .daxe 与 src
  const tree = listWorkspaceTree(root);
  const topNames = tree.entries.map((n) => n.name);
  assert.ok(topNames.includes('.daxe'));
  assert.ok(topNames.includes('src'));
  assert.ok(topNames.includes('index.html'));
  assert.equal(topNames.includes('node_modules'), false);
  assert.equal(topNames.includes('.git'), false);

  // 2. 合法文本文件读取
  const appFile = readWorkspaceFile(root, 'src/components/App.tsx');
  assert.equal(appFile.binary, false);
  assert.equal(appFile.truncated, false);
  assert.match(appFile.content ?? '', /export const App/);

  // 3. 允许读取 .env.example，拦截 .env / private.key / .git/config
  assert.equal(isSensitiveWorkspacePath('.env.example'), false);
  assert.equal(isSensitiveWorkspacePath('.env'), true);
  assert.equal(isSensitiveWorkspacePath('.env.production'), true);
  assert.equal(isSensitiveWorkspacePath('certs/server.pem'), true);
  const exampleEnv = readWorkspaceFile(root, '.env.example');
  assert.match(exampleEnv.content ?? '', /VITE_API_URL/);

  assert.throws(
    () => readWorkspaceFile(root, '.env'),
    (err: unknown) => err instanceof WorkspaceFileError && err.code === 'SENSITIVE_FILE' && err.statusCode === 403,
  );
  assert.throws(
    () => readWorkspaceFile(root, 'private.key'),
    (err: unknown) => err instanceof WorkspaceFileError && err.code === 'SENSITIVE_FILE',
  );
  assert.throws(
    () => readWorkspaceFile(root, '.git/config'),
    (err: unknown) => err instanceof WorkspaceFileError && err.code === 'SENSITIVE_FILE',
  );

  // 4. 路径穿越 / 绝对路径 / 盘符 / NUL 全部拦截
  for (const badPath of [
    '../outside.txt',
    'src/../../outside.txt',
    '/etc/passwd',
    'C:\\Windows\\win.ini',
    'src/App.tsx\0.txt',
  ]) {
    assert.throws(
      () => resolveStudioWorkspacePath(root, badPath),
      (err: unknown) =>
        err instanceof WorkspaceFileError &&
        (err.code === 'PATH_ESCAPE' || err.code === 'INVALID_PATH'),
      `应拦截非法路径: ${badPath}`,
    );
  }

  // 5. 二进制文件标记 binary=true 且 content=null
  const bin = readWorkspaceFile(root, 'logo.bin');
  assert.equal(bin.binary, true);
  assert.equal(bin.content, null);
});

test('Proxy 响应头剥离（X-Frame-Options / CSP frame-ancestors）与 HTML 脚本幂等注入', () => {
  assert.equal(
    stripCspFrameAncestors("default-src 'self'; frame-ancestors 'none'; img-src *"),
    "default-src 'self'; img-src *",
  );
  assert.equal(stripCspFrameAncestors("frame-ancestors 'self' https://example.com"), null);

  const cleaned = stripFrameBlockingHeaders(
    {
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'; script-src 'self'",
      'content-security-policy-report-only': "frame-ancestors 'self'",
      location: 'http://127.0.0.1:5173/dashboard',
      'content-type': 'text/html; charset=utf-8',
    },
    {
      upstreamOrigin: 'http://127.0.0.1:5173',
      proxyOrigin: 'http://127.0.0.1:6123',
    },
  );
  assert.equal(cleaned['x-frame-options'], undefined);
  assert.equal(cleaned['content-security-policy'], "default-src 'self'; script-src 'self'");
  assert.equal(cleaned['content-security-policy-report-only'], undefined);
  assert.equal(cleaned['location'], 'http://127.0.0.1:6123/dashboard');

  const nonce = 'nonce-0123456789abcdef';
  const sourceHtml = '<!doctype html><html><head><title>Demo</title></head><body>Hi</body></html>';
  const injected = injectBridgeIntoHtml(sourceHtml, nonce);
  assert.ok(injected.includes(`${STUDIO_BRIDGE_SCRIPT_PATH}?nonce=${nonce}`));
  assert.ok(injected.includes(STUDIO_BRIDGE_SCRIPT_MARKER));
  assert.ok(injected.indexOf(STUDIO_BRIDGE_SCRIPT_PATH) < injected.indexOf('<title>Demo</title>'));

  // 幂等：重复注入不会出现第二份 script 标签
  const injectedTwice = injectBridgeIntoHtml(injected, nonce);
  assert.equal(injectedTwice, injected);

  // 无 <head> 标签也能注入
  const bare = injectBridgeIntoHtml('<div>bare</div>', nonce);
  assert.ok(bare.startsWith('<script '));

  // Bridge 脚本隔离约束：严禁接触主应用 localStorage['daex.token'] 或 window.daexDesktop
  const scriptText = renderStudioBridgeScript({ nonce });
  assert.equal(scriptText.includes('daex.token'), false);
  assert.equal(scriptText.includes('daexDesktop'), false);
  assert.ok(scriptText.includes('bridge:ready'));
  assert.ok(scriptText.includes('nav:changed'));
  assert.ok(scriptText.includes('hmr:update'));
  assert.ok(scriptText.includes('unhandledrejection'));
  assert.ok(scriptText.includes('console:error'));
  assert.ok(scriptText.includes('network:error'));
});

test('StudioPreviewProxy：实测 HTTP 转发、头剥离、Bridge 注入、nonce 校验、令牌隔离与 WebSocket 穿透', async () => {
  const receivedHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const upstreamHtml = '<!doctype html><html><head><title>Upstream</title></head><body>OK</body></html>';

  const upstream = createHttpServer((req, res) => {
    receivedHeaders.push(req.headers);
    if (req.url === '/style.css') {
      res.writeHead(200, { 'content-type': 'text/css', 'x-frame-options': 'SAMEORIGIN' });
      res.end('body { color: black; }');
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
    });
    res.end(upstreamHtml);
  });

  // 上游支持原生 HTTP Upgrade（模拟 Vite HMR WebSocket 握手与双向透传）
  const upgradeSockets = new Set<Duplex>();
  upstream.on('upgrade', (req, socket) => {
    upgradeSockets.add(socket);
    socket.once('close', () => upgradeSockets.delete(socket));
    socket.on('error', () => {
      socket.destroy();
    });
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );
    socket.on('data', (chunk) => {
      // 原样回声，证明全双工 TCP 隧道建立成功
      socket.write(chunk);
    });
  });

  await new Promise<void>((resolve) => upstream.listen({ host: DEFAULT_LOCAL_HOST, port: 0 }, resolve));
  const addr = upstream.address();
  assert.ok(addr && typeof addr !== 'string');

  const nonce = 'test-session-nonce-12345678';
  const bridgeMessages: unknown[] = [];
  const proxy = new StudioPreviewProxy({
    sessionId: 'sess-proxy-test',
    upstreamPort: addr.port,
    sessionNonce: nonce,
    onBridgeMessage: (msg) => bridgeMessages.push(msg),
  });

  const { proxyPort, proxyUrl } = await proxy.start();
  try {
    // 1. HTML 响应：剥离 X-Frame-Options / frame-ancestors，动态注入 Bridge，且过滤 x-daex-token
    const htmlRes = await fetch(`${proxyUrl}/`, {
      headers: { 'x-daex-token': 'super-secret-dashboard-token' },
    });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-frame-options'), null);
    assert.equal(htmlRes.headers.get('content-security-policy'), "default-src 'self'");
    const htmlBody = await htmlRes.text();
    assert.ok(htmlBody.includes(`${STUDIO_BRIDGE_SCRIPT_PATH}?nonce=${nonce}`));
    assert.equal(receivedHeaders[0]?.['x-daex-token'], undefined, '严禁将主壳 x-daex-token 泄露给预览上游');

    // 2. 非 HTML 响应不注入脚本，但仍剥离 X-Frame-Options
    const cssRes = await fetch(`${proxyUrl}/style.css`);
    assert.equal(cssRes.status, 200);
    assert.equal(cssRes.headers.get('x-frame-options'), null);
    assert.equal(await cssRes.text(), 'body { color: black; }');

    // 3. Bridge 脚本接口校验 nonce
    const badScript = await fetch(`${proxyUrl}${STUDIO_BRIDGE_SCRIPT_PATH}?nonce=wrong-nonce-1234`);
    assert.equal(badScript.status, 403);
    await badScript.text();
    const okScript = await fetch(`${proxyUrl}${STUDIO_BRIDGE_SCRIPT_PATH}?nonce=${nonce}`);
    assert.equal(okScript.status, 200);
    assert.match(okScript.headers.get('content-type') ?? '', /javascript/);
    assert.ok((await okScript.text()).includes('__DAXE_STUDIO_BRIDGE_INIT__'));

    // 4. Bridge 上报接口校验 nonce 并回调
    const badReport = await fetch(`${proxyUrl}${STUDIO_BRIDGE_REPORT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'daxe-studio',
        version: 1,
        nonce: 'wrong-nonce-999999',
        type: 'console:error',
        payload: { level: 'error', message: 'boom', timestamp: new Date().toISOString() },
      }),
    });
    assert.equal(badReport.status, 403);
    await badReport.text();

    const okReport = await fetch(`${proxyUrl}${STUDIO_BRIDGE_REPORT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'daxe-studio',
        version: 1,
        nonce,
        type: 'console:error',
        payload: { level: 'error', message: 'real runtime console error', timestamp: new Date().toISOString() },
      }),
    });
    assert.equal(okReport.status, 200);
    await okReport.text();
    assert.equal(bridgeMessages.length, 1);

    // 5. WebSocket Upgrade 穿透测试
    const wsPayload = await new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host: DEFAULT_LOCAL_HOST, port: proxyPort });
      let buf = '';
      let upgraded = false;
      sock.once('connect', () => {
        sock.write(
          [
            'GET /__hmr HTTP/1.1',
            `Host: ${DEFAULT_LOCAL_HOST}:${proxyPort}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version: 13',
            'Sec-WebSocket-Protocol: vite-hmr',
            '',
            '',
          ].join('\r\n'),
        );
      });
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (!upgraded && buf.includes('\r\n\r\n')) {
          upgraded = true;
          assert.ok(buf.startsWith('HTTP/1.1 101'));
          sock.write('PING_HMR_FRAME');
          return;
        }
        if (upgraded && buf.includes('PING_HMR_FRAME')) {
          sock.destroy();
          resolve(buf);
        }
      });
      sock.once('error', reject);
      setTimeout(() => {
        sock.destroy();
        reject(new Error('WebSocket upgrade 穿透超时'));
      }, 4_000).unref();
    });
    assert.ok(wsPayload.includes('PING_HMR_FRAME'));
  } finally {
    await proxy.stop();
    for (const s of upgradeSockets) s.destroy();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }

  assert.equal(await waitForPortClosed(proxyPort, { timeoutMs: 3_000 }), true);
});

test('ProcessTree：killProcessTreeByPid 彻底清理父子两层 Node 进程树无残留', async (t) => {
  const dir = createTempDir(t, 'daex-studio-proc-');
  const grandchildPidFile = join(dir, 'grandchild.pid');
  const childScript = join(dir, 'parent.mjs');

  writeFileSync(
    childScript,
    `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore',
  windowsHide: true,
});
writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid), 'utf8');
setInterval(() => {}, 1000);
`,
    'utf8',
  );

  const child = spawn(process.execPath, [childScript], {
    stdio: 'ignore',
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  assert.ok(child.pid, '父测试进程应有 PID');
  const parentPid = child.pid;

  let grandchildPid = 0;
  try {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        const text = readFileSync(grandchildPidFile, 'utf8').trim();
        const parsed = Number.parseInt(text, 10);
        if (Number.isInteger(parsed) && parsed > 0) {
          grandchildPid = parsed;
          break;
        }
      } catch {
        // 等待子进程写入孙进程 PID
      }
      await delay(50);
    }
    assert.ok(grandchildPid > 0, '孙进程应已启动并写入 PID');
    assert.equal(isPidAlive(parentPid), true);
    assert.equal(isPidAlive(grandchildPid), true);

    const res = await killProcessTreeByPid(parentPid, { graceMs: 100, waitTimeoutMs: 5_000 });
    assert.equal(res.exited, true);

    // 给系统短暂时间回收进程表
    const waitDead = Date.now() + 3_000;
    while ((isPidAlive(parentPid) || isPidAlive(grandchildPid)) && Date.now() < waitDead) {
      await delay(50);
    }
    assert.equal(isPidAlive(parentPid), false, '父进程必须退出');
    assert.equal(isPidAlive(grandchildPid), false, '孙进程树必须一并终止，零孤儿残留');
  } finally {
    if (isPidAlive(parentPid)) await killProcessTreeByPid(parentPid, { force: true });
    if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
      await killProcessTreeByPid(grandchildPid, { force: true });
    }
  }
});

test('StudioRuntimeManager injects resolvedEnv from database config and reloads active session on switch', async (t) => {
  const dir = createTempDir(t, 'daex-studio-env-sync-');
  const ws = join(dir, 'project');
  mkdirSync(join(ws, '.daxe'), { recursive: true });
  writeFileSync(join(ws, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8');
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);

  const startedEnvs: Array<Record<string, string>> = [];
  const reloadedEnvs: Array<Record<string, string>> = [];
  const stubServer = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>stub</body></html>');
  });
  await new Promise<void>((resolve) => stubServer.listen(0, DEFAULT_LOCAL_HOST, () => resolve()));
  const stubAddr = stubServer.address();
  assert.ok(stubAddr && typeof stubAddr !== 'string');

  const registry = new StudioAdapterRegistry();
  const fakeAdapter: StudioAdapter = {
    id: 'generic-web',
    name: 'Fake Generic Web',
    description: 'test stub',
    projectTypes: ['web'],
    previewKind: 'web',
    async detect() {
      return { matched: true, confidence: 1 };
    },
    classifyChange() {
      return 'L2_RELOAD';
    },
    async start(ctx: ExecutionContext) {
      startedEnvs.push({ ...(ctx.resolvedEnv ?? {}) });
      return {
        phase: 'ready',
        pid: null,
        upstreamPort: stubAddr.port,
        previewTarget: {
          kind: 'web',
          sessionId: ctx.sessionId,
          serviceId: ctx.serviceId,
          url: `http://${DEFAULT_LOCAL_HOST}:${ctx.proxyPort ?? stubAddr.port}`,
          upstreamUrl: `http://${DEFAULT_LOCAL_HOST}:${stubAddr.port}`,
          upstreamPort: stubAddr.port,
          route: '/',
          capabilities: {
            supportsInspector: true,
            supportsScreenshot: true,
            supportsHmr: false,
            supportsViewportSwitch: true,
            supportsAnnotations: true,
          },
        },
      };
    },
    async stop() {},
    async reload(ctx: ExecutionContext) {
      reloadedEnvs.push({ ...(ctx.resolvedEnv ?? {}) });
    },
    async getStatus(sessionId: string) {
      return {
        sessionId,
        serviceId: 'web',
        phase: 'ready',
        previewTarget: null,
        pid: null,
        startedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
        errorCount: 0,
        warningCount: 0,
      };
    },
    async getDiagnostics() {
      return [];
    },
  };
  registry.register(fakeAdapter);

  const manager = new StudioRuntimeManager({
    handle,
    registry,
    idleSweepIntervalMs: 0,
  });

  t.after(async () => {
    await manager.close();
    stubServer.closeAllConnections?.();
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    closeDatabase(handle);
  });

  const project = await manager.registerProject({
    workspacePath: ws,
    name: 'Env Sync Test',
    adapterId: 'generic-web',
    upsert: true,
  });

  // Start in default test mode
  const started = await manager.startSession(project.id);
  assert.equal(startedEnvs.length, 1);
  assert.equal(startedEnvs[0]?.['DAXE_STUDIO_DB_TARGET'], 'test');
  assert.equal(startedEnvs[0]?.['API_TARGET'], undefined);

  // Saving unchanged env does not reload
  const noChange = await manager.syncDatabaseEnvForProject(project.id);
  assert.equal(noChange.skipped, true);
  assert.equal(reloadedEnvs.length, 0);

  // Switching to production triggers L2_RELOAD with production API_TARGET
  saveStudioDatabaseConfig(ws, {
    activeTarget: 'production',
    production: {
      engine: 'ssh_sqlite',
      label: '生产',
      sshHost: '43.142.98.233',
      sshUsername: 'root',
      sqlitePath: '/opt/daxe/data/daex.db',
      apiUrl: 'https://admin.daxe.online',
    },
  });
  const prodSync = await manager.syncDatabaseEnvForProject(project.id);
  assert.deepEqual(prodSync.reloadedSessionIds, [started.session.id]);
  assert.equal(reloadedEnvs.length, 1);
  assert.equal(reloadedEnvs[0]?.['DAXE_STUDIO_DB_TARGET'], 'production');
  assert.equal(reloadedEnvs[0]?.['API_TARGET'], 'https://admin.daxe.online');

  // Switching back to test reloads without API_TARGET
  saveStudioDatabaseConfig(ws, { activeTarget: 'test' });
  const testSync = await manager.syncDatabaseEnvForProject(project.id);
  assert.deepEqual(testSync.reloadedSessionIds, [started.session.id]);
  assert.equal(reloadedEnvs.length, 2);
  assert.equal(reloadedEnvs[1]?.['DAXE_STUDIO_DB_TARGET'], 'test');
  assert.equal(reloadedEnvs[1]?.['API_TARGET'], undefined);
});

test('writeWorkspaceFile saves UTF-8 content inside root and blocks traversal, sensitive files, and directories', (t) => {
  const dir = createTempDir(t, 'daex-studio-write-file-');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');

  const updated = writeWorkspaceFile(dir, 'src/app.ts', 'export const v = 2;\n');
  assert.equal(updated.path, 'src/app.ts');
  assert.equal(updated.content, 'export const v = 2;\n');
  assert.equal(updated.binary, false);
  assert.equal(updated.truncated, false);
  assert.equal(readFileSync(join(dir, 'src', 'app.ts'), 'utf8'), 'export const v = 2;\n');

  const created = writeWorkspaceFile(dir, 'src/new-file.ts', 'export const created = true;\n');
  assert.equal(created.path, 'src/new-file.ts');
  assert.equal(readFileSync(join(dir, 'src', 'new-file.ts'), 'utf8'), 'export const created = true;\n');

  assert.throws(
    () => writeWorkspaceFile(dir, '../escape.txt', 'bad'),
    (err: unknown) => err instanceof WorkspaceFileError && err.code === 'PATH_ESCAPE',
  );
  assert.throws(
    () => writeWorkspaceFile(dir, '.env', 'SECRET=1'),
    (err: unknown) => err instanceof WorkspaceFileError && err.code === 'SENSITIVE_FILE',
  );
  assert.throws(
    () => writeWorkspaceFile(dir, 'private.key', 'KEY'),
    (err: unknown) => err instanceof WorkspaceFileError && err.code === 'SENSITIVE_FILE',
  );
  assert.throws(
    () => writeWorkspaceFile(dir, 'src', 'oops'),
    (err: unknown) => err instanceof WorkspaceFileError && err.code === 'IS_DIRECTORY',
  );
});
