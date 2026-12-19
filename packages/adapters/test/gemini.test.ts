import assert from 'node:assert/strict';
import type { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { RunEventInput } from '@daex/protocol';
import {
  GeminiCliAdapter,
  buildGeminiArgs,
  isBatchScript,
  parseGeminiOutput,
  quoteCmdArg,
  resolveBinPath,
  resolveGeminiBin,
} from '../src/gemini.ts';

type FakeChild = EventEmitter & {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
};

function makeChild(): FakeChild {
  const child = new EventEmitter() as unknown as FakeChild;
  child.pid = 0;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

function fakeSpawn(options: {
  stdout?: string;
  stderr?: string;
  code?: number | null;
  delayMs?: number;
  keepOpen?: boolean;
}) {
  return (() => {
    const child = makeChild();
    setTimeout(() => {
      if (options.stdout) child.stdout.write(options.stdout);
      if (options.stderr) child.stderr.write(options.stderr);
      child.stdout.end();
      if (!options.keepOpen) {
        setTimeout(() => child.emit('close', options.code ?? 0, null), 5);
      }
    }, options.delayMs ?? 5);
    return child;
  }) as unknown as typeof spawn;
}

function input(runId: string, prompt: string) {
  const events: RunEventInput[] = [];
  return {
    runId,
    prompt,
    signal: new AbortController().signal,
    emit: (e: RunEventInput) => events.push(e),
    heartbeat: () => {},
    events,
  };
}

test('parseGeminiOutput：response + stats 映射 text/usage', () => {
  const events = parseGeminiOutput(
    JSON.stringify({
      response: '你好，我是 Gemini',
      stats: { models: { 'gemini-2.5-pro': { tokens: { input: 12, output: 34 } } } },
    }),
  );
  assert.deepEqual(events, [
    { type: 'text', payload: { text: '你好，我是 Gemini' } },
    { type: 'usage', payload: { inputTokens: 12, outputTokens: 34 } },
  ]);
});

test('parseGeminiOutput：工具调用映射 tool_call + tool_result', () => {
  const events = parseGeminiOutput(
    JSON.stringify({
      response: 'done',
      stats: {
        toolCalls: [
          { name: 'read_file', arguments: { path: 'a.ts' }, result: 'content' },
          { name: 'run_shell', error: 'denied' },
        ],
        tokens: { input: 1, output: 2 },
      },
    }),
  );
  const types = events.map((event) => event.type);
  assert.deepEqual(types, [
    'text',
    'tool_call',
    'tool_result',
    'tool_call',
    'tool_result',
    'usage',
  ]);
  assert.deepEqual(events[1]?.payload, {
    callId: 'gemini-tool-1',
    name: 'read_file',
    arguments: { path: 'a.ts' },
  });
  assert.equal((events[4]?.payload as { ok?: boolean }).ok, false);
});

test('parseGeminiOutput：error 字段与非 JSON 回退', () => {
  const errored = parseGeminiOutput(
    JSON.stringify({ error: { code: 'QUOTA', message: '额度不足' } }),
  );
  assert.equal(errored[0]?.type, 'error');
  assert.deepEqual(errored[0]?.payload, { code: 'QUOTA', message: '额度不足' });

  const plain = parseGeminiOutput('plain text output');
  assert.deepEqual(plain, [{ type: 'text', payload: { text: 'plain text output' } }]);
  assert.deepEqual(parseGeminiOutput('   '), []);
});

test('buildGeminiArgs：默认走 stdin（不含 prompt），显式内联才用 -p', () => {
  assert.deepEqual(buildGeminiArgs('hi'), ['--output-format', 'json']);
  assert.deepEqual(
    buildGeminiArgs('hi', {
      model: 'gemini-2.5-pro',
      approvalMode: 'auto_edit',
      includeDirectories: ['/a', ' /b '],
    }),
    [
      '--output-format',
      'json',
      '--model',
      'gemini-2.5-pro',
      '--approval-mode',
      'auto_edit',
      '--include-directories',
      '/a,/b',
    ],
  );
  assert.deepEqual(buildGeminiArgs('hi', { promptViaStdin: false }), [
    '--output-format',
    'json',
    '-p',
    'hi',
  ]);
  assert.throws(
    () => buildGeminiArgs('say " & calc & "', { promptViaStdin: false }),
    /无法在 cmd\.exe/,
  );
});

test('bin 解析：按 PATH+PATHEXT 找到 gemini.cmd shim', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-bin-'));
  writeFileSync(join(dir, 'gemini.cmd'), '@echo off\n', 'utf8');
  const env = { PATH: dir, PATHEXT: '.EXE;.CMD;.BAT' } as NodeJS.ProcessEnv;
  const resolved = resolveBinPath('gemini', env);
  if (process.platform !== 'win32') {
    // PATH+PATHEXT 扫描只在 Windows 生效；POSIX 不把 .cmd 当可执行。
    assert.equal(resolved, 'gemini');
    return;
  }
  assert.equal(resolved.toLowerCase(), join(dir, 'gemini.cmd').toLowerCase());
  assert.equal(isBatchScript(resolved), process.platform === 'win32');

  const previous = process.env['DAEX_GEMINI_BIN'];
  process.env['DAEX_GEMINI_BIN'] = '/opt/gemini';
  try {
    assert.equal(resolveGeminiBin(), '/opt/gemini');
    assert.equal(resolveGeminiBin({ bin: '/x/gemini' }), '/x/gemini');
  } finally {
    if (previous === undefined) delete process.env['DAEX_GEMINI_BIN'];
    else process.env['DAEX_GEMINI_BIN'] = previous;
  }
});

test('注入防护：prompt 走 stdin，命令行为空或不含用户文本', async () => {
  let capturedCommand = '';
  let capturedArgs: string[] = [];
  let stdinPayload = '';

  const adapter = new GeminiCliAdapter({
    bin: 'C:\\node\\gemini.cmd',
    spawnImpl: ((command: string, args: string[]) => {
      capturedCommand = command;
      capturedArgs = args;
      const child = makeChild();
      child.stdin = new PassThrough();
      child.stdin.on('data', (chunk: Buffer) => {
        stdinPayload += chunk.toString('utf8');
      });
      setTimeout(() => child.emit('close', 0, null), 30);
      return child;
    }) as unknown as typeof spawn,
  });

  const dangerous = 'say " & calc & "';
  const run = input('g-inject', dangerous);
  await adapter.start(run);

  assert.equal(stdinPayload, dangerous, 'prompt 必须原样写入 stdin');
  const joined = `${capturedCommand} ${capturedArgs.join(' ')}`;
  assert.equal(joined.includes('calc'), false, '命令行不得出现用户 prompt');
  assert.equal(joined.includes('say'), false);
  if (process.platform === 'win32') assert.match(capturedCommand, /cmd\.exe/i);
});

test('quoteCmdArg：合法参数加引号，危险字符直接拒绝', () => {
  assert.equal(quoteCmdArg('a&b'), '"a&b"');
  assert.equal(quoteCmdArg('/path with space/x'), '"/path with space/x"');
  assert.throws(() => quoteCmdArg('say "hi"'), /无法在 cmd\.exe/);
  assert.throws(() => quoteCmdArg('%PATH%'), /无法在 cmd\.exe/);
  assert.throws(() => quoteCmdArg('a^b'), /无法在 cmd\.exe/);
  assert.throws(() => quoteCmdArg('line1\nline2'), /无法在 cmd\.exe/);
});
test('probe：未安装给出明确提示', async () => {
  const adapter = new GeminiCliAdapter({ bin: 'definitely-not-installed-gemini-xyz' });
  const probe = await adapter.probe();
  assert.equal(probe.available, false);
  assert.equal(probe.errorCode, 'GEMINI_NOT_INSTALLED');
  assert.match(probe.message ?? '', /未安装/);
  assert.equal(await adapter.detect(), false);
});

test('mock 一轮：解析文本与 usage，退出码 0', async () => {
  const adapter = new GeminiCliAdapter({
    bin: 'gemini-mock',
    spawnImpl: fakeSpawn({
      stdout: JSON.stringify({
        response: '答案',
        stats: { tokens: { input: 3, output: 5 } },
      }),
    }),
  });
  const run = input('g-1', '问题');
  const result = await adapter.start(run);

  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    run.events.map((e) => e.type),
    ['text', 'usage'],
  );
});

test('未登录：stderr 提示映射 GEMINI_NOT_LOGGED_IN', async () => {
  const adapter = new GeminiCliAdapter({
    bin: 'gemini-mock',
    spawnImpl: fakeSpawn({ stdout: '', stderr: 'Please log in to continue', code: 1 }),
  });
  const run = input('g-2', '问题');
  await adapter.start(run);

  const error = run.events.find((event) => event.type === 'error');
  assert.equal((error?.payload as { code?: string }).code, 'GEMINI_NOT_LOGGED_IN');
});

test('超时：产生 GEMINI_TIMEOUT 事件', async () => {
  const adapter = new GeminiCliAdapter({
    bin: 'gemini-mock',
    timeoutMs: 20,
    spawnImpl: fakeSpawn({ keepOpen: true }),
  });
  const run = input('g-3', '慢任务');
  await adapter.start(run);

  const error = run.events.find((event) => event.type === 'error');
  assert.equal((error?.payload as { code?: string }).code, 'GEMINI_TIMEOUT');
});

test('resume 明确不支持', async () => {
  const adapter = new GeminiCliAdapter({ bin: 'gemini-mock' });
  await assert.rejects(() => adapter.resume(), /不支持 resume/);
});

test('退出码 0 但 payload.error：按失败归类（exitCode 非 0）', async () => {
  const adapter = new GeminiCliAdapter({
    bin: 'gemini-mock',
    spawnImpl: fakeSpawn({
      stdout: JSON.stringify({ error: { code: 'QUOTA', message: '额度不足' } }),
      code: 0,
    }),
  });
  const run = input('g-4', '问题');
  const result = await adapter.start(run);

  assert.equal(result.exitCode, 1);
  assert.equal(
    run.events.some((e) => e.type === 'error'),
    true,
  );
});

test('spawn 失败：只发一条 error，不重复 done', async () => {
  const adapter = new GeminiCliAdapter({
    bin: 'gemini-mock',
    spawnImpl: (() => {
      const child = new EventEmitter() as unknown as {
        pid?: number;
        stdout: PassThrough;
        stderr: PassThrough;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      setTimeout(() => {
        (child as unknown as EventEmitter).emit(
          'error',
          Object.assign(new Error('spawn gemini-mock ENOENT'), { code: 'ENOENT' }),
        );
      }, 5);
      return child;
    }) as unknown as typeof spawn,
  });

  const run = input('g-5', '问题');
  const result = await adapter.start(run);

  assert.equal(result.exitCode, 1);
  assert.equal(run.events.filter((e) => e.type === 'error').length, 1);
  assert.equal((run.events[0]?.payload as { code?: string }).code, 'GEMINI_SPAWN_FAILED');
});

test('cancel：kill 后 300ms 兜底 settle（不会挂死）', async () => {
  const adapter = new GeminiCliAdapter({
    bin: 'gemini-mock',
    spawnImpl: (() => makeChild()) as unknown as typeof spawn,
  });
  const run = input('g-cancel', '长任务');
  const pending = adapter.start(run);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await adapter.cancel('g-cancel');

  const result = await Promise.race([
    pending,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('start() 未 settle')), 2000),
    ),
  ]);
  assert.equal(result.exitCode, 130);
});
