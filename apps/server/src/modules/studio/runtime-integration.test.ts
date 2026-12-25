import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { STUDIO_BRIDGE_REPORT_PATH, STUDIO_BRIDGE_SCRIPT_PATH } from './bridge-script.ts';
import { DEFAULT_LOCAL_HOST, waitForPortClosed } from './ports.ts';
import { isPidAlive } from './process-tree.ts';
import { StudioScreenshotService } from './screenshot.ts';
import { StudioScreenshotAssetStore } from './screenshot-assets.ts';
import { TINY_PNG } from './screenshot-test-helpers.ts';
import { StudioRuntimeManager } from './runtime-manager.ts';

const OPEN_ENV = { DAEX_ALLOW_NO_AUTH: '1', LOG_LEVEL: 'silent' };
const REPO_NODE_MODULES = resolve(import.meta.dirname, '../../../../../node_modules');

function createTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
      // Windows 临时目录句柄延迟
    }
  });
  return dir;
}

/**
 * 构造基于真实 `vite` 依赖的临时 Vite 项目（通过 junction/symlink 复用工作区 `node_modules`，零网络依赖）。
 */
function createRealTempViteProject(
  t: TestContext,
  options: {
    title?: string;
    devScript?: string;
    installCommand?: string;
  } = {},
): {
  dir: string;
  mainTsPath: string;
  indexHtmlPath: string;
  originalHtml: string;
} {
  const title = options.title ?? 'Real Vite Studio App';
  const devScript = options.devScript ?? 'vite';
  const dir = createTempDir(t, 'daex-studio-real-vite-');
  const mainTsPath = join(dir, 'src', 'main.ts');
  const indexHtmlPath = join(dir, 'index.html');

  const originalHtml = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>
  </head>
  <body>
    <div id="app">Hello ${title}</div>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
`;

  mkdirSync(join(dir, 'src'), { recursive: true });
  assert.ok(
    existsSync(join(REPO_NODE_MODULES, 'vite', 'bin', 'vite.js')),
    '工作区 node_modules 必须安装真实 vite 依赖',
  );
  symlinkSync(
    REPO_NODE_MODULES,
    join(dir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'temp-real-vite-fixture',
        private: true,
        type: 'module',
        scripts: { dev: devScript, build: 'vite build' },
        devDependencies: { vite: '^6.3.5' },
      },
      null,
      2,
    ),
    'utf8',
  );

  // 显式在真实 Vite server 上设置 X-Frame-Options 和 CSP frame-ancestors，验证 Proxy 自动剥离
  writeFileSync(
    join(dir, 'vite.config.mjs'),
    `export default {
  server: {
    headers: {
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    },
  },
};
`,
    'utf8',
  );

  writeFileSync(indexHtmlPath, originalHtml, 'utf8');
  writeFileSync(mainTsPath, `export const greeting = 'hello studio';\nconsole.log(greeting);\n`, 'utf8');

  if (options.installCommand) {
    mkdirSync(join(dir, '.daxe'), { recursive: true });
    writeFileSync(
      join(dir, '.daxe', 'project.yaml'),
      `schemaVersion: 1
project:
  name: '${title}'
  type: 'web'
services:
  - id: 'web'
    role: 'frontend'
    adapter: 'vite-web'
    cwd: '.'
    packageManager: 'pnpm'
    commands:
      dev: '${devScript}'
      install: '${options.installCommand}'
preview:
  kind: 'web'
  defaultServiceId: 'web'
`,
      'utf8',
    );
  }

  return { dir, mainTsPath, indexHtmlPath, originalHtml };
}

interface SseCollector {
  events: Array<{ event: string; data: unknown }>;
  close: () => void;
  waitFor: (
    predicate: (ev: { event: string; data: unknown }) => boolean,
    timeoutMs?: number,
  ) => Promise<{ event: string; data: unknown }>;
}

/** 建立真实 HTTP SSE 订阅，收集命名事件。 */
async function openSseStream(url: string): Promise<SseCollector> {
  const controller = new AbortController();
  const events: Array<{ event: string; data: unknown }> = [];
  const waiters: Array<{
    predicate: (ev: { event: string; data: unknown }) => boolean;
    resolve: (ev: { event: string; data: unknown }) => void;
  }> = [];

  const response = await fetch(url, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.ok(response.body);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  (async () => {
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const rawLine of frame.split('\n')) {
            const line = rawLine.trimEnd();
            if (!line || line.startsWith(':')) continue;
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length === 0) continue;
          let parsed: unknown = dataLines.join('\n');
          try {
            parsed = JSON.parse(parsed as string);
          } catch {
            // 保持原文本
          }
          const ev = { event: eventName, data: parsed };
          events.push(ev);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i]!.predicate(ev)) {
              const matched = waiters.splice(i, 1)[0]!;
              matched.resolve(ev);
            }
          }
        }
      }
    } catch {
      // 关闭连接中止读取属于预期
    }
  })();

  return {
    events,
    close: () => {
      controller.abort();
      void reader.cancel().catch(() => undefined);
    },
    waitFor: (predicate, timeoutMs = 8_000) => {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolveDone, rejectDone) => {
        const timer = setTimeout(() => {
          rejectDone(new Error(`等待 SSE 事件超时（已收到 ${events.map((e) => e.event).join(', ')}）`));
        }, timeoutMs);
        timer.unref?.();
        waiters.push({
          predicate,
          resolve: (ev) => {
            clearTimeout(timer);
            resolveDone(ev);
          },
        });
      });
    },
  };
}

/** 连接真实 Vite HMR WebSocket（经由代理端口），等待指定消息。 */
function connectViteHmrWs(proxyPort: number): Promise<{
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  waitForType: (type: string, timeoutMs?: number) => Promise<Record<string, unknown>>;
  close: () => void;
}> {
  return new Promise((resolveConn, rejectConn) => {
    const ws = new WebSocket(`ws://${DEFAULT_LOCAL_HOST}:${proxyPort}/`, 'vite-hmr');
    const messages: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      type: string;
      resolve: (msg: Record<string, unknown>) => void;
    }> = [];

    ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        messages.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!.type === parsed['type']) {
            const matched = waiters.splice(i, 1)[0]!;
            matched.resolve(parsed);
          }
        }
      } catch {
        // 忽略非 JSON 帧
      }
    });

    const openTimer = setTimeout(() => {
      ws.terminate();
      rejectConn(new Error('连接 Vite HMR WebSocket 超时'));
    }, 5_000);
    openTimer.unref?.();

    ws.once('open', () => {
      clearTimeout(openTimer);
      resolveConn({
        ws,
        messages,
        waitForType: (type, timeoutMs = 6_000) => {
          const hit = messages.find((m) => m['type'] === type);
          if (hit) return Promise.resolve(hit);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              rej(new Error(`等待 Vite HMR "${type}" 帧超时（已收到 ${messages.map((m) => String(m['type'])).join(', ')}）`));
            }, timeoutMs);
            timer.unref?.();
            waiters.push({
              type,
              resolve: (msg) => {
                clearTimeout(timer);
                res(msg);
              },
            });
          });
        },
        close: () => {
          try {
            ws.terminate();
          } catch {
            // 忽略
          }
        },
      });
    });

    ws.once('error', (err) => {
      clearTimeout(openTimer);
      rejectConn(err);
    });
  });
}

test('集成测试：静态 HTML 目录 start → classify=L2_RELOAD → 代理 Bridge 注入 → 运行时错误汇总与 SSE → stop 释放端口', async (t) => {
  const staticDir = createTempDir(t, 'daex-studio-static-');
  const dbDir = createTempDir(t, 'daex-studio-db-');
  const dbPath = join(dbDir, 'daex.db');

  const originalHtml = '<!doctype html><html><head><title>Static Site</title></head><body><h1>Static</h1></body></html>';
  writeFileSync(join(staticDir, 'index.html'), originalHtml, 'utf8');
  writeFileSync(join(staticDir, 'styles.css'), 'h1 { color: #111; }', 'utf8');
  writeFileSync(join(staticDir, '.env'), 'API_KEY=must-not-leak', 'utf8');

  const app = buildApp({
    env: { ...OPEN_ENV, DAEX_DB_PATH: dbPath },
    studio: { idleSweepIntervalMs: 0 },
  });
  const baseUrl = await app.listen({ host: DEFAULT_LOCAL_HOST, port: 0 });
  let sse: SseCollector | null = null;

  try {
    // 1. 注册项目并验证静态目录未启动前 classify-changes 正确返回 L2_RELOAD（不误判为 L1_HMR）
    const regRes = await fetch(`${baseUrl}/api/studio/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspacePath: staticDir, name: 'My Static Site' }),
    });
    assert.equal(regRes.status, 201);
    const project = (await regRes.json()) as { id: string; adapterId: string; projectType: string };
    assert.equal(project.adapterId, 'generic-web');
    assert.equal(project.projectType, 'web');

    const preClassifyRes = await fetch(`${baseUrl}/api/studio/projects/${project.id}/classify-changes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ changes: [{ path: 'styles.css', kind: 'modify' }] }),
    });
    assert.equal(preClassifyRes.status, 200);
    assert.equal(((await preClassifyRes.json()) as { level: string }).level, 'L2_RELOAD');

    // 文件树、只读内容与路径穿越/敏感文件拦截
    const treeRes = await fetch(`${baseUrl}/api/studio/projects/${project.id}/files`);
    assert.equal(treeRes.status, 200);
    const tree = (await treeRes.json()) as { entries: Array<{ name: string }> };
    assert.ok(tree.entries.some((e) => e.name === 'index.html'));

    const contentRes = await fetch(
      `${baseUrl}/api/studio/projects/${project.id}/files/content?path=index.html`,
    );
    assert.equal(contentRes.status, 200);
    assert.equal(((await contentRes.json()) as { content: string }).content, originalHtml);

    const escapeRes = await fetch(
      `${baseUrl}/api/studio/projects/${project.id}/files/content?path=../outside.txt`,
    );
    assert.equal(escapeRes.status, 403);
    const envRes = await fetch(
      `${baseUrl}/api/studio/projects/${project.id}/files/content?path=.env`,
    );
    assert.equal(envRes.status, 403);

    // 2. 启动预览会话，启动后再校验 classify-changes 仍返回 L2_RELOAD
    const startRes = await fetch(`${baseUrl}/api/studio/projects/${project.id}/sessions/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 201);
    const started = (await startRes.json()) as {
      session: { id: string; phase: string; upstreamPort: number; proxyPort: number; sessionNonce: string };
      previewTarget: { url: string; proxyPort: number; upstreamPort: number };
    };
    assert.equal(started.session.phase, 'ready');
    assert.notEqual(started.session.proxyPort, started.session.upstreamPort);

    const postClassifyRes = await fetch(`${baseUrl}/api/studio/projects/${project.id}/classify-changes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ changes: [{ path: 'styles.css', kind: 'modify' }] }),
    });
    assert.equal(postClassifyRes.status, 200);
    assert.equal(((await postClassifyRes.json()) as { level: string }).level, 'L2_RELOAD');

    // 3. 订阅 SSE 实时事件流
    sse = await openSseStream(`${baseUrl}/api/studio/sessions/${started.session.id}/events`);
    await sse.waitFor((ev) => ev.event === 'studio.snapshot');

    // 4. 请求代理 URL 验证 Bridge 注入且磁盘 index.html 未被修改
    const previewRes = await fetch(`${started.previewTarget.url}/`);
    assert.equal(previewRes.status, 200);
    const html = await previewRes.text();
    assert.ok(html.includes(`${STUDIO_BRIDGE_SCRIPT_PATH}?nonce=${started.session.sessionNonce}`));
    assert.equal(readFileSync(join(staticDir, 'index.html'), 'utf8'), originalHtml);

    // 5. 通过代理上报浏览器运行期报错 + 控制台错误 + 失败网络请求，验证诊断接口与 SSE 实时聚合
    const nowIso = new Date().toISOString();
    for (const msg of [
      {
        channel: 'daxe-studio',
        version: 1,
        nonce: started.session.sessionNonce,
        type: 'runtime:error',
        payload: {
          diagnostic: {
            source: 'runtime',
            severity: 'error',
            message: 'ReferenceError: foo is not defined',
            file: 'index.html',
            line: 9,
            timestamp: nowIso,
            count: 1,
          },
        },
      },
      {
        channel: 'daxe-studio',
        version: 1,
        nonce: started.session.sessionNonce,
        type: 'console:error',
        payload: { level: 'error', message: 'Hydration mismatch', timestamp: nowIso },
      },
      {
        channel: 'daxe-studio',
        version: 1,
        nonce: started.session.sessionNonce,
        type: 'network:error',
        payload: {
          method: 'GET',
          url: '/api/missing',
          status: 500,
          message: 'HTTP 500 Internal Server Error',
          timestamp: nowIso,
        },
      },
    ]) {
      const reportRes = await fetch(`${started.previewTarget.url}${STUDIO_BRIDGE_REPORT_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(msg),
      });
      assert.equal(reportRes.status, 200);
      await reportRes.text();
    }

    await sse.waitFor(
      (ev) =>
        ev.event === 'studio.diagnostic' &&
        (ev.data as { diagnostic?: { source?: string } })?.diagnostic?.source === 'network',
    );

    const diagRes = await fetch(
      `${baseUrl}/api/studio/sessions/${started.session.id}/diagnostics`,
    );
    assert.equal(diagRes.status, 200);
    const diag = (await diagRes.json()) as {
      errorCount: number;
      items: Array<{ source: string; message: string; httpStatus?: number }>;
    };
    assert.equal(diag.errorCount, 3);
    assert.ok(diag.items.some((d) => d.source === 'runtime' && d.message.includes('foo is not defined')));
    assert.ok(diag.items.some((d) => d.source === 'console' && d.message.includes('Hydration mismatch')));
    assert.ok(diag.items.some((d) => d.source === 'network' && d.httpStatus === 500));

    // 6. 停止会话并验证双端口彻底释放
    const stopRes = await fetch(`${baseUrl}/api/studio/sessions/${started.session.id}/stop`, {
      method: 'POST',
    });
    assert.equal(stopRes.status, 200);
    const stopped = (await stopRes.json()) as { session: { phase: string } };
    assert.equal(stopped.session.phase, 'stopped');

    assert.equal(await waitForPortClosed(started.session.proxyPort, { timeoutMs: 4_000 }), true);
    assert.equal(await waitForPortClosed(started.session.upstreamPort, { timeoutMs: 4_000 }), true);

    // 7. 删除 Studio 项目记录不删除磁盘源码
    const delRes = await fetch(`${baseUrl}/api/studio/projects/${project.id}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 204);
    assert.equal(readFileSync(join(staticDir, 'index.html'), 'utf8'), originalHtml);
  } finally {
    sse?.close();
    await app.close();
  }
});

test('集成测试：真实 Vite 6 项目 start → Bridge 注入 + 真实 WS HMR 穿透 → 真实编译错误/运行时错误汇总 → stop 进程树与端口零残留', async (t) => {
  // 回归覆盖阻塞 ①：scripts.dev 自带 --port 43999 --host 0.0.0.0 时必须覆盖为分配端口，绝不超时
  const viteFixture = createRealTempViteProject(t, {
    title: 'Real Vite 6 Integration',
    devScript: 'vite --port 43999 --host 0.0.0.0',
  });
  const dbDir = createTempDir(t, 'daex-studio-real-vite-db-');
  const dbPath = join(dbDir, 'daex.db');

  const app = buildApp({
    env: { ...OPEN_ENV, DAEX_DB_PATH: dbPath },
    studio: { idleSweepIntervalMs: 0 },
  });
  const baseUrl = await app.listen({ host: DEFAULT_LOCAL_HOST, port: 0 });
  let sse: SseCollector | null = null;
  let hmrWs: Awaited<ReturnType<typeof connectViteHmrWs>> | null = null;

  try {
    // 1. 注册真实 Vite 项目（自动识别 vite-web）
    const regRes = await fetch(`${baseUrl}/api/studio/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspacePath: viteFixture.dir, name: 'Real Vite 6 Integration' }),
    });
    assert.equal(regRes.status, 201);
    const project = (await regRes.json()) as { id: string; adapterId: string };
    assert.equal(project.adapterId, 'vite-web');

    // 2. 启动真实 Vite 会话（验证即使 scripts.dev 带 --port 43999 仍按自动分配端口秒级就绪）
    const startRes = await fetch(`${baseUrl}/api/studio/projects/${project.id}/sessions/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 201);
    const started = (await startRes.json()) as {
      session: {
        id: string;
        phase: string;
        pid: number;
        upstreamPort: number;
        proxyPort: number;
        sessionNonce: string;
      };
      previewTarget: { url: string; capabilities: { supportsHmr: boolean } };
    };
    assert.equal(started.session.phase, 'ready');
    assert.ok(started.session.pid > 0);
    assert.notEqual(started.session.upstreamPort, 43999, '必须覆盖 scripts.dev 中的硬编码端口');
    assert.equal(started.previewTarget.capabilities.supportsHmr, true);
    assert.equal(isPidAlive(started.session.pid), true);

    // 3. 订阅 SSE
    sse = await openSseStream(`${baseUrl}/api/studio/sessions/${started.session.id}/events`);
    await sse.waitFor((ev) => ev.event === 'studio.snapshot');

    // 4. 请求代理 URL 验证真实 Vite /@vite/client + Bridge 注入 + 头剥离 + 磁盘源码零修改
    const htmlRes = await fetch(`${started.previewTarget.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-frame-options'), null);
    assert.equal(htmlRes.headers.get('content-security-policy'), "default-src 'self' 'unsafe-inline'");
    const html = await htmlRes.text();
    assert.ok(html.includes('/@vite/client'), '应为真实 Vite 渲染输出（包含 /@vite/client）');
    assert.ok(html.includes(`${STUDIO_BRIDGE_SCRIPT_PATH}?nonce=${started.session.sessionNonce}`));
    assert.equal(readFileSync(viteFixture.indexHtmlPath, 'utf8'), viteFixture.originalHtml);

    // 5. 连接真实 Vite HMR WebSocket 并验证 connected 帧通过代理穿透
    hmrWs = await connectViteHmrWs(started.session.proxyPort);
    const connectedFrame = await hmrWs.waitForType('connected');
    assert.equal(connectedFrame['type'], 'connected');

    // 6. 写入含语法错误的新模块并请求编译，触发真实 Vite/esbuild 编译报错，同时叠加浏览器运行时错误
    writeFileSync(join(viteFixture.dir, 'src', 'broken.ts'), 'export const broken = (\n', 'utf8');
    const brokenModuleRes = await fetch(`${started.previewTarget.url}/src/broken.ts`);
    assert.equal(brokenModuleRes.status, 500);
    await brokenModuleRes.text();

    await sse.waitFor(
      (ev) =>
        ev.event === 'studio.diagnostic' &&
        (ev.data as { diagnostic?: { source?: string; file?: string } })?.diagnostic?.source === 'compiler',
    );

    const runtimeErrRes = await fetch(`${started.previewTarget.url}${STUDIO_BRIDGE_REPORT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'daxe-studio',
        version: 1,
        nonce: started.session.sessionNonce,
        type: 'runtime:error',
        payload: {
          diagnostic: {
            source: 'runtime',
            severity: 'error',
            message: 'TypeError: Cannot read properties of undefined',
            timestamp: new Date().toISOString(),
            count: 1,
          },
        },
      }),
    });
    assert.equal(runtimeErrRes.status, 200);
    await runtimeErrRes.text();

    const diagRes = await fetch(
      `${baseUrl}/api/studio/sessions/${started.session.id}/diagnostics`,
    );
    const diag = (await diagRes.json()) as {
      errorCount: number;
      items: Array<{ source: string; file?: string; line?: number; message: string }>;
    };
    assert.ok(diag.errorCount >= 2);
    assert.ok(
      diag.items.some((d) => d.source === 'compiler' && d.file === 'src/broken.ts'),
      `应采集到真实 Vite/esbuild 编译错误，实际：${JSON.stringify(diag.items)}`,
    );
    assert.ok(
      diag.items.some(
        (d) => d.source === 'runtime' && d.message.includes('Cannot read properties of undefined'),
      ),
    );

    // 7. 加载正常模块并修改文件，验证真实 Vite 正常编译返回 200
    const mainRes = await fetch(`${started.previewTarget.url}/src/main.ts`);
    assert.equal(mainRes.status, 200);
    assert.match(await mainRes.text(), /hello studio/);

    // 8. 停止会话并验证真实 Vite 进程树与两个端口零残留
    hmrWs.close();
    hmrWs = null;
    const stopRes = await fetch(`${baseUrl}/api/studio/sessions/${started.session.id}/stop`, {
      method: 'POST',
    });
    assert.equal(stopRes.status, 200);

    const deadDeadline = Date.now() + 5_000;
    while (isPidAlive(started.session.pid) && Date.now() < deadDeadline) {
      await delay(50);
    }
    assert.equal(isPidAlive(started.session.pid), false, '真实 Vite 进程树必须彻底退出');
    assert.equal(await waitForPortClosed(started.session.proxyPort, { timeoutMs: 4_000 }), true);
    assert.equal(await waitForPortClosed(started.session.upstreamPort, { timeoutMs: 4_000 }), true);
  } finally {
    hmrWs?.close();
    sse?.close();
    await app.close();
  }
});

test('回归测试：reload 零端口泄漏 + reload/install 失败转 error 并写入诊断与 SSE（不卡在 installing/reloading）', async (t) => {
  const viteFixture = createRealTempViteProject(t, {
    title: 'Reload Failure Regression',
    installCommand: 'node -e "process.exit(1)"',
  });
  const dbDir = createTempDir(t, 'daex-studio-reload-db-');
  const handle = openDatabase(join(dbDir, 'daex.db'));
  migrateDatabase(handle);

  const manager = new StudioRuntimeManager({
    handle,
    idleSweepIntervalMs: 0,
  });

  try {
    const project = await manager.registerProject({
      workspacePath: viteFixture.dir,
      name: 'Reload Failure Regression',
    });
    const started = await manager.startSession(project.id);
    assert.equal(started.session.phase, 'ready');
    // 启动后只应保留 2 个端口（proxyPort + upstreamPort）
    assert.equal(manager.ports.reservedPorts().length, 2);

    // 1. 连续执行 2 次 L2_RELOAD，验证 PortAllocator 零端口泄漏
    await manager.reloadSession(started.session.id, { level: 'L2_RELOAD' });
    assert.equal(manager.ports.reservedPorts().length, 2, '第 1 次 L2_RELOAD 后不得泄漏端口');
    await manager.reloadSession(started.session.id, { level: 'L2_RELOAD' });
    assert.equal(manager.ports.reservedPorts().length, 2, '第 2 次 L2_RELOAD 后不得泄漏端口');

    // 2. 触发 L3_REINSTALL_RESTART（故意失败的 install 命令）
    await assert.rejects(
      () => manager.reloadSession(started.session.id, { level: 'L3_REINSTALL_RESTART' }),
      /依赖安装失败/,
    );

    // 校验会话已转为 error（绝不卡在 installing/reloading），且有明确诊断和端口释放
    const details = manager.getSessionDetails(started.session.id);
    assert.equal(details.session.phase, 'error');
    assert.equal(details.status.phase, 'error');
    assert.ok(details.status.errorCount >= 1);

    const diag = manager.getDiagnostics(started.session.id);
    assert.ok(diag.errorCount >= 1);
    assert.ok(
      diag.items.some((d) => d.message.includes('依赖安装失败') || d.message.includes('L3_REINSTALL_RESTART')),
      `reload/install 失败必须产出可读诊断，实际：${JSON.stringify(diag.items)}`,
    );
    assert.deepEqual(manager.ports.reservedPorts(), [], 'reload 失败后必须释放全部保留端口');
    assert.equal(manager.activeSessionCount(), 0);

    // 3. restartSession 可从 error 状态恢复启动
    const recovered = await manager.restartSession(started.session.id);
    assert.equal(recovered.session.phase, 'ready');
    assert.equal(manager.ports.reservedPorts().length, 2);
    await manager.stopSession(recovered.session.id);
    assert.deepEqual(manager.ports.reservedPorts(), []);
  } finally {
    await manager.close();
    closeDatabase(handle);
  }
});

test('回归测试：并发 start 严格遵守 2 路上限（reject 与 sleep-lru 两种策略）与空闲自动休眠', async (t) => {
  const dirs = [
    createTempDir(t, 'daex-cap-s1-'),
    createTempDir(t, 'daex-cap-s2-'),
    createTempDir(t, 'daex-cap-s3-'),
  ];
  for (let i = 0; i < dirs.length; i++) {
    writeFileSync(join(dirs[i]!, 'index.html'), `<h1>Site ${i + 1}</h1>`, 'utf8');
  }

  // A. capacityPolicy = 'reject' 下同时并发 3 路 start，严格只有 2 路成功，第 3 路被 409 CONFLICT 拒绝
  {
    const dbDir = createTempDir(t, 'daex-studio-cap-reject-');
    const handle = openDatabase(join(dbDir, 'daex.db'));
    migrateDatabase(handle);
    const manager = new StudioRuntimeManager({
      handle,
      maxConcurrentSessions: 2,
      capacityPolicy: 'reject',
      idleSweepIntervalMs: 0,
    });
    try {
      const p1 = await manager.registerProject({ workspacePath: dirs[0]!, name: 'R1' });
      const p2 = await manager.registerProject({ workspacePath: dirs[1]!, name: 'R2' });
      const p3 = await manager.registerProject({ workspacePath: dirs[2]!, name: 'R3' });

      const results = await Promise.allSettled([
        manager.startSession(p1.id),
        manager.startSession(p2.id),
        manager.startSession(p3.id),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 2, 'reject 策略下并发 3 路 start 必须恰好允许 2 路');
      assert.equal(rejected.length, 1, '第 3 路必须被拒绝');
      assert.equal(manager.activeSessionCount(), 2);
      assert.equal(manager.ports.reservedPorts().length, 4);
    } finally {
      await manager.close();
      assert.deepEqual(manager.ports.reservedPorts(), []);
      closeDatabase(handle);
    }
  }

  // B. capacityPolicy = 'sleep-lru' 下并发 3 路 start + 空闲超时休眠，始终不超过 2 路且端口零残留
  {
    const dbDir = createTempDir(t, 'daex-studio-cap-lru-');
    const handle = openDatabase(join(dbDir, 'daex.db'));
    migrateDatabase(handle);
    const fakeNow = Date.parse('2026-12-24T04:00:00.000Z');
    const manager = new StudioRuntimeManager({
      handle,
      maxConcurrentSessions: 2,
      capacityPolicy: 'sleep-lru',
      defaultIdleTimeoutMs: 60_000,
      idleSweepIntervalMs: 0,
      now: () => fakeNow,
    });
    try {
      const p1 = await manager.registerProject({ workspacePath: dirs[0]!, name: 'L1' });
      const p2 = await manager.registerProject({ workspacePath: dirs[1]!, name: 'L2' });
      const p3 = await manager.registerProject({ workspacePath: dirs[2]!, name: 'L3' });

      // 先测并发 3 路 start 不突破上限
      await Promise.allSettled([
        manager.startSession(p1.id),
        manager.startSession(p2.id),
        manager.startSession(p3.id),
      ]);
      assert.ok(manager.activeSessionCount() <= 2, 'sleep-lru 并发 start 绝不可超过 2 路');

      // 清理后测确定性 LRU 淘汰与空闲超时休眠
      await manager.close();
    } finally {
      await manager.close();
      closeDatabase(handle);
    }
  }

  // C. 确定性 LRU 淘汰与空闲超时休眠验证
  {
    const dbDir = createTempDir(t, 'daex-studio-cap-idle-');
    const handle = openDatabase(join(dbDir, 'daex.db'));
    migrateDatabase(handle);
    let fakeNow = Date.parse('2026-12-24T04:00:00.000Z');
    const manager = new StudioRuntimeManager({
      handle,
      maxConcurrentSessions: 2,
      capacityPolicy: 'sleep-lru',
      defaultIdleTimeoutMs: 60_000,
      idleSweepIntervalMs: 0,
      now: () => fakeNow,
    });
    try {
      const p1 = await manager.registerProject({ workspacePath: dirs[0]!, name: 'I1' });
      const p2 = await manager.registerProject({ workspacePath: dirs[1]!, name: 'I2' });
      const p3 = await manager.registerProject({ workspacePath: dirs[2]!, name: 'I3' });

      const s1 = await manager.startSession(p1.id);
      fakeNow += 5_000;
      const s2 = await manager.startSession(p2.id);
      assert.equal(manager.activeSessionCount(), 2);

      // 刷新 s1 活跃时间，使 s2 成为最久未活跃，启动 s3 应自动休眠 s2 并释放其端口
      fakeNow += 5_000;
      manager.touchSession(s1.session.id);
      fakeNow += 5_000;
      const s3 = await manager.startSession(p3.id);

      assert.equal(manager.activeSessionCount(), 2);
      assert.equal(manager.getSessionDetails(s2.session.id).session.phase, 'sleeping');
      assert.equal(await waitForPortClosed(s2.session.proxyPort!, { timeoutMs: 3_000 }), true);
      assert.equal(await waitForPortClosed(s2.session.upstreamPort!, { timeoutMs: 3_000 }), true);

      // 推进时钟超过空闲超时（60s），触发 sweepIdleSessions → s1 与 s3 自动休眠且端口全释放
      fakeNow += 120_000;
      const slept = await manager.sweepIdleSessions();
      assert.equal(slept.length, 2);
      assert.equal(manager.activeSessionCount(), 0);
      assert.deepEqual(manager.ports.reservedPorts(), []);
      assert.equal(manager.getSessionDetails(s1.session.id).session.phase, 'sleeping');
      assert.equal(manager.getSessionDetails(s3.session.id).session.phase, 'sleeping');
      assert.equal(await waitForPortClosed(s1.session.proxyPort!, { timeoutMs: 3_000 }), true);
      assert.equal(await waitForPortClosed(s3.session.proxyPort!, { timeoutMs: 3_000 }), true);
    } finally {
      await manager.close();
      closeDatabase(handle);
    }
  }
});

test('回归测试：修复后的 HMR updated / full-reload 清理旧运行期诊断，让 studio_get_errors 能归零', async (t) => {
  const fixture = createRealTempViteProject(t, { title: 'Diagnostics Clear Regression' });
  const dbDir = createTempDir(t, 'daex-studio-diag-clear-db-');
  const handle = openDatabase(join(dbDir, 'daex.db'));
  migrateDatabase(handle);
  const manager = new StudioRuntimeManager({ handle, idleSweepIntervalMs: 0 });
  try {
    const project = await manager.registerProject({
      workspacePath: fixture.dir,
      name: 'Diagnostics Clear Regression',
    });
    const started = await manager.startSession(project.id);
    const sessionId = started.session.id;
    const nonce = started.session.sessionNonce;
    const timestamp = new Date().toISOString();
    const envelope = (type: string, payload: Record<string, unknown>) => ({
      channel: 'daxe-studio',
      version: 1,
      nonce,
      type,
      payload,
    });

    manager.ingestBridgeMessage(
      sessionId,
      envelope('runtime:error', {
        diagnostic: {
          source: 'runtime',
          severity: 'error',
          message: 'TypeError: seeded runtime failure',
          timestamp,
          count: 1,
        },
      }),
    );
    manager.ingestBridgeMessage(
      sessionId,
      envelope('console:error', {
        level: 'error',
        message: 'seeded console error',
        timestamp,
      }),
    );
    manager.ingestBridgeMessage(
      sessionId,
      envelope('network:error', {
        method: 'GET',
        url: 'http://127.0.0.1/api/seeded-500',
        status: 500,
        message: 'HTTP 500',
        timestamp,
      }),
    );
    assert.equal(manager.getDiagnostics(sessionId).errorCount, 3);

    manager.ingestBridgeMessage(
      sessionId,
      envelope('hmr:update', { status: 'updated', modules: ['src/main.ts'] }),
    );
    assert.equal(manager.getDiagnostics(sessionId).errorCount, 0);

    manager.ingestBridgeMessage(
      sessionId,
      envelope('runtime:error', {
        diagnostic: {
          source: 'runtime',
          severity: 'error',
          message: 'TypeError: still broken',
          timestamp,
          count: 1,
        },
      }),
    );
    assert.equal(manager.getDiagnostics(sessionId).errorCount, 1);
    manager.ingestBridgeMessage(sessionId, envelope('hmr:update', { status: 'full-reload' }));
    assert.equal(manager.getDiagnostics(sessionId).errorCount, 0);

    // 新页面仍出错时必须重新上报，不能被“清零”吞掉。
    manager.ingestBridgeMessage(
      sessionId,
      envelope('runtime:error', {
        diagnostic: {
          source: 'runtime',
          severity: 'error',
          message: 'TypeError: still broken after reload',
          timestamp,
          count: 1,
        },
      }),
    );
    assert.equal(manager.getDiagnostics(sessionId).errorCount, 1);
  } finally {
    await manager.close();
    closeDatabase(handle);
  }
});

test('TAN-11270 回归：真实 vite build 产物摘要 / vite preview 预览 / 构建失败诊断与恢复', async (t) => {
  const viteFixture = createRealTempViteProject(t, { title: 'TAN-11270 Build Fixture' });
  const dbDir = createTempDir(t, 'daex-studio-build-db-');
  const handle = openDatabase(join(dbDir, 'daex.db'));
  migrateDatabase(handle);
  const screenshotService = new StudioScreenshotService(
    new StudioScreenshotAssetStore(join(dbDir, 'screenshots')),
    {
      headlessCapture: async () => ({
        png: TINY_PNG,
        width: 1,
        height: 1,
        url: 'http://127.0.0.1/fixture',
        title: 'Build Fixture',
        viewport: { width: 1280, height: 720 },
        fullPage: false,
      }),
    },
  );
  const manager = new StudioRuntimeManager({
    handle,
    idleSweepIntervalMs: 0,
    screenshotService,
  });
  try {
    const project = await manager.registerProject({
      workspacePath: viteFixture.dir,
      name: 'Build Integration',
    });
    const started = await manager.startSession(project.id, { serviceId: 'web' });
    assert.equal(started.session.phase, 'ready');
    const sessionId = started.session.id;

    // 0) TAN-11270：AI 修改前自动留存基线截图（复用 S5 截图服务）→ 修改 → Diff → 安全撤销
    const turn = await manager.beginAiTurn(project.id, {
      sessionId,
      route: '/',
      prompt: '调整标题',
    });
    assert.equal(turn.status, 'open');
    assert.equal(turn.snapshotKind, 'files');
    assert.ok(turn.baselineScreenshot?.assetId, 'begin 应自动留存预览基线截图');
    assert.ok(
      await screenshotService.assets.lookup(sessionId, turn.baselineScreenshot!.assetId),
      '基线截图资产应可从 S5 资产库按会话读取',
    );
    const htmlBefore = readFileSync(viteFixture.indexHtmlPath, 'utf8');
    writeFileSync(
      viteFixture.indexHtmlPath,
      htmlBefore.replace('TAN-11270 Build Fixture', 'TAN-11270 AI Modified'),
      'utf8',
    );
    const finished = await manager.finishAiTurn(project.id, turn.id);
    assert.equal(finished.status, 'completed');
    assert.ok(finished.changes.some((item) => item.path === 'index.html' && item.kind === 'modify'));
    const aiDiff = await manager.getAiTurnDiff(project.id, 'index.html', turn.id);
    assert.match(aiDiff.diff, /\+.*TAN-11270 AI Modified/);
    const rolledBack = await manager.rollbackAiTurn(project.id, turn.id);
    assert.equal(rolledBack.ok, true);
    assert.equal(readFileSync(viteFixture.indexHtmlPath, 'utf8'), htmlBefore);

    // 1) 真实 vite build：成功、产物目录=dist、摘要包含 html 与 js 资产
    const build = await manager.buildSession(sessionId);
    assert.equal(build.ok, true, `build 应成功：${build.logs.slice(-5).join(' | ')}`);
    assert.equal(build.outputDir, 'dist');
    assert.ok(build.durationMs >= 0);
    assert.ok(build.artifacts.some((item) => item.path === 'dist/index.html' && item.sizeBytes > 0));
    assert.ok(
      build.artifacts.some((item) => /^dist\/assets\/.+\.js$/.test(item.path)),
      `应产出入口 js 资产，实际：${JSON.stringify(build.artifacts.map((a) => a.path))}`,
    );
    assert.ok(build.logs.length > 0);
    assert.ok(build.logs.some((line) => /built in|built in|vite/i.test(line)));
    const buildState = manager.getBuildState(sessionId);
    assert.equal(buildState?.status, 'success');
    assert.equal(buildState?.result?.ok, true);
    assert.equal(manager.getSessionDetails(sessionId).session.phase, 'ready', '构建后开发预览会话应保持就绪');

    // 2) 产物预览（vite preview）：可直接访问构建后的 HTML，停止后端口释放
    const preview = await manager.startArtifactPreview(sessionId);
    assert.ok(preview.url.includes(String(preview.port)));
    const htmlRes = await fetch(preview.url);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /<title>TAN-11270 Build Fixture<\/title>/);
    assert.match(html, /assets\//);
    assert.equal(manager.getArtifactPreview(sessionId)?.port, preview.port);
    await manager.stopArtifactPreview(sessionId);
    assert.equal(manager.getArtifactPreview(sessionId), null);
    assert.equal(await waitForPortClosed(preview.port, { timeoutMs: 4_000 }), true);

    // 3) 构建失败：仍暂停在构建页不杀死 dev server，返回可定位诊断并展示在构建状态中
    writeFileSync(viteFixture.mainTsPath, 'export const broken = ;\n', 'utf8');
    const failed = await manager.buildSession(sessionId);
    assert.equal(failed.ok, false);
    assert.ok(failed.logs.length > 0);
    assert.ok(
      failed.diagnostics.some(
        (item) => item.source === 'compiler' || item.source === 'bundler' || item.source === 'build',
      ),
      `构建失败应返回结构化诊断：${JSON.stringify(failed.diagnostics)}`,
    );
    assert.ok(
      failed.diagnostics.some((item) => item.file === 'src/main.ts' && item.line === 1 && item.column),
      `构建错误应可精确定位到文件/行/列：${JSON.stringify(failed.diagnostics)}`,
    );
    const failedState = manager.getBuildState(sessionId);
    assert.equal(failedState?.status, 'error');
    assert.ok(failedState?.error);
    assert.ok(
      manager.getDiagnostics(sessionId).items.some((item) => item.source === 'build'),
      '构建诊断应汇总进会话诊断接口',
    );
    assert.equal(manager.getSessionDetails(sessionId).session.phase, 'ready', '构建失败不应停止开发预览');

    // 4) 修复后重新构建成功
    writeFileSync(viteFixture.mainTsPath, "export const greeting = 'fixed';\n", 'utf8');
    const rebuilt = await manager.buildSession(sessionId);
    assert.equal(rebuilt.ok, true, `修复后构建应成功：${rebuilt.logs.slice(-5).join(' | ')}`);
    assert.equal(manager.getBuildState(sessionId)?.status, 'success');
  } finally {
    await manager.close();
    closeDatabase(handle);
  }
});
