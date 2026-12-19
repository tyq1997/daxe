import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_WINDOW,
  MIN_HEIGHT,
  MIN_WIDTH,
  isVisibleOnAnyDisplay,
  parseWindowState,
  restoreWindowState,
  serializeWindowState,
} from './window-state.ts';

const primary = { bounds: { x: 0, y: 0, width: 1920, height: 1080 } };
const secondary = { bounds: { x: 1920, y: 0, width: 1280, height: 1024 } };

test('parseWindowState：无/坏 JSON 回退默认值，不抛错', () => {
  assert.deepEqual(parseWindowState(null), DEFAULT_WINDOW);
  assert.deepEqual(parseWindowState('not json'), DEFAULT_WINDOW);
  assert.deepEqual(parseWindowState('{"bounds":{}}'), DEFAULT_WINDOW);
  assert.deepEqual(parseWindowState('{"maximized":true}'), DEFAULT_WINDOW);
});

test('parseWindowState：钳制最小尺寸、保留 maximized', () => {
  const state = parseWindowState(
    JSON.stringify({ bounds: { x: 10, y: 20, width: 100, height: 50 }, maximized: true }),
  );
  assert.equal(state.bounds.width, MIN_WIDTH);
  assert.equal(state.bounds.height, MIN_HEIGHT);
  assert.equal(state.maximized, true);
  assert.equal(state.bounds.x, 10);
});

test('isVisibleOnAnyDisplay：窗口完全在屏幕外视为不可见', () => {
  assert.equal(isVisibleOnAnyDisplay({ x: 100, y: 100, width: 800, height: 600 }, [primary]), true);
  assert.equal(
    isVisibleOnAnyDisplay({ x: 5000, y: 5000, width: 800, height: 600 }, [primary]),
    false,
  );
  // 只有 1px 重叠不算可见
  assert.equal(isVisibleOnAnyDisplay({ x: 1919, y: 0, width: 800, height: 600 }, [primary]), false);
  // 重叠 >= 80px 才算可见：1800 起 → 重叠 120px\n  assert.equal(isVisibleOnAnyDisplay({ x: 1800, y: 0, width: 800, height: 600 }, [primary]), true);
});

test('restoreWindowState：副屏被拔掉后回到主屏居中', () => {
  const saved = { bounds: { x: 2000, y: 200, width: 1000, height: 700 }, maximized: false };
  const restored = restoreWindowState(saved, [primary]);
  assert.equal(restored.bounds.width, 1000);
  assert.equal(restored.bounds.x, Math.round((1920 - 1000) / 2));
  assert.equal(restored.bounds.y, Math.round((1080 - 700) / 2));
});

test('restoreWindowState：仍在屏幕内则原样恢复', () => {
  const saved = { bounds: { x: 100, y: 100, width: 1000, height: 700 }, maximized: true };
  assert.deepEqual(restoreWindowState(saved, [primary, secondary]), saved);
});

test('serializeWindowState：只写 bounds/maximized，可 roundtrip', () => {
  const state = { bounds: { x: 1, y: 2, width: 1000, height: 700 }, maximized: false };
  const json = serializeWindowState(state);
  assert.deepEqual(JSON.parse(json), state);
  assert.deepEqual(parseWindowState(json), state);
});
