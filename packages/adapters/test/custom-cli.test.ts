import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { RunEventInput } from '@daex/protocol';
import {
  CustomCliAdapter,
  CustomCliConfigError,
  buildCommand,
  mapLine,
  readPath,
  validateMapping,
  type CustomCliConfig,
} from '../src/custom-cli.ts';
import { WORKBUDDY_PRESET, createWorkBuddyAdapter, probeWorkBuddy } from '../src/workbuddy.ts';
import type { AgentRunInput } from '../src/types.ts';
import { payloadOf } from './helpers.ts';

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  stdinText = '';
  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      this.stdinText += chunk.toString();
    });
  }
  exit(code: number | null): void {
    this.stdout.end();
    this.stderr.end();
    queueMicrotask(() => this.emit('close', code, null));
  }
}

function collector(): { events: RunEventInput[]; input: (prompt?: string) => AgentRunInput } {
  const events: RunEventInput[] = [];
  const controller = new AbortController();
  return {
    events,
    input: (prompt = 'hello') => ({
      runId: 'run-1',
      prompt,
      signal: controller.signal,
      emit: (event) => events.push(event),
      heartbeat: () => undefined,
    }),
  };
}

const jsonlConfig: CustomCliConfig = {
  id: 'my-agent',
  name: 'My Agent',
  command: 'node',
  args: ['script.mjs'],
  output: 'jsonl',
  mapping: {
    'message.content': 'text',
    'usage.input_tokens': 'usage',
    error: 'error',
  },
};

test('readPath：点路径与数组下标', () => {
  const record = { message: { content: 'hi' }, items: [{ id: 'a' }] };
  assert.equal(readPath(record, 'message.content'), 'hi');
  assert.equal(readPath(record, 'items.0.id'), 'a');
  assert.equal(readPath(record, 'nope.deep'), undefined);
});

test('映射校验：未知事件类型 / 空路径给出可读错误（验收 2）', () => {
  assert.throws(
    () => validateMapping({ 'message.content': 'nope' as never }),
    (error: unknown) =>
      error instanceof CustomCliConfigError && /不受支持/.test((error as Error).message),
  );
  assert.throws(
    () => validateMapping({ '  ': 'text' }),
    (error: unknown) =>
      error instanceof CustomCliConfigError && /不能为空/.test((error as Error).message),
  );
  assert.deepEqual(validateMapping({ 'a.b': 'text' }), { 'a.b': 'text' });
});

test('mapLine：按映射产出 text/usage/error', () => {
  const mapping = { 'message.content': 'text' as const, 'usage.input_tokens': 'usage' as const };
  const { events } = mapLine({ message: { content: '你好' }, usage: { input_tokens: 7 } }, mapping);
  assert.deepEqual(events, [
    { type: 'text', payload: { text: '你好' } },
    { type: 'usage', payload: { inputTokens: 7, outputTokens: 0 } },
  ]);
});

test('buildCommand：有 {{prompt}} 时替换到 argv；没有则走 stdin', () => {
  const replaced = buildCommand(
    { id: 'x', name: 'x', command: 'node', args: ['run', '{{prompt}}'], output: 'text' },
    '你好',
  );
  assert.deepEqual(replaced.spec.args, ['run', '你好']);
  assert.equal(replaced.stdin, undefined);

  const viaStdin = buildCommand(
    { id: 'x', name: 'x', command: 'node', args: ['run'], output: 'text' },
    '你好',
  );
  assert.deepEqual(viaStdin.spec.args, ['run', '-']);
  assert.equal(viaStdin.stdin, '你好');
});

test('JSONL：流式映射 + 无尾换行 flush', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new CustomCliAdapter(jsonlConfig, { spawnImpl: () => child as never });

  const run = adapter.start(input());
  child.stdout.write('{"message":{"content":"第一段"}}\n');
  child.stdout.write('{"usage":{"input_tokens":3}}'); // 无尾换行
  child.exit(0);
  await run;

  assert.deepEqual(
    events.map((event) => event.type),
    ['text', 'usage'],
  );
});

test('text 模式：逐行 text 事件', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new CustomCliAdapter(
    { id: 'plain', name: 'plain', command: 'node', output: 'text' },
    { spawnImpl: () => child as never },
  );

  const run = adapter.start(input());
  child.stdout.write('line1\nline2\n');
  child.exit(0);
  await run;

  assert.deepEqual(
    events.map((event) => payloadOf(event, 'text').text),
    ['line1', 'line2'],
  );
});

test('非 0 退出 → CUSTOM_CLI_EXIT error', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new CustomCliAdapter(jsonlConfig, { spawnImpl: () => child as never });

  const run = adapter.start(input());
  child.exit(2);
  const result = await run;

  assert.equal(result.exitCode, 2);
  assert.equal(payloadOf(events.at(-1), 'error').code, 'CUSTOM_CLI_EXIT');
});

test('超时：到点杀进程并报 TIMEOUT', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new CustomCliAdapter(
    { ...jsonlConfig, timeoutMs: 20 },
    { spawnImpl: () => child as never },
  );

  void adapter.start(input());
  await new Promise((resolve) => setTimeout(resolve, 80));

  const timeout = events.find(
    (event) => event.type === 'error' && event.payload.code === 'TIMEOUT',
  );
  assert.ok(timeout, '应产生 TIMEOUT 事件');
});

test('取消：杀掉子进程且不留引用', async () => {
  const child = new FakeChild();
  const { input } = collector();
  const adapter = new CustomCliAdapter(jsonlConfig, { spawnImpl: () => child as never });

  void adapter.start(input());
  await adapter.cancel('run-1');
  assert.equal(adapter.pid('run-1'), undefined);
});

test('WorkBuddy 预设：JSONL 映射与手动桥接结论', async () => {
  assert.equal(WORKBUDDY_PRESET.output, 'jsonl');
  assert.equal(WORKBUDDY_PRESET.mapping?.['message.content'], 'text');
  // TAN-11032：不得编造官方不存在的 CLI / 参数 / 能力。
  assert.equal(WORKBUDDY_PRESET.command, '');
  assert.deepEqual(WORKBUDDY_PRESET.args, []);
  assert.deepEqual(WORKBUDDY_PRESET.detectArgs, []);
  assert.throws(() => createWorkBuddyAdapter(), /没有公开 CLI/);
  const noCommand = await probeWorkBuddy();
  assert.equal(noCommand.verdict, 'manual');
  assert.match(noCommand.detail, /没有公开 CLI/);

  const probe = await probeWorkBuddy({ command: 'definitely-not-installed-workbuddy-xyz' });
  assert.equal(probe.verdict, 'manual');
  assert.match(probe.detail, /手动桥接/);
});

test('WorkBuddy 预设把 prompt 走 stdin，命令行不含 prompt', () => {
  assert.equal(
    WORKBUDDY_PRESET.args?.some((arg) => arg.includes('{{prompt}}')),
    false,
    '预设不得把 prompt 放进 argv',
  );
  const built = buildCommand(WORKBUDDY_PRESET, '整理今天的待办');
  assert.equal(built.stdin, '整理今天的待办');
  assert.equal(built.spec.args?.includes('整理今天的待办'), false);
});

test('注入防护：prompt 含 " & calc & " 时不出现在命令行', async () => {
  const child = new FakeChild();
  let launched: string[] = [];
  const { events, input } = collector();
  const adapter = new CustomCliAdapter(
    {
      id: 'inj',
      name: 'inj',
      command: 'node',
      args: ['run'],
      output: 'jsonl',
      mapping: { text: 'text' },
    },
    {
      spawnImpl: (spec) => {
        launched = spec.args ?? [];
        return child as never;
      },
    },
  );

  const evil = '" & calc & "';
  const run = adapter.start({ ...input(evil), prompt: evil });
  child.exit(0);
  await run;

  assert.equal(
    launched.some((arg) => arg.includes('calc')),
    false,
    '命令行不得出现 calc',
  );
  assert.equal(child.stdinText, evil);
  assert.ok(events.length >= 0);
});

test('promptViaStdin=false 且 args 无占位符 → 构造期报错', () => {
  assert.throws(
    () =>
      new CustomCliAdapter({
        id: 'x',
        name: 'x',
        command: 'node',
        args: ['run'],
        promptViaStdin: false,
        output: 'text',
      }),
    (error: unknown) =>
      error instanceof CustomCliConfigError && /prompt 会被丢弃/.test((error as Error).message),
  );
});

test('超时：即使子进程不 close，start() 也会在兜底后 settle', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new CustomCliAdapter(
    {
      id: 'timeout',
      name: 'timeout',
      command: 'node',
      args: ['run'],
      output: 'text',
      timeoutMs: 20,
    },
    { spawnImpl: () => child as never },
  );

  const started = Date.now();
  const result = await adapter.start(input());
  assert.ok(Date.now() - started < 2000, '不应永久挂起');
  assert.equal(result.exitCode, null);
  assert.ok(events.some((event) => event.type === 'error' && event.payload.code === 'TIMEOUT'));
});

test('取消：即使子进程不 close，start() 也会 settle', async () => {
  const child = new FakeChild();
  const { input } = collector();
  const adapter = new CustomCliAdapter(
    { id: 'cancel', name: 'cancel', command: 'node', args: ['run'], output: 'text' },
    { spawnImpl: () => child as never },
  );

  const started = adapter.start(input());
  await new Promise((resolve) => setTimeout(resolve, 20));
  await adapter.cancel('run-1');

  const result = await started;
  assert.equal(result.signal, 'SIGKILL');
  assert.equal(adapter.pid('run-1'), undefined);
});
