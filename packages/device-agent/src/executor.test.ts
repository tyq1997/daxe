import assert from 'node:assert/strict';
import test from 'node:test';
import { RemoteRunExecutor, type SpawnLike } from './executor.ts';

interface FakeChild {
  stdoutHandlers: Array<(chunk: unknown) => void>;
  stderrHandlers: Array<(chunk: unknown) => void>;
  closeHandlers: Array<(code: number | null) => void>;
  errorHandlers: Array<(error: Error) => void>;
  killed: string[];
  written: string[];
  stdout: { on: (event: 'data', listener: (chunk: unknown) => void) => void };
  stderr: { on: (event: 'data', listener: (chunk: unknown) => void) => void };
  stdin: { end: (data?: string) => void };
  on: (event: 'close' | 'error', listener: (value: never) => void) => void;
  kill: (signal?: string) => boolean;
  emitStdout(data: string): void;
  emitClose(code: number | null): void;
}

function fakeChild(): FakeChild {
  const child: FakeChild = {
    stdoutHandlers: [],
    stderrHandlers: [],
    closeHandlers: [],
    errorHandlers: [],
    killed: [],
    written: [],
    stdout: { on: (_event, listener) => void child.stdoutHandlers.push(listener) },
    stderr: { on: (_event, listener) => void child.stderrHandlers.push(listener) },
    stdin: { end: (data) => void (data !== undefined && child.written.push(data)) },
    on: (event, listener) => {
      if (event === 'close') child.closeHandlers.push(listener as (code: number | null) => void);
      else child.errorHandlers.push(listener as (error: Error) => void);
    },
    kill: (signal = 'SIGTERM') => {
      child.killed.push(signal);
      return true;
    },
    emitStdout(data) {
      for (const handler of child.stdoutHandlers) handler(data);
    },
    emitClose(code) {
      for (const handler of child.closeHandlers) handler(code);
    },
  };
  return child;
}

function executorWith(child: FakeChild) {
  const sent: Array<Record<string, unknown>> = [];
  const spawn: SpawnLike = () => child as unknown as ReturnType<SpawnLike>;
  const executor = new RemoteRunExecutor({ send: (message) => sent.push(message as Record<string, unknown>), command: 'codex', spawn });
  return { executor, sent };
}

const START = {
  type: 'run.start' as const,
  runId: 'run-1',
  prompt: 'do it',
  workdir: '/tmp/work',
  timeoutMs: 60_000,
};

test('run.start：stdout 流式 run.event（seq 递增），退出后 run.done', () => {
  const child = fakeChild();
  const { executor, sent } = executorWith(child);
  executor.handle(START);

  child.emitStdout('line-1\nline-2\n');
  child.emitStdout('line-3');
  child.emitClose(0);

  const events = sent.filter((item) => item['type'] === 'run.event');
  assert.deepEqual(
    events.map((item) => item['seq']),
    [1, 2],
  );
  assert.deepEqual(events[0]?.['event'], { type: 'stdout', payload: { line: 'line-1' } });
  const done = sent.find((item) => item['type'] === 'run.done');
  assert.equal(done?.['status'], 'succeeded');
  assert.equal(done?.['exitCode'], 0);
  assert.equal(executor.activeCount(), 0);
});

test('重复 run.start：run.error 且不启动第二个进程', () => {
  const child = fakeChild();
  let spawns = 0;
  const sent: Array<Record<string, unknown>> = [];
  const executor = new RemoteRunExecutor({
    send: (message) => sent.push(message as Record<string, unknown>),
    command: 'codex',
    spawn: () => {
      spawns += 1;
      return child as unknown as ReturnType<SpawnLike>;
    },
  });
  executor.handle(START);
  executor.handle(START);
  assert.equal(spawns, 1);
  assert.ok(sent.some((item) => item['type'] === 'run.error' && /重复/.test(String(item['error']))));
});

test('取消：SIGTERM 且 run.done= canceled（2s 内）', () => {
  const child = fakeChild();
  const { executor, sent } = executorWith(child);
  executor.handle(START);
  executor.handle({ type: 'run.cancel', runId: 'run-1' });
  assert.deepEqual(child.killed, ['SIGTERM']);
  child.emitClose(null);
  const done = sent.find((item) => item['type'] === 'run.done');
  assert.equal(done?.['status'], 'canceled');
});

test('重连 resume：只补发 lastSeq 之后的事件', () => {
  const child = fakeChild();
  const { executor, sent } = executorWith(child);
  executor.handle(START);
  child.emitStdout('a\nb\nc\n');
  sent.length = 0;
  executor.handle({ type: 'run.resume', runId: 'run-1', lastSeq: 1 });
  const events = sent.filter((item) => item['type'] === 'run.event');
  assert.deepEqual(
    events.map((item) => item['seq']),
    [2, 3],
  );
});