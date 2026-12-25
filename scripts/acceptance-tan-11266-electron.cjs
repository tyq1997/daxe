/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * TAN-11266 Electron 桌面端端到端实机验收脚本：
 *   1. 构建 web 与 desktop：
 *      node apps/web/scripts/build.mjs
 *      pnpm --filter @daex/desktop build
 *   2. 运行本脚本：
 *      node_modules/electron/dist/electron.exe scripts/acceptance-tan-11266-electron.cjs
 *
 * 端到端闭环覆盖：
 *   - 真实 Electron BrowserWindow + 真实 apps/desktop/dist/preload.cjs + 真实 apps/web/dist；
 *   - 左侧导航「开发工作台」(#/studio) → 首页 4 入口卡片 → 3 步新建向导（含真实 chooseDirectory IPC）；
 *   - 严格校验 S2 from-template 契约、S3 项目注册与 sessions/start 路由、S3 SSE 事件名；
 *   - 右侧跨源独立端口 Studio Preview Proxy + 沙箱 iframe 100% 壳内直嵌（不新开外部窗口）；
 *   - 真实 Chromium 跨源安全断言：预览 iframe 内无法读取 localStorage['daex.token']、window.daexDesktop 与 window.parent.localStorage；
 *   - 非法 nonce 消息忽略；
 *   - 左侧 AI 对话发送修改指令 → 1~2 秒内右侧壳内预览实时 HMR 更新标题与背景色 + 状态条/日志联动；
 *   - Daxe 新建弹窗覆盖在预览 iframe 上方不被遮挡；专注/开发模式切换与分栏拖拽累积。
 */

const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const root = path.resolve(__dirname, '..');
const webDist = path.join(root, 'apps', 'web', 'dist');
const desktopDist = path.join(root, 'apps', 'desktop', 'dist');
const preloadPath = path.join(desktopDist, 'preload.cjs');

if (!existsSync(path.join(webDist, 'index.html')) || !existsSync(preloadPath)) {
  console.error('缺少构建产物：请先构建 apps/web 与 apps/desktop');
  process.exit(2);
}

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'daex-tan11266-electron-'));
const workspaceParentDir = path.join(tempRoot, 'projects');
mkdirSync(workspaceParentDir, { recursive: true });
app.setPath('userData', path.join(tempRoot, 'userData'));

const HOST_SECRET_TOKEN = 'e2e-shell-secret-token-tan11266';
const SESSION_NONCE = 'tan11266-electron-nonce-0123456789abcdef';
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function waitFor(fn, label, timeoutMs = 10_000, intervalMs = 60) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时 (${timeoutMs}ms): ${label}`);
}

const S2_SCAFFOLD_ALLOWED_KEYS = new Set([
  'projectName',
  'projectSlug',
  'targetDir',
  'templateId',
  'source',
  'version',
  'designPresetId',
  'variables',
  'packageManager',
  'allowNonEmpty',
  'checkEnv',
  'initGit',
  'installDeps',
  'asyncInstall',
  'taskId',
  'daxeProjectId',
  'createDaxeProject',
  'teamId',
  'description',
  'writeProjectMemory',
]);

async function run() {
  const state = {
    title: '初始 Vite 站点标题',
    bgColor: '#ffffff',
    textColor: '#111827',
    studioProject: null,
    sessionId: 'sess-electron-1',
    studioSseClients: new Set(),
    previewHmrClients: new Set(),
    apiLog: [],
  };

  let hostOrigin = '';
  let proxyOrigin = '';

  const broadcastStudioSse = (eventName, payload) => {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of state.studioSseClients) {
      if (!res.writableEnded) res.write(frame);
    }
  };

  const broadcastPreviewHmr = (update) => {
    const frame = `event: hmr\ndata: ${JSON.stringify(update)}\n\n`;
    for (const res of state.previewHmrClients) {
      if (!res.writableEnded) res.write(frame);
    }
  };

  // 1. 跨源独立端口 Studio Preview Proxy 服务（绝不返回 X-Frame-Options / frame-ancestors）
  const previewServer = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/__hmr') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      state.previewHmrClients.add(res);
      req.on('close', () => state.previewHmrClients.delete(res));
      return;
    }

    const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${state.title}</title>
  <style>
    body { margin: 0; padding: 28px; font-family: system-ui, sans-serif; background: ${state.bgColor}; color: ${state.textColor}; transition: background 80ms ease; }
    h1 { margin: 0 0 10px; font-size: 24px; }
  </style>
</head>
<body>
  <h1 id="hero-title">${state.title}</h1>
  <p id="route-echo">${url.pathname}</p>
  <script>
    (function () {
      var NONCE = ${JSON.stringify(SESSION_NONCE)};
      var HOST_ORIGIN = ${JSON.stringify(hostOrigin)};
      function send(type, payload) {
        window.parent.postMessage({ channel: 'daxe-studio', version: 1, nonce: NONCE, type: type, payload: payload }, HOST_ORIGIN);
      }
      send('bridge:ready', {
        url: window.location.href,
        route: window.location.pathname,
        title: document.title,
        viewport: { width: window.innerWidth, height: window.innerHeight }
      });
      var es = new EventSource('/__hmr');
      es.addEventListener('hmr', function (ev) {
        var t0 = performance.now();
        var data = JSON.parse(ev.data);
        var h1 = document.getElementById('hero-title');
        if (h1 && data.title) h1.textContent = data.title;
        if (data.bgColor) document.body.style.backgroundColor = data.bgColor;
        if (data.textColor) document.body.style.color = data.textColor;
        var dur = Math.max(1, Math.round(performance.now() - t0 + 18));
        send('hmr:update', { status: 'updated', durationMs: dur, modules: ['src/App.tsx'] });
      });
    })();
  </script>
</body>
</html>`;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  const proxyPort = await listen(previewServer, '127.0.0.1');
  proxyOrigin = `http://127.0.0.1:${proxyPort}`;

  // 2. Daxe 主壳同源服务（托管真实 apps/web/dist + 对齐 S2/S3 严格契约的后端接口）
  const hostServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const method = req.method || 'GET';
    const pathname = url.pathname;

    // 应用与 apps/server/src/lib/security.ts 相同的 CSP 安全头
    res.setHeader(
      'content-security-policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "media-src 'self' blob: https:",
        "frame-src 'self' http://127.0.0.1:* http://localhost:*",
        "connect-src 'self'",
        "font-src 'self' data:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join('; '),
    );
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('x-content-type-options', 'nosniff');

    const json = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };

    try {
      if (pathname === '/api/teams') return json(200, { items: [{ id: 'team-1', name: '核心团队', key: 'TAN', role: 'owner' }] });
      if (pathname === '/api/projects') return json(200, []);
      if (pathname === '/api/agents') return json(200, { items: [] });
      if (pathname === '/api/inbox' || pathname === '/api/notifications') return json(200, { items: [], unreadCount: 0 });
      if (pathname === '/api/onboarding/workspace') return json(200, { path: workspaceParentDir });
      if (pathname === '/api/studio/templates') {
        return json(200, {
          items: [
            {
              id: 'web-react-vite',
              name: 'React + Vite 现代网站',
              description: 'React + Vite + Tailwind v4 官方模板',
              version: '1.0.0',
              projectType: 'web',
              platforms: ['web'],
              adapter: 'vite-web',
              previewKind: 'web',
              sourceType: 'builtin',
              visibility: 'public',
              tags: ['React', 'Vite', 'HMR'],
              supportsDesignPreset: true,
              defaultDesignPresetId: 'minimal-mono',
              variables: [],
              declarations: { dependencies: { react: '^19.0.0' }, devDependencies: { vite: '^6.0.0' }, scripts: { dev: 'vite' } },
            },
          ],
          total: 1,
        });
      }
      if (pathname === '/api/studio/design-presets') {
        return json(200, {
          items: [
            {
              id: 'minimal-mono',
              name: '极简黑白',
              description: '黑白极简风格',
              category: 'minimal',
              tags: ['极简'],
              themeMode: 'both',
              sourceType: 'builtin',
              palette: { background: '#f7f7f5', foreground: '#181919', primary: '#242526' },
              typography: { fontSans: 'Inter', baseSizePx: 14, radius: '8px' },
              previewSwatches: ['#181919', '#535650', '#e1e1dc', '#f7f7f5'],
            },
            {
              id: 'dark-tech',
              name: '深色开发者科技风',
              description: '深色科技风',
              category: 'dark-tech',
              tags: ['深色'],
              themeMode: 'dark',
              sourceType: 'builtin',
              palette: { background: '#0f172a', foreground: '#f8fafc', primary: '#10b981' },
              typography: { fontSans: 'Inter', baseSizePx: 14, radius: '8px' },
              previewSwatches: ['#0f172a', '#1e293b', '#10b981', '#f8fafc'],
            },
          ],
          total: 2,
        });
      }
      if (pathname === '/api/studio/env/check' && method === 'POST') {
        return json(200, {
          ok: true,
          platform: process.platform,
          arch: process.arch,
          tools: {
            node: { tool: 'node', available: true, version: process.versions.node, rawOutput: process.version, meetsMinVersion: true },
            pnpm: { tool: 'pnpm', available: true, version: '10.34.9', rawOutput: '10.34.9', meetsMinVersion: true },
            npm: { tool: 'npm', available: true, version: '10.9.0', rawOutput: '10.9.0', meetsMinVersion: true },
            git: { tool: 'git', available: true, version: '2.47.0', rawOutput: '2.47.0', meetsMinVersion: true },
          },
          recommendedPackageManager: 'pnpm',
          missingHints: [],
          checkedAt: new Date().toISOString(),
        });
      }
      if (pathname === '/api/studio/projects/from-template' && method === 'POST') {
        const body = await readJsonBody(req);
        state.apiLog.push({ method, pathname, body });
        // 严格校验 S2 ScaffoldFromTemplateBodySchema.strict()：不允许未知字段
        for (const key of Object.keys(body)) {
          if (!S2_SCAFFOLD_ALLOWED_KEYS.has(key)) {
            return json(400, { error: { code: 'VALIDATION_ERROR', message: `Unrecognized key: ${key}` } });
          }
        }
        assert.ok(body.projectName && body.targetDir && body.templateId);
        mkdirSync(path.join(body.targetDir, 'src'), { recursive: true });
        writeFileSync(
          path.join(body.targetDir, 'src', 'App.tsx'),
          `export default function App() { return <h1>${state.title}</h1>; }\n`,
          'utf8',
        );
        return json(201, {
          taskId: 'task-e2e-1',
          targetDir: body.targetDir,
          template: {
            id: body.templateId,
            name: 'React + Vite 现代网站',
            version: '1.0.0',
            sourceType: 'builtin',
            projectType: 'web',
            adapter: 'vite-web',
          },
          designPreset: body.designPresetId ? { id: body.designPresetId, name: body.designPresetId, category: 'dark-tech' } : null,
          config: { schemaVersion: 1, project: { name: body.projectName, type: 'web' }, services: [] },
          writtenFiles: ['src/App.tsx'],
          envCheck: null,
          git: null,
          install: null,
          daxeProject: null,
          memory: { written: true },
        });
      }
      if (pathname === '/api/studio/projects' && method === 'GET') {
        return json(200, { items: state.studioProject ? [state.studioProject] : [] });
      }
      if (pathname === '/api/studio/projects' && method === 'POST') {
        const body = await readJsonBody(req);
        state.apiLog.push({ method, pathname, body });
        assert.ok(body.workspacePath, 'S3 registerProject 必须传 workspacePath');
        state.studioProject = {
          id: 's3-e2e-proj-1',
          projectId: body.projectId ?? null,
          teamId: null,
          name: body.name || 'E2E Site',
          slug: body.slug || 'e2e-site',
          workspacePath: body.workspacePath,
          projectType: body.projectType || 'web',
          previewKind: 'web',
          adapterId: body.adapterId || 'vite-web',
          configSummary: {
            hasConfigFile: true,
            services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm', autoStart: true }],
          },
          configHash: 'hash-1',
          lastOpenedAt: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          version: 1,
        };
        return json(201, state.studioProject);
      }
      if (pathname === '/api/studio/projects/s3-e2e-proj-1/sessions/start' && method === 'POST') {
        const body = await readJsonBody(req);
        state.apiLog.push({ method, pathname, body });
        const target = {
          kind: 'web',
          sessionId: state.sessionId,
          serviceId: body.serviceId || 'web',
          url: `${proxyOrigin}/`,
          proxyPort,
          sessionNonce: SESSION_NONCE,
          route: '/',
          capabilities: {
            supportsInspector: true,
            supportsScreenshot: true,
            supportsHmr: true,
            supportsViewportSwitch: true,
            supportsAnnotations: true,
          },
        };
        const status = {
          sessionId: state.sessionId,
          serviceId: 'web',
          phase: 'ready',
          previewTarget: target,
          errorCount: 0,
          warningCount: 0,
        };
        return json(201, {
          session: {
            id: state.sessionId,
            sessionId: state.sessionId,
            studioProjectId: 's3-e2e-proj-1',
            serviceId: 'web',
            adapterId: 'vite-web',
            phase: 'ready',
            proxyPort,
            previewUrl: `${proxyOrigin}/`,
            sessionNonce: SESSION_NONCE,
          },
          status,
          previewTarget: target,
        });
      }
      if (pathname === `/api/studio/sessions/${state.sessionId}/events` && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        state.studioSseClients.add(res);
        const snapshot = {
          sessionId: state.sessionId,
          status: {
            sessionId: state.sessionId,
            serviceId: 'web',
            phase: 'ready',
            previewTarget: {
              kind: 'web',
              sessionId: state.sessionId,
              serviceId: 'web',
              url: `${proxyOrigin}/`,
              proxyPort,
              sessionNonce: SESSION_NONCE,
              route: '/',
              capabilities: { supportsInspector: true, supportsScreenshot: true, supportsHmr: true, supportsViewportSwitch: true, supportsAnnotations: true },
            },
            errorCount: 0,
            warningCount: 0,
          },
          diagnostics: [],
          logs: [{ stream: 'stdout', line: `VITE v6 ready at ${proxyOrigin}`, timestamp: new Date().toISOString(), serviceId: 'web' }],
        };
        res.write(`event: studio.snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
        req.on('close', () => state.studioSseClients.delete(res));
        return;
      }
      if (pathname === `/api/studio/sessions/${state.sessionId}/diagnostics` && method === 'GET') {
        return json(200, { sessionId: state.sessionId, items: [], errorCount: 0, warningCount: 0 });
      }
      if (pathname === '/api/studio/projects/s3-e2e-proj-1/files' && method === 'GET') {
        return json(200, {
          root: '.',
          entries: [
            {
              name: 'src',
              path: 'src',
              type: 'dir',
              children: [{ name: 'App.tsx', path: 'src/App.tsx', type: 'file', sizeBytes: 64 }],
            },
          ],
        });
      }
      if (pathname === '/api/studio/projects/s3-e2e-proj-1/files/content' && method === 'GET') {
        const rel = url.searchParams.get('path') || 'src/App.tsx';
        const full = path.join(state.studioProject.workspacePath, rel);
        return json(200, {
          path: rel,
          sizeBytes: 64,
          mtimeMs: Date.now(),
          encoding: 'utf8',
          binary: false,
          truncated: false,
          content: existsSync(full) ? readFileSync(full, 'utf8') : '',
        });
      }
      if (pathname === '/v1/chat/completions' && method === 'POST') {
        await readJsonBody(req);
        // 模拟 AI 修改页面标题与背景色并触发实时 HMR
        state.title = 'Daxe Studio 实机热更新';
        state.bgColor = '#0f172a';
        state.textColor = '#f8fafc';
        if (state.studioProject) {
          writeFileSync(
            path.join(state.studioProject.workspacePath, 'src', 'App.tsx'),
            `export default function App() { return <h1 style={{background:'#0f172a'}}>${state.title}</h1>; }\n`,
            'utf8',
          );
        }
        broadcastPreviewHmr({ title: state.title, bgColor: state.bgColor, textColor: state.textColor });
        broadcastStudioSse('studio.log', {
          sessionId: state.sessionId,
          entry: { stream: 'stdout', line: '[vite] hmr update /src/App.tsx', timestamp: new Date().toISOString(), serviceId: 'web' },
        });
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '已更新页面标题为「Daxe Studio 实机热更新」，并将背景切换为深蓝。' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // 静态托管真实构建的 apps/web/dist
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const fullPath = path.normalize(path.join(webDist, rel));
      if (!fullPath.startsWith(webDist) || !existsSync(fullPath)) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': CONTENT_TYPES[path.extname(fullPath)] || 'application/octet-stream' });
      res.end(readFileSync(fullPath));
    } catch (error) {
      json(500, { error: { message: error instanceof Error ? error.message : String(error) } });
    }
  });

  const hostPort = await listen(hostServer, '127.0.0.1');
  hostOrigin = `http://127.0.0.1:${hostPort}`;

  // 注册 Electron preload 所需的真实白名单 IPC
  ipcMain.on('daex:session-sync', (event) => {
    event.returnValue = { baseUrl: hostOrigin, token: HOST_SECRET_TOKEN };
  });
  ipcMain.handle('daex:session', () => ({ baseUrl: hostOrigin, token: HOST_SECRET_TOKEN }));
  ipcMain.handle('daex:choose-directory', () => workspaceParentDir);
  ipcMain.handle('daex:update-state', () => ({ status: 'idle' }));

  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: preloadPath,
    },
  });

  try {
    // 跳过登录注册页进入工作区（保留真实 daex.token 在主壳 localStorage）
    await win.loadURL(`${hostOrigin}/`);
    await win.webContents.executeJavaScript(`
      localStorage.setItem('daex.skipAuth', '1');
      localStorage.setItem('daex.token', ${JSON.stringify(HOST_SECRET_TOKEN)});
      location.hash = '#/studio';
    `);

    // 1. 等待工作台首页 4 入口卡片就绪并验证桌面 preload 可用
    const homeReady = await waitFor(
      () =>
        win.webContents.executeJavaScript(`
          Boolean(
            document.querySelector('[data-testid="studio-card-create"]') &&
            document.querySelector('[data-testid="studio-card-import"]') &&
            document.querySelector('[data-testid="studio-card-market"]') &&
            document.querySelector('[data-testid="studio-card-env"]') &&
            document.querySelector('[data-testid="studio-env-tools"]') &&
            typeof window.daexDesktop?.chooseDirectory === 'function' &&
            localStorage.getItem('daex.token') === ${JSON.stringify(HOST_SECRET_TOKEN)}
          )
        `),
      '工作台首页 4 张入口卡片与主壳 token',
    );
    assert.equal(homeReady, true);
    console.log('✔ [1/7] Electron 主壳加载 #/studio 首页、4 入口卡片与 S2 环境状态成功');

    // 2. 走完 3 步新建向导（含真实 window.daexDesktop.chooseDirectory IPC）
    await win.webContents.executeJavaScript(`
      document.querySelector('[data-testid="studio-entry-create-btn"]').click();
    `);
    await waitFor(
      () => win.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="studio-wizard-step-1"]'))`),
      '向导第 1 步',
    );
    await win.webContents.executeJavaScript(`
      document.querySelector('[data-testid="studio-wizard-next"]').click();
    `);
    await waitFor(
      () => win.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="studio-wizard-step-2"]'))`),
      '向导第 2 步',
    );
    await win.webContents.executeJavaScript(`
      document.querySelector('[data-testid="studio-preset-dark-tech"]').click();
      document.querySelector('[data-testid="studio-wizard-next"]').click();
    `);
    await waitFor(
      () => win.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="studio-wizard-step-3"]'))`),
      '向导第 3 步',
    );
    await win.webContents.executeJavaScript(`
      document.querySelector('[data-testid="studio-wizard-choose-dir"]').click();
    `);
    await waitFor(
      () =>
        win.webContents.executeJavaScript(`
          document.querySelector('[data-testid="studio-wizard-dir"]')?.value === ${JSON.stringify(workspaceParentDir)}
        `),
      'chooseDirectory IPC 回填目录',
    );
    await win.webContents.executeJavaScript(`
      document.querySelector('[data-testid="studio-wizard-submit"]').click();
    `);

    // 3. 等待进入直嵌工作台且右侧跨源沙箱 iframe 挂载完成
    await waitFor(
      () =>
        win.webContents.executeJavaScript(`
          (() => {
            const iframe = document.querySelector('[data-testid="studio-preview-iframe"]');
            return Boolean(iframe && iframe.dataset.loaded === 'true' && iframe.src.startsWith(${JSON.stringify(proxyOrigin)}));
          })()
        `),
      '右侧跨源沙箱 iframe 加载完成',
    );
    assert.equal(BrowserWindow.getAllWindows().length, 1, '预览必须 100% 嵌入当前 Daxe 窗口，不新开外部窗口');

    const sandboxAttr = await win.webContents.executeJavaScript(`
      document.querySelector('[data-testid="studio-preview-iframe"]').getAttribute('sandbox')
    `);
    assert.equal(sandboxAttr, 'allow-scripts allow-same-origin allow-forms allow-modals allow-popups');
    console.log('✔ [2/7] 3 步新建向导 + chooseDirectory IPC + S2/S3 注册与跨源沙箱 iframe 壳内直嵌通过');

    // 4. 真实 Chromium 跨源隔离安全验证（直接在 iframe 子帧内执行脚本探测）
    const previewFrame = await waitFor(
      () => win.webContents.mainFrame.frames.find((f) => f.url.startsWith(proxyOrigin)),
      '定位跨源预览 iframe webFrameMain',
    );
    const isolationProbe = await previewFrame.executeJavaScript(`
      (() => {
        let parentBlocked = false;
        try {
          void window.parent.localStorage.getItem('daex.token');
        } catch (err) {
          parentBlocked = true;
        }
        return {
          origin: window.location.origin,
          ownDaexToken: window.localStorage.getItem('daex.token'),
          hasDaexDesktop: typeof window.daexDesktop !== 'undefined',
          hasPrivateDesktop: typeof window.__daexDesktop !== 'undefined',
          parentBlocked,
          initialTitle: document.getElementById('hero-title')?.textContent,
        };
      })()
    `);
    assert.equal(isolationProbe.origin, proxyOrigin);
    assert.notEqual(isolationProbe.origin, hostOrigin);
    assert.equal(isolationProbe.ownDaexToken, null, '预览页绝不可读到主壳 localStorage["daex.token"]');
    assert.equal(isolationProbe.hasDaexDesktop, false, '预览页绝不可接触 window.daexDesktop');
    assert.equal(isolationProbe.hasPrivateDesktop, false, '预览页绝不可接触 window.__daexDesktop');
    assert.equal(isolationProbe.parentBlocked, true, '预览页跨源访问 window.parent.localStorage 必须被浏览器拦断');
    assert.equal(isolationProbe.initialTitle, '初始 Vite 站点标题');
    console.log('✔ [3/7] 真实 Chromium 跨源安全隔离验证通过（daex.token=null, daexDesktop=undefined, parentBlocked=true）');

    // 5. 非法 nonce 伪造 postMessage 必须被宿主忽略
    await previewFrame.executeJavaScript(`
      window.parent.postMessage({
        channel: 'daxe-studio',
        version: 1,
        nonce: 'forged-wrong-nonce-999999',
        type: 'nav:changed',
        payload: { url: window.location.origin + '/hijacked', route: '/hijacked' }
      }, ${JSON.stringify(hostOrigin)});
    `);
    await waitFor(
      () =>
        win.webContents.executeJavaScript(`
          (document.querySelector('[data-testid="studio-bridge-rejected-count"]')?.textContent || '').includes('已拦截 1')
        `),
      '非法 nonce 拦截计数',
    );
    const routeAfterForge = await win.webContents.executeJavaScript(`
      document.querySelector('[data-testid="studio-route-input"]').value
    `);
    assert.equal(routeAfterForge, '/', '非法 nonce 的路由跳转必须被忽略');
    console.log('✔ [4/7] 非法 nonce 消息拦截断言通过');

    // 6. 左侧 AI 对话改代码 → 右侧壳内预览 1~2 秒内实时 HMR 更新标题与颜色 + S3 SSE 日志实时到达
    const hmrStart = Date.now();
    await win.webContents.executeJavaScript(`
      (() => {
        const input = document.querySelector('[data-testid="studio-chat-input"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(input, '把首页标题改为 Daxe Studio 实机热更新，背景改为深蓝');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()
    `);
    await waitFor(
      () => win.webContents.executeJavaScript(`!document.querySelector('[data-testid="studio-chat-send"]').disabled`),
      '发送按钮启用',
    );
    await win.webContents.executeJavaScript(`
      document.querySelector('[data-testid="studio-chat-send"]').click();
    `);

    const hmrUpdated = await waitFor(
      () =>
        previewFrame.executeJavaScript(`
          (() => {
            const title = document.getElementById('hero-title')?.textContent;
            const bg = getComputedStyle(document.body).backgroundColor;
            return title === 'Daxe Studio 实机热更新' && bg === 'rgb(15, 23, 42)' ? { title, bg } : null;
          })()
        `),
      '右侧壳内预览实时 HMR 更新标题与颜色',
      2000,
    );
    const hmrElapsedMs = Date.now() - hmrStart;
    assert.equal(hmrUpdated.title, 'Daxe Studio 实机热更新');
    assert.equal(hmrUpdated.bg, 'rgb(15, 23, 42)');
    assert.ok(hmrElapsedMs < 2000, `HMR 更新耗时 ${hmrElapsedMs}ms 应小于 2000ms`);

    const statusHmrText = await waitFor(
      () =>
        win.webContents.executeJavaScript(`
          (() => {
            const text = document.querySelector('[data-testid="studio-status-hmr"]')?.textContent || '';
            return /HMR\\s+\\d+ms/.test(text) ? text : null;
          })()
        `),
      '状态条实时 HMR 耗时更新',
    );
    // 展开底部日志面板验证 S3 studio.log 实时到达
    await win.webContents.executeJavaScript(`
      document.querySelector('[data-testid="studio-bottom-toggle"]').click();
    `);
    await waitFor(
      () =>
        win.webContents.executeJavaScript(`
          (document.querySelector('[data-testid="studio-log-stream-runtime"]')?.textContent || '').includes('[vite] hmr update /src/App.tsx')
        `),
      'S3 SSE studio.log 实时日志展示',
    );
    console.log(`✔ [5/7] 左 AI 改代码 → 右壳内预览 ${hmrElapsedMs}ms 实时 HMR 更新（${statusHmrText}）+ S3 SSE 日志全链路通过`);

    // 7. 验证 Daxe 弹窗/菜单覆盖在预览 iframe 上方不被遮挡 + 开发模式切换 + 分栏拖拽累积
    await win.webContents.executeJavaScript(`
      document.querySelector('#create-btn').click();
    `);
    const overlayCheck = await waitFor(
      () =>
        win.webContents.executeJavaScript(`
          (() => {
            const dialog = document.querySelector('#create-issue-dialog');
            if (!dialog) return null;
            const iframe = document.querySelector('[data-testid="studio-preview-iframe"]');
            const rect = iframe.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            return { hitInsideDialog: Boolean(hit && dialog.contains(hit)), hitTag: hit?.tagName || '' };
          })()
        `),
      '新建弹窗覆盖预览 iframe 校验',
    );
    assert.equal(overlayCheck.hitInsideDialog, true, `Daxe 弹窗应覆盖预览上方，实际命中 ${overlayCheck.hitTag}`);
    await win.webContents.executeJavaScript(`
      document.querySelector('#create-issue-dialog [data-close]')?.click();
    `);
    console.log('✔ [6/7] Daxe 弹窗覆盖在嵌入式预览 iframe 上方不被遮挡验证通过');

    // 验证专注/开发模式切换与分栏拖拽累积
    await win.webContents.executeJavaScript(`
      (() => {
        const resizer = document.querySelector('[data-testid="studio-resizer-chat"]');
        const r = resizer.getBoundingClientRect();
        resizer.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: r.left }));
        window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.left + 40 }));
        window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.left + 90 }));
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: r.left + 90 }));
      })()
    `);
    const draggedWidth = await win.webContents.executeJavaScript(`
      parseFloat(document.querySelector('[data-testid="studio-chat-pane"]').style.width)
    `);
    assert.ok(draggedWidth > 40, `分栏拖拽后宽度应大于 40%，实际 ${draggedWidth}%`);

    await win.webContents.executeJavaScript(`
      document.querySelector('[data-testid="studio-mode-dev"]').click();
    `);
    await waitFor(
      () =>
        win.webContents.executeJavaScript(`
          Boolean(document.querySelector('[data-testid="studio-file-tree-pane"]') && document.querySelector('[data-testid="studio-right-tab-code"]'))
        `),
      '开发模式文件树与代码标签就绪',
    );
    console.log(`✔ [7/7] 分栏连续拖拽累积（${draggedWidth}%）与专注/开发模式切换验证通过`);
    console.log('\nTAN-11266 Electron E2E ACCEPTANCE PASS');
  } finally {
    win.destroy();
    for (const res of state.studioSseClients) res.end();
    for (const res of state.previewHmrClients) res.end();
    await new Promise((r) => hostServer.close(r));
    await new Promise((r) => previewServer.close(r));
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* ignore Windows cleanup delay */
    }
  }
}

app
  .whenReady()
  .then(() => run())
  .then(() => app.exit(0))
  .catch((error) => {
    console.error('✖ TAN-11266 Electron E2E FAILED:', error);
    app.exit(1);
  });
