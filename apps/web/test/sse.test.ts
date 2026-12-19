import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acceptEventId,
  buildSseUrl,
  nextRetryDelay,
  SseConnection,
  type SseEvent,
  type SseStatus,
} from '../src/hooks/use-sse.ts';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  private readonly listeners = new Map<string, ((event: MessageEvent<string>) => void)[]>();

  readonly url: string;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }

  addEventListener(name: string, handler: (event: MessageEvent<string>) => void): void {
    const list = this.listeners.get(name) ?? [];
    list.push(handler);
    this.listeners.set(name, list);
  }

  fireOpen(): void {
    this.onopen?.(new Event('open'));
  }

  fireMessage(id: string, data: string, name = 'message'): void {
    const event = { lastEventId: id, data, type: name } as MessageEvent<string>;
    if (name === 'message') this.onmessage?.(event);
    else for (const handler of this.listeners.get(name) ?? []) handler(event);
  }

  fail(): void {
    this.onerror?.(new Event('error'));
  }
}

test('重连退避 250→500→1000→2000，封顶 2s', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((attempt) => nextRetryDelay(attempt)), [
    250, 500, 1000, 2000, 2000, 2000,
  ]);
  assert.equal(nextRetryDelay(9, 5_000), 5_000);
});

test('Last-Event-ID 去重支持数字 seq 与 UUID 字符串，不做 parseInt', () => {
  assert.equal(acceptEventId('', '1'), '1');
  assert.equal(acceptEventId('5', '6'), '6');
  assert.equal(acceptEventId('5', '5'), null);
  assert.equal(acceptEventId('5', '4'), null);
  assert.equal(acceptEventId('5', undefined), '5');
  assert.equal(acceptEventId('uuid-a', 'uuid-b'), 'uuid-b');
  assert.equal(acceptEventId('uuid-a', 'uuid-a'), null);
});

test('重连 URL 带 lastEventId，且保留原有 query', () => {
  assert.equal(buildSseUrl('/events', 0), '/events');
  assert.equal(buildSseUrl('/events', 7), '/events?lastEventId=7');
  assert.equal(buildSseUrl('/events?x=1', 'uuid-a'), '/events?x=1&lastEventId=uuid-a');
});

test('fake EventSource 真实重连：带 lastEventId、重复 id 丢弃、UUID 不丢', async () => {
  FakeEventSource.instances = [];
  const events: SseEvent[] = [];
  const statuses: SseStatus[] = [];
  const connection = new SseConnection('/events', {
    initialLastEventId: 'uuid-start',
    maxRetryMs: 20,
    eventSourceFactory: (url) => new FakeEventSource(url) as unknown as EventSource,
    onEvent: (event) => events.push(event),
    onStatus: (status) => statuses.push(status),
  });
  connection.start();
  const first = FakeEventSource.instances[0]!;
  first.fireOpen();
  first.fireMessage('uuid-1', 'a');
  first.fireMessage('uuid-1', 'a'); // 重复
  first.fireMessage('uuid-2', 'b');
  assert.deepEqual(events.map((event) => event.id), ['uuid-1', 'uuid-2']);
  assert.ok(statuses.includes('open'));

  first.fail();
  assert.equal(statuses.at(-1), 'reconnecting');
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(FakeEventSource.instances.length, 2);
  const second = FakeEventSource.instances[1]!;
  assert.equal(second.url, '/events?lastEventId=uuid-2');
  second.fireOpen();
  second.fireMessage('uuid-3', 'c');
  assert.equal(events.at(-1)?.id, 'uuid-3');
  connection.stop();
});

test('page hidden 暂停，回前台 resume 并带最后 id', async () => {
  FakeEventSource.instances = [];
  const connection = new SseConnection('/events', {
    initialLastEventId: '7',
    maxRetryMs: 20,
    eventSourceFactory: (url) => new FakeEventSource(url) as unknown as EventSource,
  });
  connection.start();
  const first = FakeEventSource.instances[0]!;
  first.fireOpen();
  first.fireMessage('8', 'x');
  connection.pause();
  assert.equal(first.closed, true);
  assert.equal(connection.lastEventId, '8');
  connection.resume();
  assert.equal(FakeEventSource.instances.length, 2);
  assert.equal(FakeEventSource.instances[1]!.url, '/events?lastEventId=8');
  connection.stop();
});
