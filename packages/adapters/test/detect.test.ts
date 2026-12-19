import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyStderr, detectClaudeCli, detectCli, needsShell, type DetectRunOutcome } from '../src/detect.ts';

const resolved = (value: string | null) => () => value;
const run = (outcome: DetectRunOutcome) => async (): Promise<DetectRunOutcome> => outcome;

test('needsShell：win32 的 .cmd/.bat 与裸命令需要 shell，.exe 与 *nix 不需要', () => {
  assert.equal(needsShell('C:\\node\\claude.cmd', 'win32'), true);
  assert.equal(needsShell('dsh.bat', 'win32'), true);
  assert.equal(needsShell('claude', 'win32'), true);
  assert.equal(needsShell('claude.exe', 'win32'), false);
  assert.equal(needsShell('claude', 'linux'), false);
});

test('未安装：resolve 不到 → missing 且带安装提示', async () => {
  const result = await detectCli({
    command: 'no-such-cli',
    resolveImpl: resolved(null),
    runImpl: run({ status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(result.status, 'missing');
  assert.equal(result.path, null);
  assert.match(result.detail, /请先安装/);
});

test('已安装：--version 输出解析为 version，状态 connected', async () => {
  const result = await detectCli({
    command: 'claude',
    resolveImpl: resolved('/usr/local/bin/claude'),
    runImpl: run({ status: 0, stdout: '2.1.0 (Claude Code)\n', stderr: '' }),
  });
  assert.equal(result.status, 'connected');
  assert.equal(result.version, '2.1.0 (Claude Code)');
  assert.equal(result.path, '/usr/local/bin/claude');
});

test('Claude 已安装时，按真实认证状态区分已连接、待登录和诊断失败', async () => {
  for (const [auth, expected] of [
    [{ status: 0, stdout: '{"loggedIn":true,"email":"private@example.com"}', stderr: '' }, 'connected'],
    [{ status: 1, stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '' }, 'unauthenticated'],
    [{ status: 1, stdout: 'unrecognized command', stderr: '' }, 'error'],
  ] as const) {
    const calls: string[][] = [];
    const result = await detectClaudeCli({
      command: 'claude',
      resolveImpl: resolved('/usr/local/bin/claude'),
      runImpl: async (_command, args) => {
        calls.push(args);
        return args[0] === '--version' ? { status: 0, stdout: '2.1.332 (Claude Code)', stderr: '' } : auth;
      },
    });
    assert.deepEqual(calls, [['--version'], ['auth', 'status']]);
    assert.equal(result.status, expected);
    assert.equal(result.version, '2.1.332 (Claude Code)');
    assert.doesNotMatch(result.detail, /private@example.com/);
  }
});

test('未登录：stderr 命中登录关键字 → unauthenticated', async () => {
  const result = await detectCli({
    command: 'claude',
    resolveImpl: resolved('/usr/local/bin/claude'),
    runImpl: run({ status: 1, stdout: '', stderr: 'Error: Not logged in. Please log in first.' }),
  });
  assert.equal(result.status, 'unauthenticated');
  assert.match(result.detail, /未登录/);
});

test('限流：仍算 connected，但 detail 说明被限流', async () => {
  const result = await detectCli({
    command: 'gemini',
    resolveImpl: resolved('/usr/bin/gemini'),
    runImpl: run({ status: 0, stdout: '', stderr: '429 too many requests' }),
  });
  assert.equal(result.status, 'connected');
  assert.match(result.detail, /限流/);
});

test('超时/异常：归一为 error，不抛出', async () => {
  const timeoutError = Object.assign(new Error('Command failed: ETIMEDOUT'), { name: 'Error' });
  const timedOut = await detectCli({
    command: 'slow',
    resolveImpl: resolved('/usr/bin/slow'),
    runImpl: run({ status: null, stdout: '', stderr: '', error: timeoutError }),
  });
  assert.equal(timedOut.status, 'error');
  assert.match(timedOut.detail, /探测超时|ETIMEDOUT/);

  const thrown = await detectCli({
    command: 'boom',
    resolveImpl: () => {
      throw new Error('where failed');
    },
    runImpl: run({ status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(thrown.status, 'error');
  assert.match(thrown.detail, /where failed/);

  const nonZero = await detectCli({
    command: 'weird',
    resolveImpl: resolved('/usr/bin/weird'),
    runImpl: run({ status: 2, stdout: '', stderr: 'bad flag' }),
  });
  assert.equal(nonZero.status, 'error');
  assert.match(nonZero.detail, /bad flag/);
});

test('classifyStderr：登录/限流/普通错误分类', () => {
  assert.equal(classifyStderr('invalid api key')?.status, 'unauthenticated');
  assert.equal(classifyStderr('429 too many requests')?.status, 'connected');
  assert.equal(classifyStderr('some other output'), null);
});

test('探测是异步的：慢探测期间事件循环不被阻塞', async () => {
  let release: (() => void) | undefined;
  const pending = detectCli({
    command: 'slow',
    resolveImpl: resolved('/usr/bin/slow'),
    runImpl: () =>
      new Promise<DetectRunOutcome>((resolve) => {
        release = () => resolve({ status: 0, stdout: '1.0.0', stderr: '' });
      }),
  });

  let ticked = false;
  setImmediate(() => {
    ticked = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ticked, true, '探测未完成时其它任务应能执行');
  release?.();
  assert.equal((await pending).status, 'connected');
});
