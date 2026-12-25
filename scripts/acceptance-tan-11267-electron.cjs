/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * TAN-11267 Electron 实机冒烟：
 *   构建桌面端（pnpm --filter @daex/desktop build）后运行
 *     node_modules/electron/dist/electron.exe scripts/acceptance-tan-11267-electron.cjs
 *
 * 创建 800x500 主窗口，页面内嵌来自另一 origin 的 iframe 预览（红色 120x60
 * 目标元素 + 绿色背景），通过 preload 暴露的 window.daexDesktop.studioCaptureRect
 * 截取整窗口 / 预览区 / 元素局部，并按像素位置验证 PNG 与页面坐标精确吻合。
 */

const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'apps', 'desktop', 'dist');
const preload = path.join(dist, 'preload.cjs');
if (!existsSync(preload) || !existsSync(path.join(dist, 'studio-capture-main.js'))) {
  console.error('缺少桌面端构建产物：先运行 pnpm --filter @daex/desktop build');
  process.exit(2);
}

const WIDTH = 800;
const HEIGHT = 500;
const IFRAME_RECT = { x: 220, y: 40, width: 360, height: 240 };
const TARGET_RECT = { x: 260, y: 70, width: 120, height: 60 };
const stateDir = mkdtempSync(path.join(os.tmpdir(), 'daex-tan11267-electron-'));
const evidenceDir = path.resolve(process.env.DAEX_STUDIO_CAPTURE_OUT || stateDir);
mkdirSync(evidenceDir, { recursive: true });
app.setPath('userData', path.join(stateDir, 'userData'));
app.commandLine.appendSwitch('force-device-scale-factor', '1');

const IFRAME_HTML = [
  '<!doctype html><html><head><meta charset="utf-8"><title>Studio Preview Fixture</title></head>',
  '<body style="margin:0;width:360px;height:240px;overflow:hidden;background:#00ff00">',
  '<div id="target" style="position:absolute;left:40px;top:30px;width:120px;height:60px;background:#ff0000">',
  '</div></body></html>',
].join('');

const PARENT_HTML = [
  '<!doctype html><html><head><meta charset="utf-8"><title>Daxe Studio Shell Fixture</title>',
  '<style>html,body{margin:0;width:100%;height:100%;overflow:hidden}</style></head>',
  '<body style="background:#111111">',
  '<div id="sidebar" style="position:absolute;left:0;top:0;width:200px;height:100%;background:#0000ff"></div>',
  '<div id="preview" style="position:absolute;left:200px;top:0;width:600px;height:500px;background:#888888">',
  '<iframe id="preview-frame" style="position:absolute;left:20px;top:40px;width:360px;height:240px;border:0"',
  ' src="__IFRAME_SRC__"></iframe></div></body></html>',
].join('');

function listen(server, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

function bgraPixel(bitmap, width, x, y) {
  const offset = (y * width + x) * 4;
  return { r: bitmap[offset + 2], g: bitmap[offset + 1], b: bitmap[offset] };
}

function closeTo(actual, expected, tolerance = 24) {
  return (
    Math.abs(actual.r - expected.r) <= tolerance &&
    Math.abs(actual.g - expected.g) <= tolerance &&
    Math.abs(actual.b - expected.b) <= tolerance
  );
}

function expectColor(result, rect, relX, relY, expected, label) {
  const png = Buffer.from(result.base64, 'base64');
  const image = nativeImage.createFromBuffer(png);
  const size = image.getSize();
  const pngWidth = png.readUInt32BE(16);
  const pngHeight = png.readUInt32BE(20);
  assert.equal(pngWidth, rect.width, `${label} PNG 宽应为 ${rect.width}`);
  assert.equal(pngHeight, rect.height, `${label} PNG 高应为 ${rect.height}`);
  assert.deepEqual({ width: size.width, height: size.height }, { width: rect.width, height: rect.height }, `${label} nativeImage 尺寸`);
  const bitmap = image.toBitmap();
  const actual = bgraPixel(bitmap, pngWidth, relX, relY);
  assert.ok(
    closeTo(actual, expected),
    `${label} 像素 (${relX},${relY}) 期望 rgb(${expected.r},${expected.g},${expected.b})，实际 rgb(${actual.r},${actual.g},${actual.b})`,
  );
  return actual;
}

const RED = { r: 255, g: 0, b: 0 };
const GREEN = { r: 0, g: 255, b: 0 };
const BLUE = { r: 0, g: 0, b: 255 };
const GRAY = { r: 136, g: 136, b: 136 };

async function main() {
  const { captureStudioRectFromWindow, toStudioCaptureResult } = await import(
    pathToFileURL(path.join(dist, 'studio-capture-main.js')).href
  );

  const iframeServer = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(IFRAME_HTML);
  });
  const parentServer = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(PARENT_HTML.replace('__IFRAME_SRC__', `http://localhost:${iframePort}/`));
  });
  const iframePort = await listen(iframeServer, 'localhost');
  const parentPort = await listen(parentServer, '127.0.0.1');
  const parentUrl = `http://127.0.0.1:${parentPort}/`;

  const window = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    show: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload,
    },
  });
  ipcMain.on('daex:session-sync', (event) => {
    event.returnValue = { baseUrl: '', token: '' };
  });
  ipcMain.handle('daex:studio-capture-rect', async (event, rect) => {
    if (event.sender !== window.webContents) throw new Error('不受信任的调用来源');
    return toStudioCaptureResult(await captureStudioRectFromWindow(window, rect));
  });

  const invoke = (rect) =>
    window.webContents.executeJavaScript(
      `window.daexDesktop.studioCaptureRect(${JSON.stringify(rect)})`,
      true,
    );

  try {
    await window.loadURL(parentUrl);
    await window.webContents.executeJavaScript(
      'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
      true,
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    const contentSize = window.getContentSize();
    assert.deepEqual(contentSize, [WIDTH, HEIGHT], '主窗口内容区应为 800x500 视口');

    // 1) 整个右侧预览区（iframe 360x240）。
    const preview = await invoke(IFRAME_RECT);
    assert.equal(preview.mimeType, 'image/png');
    assert.deepEqual(preview.rect, IFRAME_RECT);
    const previewTargetCenter = expectColor(preview, IFRAME_RECT, 100, 60, RED, '预览区目标中心');
    const previewBackground = expectColor(preview, IFRAME_RECT, 8, 8, GREEN, '预览区 iframe 背景');
    writeFileSync(path.join(evidenceDir, 'preview-area.png'), Buffer.from(preview.base64, 'base64'));

    // 2) 元素 boundingBox 局部裁切（iframe 内 target 的页面绝对坐标）。
    const element = await invoke(TARGET_RECT);
    assert.deepEqual(element.rect, TARGET_RECT);
    expectColor(element, TARGET_RECT, 0, 0, RED, '元素左上角');
    expectColor(element, TARGET_RECT, 119, 59, RED, '元素右下角');
    expectColor(element, TARGET_RECT, 60, 30, RED, '元素中心');
    writeFileSync(path.join(evidenceDir, 'element.png'), Buffer.from(element.base64, 'base64'));

    // 3) 整个主窗口视口：左侧 sidebar 蓝、右侧预览容器灰、iframe 内目标红。
    const fullRect = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
    const full = await invoke(fullRect);
    assert.deepEqual(full.rect, fullRect);
    const sidebar = expectColor(full, fullRect, 50, 50, BLUE, '主窗口 sidebar');
    const rightPanel = expectColor(full, fullRect, 700, 400, GRAY, '主窗口右侧预览区');
    const fullTarget = expectColor(full, fullRect, TARGET_RECT.x + 60, TARGET_RECT.y + 30, RED, '主窗口内嵌 iframe 目标');
    writeFileSync(path.join(evidenceDir, 'main-window.png'), Buffer.from(full.base64, 'base64'));

    // 4) 安全拦截：越界/负数矩形必须被 preload IPC 拒绝。
    const outOfBounds = await window.webContents.executeJavaScript(
      `window.daexDesktop.studioCaptureRect({x:700,y:400,width:300,height:200}).then(() => 'RESOLVED', (error) => String(error && error.message))`,
      true,
    );
    assert.match(outOfBounds, /超出主窗口视口|OUT_OF_BOUNDS/, '越界矩形应被拒绝');
    assert.ok(!/^RESOLVED$/i.test(outOfBounds));
    const negative = await window.webContents.executeJavaScript(
      `window.daexDesktop.studioCaptureRect({x:-1,y:0,width:20,height:20}).then(() => 'RESOLVED', (error) => String(error && error.message))`,
      true,
    );
    assert.match(negative, /负数|INVALID_RECT/, '负数矩形应被拒绝');

    // 5) 延迟：已显示窗口的连续 5 次预览区截图，记录中位数（含 IPC + Base64）。
    const samples = [];
    for (let i = 0; i < 5; i += 1) {
      const started = Date.now();
      const shot = await invoke(IFRAME_RECT);
      samples.push(Date.now() - started);
      assert.equal(shot.width, IFRAME_RECT.width);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)];
    assert.ok(medianMs < 1500, `原生区域截图应为毫秒级，实际中位数 ${medianMs}ms`);

    const report = {
      ok: true,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      viewport: contentSize,
      previewArea: {
        rect: IFRAME_RECT,
        targetCenter: previewTargetCenter,
        iframeBackground: previewBackground,
      },
      element: { rect: TARGET_RECT, width: element.width, height: element.height },
      mainWindow: { rect: fullRect, sidebar, rightPanel, iframeTarget: fullTarget },
      rejected: { outOfBounds, negative },
      captureLatencyMs: { samples, medianMs },
      evidenceDir,
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (!window.isDestroyed()) window.destroy();
    await new Promise((resolve) => parentServer.close(resolve));
    await new Promise((resolve) => iframeServer.close(resolve));
  }
}

app.whenReady().then(main).then(() => {
  app.exit(0);
}).catch((error) => {
  console.error('TAN-11267 Electron 实机验证失败：', error && error.stack ? error.stack : error);
  app.exit(1);
});

app.on('window-all-closed', () => undefined);
