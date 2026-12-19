import assert from 'node:assert/strict';
import test from 'node:test';
import { RemoteRunHub } from './runs.ts';

const SPEC = { agentId: 'agent-1', adapterType: 'codex', command: 'codex', args: ['-p'] };

/** 内存版 TunnelRegistry：记录发送、模拟设备消息/重连。 */
class FakeRegistry {
  online = true;
  readonly sent: Array<{ deviceId: string; message: Record<string, unknown> }> = [];
  private messageListener: ((deviceId: string, message: Record<string, unknown>) => void) | null = null;
  private onlineListener: ((deviceId: string) => void) | null = null;

  isOnline(): boolean {
    return this.online;
  }

  send(deviceId: string, message: object): boolean {
    this.sent.push({ deviceId, message: message as Record<string, unknown> });
    return this.online;
  }

  onMessage(listener: (deviceId: string, message: Record<string, unknown>) => void): () => void {
    this.messageListener = listener;
    return () => {
      this.messageListener = null;
    };
  }

  onOnline(listener: (deviceId: string) => void): () => void {
    this.onlineListener = listener;
    return () => {
      this.onlineListener = null;
    };
  }

  deviceMessage(deviceId: string, message: Record<string, unknown>): void {
    this.messageListener?.(deviceId, message);
  }

  reconnect(deviceId: string): void {
    this.onlineListener?.(deviceId);
  }
}

function input(runId = 'run-1') {
  const emitted: Array<{ type: string; payload: unknown }> = [];
  const controller = new AbortController();
  return {
    controller,
    emitted,
    value: {
      runId,
      agentId: 'agent-1',
      prompt: 'do it',
      workdir: '/tmp/work',
      signal: controller.signal,
      emit: (type: string, payload: unknown) => emitted.push({ type, payload }),
    },
  };
}

const registryAs = (fake: FakeRegistry) => fake as unknown as ConstructorParameters<typeof RemoteRunHub>[0];

test('远程执行：事件按 seq 去重并完整回传，done 后 resolve', async () => {
  const fake = new FakeRegistry();
  const hub = new RemoteRunHub(registryAs(fake));
  const { value, emitted } = input();

  const pending = hub.run(value, 'dev-1', SPEC);
  assert.equal(fake.sent[0]?.message['type'], 'run.start');
  assert.equal(fake.sent[0]?.message['runId'], 'run-1');

  fake.deviceMessage('dev-1', {
    type: 'run.event',
    runId: 'run-1',
    seq: 1,
    event: { type: 'stdout', payload: { line: 'a' } },
  });
  fake.deviceMessage('dev-1', {
    type: 'run.event',
    runId: 'run-1',
    seq: 2,
    event: { type: 'tool', payload: { name: 'read' } },
  });
  // 重复 seq 被去重
  fake.deviceMessage('dev-1', {
    type: 'run.event',
    runId: 'run-1',
    seq: 2,
    event: { type: 'tool', payload: { name: 'read' } },
  });
  fake.deviceMessage('dev-1', { type: 'run.done', runId: 'run-1', exitCode: 0, status: 'succeeded' });

  const result = await pending;
  assert.equal(result.exitCode, 0);
  assert.deepEqual(emitted, [
    { type: 'stdout', payload: { line: 'a' } },
    { type: 'tool', payload: { name: 'read' } },
  ]);
  assert.equal(hub.activeCount(), 0);
});

test('取消：abort 立即下发 run.cancel 并 resolve（不重复执行）', async () => {
  const fake = new FakeRegistry();
  const hub = new RemoteRunHub(registryAs(fake));
  const { value, controller } = input('run-cancel');
  const pending = hub.run(value, 'dev-1', SPEC);
  controller.abort();
  const result = await pending;
  assert.equal(result.exitCode, null);
  assert.ok(
    fake.sent.some((item) => item.message['type'] === 'run.cancel' && item.message['runId'] === 'run-cancel'),
  );
  assert.equal(hub.activeCount(), 0);
});

test('超时：下发 cancel 并 reject', async () => {
  const fake = new FakeRegistry();
  const hub = new RemoteRunHub(registryAs(fake), { defaultTimeoutMs: 30 });
  const { value } = input('run-timeout');
  await assert.rejects(() => hub.run(value, 'dev-1', SPEC), /超时/);
  assert.ok(fake.sent.some((item) => item.message['type'] === 'run.cancel'));
});

test('同一 run 重复下发被拒；断网重连发送 run.resume(lastSeq)', async () => {
  const fake = new FakeRegistry();
  const hub = new RemoteRunHub(registryAs(fake));
  const first = input('run-dup');
  const pending = hub.run(first.value, 'dev-1', SPEC);
  await assert.rejects(() => hub.run(input('run-dup').value, 'dev-1', SPEC), /禁止重复下发/);

  fake.deviceMessage('dev-1', {
    type: 'run.event',
    runId: 'run-dup',
    seq: 3,
    event: { type: 'stdout', payload: {} },
  });
  fake.reconnect('dev-1');
  const resume = fake.sent.find((item) => item.message['type'] === 'run.resume');
  assert.equal(resume?.message['runId'], 'run-dup');
  assert.equal(resume?.message['lastSeq'], 3);

  fake.deviceMessage('dev-1', { type: 'run.done', runId: 'run-dup', exitCode: 0, status: 'succeeded' });
  await pending;
});

test('设备离线：拒绝下发', async () => {
  const fake = new FakeRegistry();
  fake.online = false;
  const hub = new RemoteRunHub(registryAs(fake));
  await assert.rejects(() => hub.run(input('run-offline').value, 'dev-1', SPEC), /不在线/);
});