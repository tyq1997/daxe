import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  DesktopCredentialStore,
  credentialKey,
  type CredentialCrypto,
} from './credential-store.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-credential-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const crypto: CredentialCrypto = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value, 'utf8').toString('base64'),
    decryptString: (value) => Buffer.from(value, 'base64').toString('utf8'),
  };
  const path = join(dir, 'credentials.json');
  return { dir, path, crypto, store: new DesktopCredentialStore(path, crypto) };
}

test('凭据只以密文落盘，可读取和删除', (t) => {
  const { path, store } = fixture(t);
  store.set('connection-1', 'daxe_mcp_secret');
  const raw = readFileSync(path, 'utf8');
  assert.equal(raw.includes('daxe_mcp_secret'), false);
  assert.equal(raw.includes('ZGF4ZV9tY3Bfc2VjcmV0'), true);
  assert.equal(store.get('connection-1'), 'daxe_mcp_secret');
  store.delete('connection-1');
  assert.equal(store.get('connection-1'), null);
});

test('安全存储不可用时拒绝写入，不产生明文文件', (t) => {
  const { path, crypto } = fixture(t);
  crypto.isEncryptionAvailable = () => false;
  const store = new DesktopCredentialStore(path, crypto);
  assert.throws(() => store.set('connection-1', 'secret'), /安全存储不可用/);
  assert.equal(existsSync(path), false);
});

test('损坏密文按未保存处理，非法连接 ID 被拒绝', (t) => {
  const { path, crypto } = fixture(t);
  crypto.decryptString = () => {
    throw new Error('decrypt failed');
  };
  const store = new DesktopCredentialStore(path, crypto);
  store.set('connection-1', 'secret');
  assert.equal(store.get('connection-1'), null);
  assert.throws(() => credentialKey('../bad'), /无效/);
});
