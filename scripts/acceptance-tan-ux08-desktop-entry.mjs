import { app, session } from 'electron';
import { appendFileSync, existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const profile = process.env.TAN_UX08_PROFILE;
const lifecycle = process.env.TAN_UX08_LIFECYCLE;
const quitFile = process.env.TAN_UX08_QUIT;
if (![profile, lifecycle, quitFile].every((path) => path && isAbsolute(path))) {
  throw new Error('请通过 acceptance-tan-ux08-desktop.mjs 启动验收实例');
}

const record = (event) => {
  appendFileSync(
    lifecycle,
    `${JSON.stringify({ at: new Date().toISOString(), event, pid: process.pid })}\n`,
  );
};

// 先隔离 Electron 单实例锁和 Chromium 数据，再加载正常开发入口。
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setAsDefaultProtocolClient = () => false;
app.commandLine.appendSwitch('disable-background-networking');
record('entry');
app.on('browser-window-created', (_event, window) => {
  window.on('show', () => {
    if (process.env.TAN_UX08_NARROW === '1') window.setSize(960, 680);
    record('window-shown');
  });
});
app.on('before-quit', () => record('before-quit'));
app.on('will-quit', () => record('will-quit'));
app.on('quit', () => record('quit'));

const quitPoll = setInterval(() => {
  if (existsSync(quitFile)) {
    clearInterval(quitPoll);
    app.quit();
  }
}, 100);
quitPoll.unref();

void app.whenReady().then(() => {
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['<all_urls>'] },
    (request, respond) => {
      const url = new URL(request.url);
      const network = ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol);
      respond({ cancel: network && url.hostname !== '127.0.0.1' });
    },
  );
});

// 主入口依赖 app.whenReady()，并自行创建窗口、托盘和服务子进程。
await import(new URL('../apps/desktop/dist/main.js', import.meta.url).href).catch((error) => {
  appendFileSync(join(profile, 'logs', 'desktop.log'), `${error.stack ?? error}\n`);
  app.quit();
});
