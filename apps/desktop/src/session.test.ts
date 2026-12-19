import assert from 'node:assert/strict';
import test from 'node:test';
import { applyDesktopSession, BASE_URL_STORAGE_KEY, TOKEN_STORAGE_KEY } from './session.ts';

function memoryStorage(): {
  entries: Map<string, string>;
  setItem: (key: string, value: string) => void;
} {
  const entries = new Map<string, string>();
  return {
    entries,
    setItem: (key, value) => {
      entries.set(key, value);
    },
  };
}

test('applyDesktopSession：token/baseUrl 写入 web 默认读取的 storage key', () => {
  const storage = memoryStorage();
  applyDesktopSession(storage, { baseUrl: 'http://127.0.0.1:4321', token: 'abc123' });
  assert.equal(storage.entries.get(TOKEN_STORAGE_KEY), 'abc123');
  assert.equal(storage.entries.get(BASE_URL_STORAGE_KEY), 'http://127.0.0.1:4321');
});

test('applyDesktopSession：空 token / 非法 baseUrl 不写入', () => {
  const storage = memoryStorage();
  applyDesktopSession(storage, { baseUrl: 'file:///tmp/index.html', token: '   ' });
  assert.equal(storage.entries.size, 0);
});
