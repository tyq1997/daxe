#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, stripVTControlCharacters } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const entry = join(import.meta.dirname, 'acceptance-tan-ux08-desktop-entry.mjs');
const processProbe = join(import.meta.dirname, 'acceptance-tan-ux08-desktop-processes.ps1');
const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    'project-flow': { type: 'boolean' },
    narrow: { type: 'boolean' },
    help: { type: 'boolean' },
  },
});
if (values.help) {
  console.log('node scripts/acceptance-tan-ux08-desktop.mjs [--out <证据父目录>] [--project-flow] [--narrow]');
  process.exit(0);
}
if (process.platform !== 'win32') throw new Error('请在有交互桌面的 Windows 会话运行');

const evidenceParent = resolve(values.out ?? tmpdir());
mkdirSync(evidenceParent, { recursive: true });
const out = mkdtempSync(join(evidenceParent, 'daex-ux08-evidence-'));
const work = mkdtempSync(join(tmpdir(), 'daex-ux08-state-'));
const profile = join(work, 'profile');
const dbFile = join(profile, 'data', 'daex.db');
const logDir = join(profile, 'logs');
const commentBody = 'TAN-11098 Windows Electron 冷启动验收评论';
const projectName = '升级前保留项目';
const milestoneName = '升级前里程碑';
const issueTitle = '升级前事项';
const issueId = 't11003-legacy-issue';
const commentsPath = '/api/issues/' + issueId + '/comments';
const results = [];
const artifacts = [];
const secrets = [];
let interrupted = false;
let stateMayHaveProcesses = false;
let expect;
let chromium;
let executable;
let owner;
let member;
let issueIdentifier;
let commentId;
let projectFlow;
let written;

function redact(input) {
  let result = input;
  for (const [value, replacement] of [
    [work, '<run-state>'],
    [out, '<evidence>'],
    [pathToFileURL(root).href, '<worktree>'],
    [root, '<worktree>'],
    [homedir(), '<home>'],
    [hostname(), '<host>'],
    ...secrets.map((secret) => [secret, '[redacted]']),
  ]) {
    result = result
      .replaceAll(value, replacement)
      .replaceAll(value.replaceAll('\\', '/'), replacement)
      .replaceAll(value.replaceAll('\\', '\\\\'), replacement);
  }
  return stripVTControlCharacters(result)
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted-jwt]')
    .replace(/ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[-\w]+/g, '<cdp>')
    .replace(/\b(?:Bearer\s+[\w./+=-]+|[0-9a-f]{64})\b/gi, '[redacted]');
}

function save(name, data) {
  writeFileSync(
    join(out, name),
    typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n',
  );
  if (!artifacts.includes(name)) artifacts.push(name);
}

async function check(name, action, enabled = true) {
  if (!enabled) {
    results.push({ name, status: 'skipped' });
    return false;
  }
  try {
    const detail = await action();
    results.push({ name, status: 'passed', detail });
    console.log('PASS ' + name);
    return true;
  } catch (error) {
    const detail = redact(error.stack ?? String(error));
    results.push({ name, status: 'failed', detail });
    console.error('FAIL ' + name + '\n' + detail);
    return false;
  }
}

function winEnv(lifecycle, quitFile) {
  const system = process.env.SystemRoot ?? 'C:\\Windows';
  return {
    SystemRoot: system,
    SystemDrive: process.env.SystemDrive ?? 'C:',
    WINDIR: system,
    ComSpec: join(system, 'System32', 'cmd.exe'),
    Path: [dirname(process.execPath), join(system, 'System32'), system].join(';'),
    APPDATA: join(work, 'roaming'),
    LOCALAPPDATA: join(work, 'local'),
    USERPROFILE: join(work, 'home'),
    TEMP: join(work, 'temp'),
    TMP: join(work, 'temp'),
    DAEX_DESKTOP_NODE_PATH: process.execPath,
    DAEX_AUTH_API_BASE_URL: 'http://127.0.0.1',
    DAEX_DISPATCH_LOOP: '0',
    TAN_UX08_PROFILE: profile,
    TAN_UX08_LIFECYCLE: lifecycle,
    TAN_UX08_QUIT: quitFile,
    ...(values.narrow ? { TAN_UX08_NARROW: '1' } : {}),
  };
}

function withProcessLog(file, start) {
  const fd = openSync(file, 'w');
  try {
    return start(['ignore', fd, fd]);
  } finally {
    closeSync(fd);
  }
}

function runTool(executable, args, timeout) {
  const file = join(work, 'windows-probe.txt');
  const result = withProcessLog(file, (stdio) =>
    spawnSync(executable, args, {
      stdio,
      timeout,
      windowsHide: true,
    }),
  );
  if (result.error) throw result.error;
  const output = readLog(file);
  if (result.status !== 0)
    throw new Error(basename(executable) + ' exit ' + result.status + '\n' + output);
  return output;
}

function nativeState(pid, rootStartedAfter, known = [], trackedOnly = false) {
  const shell = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const args = [
    '-NoProfile', '-NonInteractive', '-File', processProbe,
    '-RootPid', String(pid), '-RootStartedAfter', String(rootStartedAfter),
  ];
  if (known.length) args.push('-KnownProcesses', known.join(','));
  if (trackedOnly) args.push('-TrackedOnly');
  return JSON.parse(runTool(shell, args, 25_000));
}

function localUrl(url) {
  const parsed = new URL(url);
  assert(
    parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && parsed.port,
    '窗口必须加载本次回环服务',
  );
  return parsed.origin;
}

async function health(window, baseUrl) {
  const detail = {};
  for (const path of ['/health', '/ready']) {
    const response = await fetch(baseUrl + path, {
      signal: AbortSignal.timeout(5_000),
      redirect: 'error',
    });
    assert.equal(response.status, 200, path);
    const body = await response.json();
    assert.equal(body.ok, true, path);
    if (path === '/ready') assert.equal(body.ready, true);
    detail[path] = response.status;
  }
  assert.equal(
    await window.evaluate(async () => {
      const connected = await window.daexDesktop.getSession();
      return connected.baseUrl === location.origin && Boolean(connected.token);
    }),
    true,
    '桌面 preload 必须连接同源服务',
  );
  return detail;
}

function uiResponse(page, method, path) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === method &&
      response.url().startsWith(new URL(page.url()).origin + '/') &&
      new URL(response.url()).pathname === path,
  );
}

async function login(page, user) {
  const switchToLogin = page.getByTestId('auth-to-login');
  await switchToLogin.click();
  await page.getByTestId('auth-email').fill(user.email);
  await page.getByTestId('auth-password').fill(user.password);
  await page.getByTestId('auth-remember').uncheck();
  const [response] = await Promise.all([
    uiResponse(page, 'POST', '/api/auth/login'),
    page.getByTestId('auth-submit').click(),
  ]);
  assert.equal(response.status(), 200, '本地登录');
  assert.equal((await response.json()).user.id, user.id);
  await expect(page.getByTestId('auth-page')).toBeHidden();
  if (values.narrow && values['project-flow']) {
    await expect(page.getByRole('button', { name: '打开导航' })).toBeVisible();
  } else {
    await expect(page.locator('a[data-nav="项目"]').first()).toBeVisible();
  }
  return { identity: user.id, status: response.status() };
}

async function shot(page, name) {
  await page.screenshot({ path: join(out, name) });
  artifacts.push(name);
}

async function lists(page, phase, refresh) {
  await page.locator('a[data-nav="项目"]').first().click();
  const project = page.locator('.projects-linear-row').filter({ hasText: projectName });
  await expect(project).toBeVisible();
  if (refresh) {
    await page.reload();
    await expect(project).toBeVisible();
  }
  await shot(page, phase + '-projects.png');
  await project.click();
  await expect(page.getByText(milestoneName, { exact: true }).first()).toBeVisible();
  await page.locator('button[data-tab="issues"]').click();
  await page.locator('button[data-issue-layout="list"]').click();
  const issue = page.locator('.project-issue-row').filter({ hasText: issueTitle });
  await expect(issue).toContainText(issueIdentifier);
  if (refresh) {
    await page.reload();
    await expect(issue).toContainText(issueIdentifier);
  }
  await shot(page, phase + '-issues.png');
  const [comments] = await Promise.all([
    uiResponse(page, 'GET', commentsPath),
    issue.getByRole('link').click(),
  ]);
  assert.equal(comments.status(), 200);
  await expect(page.getByTestId('issue-detail')).toBeVisible();
  await expect(page.getByTestId('subscription-toggle')).toBeEnabled();
  return {
    project: projectName,
    milestone: milestoneName,
    issue: issueIdentifier,
    refreshed: refresh,
  };
}

async function submitComment(page) {
  const thread = page.getByTestId('comment-thread');
  const editor = thread.getByRole('textbox', { name: /写评论/ });
  await editor.fill(commentBody);
  await expect(editor).toHaveValue(commentBody);
  await expect(thread.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  const [response] = await Promise.all([
    uiResponse(page, 'POST', commentsPath),
    editor.press('Control+Enter'),
  ]);
  assert.equal(response.status(), 201);
  const comment = await response.json();
  assert.equal(comment.authorId, owner.id);
  assert.equal(comment.body, commentBody);
  assert(comment.id);
  commentId = comment.id;
  await expect(thread.getByTestId('comment-' + commentId)).toContainText(commentBody);
  await shot(page, 'cold-comment.png');
  return { status: response.status(), commentId, author: owner.id };
}

async function readComment(page) {
  const comment = page.getByTestId('comment-' + commentId);
  await expect(comment).toContainText(commentBody);
  const nextRead = uiResponse(page, 'GET', commentsPath).then(async (response) => {
    assert.equal(response.status(), 200);
    const { items } = await response.json();
    return { items, status: response.status() };
  });
  const [{ items, status }] = await Promise.all([nextRead, page.reload()]);
  const matches = items.filter((comment) => comment.body === commentBody);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].id, commentId);
  assert.equal(matches[0].authorId, owner.id);
  await expect(page.getByTestId('comment-' + commentId)).toContainText(commentBody);
  await shot(page, 'restart-comment.png');
  return { status, commentId, author: owner.id, copies: matches.length };
}

function readLog(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

async function sessionRun(phase, enabled, user, exercise) {
  const lifecycle = join(out, phase + '-lifecycle.jsonl');
  const quitFile = join(work, phase + '-quit');
  const processLog = join(logDir, phase + '-electron.log');
  const serverLog = join(logDir, 'server.log');
  const desktopLog = join(logDir, 'desktop.log');
  const startServerLog = readLog(serverLog).length;
  const startDesktopLog = readLog(desktopLog).length;
  let child;
  let browser;
  let page;
  let baseUrl;
  let pid;
  let rootStartedAfter;
  let windows;
  let serverPid;
  let launchError;
  const started = await check(
    phase + ' Windows 可见窗口',
    async () => {
      rootStartedAfter = Date.now();
      child = withProcessLog(processLog, (stdio) =>
        spawn(
          executable,
          [
            '--remote-debugging-port=0',
            '--remote-debugging-address=127.0.0.1',
            '--user-data-dir=' + profile,
            entry,
          ],
          { cwd: root, env: winEnv(lifecycle, quitFile), stdio },
        ),
      );
      pid = child.pid;
      stateMayHaveProcesses = Boolean(pid);
      child.on('error', (error) => {
        launchError = error;
      });
      const debuggerUrl = await waitFor(
        () => {
          if (launchError) throw launchError;
          if (child.exitCode !== null) {
            throw new Error(
              'Electron 提前退出，代码 ' +
                child.exitCode +
                ' (0x' +
                (child.exitCode >>> 0).toString(16) +
                ')',
            );
          }
          return readLog(processLog).match(
            /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[-\w]+)/,
          )?.[1];
        },
        45_000,
        'Electron DevTools',
      );
      browser = await chromium.connectOverCDP(debuggerUrl, { timeout: 10_000 });
      const context = browser.contexts()[0];
      page = context.pages()[0] ?? (await context.waitForEvent('page', { timeout: 40_000 }));
      await page.waitForURL((url) => url.protocol === 'http:' && url.hostname === '127.0.0.1', {
        timeout: 40_000,
      });
      baseUrl = localUrl(page.url());
      page.setDefaultTimeout(12_000);
      await page.getByTestId('auth-page').waitFor();
      await waitFor(
        () => readLog(lifecycle).includes('"event":"window-shown"'),
        5_000,
        'Electron BrowserWindow show',
      );
      windows = await waitFor(
        async () => {
          const current = await nativeState(pid, rootStartedAfter);
          return current.sessionId > 0 && current.mainWindowHandle > 0 ? current : null;
        },
        8_000,
        'Windows 交互会话可见主窗口句柄',
      );
      if (values.narrow) {
        await waitFor(
          async () => (await page.evaluate(() => window.outerWidth)) <= 960,
          5_000,
          '原生 Windows 窗口缩至 960px',
        );
      }
      const viewport = await page.evaluate(() => ({
        width: window.innerWidth, height: window.innerHeight, windowWidth: window.outerWidth,
      }));
      await shot(page, phase + '-window.png');
      return { ...windows, pid, baseUrl, chromiumVersion: browser.version(), viewport };
    },
    enabled && !interrupted,
  );
  const healthy = await check(
    phase + ' 内置服务 HTTP 与 preload',
    async () => {
      const listening = readLog(serverLog)
        .slice(startServerLog)
        .split('\n')
        .find((line) => line.includes('Server listening at ' + baseUrl));
      assert(listening, '未找到本次内置服务启动日志');
      serverPid = JSON.parse(listening).pid;
      assert(windows.pids.includes(serverPid), '服务 PID 不在本次 Electron 进程树中');
      return { ...(await health(page, baseUrl)), serverPid };
    },
    started && !interrupted,
  );
  const loggedIn = await check(
    phase + ' 桌面表单登录',
    () => login(page, user),
    healthy && !interrupted,
  );
  const listed = await check(
    phase + (values['project-flow'] ? ' 项目协作与返回焦点' : ' 项目、里程碑与事项'),
    async () => {
      if (!values['project-flow']) return lists(page, phase, true);
      const { writeFromProject, replyFromProject, readOnlyProject, openEmptyTeamProject } =
        await import('./acceptance-tan-ux08-project-flow.mjs');
      const capture = (name) => shot(page, name + '.png');
      if (phase === 'restart') return replyFromProject(page, projectFlow, written, capture);
      if (phase === 'viewer') return readOnlyProject(page, projectFlow, written, capture);
      written = await writeFromProject(page, projectFlow, capture);
      const empty = await openEmptyTeamProject(
        page, projectFlow.otherTeam.id, projectFlow.emptyProject.name, capture,
      );
      return { ...written, otherTeam: empty };
    },
    loggedIn && !interrupted && (!values['project-flow'] || phase === 'cold' || Boolean(written)),
  );
  if (!values['project-flow']) {
    await check(
      phase + ' 评论' + (phase === 'cold' ? '写入' : '持久化读回'),
      () => exercise(page),
      listed && !interrupted && (phase === 'cold' || Boolean(commentId)),
    );
  }
  const stopped = await check(
    phase + ' 退出日志及子进程清理',
    async () => {
      let known = windows?.identities ?? [];
      let probeError;
      try {
        known = nativeState(pid, rootStartedAfter, known).identities;
      } catch (error) {
        probeError = error;
      }
      let forced = false;
      if (child.exitCode === null && child.signalCode === null) {
        writeFileSync(quitFile, '');
        try {
          await waitFor(
            () => child.exitCode !== null || child.signalCode !== null,
            12_000,
            'Electron app.quit()',
          );
        } catch {
          if (
            child.exitCode === null && child.signalCode === null &&
            nativeState(pid, rootStartedAfter, known, true).pids.includes(pid)
          ) {
            forced = true;
            runTool(
              join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
              ['/PID', String(pid), '/T', '/F'],
              8_000,
            );
          }
        }
      }
      const deadline = Date.now() + 8_000;
      let remaining;
      do {
        const tracked = nativeState(pid, rootStartedAfter, known, true);
        known = [...new Set([...known, ...tracked.identities])];
        remaining = tracked.pids;
        if (remaining.length) await delay(250);
      } while (remaining.length && Date.now() < deadline);
      const events = readLog(lifecycle)
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line).event);
      save(phase + '-processes.json', {
        pid,
        serverPid,
        beforeQuit: known.map((process) => Number(process.split(':', 1)[0])),
        remaining,
        forced,
        exitCode: child.exitCode,
        events,
        ...(probeError ? { probeError: redact(probeError.message) } : {}),
      });
      if (!remaining.length) stateMayHaveProcesses = false;
      assert.deepEqual(remaining, [], '本次 Electron 进程树仍有残留');
      assert(!forced && child.exitCode === 0, '本次 Electron 未正常退出');
      if (probeError) throw probeError;
      assert(
        events.includes('before-quit') && events.includes('will-quit') && events.at(-1) === 'quit',
        '缺失正常退出日志',
      );
      assert(
        windows?.pids.some((child) => child !== pid),
        '启动时未记录本次原生子进程',
      );
      return { remaining, events, serverPid };
    },
    enabled && stateMayHaveProcesses,
  );
  if (existsSync(lifecycle)) artifacts.push(basename(lifecycle));
  const output = readLog(processLog).slice(-20_000);
  if (output) save(phase + '-electron.txt', redact(output));
  for (const [name, file, offset] of [
    ['server', serverLog, startServerLog],
    ['desktop', desktopLog, startDesktopLog],
  ]) {
    const contents = readLog(file).slice(offset);
    if (contents) save(phase + '-' + name + '.txt', redact(contents));
  }
  return stopped;
}

function onSignal() {
  interrupted = true;
  console.error('已收到退出信号，正在结束本次桌面验收');
}

async function waitFor(probe, timeout, label) {
  const deadline = Date.now() + timeout;
  do {
    const value = await probe();
    if (value) return value;
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error(label + ' 未就绪（' + timeout + 'ms）');
}
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

console.log('证据目录 ' + out);
console.log('本次临时状态 ' + work);
const prerequisites = await check('开发构建与锁定的 Electron', async () => {
  for (const file of [
    'apps/server/dist/server.js',
    'apps/server/dist/db/indexes.sql',
    'apps/server/dist/db/fts.sql',
    'apps/web/dist/index.html',
    'apps/desktop/dist/main.js',
    'apps/desktop/dist/preload.cjs',
    'node_modules/electron/dist/electron.exe',
  ]) {
    assert(existsSync(join(root, file)), '缺少 ' + file + '，请按验收文档准备');
  }
  ({ expect, chromium } = await import('@playwright/test'));
  executable = join(root, 'node_modules/electron/dist/electron.exe');
  return {
    node: process.version,
    electron: JSON.parse(readLog(join(root, 'node_modules/electron/package.json'))).version,
  };
});
const seeded = await check(
  '临时 SQLite 与双身份夹具',
  async () => {
    const { prepareDataset, TEAMS, USERS } = await import('./tan11003-data.mjs');
    [owner, member] = USERS;
    issueIdentifier = TEAMS[0].key + '-1';
    secrets.push(...USERS.flatMap((user) => [user.email, user.password]));
    for (const dir of [
      logDir,
      join(work, 'temp'),
      join(work, 'home'),
      join(work, 'local'),
      join(work, 'roaming'),
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    if (values['project-flow']) {
      mkdirSync(dirname(dbFile), { recursive: true });
      const { startFixture, labels, names, otherTeam } = await import('./acceptance-tan-ux08-web.fixture.ts');
      const fixture = await startFixture({ snapshot: dbFile, projectFlow: true });
      assert.ok(fixture.viewer && fixture.emptyProject);
      ({ owner, member } = fixture);
      secrets.push(
        ...[owner, member, fixture.outsider, fixture.viewer].flatMap((user) => [user.email, user.password]),
      );
      try {
        projectFlow = {
          ...fixture,
          otherTeam,
          label: { id: labels.added, name: names.addedLabel },
          update: names.update,
        };
        return {
          source: 'fresh SQLite snapshot of synthetic UX08 fixture',
          project: fixture.project.name,
          milestone: fixture.milestone.name,
          issue: fixture.primary.id,
        };
      } finally {
        await fixture.close();
      }
    }
    const prepared = await prepareDataset('upgrade', dbFile, work);
    return {
      migrations: prepared.migrationState.count,
      project: projectName,
      milestone: milestoneName,
      issue: issueIdentifier,
    };
  },
  prerequisites && !interrupted,
);
const first = await sessionRun('cold', seeded, owner, submitComment);
const second = await sessionRun('restart', first, member, readComment);
if (values['project-flow']) {
  await sessionRun('viewer', second && Boolean(projectFlow?.viewer), projectFlow?.viewer);
}
await check('删除本次临时状态', async () => {
  assert(!stateMayHaveProcesses, '尚未确认进程退出，保留本次临时状态');
  assert.equal(dirname(work), resolve(tmpdir()));
  assert(basename(work).startsWith('daex-ux08-state-'));
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  assert(!existsSync(work));
});
const counts = Object.fromEntries(
  ['passed', 'failed', 'skipped'].map((status) => [
    status,
    results.filter((result) => result.status === status).length,
  ]),
);
save('summary.json', {
  at: new Date().toISOString(),
  baseline: /^[a-f0-9]{40}$/.test(process.env.UX08_BASELINE ?? '')
    ? process.env.UX08_BASELINE
    : null,
  flow: values['project-flow'] ? 'project-collaboration' : 'upgrade-comment-persistence',
  runnerSha256: createHash('sha256')
    .update(readFileSync(import.meta.filename))
    .digest('hex'),
  counts,
  interrupted,
  results,
  artifacts,
});
console.log(JSON.stringify(counts));
process.exitCode = interrupted || counts.failed || counts.skipped ? 1 : 0;
