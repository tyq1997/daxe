import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ChildProcess } from 'node:child_process';
import { DesktopCredentialStore, type CredentialCrypto } from './credential-store.ts';
import {
  DesktopDeviceCredentialStore,
  type DeviceCredentialBridge,
  type DeviceCredentialRecord,
} from './device-credentials.ts';
import { attachDeviceCredentialBridge } from './server-process.ts';

const DEVICE_ID = 'device-tan11183-001';
const DEVICE_TOKEN = 'device-token-tan11183-secret';
const ORIGIN = 'https://www.daxe.online';

function encryptedStore(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-device-cred-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 句柄延迟。
    }
  });
  const path = join(dir, 'secure-credentials.json');
  const crypto: CredentialCrypto = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => `enc:${Buffer.from(value, 'utf8').toString('base64')}`,
    decryptString: (value) =>
      Buffer.from(value.replace(/^enc:/, ''), 'base64').toString('utf8'),
  };
  return {
    path,
    store: new DesktopDeviceCredentialStore(new DesktopCredentialStore(path, crypto)),
  };
}

test('设备凭据经 DesktopCredentialStore 加密落盘，磁盘无明文', (t) => {
  const { path, store } = encryptedStore(t);
  store.save({
    deviceId: DEVICE_ID,
    deviceToken: DEVICE_TOKEN,
    teamId: 'team-cloud-1',
    cloudOrigin: ORIGIN,
  });

  const raw = readFileSync(path, 'utf8');
  assert.equal(raw.includes(DEVICE_TOKEN), false, '磁盘不得出现明文 deviceToken');
  assert.equal(raw.includes(DEVICE_ID), false, '设备 ID 也只存密文');
  assert.match(raw, /enc:/);
  assert.deepEqual(store.load(), {
    deviceId: DEVICE_ID,
    deviceToken: DEVICE_TOKEN,
    teamId: 'team-cloud-1',
    cloudOrigin: ORIGIN,
  });

  store.clear();
  assert.equal(store.load(), null);
});

test('设备凭据拒绝空 token/相对来源，并原子写入多条', () => {
  const values = new Map<string, string>();
  let batchWrites = 0;
  const store = new DesktopDeviceCredentialStore({
    get: (key) => values.get(key) ?? null,
    set: (key, value) => values.set(key, value),
    delete: (key) => values.delete(key),
    setMany: (entries) => {
      batchWrites += 1;
      for (const [key, value] of Object.entries(entries)) values.set(key, value);
    },
    deleteMany: (keys) => {
      for (const key of keys) values.delete(key);
    },
  });
  assert.throws(() => store.save({ deviceId: DEVICE_ID, deviceToken: '' }), /无效设备凭据/);
  store.save({
    deviceId: DEVICE_ID,
    deviceToken: DEVICE_TOKEN,
    cloudOrigin: 'not-a-url',
  });
  assert.equal(batchWrites, 1);
  assert.equal(store.load()?.cloudOrigin, undefined);
});

class FakeChild extends EventEmitter {
  connected = true;
  readonly sent: Array<Record<string, unknown>> = [];

  send(message: Record<string, unknown>, callback?: (error: Error | null) => void): boolean {
    this.sent.push(message);
    callback?.(null);
    return true;
  }
}

function memoryBridge(): DeviceCredentialBridge & { record: DeviceCredentialRecord | null } {
  const state: DeviceCredentialBridge & { record: DeviceCredentialRecord | null } = {
    record: null,
    async load() {
      return this.record ? { ...this.record } : null;
    },
    async save(record) {
      this.record = { ...record };
    },
    async clear() {
      this.record = null;
    },
  };
  return state;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

test('设备凭据只经主进程 IPC 通道读写，错误只回错误码', async () => {
  const child = new FakeChild();
  const bridge = memoryBridge();
  attachDeviceCredentialBridge(child as unknown as ChildProcess, bridge);

  child.emit('message', {
    type: 'daex:device-credential',
    id: 'save-1',
    op: 'save',
    credential: {
      deviceId: DEVICE_ID,
      deviceToken: DEVICE_TOKEN,
      teamId: 'team-cloud-1',
      cloudOrigin: ORIGIN,
    },
  });
  await flush();
  assert.equal(child.sent.at(-1)?.['ok'], true);
  assert.equal(bridge.record?.deviceToken, DEVICE_TOKEN);

  child.emit('message', { type: 'daex:device-credential', id: 'load-1', op: 'load' });
  await flush();
  const loaded = child.sent.at(-1) as {
    ok?: boolean;
    credential?: DeviceCredentialRecord;
  };
  assert.equal(loaded.ok, true);
  assert.equal(loaded.credential?.deviceId, DEVICE_ID);

  child.emit('message', {
    type: 'daex:device-credential',
    id: 'save-2',
    op: 'save',
    credential: { deviceId: DEVICE_ID, deviceToken: '' },
  });
  await flush();
  assert.deepEqual(child.sent.at(-1), {
    type: 'daex:device-credential-result',
    id: 'save-2',
    op: 'save',
    ok: false,
    error: 'INVALID_ARGUMENT',
  });

  child.emit('message', { type: 'daex:device-credential', id: 'clear-1', op: 'clear' });
  await flush();
  assert.equal(child.sent.at(-1)?.['ok'], true);
  assert.equal(bridge.record, null);
});
