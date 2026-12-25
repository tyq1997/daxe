import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import test from 'node:test';
import { attachStudioCaptureBridge } from './server-process.ts';
import { StudioCaptureError } from './studio-capture.ts';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
const TINY_PNG = Buffer.from(TINY_PNG_BASE64, 'base64');

class FakeChild extends EventEmitter {
  connected = true;
  readonly sent: Array<Record<string, unknown>> = [];

  send(message: Record<string, unknown>, callback?: (error: Error | null) => void): boolean {
    this.sent.push(message);
    callback?.(null);
    return true;
  }
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test('TAN-11267 server→主进程原生截图桥：返回 PNG Base64 与尺寸', async () => {
  const child = new FakeChild();
  let received: unknown;
  attachStudioCaptureBridge(child as unknown as ChildProcess, {
    capture: async (rect) => {
      received = rect;
      return { png: TINY_PNG, width: 1, height: 1 };
    },
  });
  child.emit('message', {
    type: 'daex:studio-native-capture',
    id: 'capture-1',
    rect: { x: 10, y: 20, width: 120, height: 60 },
  });
  await flush();
  assert.deepEqual(received, { x: 10, y: 20, width: 120, height: 60 });
  assert.deepEqual(child.sent.at(-1), {
    type: 'daex:studio-native-capture-result',
    id: 'capture-1',
    ok: true,
    pngBase64: TINY_PNG_BASE64,
    width: 1,
    height: 1,
  });
});

test('TAN-11267 server→主进程原生截图桥：错误只暴露错误码，非法 id 忽略', async () => {
  const child = new FakeChild();
  let mode: 'throw' | 'null' = 'throw';
  attachStudioCaptureBridge(child as unknown as ChildProcess, {
    capture: async () => {
      if (mode === 'null') return null as never;
      throw new StudioCaptureError('OUT_OF_BOUNDS', '截图矩形超出主窗口视口');
    },
  });
  child.emit('message', { type: 'daex:studio-native-capture', id: 'capture-2', rect: {} });
  await flush();
  assert.deepEqual(child.sent.at(-1), {
    type: 'daex:studio-native-capture-result',
    id: 'capture-2',
    ok: false,
    error: 'OUT_OF_BOUNDS',
  });
  const beforeInvalid = child.sent.length;
  child.emit('message', { type: 'daex:studio-native-capture', id: 'x'.repeat(129), rect: {} });
  await flush();
  assert.equal(child.sent.length, beforeInvalid, '超长 id 不应触发截图');

  mode = 'null';
  child.emit('message', { type: 'daex:studio-native-capture', id: 'capture-3', rect: {} });
  await flush();
  assert.deepEqual(child.sent.at(-1), {
    type: 'daex:studio-native-capture-result',
    id: 'capture-3',
    ok: false,
    error: 'CAPTURE_FAILED',
  });
});
