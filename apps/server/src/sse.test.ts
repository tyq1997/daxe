import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SseHub } from './lib/sse.ts';

test('事件 id 自增且按 Last-Event-ID 重放', () => {
  const hub = new SseHub(10);
  const first = hub.publish('hello');
  const second = hub.publish('world', 'delta');

  assert.equal(first.id, 1);
  assert.equal(second.id, 2);
  assert.equal(second.event, 'delta');

  assert.deepEqual(
    hub.replayAfter(0).map((event) => event.id),
    [1, 2],
  );
  assert.deepEqual(
    hub.replayAfter(1).map((event) => event.id),
    [2],
  );
  assert.deepEqual(hub.replayAfter(2), []);
});

test('SSE 帧包含 id/event/data 且以空行结束', () => {
  const hub = new SseHub(10);
  const message = hub.publish('payload', 'message');
  const frame = hub.frame(message);
  assert.match(frame, /^id: 1\nevent: message\ndata: payload\n\n$/);
});

test('历史窗口有上限，超出后丢弃最旧事件', () => {
  const hub = new SseHub(2);
  hub.publish('a');
  hub.publish('b');
  hub.publish('c');
  assert.deepEqual(
    hub.replayAfter(0).map((event) => event.id),
    [2, 3],
  );
});
