import type { NativeChatTurn } from '../src/codex-chat.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcess } from 'node:child_process';
import type { RunEventInput } from '@daex/protocol';
import {
  classifyClaudeFailure,
  ClaudeCodeAdapter,
  needsShell,
  parseClaudeLine,
} from '../src/claude.ts';

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  stdinText = '';
  readonly pid = 4242;
  killed = false;

  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      this.stdinText += chunk.toString('utf8');
    });
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function input(prompt: string, events: RunEventInput[]) {
  return {
    runId: 'run-1',
    prompt,
    signal: new AbortController().signal,
    emit: (event: RunEventInput) => events.push(event),
    heartbeat: () => undefined,
  };
}

test('stream-json：assistant/tool/text/result 映射为 RunEvent，并记录 session', async () => {
  const child = new FakeChild();
  const spawned: string[][] = [];
  const adapter = new ClaudeCodeAdapter({
    detectImpl: async () => true,
    spawnImpl: (_command, args) => {
      spawned.push(args);
      return child as unknown as ChildProcess;
    },
    model: 'claude-sonnet-4',
    allowedTools: ['Read', 'Grep'],
    permissionMode: 'plan',
    maxTurns: 3,
  });
  const events: RunEventInput[] = [];
  const run = adapter.start(input('hello', events));
  child.stdout.write(
    `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' })}\n`,
  );
  child.stdout.write(
    `${JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: '我在查。' },
          { type: 'tool_use', id: 'tu-1', name: 'Read', input: { path: 'a.ts' } },
        ],
      },
    })}\n`,
  );
  child.stdout.write(
    `${JSON.stringify({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'tu-1', content: 'file body', is_error: false },
        ],
      },
    })}\n`,
  );
  child.stdout.write(
    `${JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sess-1', usage: { input_tokens: 12, output_tokens: 7 } })}\n`,
  );
  await new Promise((resolve) => setImmediate(resolve));
  child.emit('close', 0, null);
  const result = await run;

  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    events.map((event) => event.type),
    ['text', 'tool_call', 'tool_result', 'usage', 'done'],
  );
  assert.deepEqual(events[0], { type: 'text', payload: { text: '我在查。' } });
  assert.deepEqual(events[1], {
    type: 'tool_call',
    payload: { callId: 'tu-1', name: 'Read', arguments: { path: 'a.ts' } },
  });
  assert.equal(events[2]?.type, 'tool_result');
  assert.deepEqual(events[3], { type: 'usage', payload: { inputTokens: 12, outputTokens: 7 } });
  assert.equal(events[4]?.type, 'done');

  assert.deepEqual(spawned[0]?.slice(0, 4), ['-p', '--output-format', 'stream-json', '--verbose']);
  assert.equal(child.stdinText, 'hello');
  assert.ok(spawned[0]?.includes('--model'));
  assert.ok(spawned[0]?.includes('--allowedTools'));
  assert.ok(spawned[0]?.includes('--permission-mode'));
  assert.ok(spawned[0]?.includes('--max-turns'));
});

test('resume：使用首轮 session_id 拼 --resume', async () => {
  const first = new FakeChild();
  const second = new FakeChild();
  const spawned: string[][] = [];
  let call = 0;
  const adapter = new ClaudeCodeAdapter({
    detectImpl: async () => true,
    spawnImpl: (_command, args) => {
      spawned.push(args);
      return (call++ === 0 ? first : second) as unknown as ChildProcess;
    },
  });
  const events: RunEventInput[] = [];
  const firstRun = adapter.start(input('first', events));
  first.stdout.write(`${JSON.stringify({ type: 'system', session_id: 'sess-42' })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  first.emit('close', 0, null);
  await firstRun;

  const secondRun = adapter.resume('run-1', 0, input('second', events));
  assert.ok(spawned[1]?.includes('--resume'));
  assert.equal(spawned[1]?.[spawned[1].indexOf('--resume') + 1], 'sess-42');
  second.emit('close', 0, null);
  await secondRun;
});

test('未登录：识别 stderr 并给出认证检查提示', async () => {
  const child = new FakeChild();
  child.stderr.write('Not logged in. Please run claude login.\n');
  const adapter = new ClaudeCodeAdapter({
    detectImpl: async () => true,
    spawnImpl: () => child as unknown as ChildProcess,
  });
  const events: RunEventInput[] = [];
  const run = adapter.start(input('x', events));
  await new Promise((resolve) => setImmediate(resolve));
  child.emit('close', 1, null);
  const result = await run;

  assert.equal(result.exitCode, 1);
  const error = events.find((event) => event.type === 'error');
  assert.ok(error);
  assert.equal(error.payload && (error.payload as { code?: string }).code, 'AUTH_REQUIRED');
  assert.match(String((error.payload as { message?: string }).message), /claude auth status/);
  assert.equal(events.at(-1)?.type, 'done');
});

test('spawn error 只发一次 error+done，不重复 CLAUDE_EXIT', async () => {
  const child = new FakeChild();
  const adapter = new ClaudeCodeAdapter({
    detectImpl: async () => true,
    spawnImpl: () => child as unknown as ChildProcess,
  });
  const events: RunEventInput[] = [];
  const run = adapter.start(input('x', events));
  child.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }));
  child.emit('close', 1, null);
  const result = await run;
  assert.equal(result.exitCode, 1);
  assert.equal(events.filter((event) => event.type === 'error').length, 1);
  assert.equal(events.filter((event) => event.type === 'done').length, 1);
  assert.equal((events[0]?.payload as { code?: string }).code, 'CLAUDE_NOT_INSTALLED');
});

test('result is_error=true 且 exit 0 也归为失败', async () => {
  const child = new FakeChild();
  const adapter = new ClaudeCodeAdapter({
    detectImpl: async () => true,
    spawnImpl: () => child as unknown as ChildProcess,
  });
  const events: RunEventInput[] = [];
  const run = adapter.start(input('x', events));
  child.stdout
    .write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'quota exceeded' })}
`);
  await new Promise((resolve) => setImmediate(resolve));
  child.emit('close', 0, null);
  const result = await run;
  assert.equal(result.exitCode, 0);
  assert.equal(events.filter((event) => event.type === 'error').length, 1);
  assert.equal(events.at(-1)?.type, 'done');
  assert.equal((events.at(-1)?.payload as { status?: string }).status, 'failed');
});

test('Windows .cmd shim：spawn 用 shell，prompt 仍走 stdin', async () => {
  assert.equal(needsShell('claude', 'win32'), true);
  assert.equal(needsShell('claude.cmd', 'win32'), true);
  assert.equal(needsShell('claude.exe', 'win32'), false);
  assert.equal(needsShell('claude', 'linux'), false);

  const child = new FakeChild();
  let spawnOptions: Record<string, unknown> = {};
  const adapter = new ClaudeCodeAdapter({
    command: 'claude.cmd',
    platform: 'win32',
    detectImpl: async () => true,
    spawnImpl: (_command, _args, options) => {
      spawnOptions = options;
      return child as unknown as ChildProcess;
    },
  });
  const events: RunEventInput[] = [];
  const run = adapter.start(input('safe prompt', events));
  assert.equal(spawnOptions.shell, true);
  assert.equal(child.stdinText, 'safe prompt');
  child.emit('close', 0, null);
  await run;
});

test('失败分类与坏 JSON 行', () => {
  assert.equal(
    classifyClaudeFailure('command not found: claude', 127).code,
    'CLAUDE_NOT_INSTALLED',
  );
  assert.equal(classifyClaudeFailure('429 Too Many Requests', 1).code, 'RATE_LIMITED');
  assert.equal(classifyClaudeFailure('boom', 2).code, 'CLAUDE_EXIT');
  assert.equal(parseClaudeLine('not-json'), null);
  assert.deepEqual(parseClaudeLine('{"type":"text"}'), { type: 'text' });
});

test('Claude Code streaming chat keeps stdin open for acknowledged messages with document and image content', async () => {
  const child = new FakeChild();
  const events: RunEventInput[] = [];
  const spawned: string[][] = [];
  const adapter = new ClaudeCodeAdapter({ spawnImpl: (_command, args) => {
    spawned.push(args);
    return child as unknown as ChildProcess;
  } });
  let steer: Parameters<NonNullable<NativeChatTurn['onSteerReady']>>[1] | undefined;
  const run = adapter.runChat(input('first', events), 'same-session', {
    sessionId: 'same-session', prompt: 'first', signal: new AbortController().signal,
    onSession: session => assert.equal(session.id, 'same-session'),
    onDelta() {}, onSteerReady: (_, callback) => { steer = callback; },
  });
  child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'same-session' }) + '\n');
  assert.ok(steer);
  const delivered = steer!('read the document /tmp/report.pdf', { images: [
    { id: 'image', name: 'image.png', mimeType: 'image/png', data: 'YWJjZA==' },
  ] });
  const messages = child.stdinText.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(messages.length, 2);
  assert.equal(messages[1].session_id, 'same-session');
  assert.deepEqual(messages[1].message.content, [
    { type: 'text', text: 'read the document /tmp/report.pdf' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJjZA==' } },
  ]);
  child.stdout.write(JSON.stringify({ type: 'user', uuid: messages[1].uuid, session_id: 'same-session', message: messages[1].message }) + '\n');
  assert.equal(await delivered, true);
  child.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'same-session' }) + '\n');
  child.emit('close', 0, null);
  assert.equal((await run).exitCode, 0);
  assert.ok(spawned[0]?.includes('--replay-user-messages'));
});
