import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { RunEvent } from '@daex/protocol';
import type { AgentAdapter, AgentCapabilities, AgentRunInput, AgentRunResult } from './types.ts';
import {
  AgentSupervisor,
  CliAgentAdapter,
  MemoryRunEventStore,
  SqliteRunEventStore,
} from './supervisor.ts';

class FakeAdapter implements AgentAdapter {
  readonly id: string;
  readonly name = 'fake';
  active = 0;
  maxActive = 0;
  starts = 0;
  cancelled: string[] = [];

  private readonly delayMs: number;

  constructor(id = 'fake', delayMs = 40) {
    this.id = id;
    this.delayMs = delayMs;
  }

  async detect(): Promise<boolean> {
    return true;
  }

  capabilities(): AgentCapabilities {
    return { streaming: true, toolCalls: false, resumable: true };
  }

  async start(input: AgentRunInput): Promise<AgentRunResult> {
    this.starts++;
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    input.emit({ type: 'text', payload: { text: `started ${input.runId}` } });
    try {
      await new Promise<void>((resolve) => {
        if (input.signal.aborted) return resolve();
        const timer = setTimeout(resolve, this.delayMs);
        input.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      return { exitCode: input.signal.aborted ? null : 0 };
    } finally {
      this.active--;
    }
  }

  async cancel(runId: string): Promise<void> {
    this.cancelled.push(runId);
  }

  resume(_runId: string, _lastEventId: number, input: AgentRunInput): Promise<AgentRunResult> {
    return this.start(input);
  }
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-adapters-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('并发队列默认 2：3 个任务最多 2 个同时跑，其余排队', async () => {
  const adapter = new FakeAdapter('fake', 50);
  const supervisor = new AgentSupervisor({
    adapters: [adapter],
    concurrency: 2,
    store: new MemoryRunEventStore(),
  });
  try {
    const outcomes = await Promise.all([
      supervisor.submit({ runId: 'r1', adapterId: 'fake', prompt: 'a' }),
      supervisor.submit({ runId: 'r2', adapterId: 'fake', prompt: 'b' }),
      supervisor.submit({ runId: 'r3', adapterId: 'fake', prompt: 'c' }),
    ]);
    assert.deepEqual(
      outcomes.map((outcome) => outcome.status),
      ['succeeded', 'succeeded', 'succeeded'],
    );
    assert.equal(adapter.maxActive, 2);
    assert.equal(adapter.starts, 3);
    assert.deepEqual(supervisor.stats(), { queued: 0, running: 0, concurrency: 2 });
  } finally {
    await supervisor.close();
  }
});

test('resume 运行中挂到原 run：不新增 start，seq 单调；重启恢复明确拒绝', async () => {
  const adapter = new FakeAdapter('slow-resume', 200);
  const store = new MemoryRunEventStore();
  const supervisor = new AgentSupervisor({
    adapters: [adapter],
    concurrency: 1,
    store,
  });
  try {
    const pending = supervisor.submit({
      runId: 'r-resume',
      adapterId: 'slow-resume',
      prompt: 'x',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const same = supervisor.resume('r-resume', 0);
    const outcome = await pending;
    assert.deepEqual(await same, outcome, 'resume 应挂到原 outcome，而不是新 job');
    assert.equal(outcome.status, 'succeeded');
    assert.equal(adapter.starts, 1, 'resume 不应重复 spawn');

    const events = supervisor.replay('r-resume');
    assert.deepEqual(
      events.map((event) => event.seq),
      events.map((_event, index) => index + 1),
    );
    assert.equal(
      events.filter(
        (event) => event.type === 'status' && event.payload.status === 'running',
      ).length,
      1,
    );
    await assert.rejects(supervisor.resume('r-resume', 0), /不在运行中/);

    // 进程重启后 run_events 仍在，但内存 known 为空：本实现只支持同进程重连。
    const restarted = new AgentSupervisor({ adapters: [adapter], store });
    try {
      assert.equal(restarted.replay('r-resume').length, events.length);
      await assert.rejects(restarted.resume('r-resume', 0), /不在运行中/);
    } finally {
      await restarted.close();
    }
  } finally {
    await supervisor.close();
  }
});

test('假适配器：排队/运行中的取消都返回 canceled 并调用 adapter.cancel', async () => {
  const adapter = new FakeAdapter('slow', 500);
  const supervisor = new AgentSupervisor({
    adapters: [adapter],
    concurrency: 1,
    store: new MemoryRunEventStore(),
  });
  try {
    const pending = supervisor.submit({ runId: 'r-fake-cancel', adapterId: 'slow', prompt: 'x' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await supervisor.cancel('r-fake-cancel');
    const outcome = await pending;
    assert.equal(outcome.status, 'canceled');
    assert.deepEqual(adapter.cancelled, ['r-fake-cancel']);
    assert.equal(supervisor.replay('r-fake-cancel').at(-1)?.type, 'done');
  } finally {
    await supervisor.close();
  }
});

test('超时归一为 timeout + done，不留下未完成 promise', async () => {
  const adapter = new FakeAdapter('slow-timeout', 500);
  const supervisor = new AgentSupervisor({
    adapters: [adapter],
    concurrency: 1,
    timeoutMs: 40,
    store: new MemoryRunEventStore(),
  });
  try {
    const outcome = await supervisor.submit({
      runId: 'r-timeout',
      adapterId: 'slow-timeout',
      prompt: 'x',
    });
    assert.equal(outcome.status, 'timeout');
    const done = supervisor.replay('r-timeout').at(-1);
    assert.equal(done?.type, 'done');
    assert.deepEqual(done?.payload, { status: 'timeout', exitCode: null });
  } finally {
    await supervisor.close();
  }
});

test('取消运行中的 CLI 子进程：status=canceled 且无残留进程', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX kill 语义；Windows 由 taskkill /T /F 覆盖');
    return;
  }
  const adapter = new CliAgentAdapter(
    'sleeper',
    'sleeper',
    {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
    },
    { command: process.execPath, args: ['-e', 'process.exit(0)'] },
  );
  const supervisor = new AgentSupervisor({
    adapters: [adapter],
    store: new MemoryRunEventStore(),
    timeoutMs: 10_000,
  });
  try {
    const pending = supervisor.submit({ runId: 'r-cancel', adapterId: 'sleeper', prompt: 'wait' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(supervisor.stats().running, 1);
    const pid = adapter.pid('r-cancel');
    assert.ok(pid, '应能拿到子进程 PID');
    await supervisor.cancel('r-cancel');
    const outcome = await pending;
    assert.equal(outcome.status, 'canceled');
    assert.throws(
      () => process.kill(pid!, 0),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH',
      '取消后不应残留子进程',
    );
    const events = supervisor.replay('r-cancel');
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(events.at(-1)?.payload && (events.at(-1)!.payload as { status: string }).status, 'canceled');
  } finally {
    await supervisor.close();
  }
});

test('close 运行中/排队中：promise 必 settle、queued 有 done、store 正常关闭', async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'close.db');
  const adapter = new FakeAdapter('slow-close', 500);
  const store = new SqliteRunEventStore(dbPath);
  const supervisor = new AgentSupervisor({ adapters: [adapter], concurrency: 1, store });
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    const active = supervisor.submit({ runId: 'r-close-active', adapterId: 'slow-close', prompt: 'a' });
    const queued = supervisor.submit({ runId: 'r-close-queued', adapterId: 'slow-close', prompt: 'b' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(supervisor.stats().running, 1);
    assert.equal(supervisor.stats().queued, 1);

    await supervisor.close();
    const [activeOutcome, queuedOutcome] = await Promise.all([active, queued]);
    assert.equal(activeOutcome.status, 'canceled');
    assert.equal(queuedOutcome.status, 'canceled');
    assert.equal(adapter.starts, 1, 'queued 任务不应被启动');
    assert.deepEqual(supervisor.stats(), { queued: 0, running: 0, concurrency: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await supervisor.close();
  }

  // store 已关闭；重新打开仍能读到 active/queued 的 done 事件。
  const reopened = new SqliteRunEventStore(dbPath);
  try {
    for (const runId of ['r-close-active', 'r-close-queued']) {
      const events = reopened.list(runId);
      assert.equal(events.at(-1)?.type, 'done');
      assert.equal(
        events.filter((event) => event.type === 'done').length,
        1,
        `${runId} 只应有 1 个 done`,
      );
    }
  } finally {
    reopened.close();
  }
});

test('进程崩溃产生 error + done，重放顺序稳定且持久化到 SQLite', async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'runs.db');
  const crashing = new CliAgentAdapter(
    'crash',
    'crash',
    { command: process.execPath, args: ['-e', 'process.exit(7)'] },
    { command: process.execPath, args: ['-e', 'process.exit(0)'] },
  );
  const store = new SqliteRunEventStore(dbPath);
  const supervisor = new AgentSupervisor({ adapters: [crashing], store, timeoutMs: 5_000 });
  try {
    const outcome = await supervisor.submit({
      runId: 'r-crash',
      adapterId: 'crash',
      prompt: 'boom',
    });
    assert.equal(outcome.status, 'failed');
    const events = supervisor.replay('r-crash');
    assert.deepEqual(
      events.map((event) => event.type),
      ['status', 'status', 'error', 'done'],
    );
    assert.deepEqual(
      events.map((event) => event.seq),
      [1, 2, 3, 4],
    );
    assert.deepEqual(supervisor.replay('r-crash', 2).map((event) => event.seq), [3, 4]);
  } finally {
    await supervisor.close();
  }

  const reopened = new SqliteRunEventStore(dbPath);
  try {
    const rows = reopened.list('r-crash');
    assert.equal(rows.length, 4);
    assert.equal(rows.every((event: RunEvent) => event.runId === 'r-crash'), true);
  } finally {
    reopened.close();
  }
});
