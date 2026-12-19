import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CLOUD_ACCESS_KEY,
  CLOUD_EXPIRES_KEY,
  CLOUD_REFRESH_KEY,
  DesktopAuthSessionStore,
  LOCAL_ACCESS_KEY,
  LOCAL_REFRESH_KEY,
  type CredentialStoreLike,
} from './auth-session-store.ts';
import { DesktopCredentialStore, type CredentialCrypto } from './credential-store.ts';

class MemoryCredentials implements CredentialStoreLike {
  readonly values = new Map<string, string>();
  setManyCalls = 0;
  deleteManyCalls = 0;

  get(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  set(key: string, value: string): void {
    this.values.set(key, value);
  }

  delete(key: string): void {
    this.values.delete(key);
  }

  setMany(entries: Record<string, string>): void {
    this.setManyCalls += 1;
    for (const [key, value] of Object.entries(entries)) this.values.set(key, value);
  }

  deleteMany(keys: string[]): void {
    this.deleteManyCalls += 1;
    for (const key of keys) this.values.delete(key);
  }
}

const ACCESS = 'cloud-access-token-11176';
const REFRESH = 'cloud-refresh-token-11176';
const EXPIRES = '2026-06-01T00:15:00.000Z';

test('云端 JWT 写入 __daex_auth_*，本机会话写入 __daex_local_*，互不覆盖', () => {
  const store = new MemoryCredentials();
  const sessions = new DesktopAuthSessionStore(store);
  sessions.saveLocal({ accessToken: 'local-access-token', refreshToken: 'local-refresh-token' });
  sessions.saveCloud({ accessToken: ACCESS, refreshToken: REFRESH, expiresAt: EXPIRES });

  assert.equal(store.values.get(CLOUD_ACCESS_KEY), ACCESS);
  assert.equal(store.values.get(CLOUD_REFRESH_KEY), REFRESH);
  assert.equal(store.values.get(CLOUD_EXPIRES_KEY), EXPIRES);
  assert.equal(store.setManyCalls, 1, '云端双令牌必须一次原子写入');
  assert.equal(store.values.get(LOCAL_ACCESS_KEY), 'local-access-token');
  assert.equal(store.values.get(LOCAL_REFRESH_KEY), 'local-refresh-token');
  assert.deepEqual(sessions.loadCloud(), {
    accessToken: ACCESS,
    refreshToken: REFRESH,
    expiresAt: EXPIRES,
    tokenType: 'Bearer',
  });
  assert.deepEqual(sessions.loadLocal(), {
    accessToken: 'local-access-token',
    refreshToken: 'local-refresh-token',
  });
});

test('云端过期时间缺失时回退到 JWT exp；清除云端不误删本机凭据', () => {
  const store = new MemoryCredentials();
  const sessions = new DesktopAuthSessionStore(store);
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.parse(EXPIRES) / 1000) }),
  ).toString('base64url');
  const jwt = `header.${payload}.signature`;
  store.set(CLOUD_ACCESS_KEY, jwt);
  store.set(CLOUD_REFRESH_KEY, REFRESH);
  assert.equal(sessions.loadCloud()?.expiresAt, EXPIRES);
  sessions.saveLocal({ accessToken: 'local-access-token', refreshToken: 'local-refresh-token' });
  sessions.clearCloud();
  assert.equal(sessions.loadCloud(), null);
  assert.notEqual(sessions.loadLocal(), null);
  assert.equal(store.deleteManyCalls, 1, '云端凭据必须一次原子清除');
});

test('旧版本本机 token 首次启动迁移到 __daex_local_*', () => {
  const store = new MemoryCredentials();
  store.set(CLOUD_ACCESS_KEY, 'legacy-local-access');
  store.set(CLOUD_REFRESH_KEY, 'legacy-local-refresh');
  const sessions = new DesktopAuthSessionStore(store);
  assert.deepEqual(sessions.loadLocal(), {
    accessToken: 'legacy-local-access',
    refreshToken: 'legacy-local-refresh',
  });
  assert.equal(store.values.has(CLOUD_ACCESS_KEY), false);
  assert.equal(store.values.has(CLOUD_REFRESH_KEY), false);
  assert.equal(sessions.loadCloud(), null);
});

test('拒绝残缺/含空白的云端凭据，状态查询只暴露有效性与到期时间', () => {
  const store = new MemoryCredentials();
  const sessions = new DesktopAuthSessionStore(store);
  assert.throws(
    () => sessions.saveCloud({ accessToken: 'short', refreshToken: REFRESH, expiresAt: EXPIRES }),
    /无效云端会话/,
  );
  assert.throws(
    () => sessions.saveCloud({ accessToken: ACCESS, refreshToken: 'bad token', expiresAt: EXPIRES }),
    /无效云端会话/,
  );
  assert.throws(
    () => sessions.saveCloud({ accessToken: ACCESS, refreshToken: REFRESH, expiresAt: 'not-a-date' }),
    /无效云端会话过期时间/,
  );
  sessions.saveCloud({ accessToken: ACCESS, refreshToken: REFRESH, expiresAt: EXPIRES });
  const status = sessions.cloudStatus();
  assert.deepEqual(status, { active: true, expiresAt: EXPIRES });
  assert.equal(JSON.stringify(status).includes(ACCESS), false);
  assert.equal(JSON.stringify(status).includes(REFRESH), false);
});

test('云端 JWT 落到 DesktopCredentialStore 时只保存密文', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-auth-session-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'secure-credentials.json');
  const crypto: CredentialCrypto = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => `enc:${Buffer.from(value, 'utf8').toString('base64')}`,
    decryptString: (value) => Buffer.from(value.replace(/^enc:/, ''), 'base64').toString('utf8'),
  };
  const sessions = new DesktopAuthSessionStore(new DesktopCredentialStore(path, crypto));
  sessions.saveCloud({ accessToken: ACCESS, refreshToken: REFRESH, expiresAt: EXPIRES });
  const raw = readFileSync(path, 'utf8');
  assert.equal(raw.includes(ACCESS), false);
  assert.equal(raw.includes(REFRESH), false);
  assert.equal(raw.includes('enc:'), true);
  assert.deepEqual(sessions.loadCloud(), {
    accessToken: ACCESS,
    refreshToken: REFRESH,
    expiresAt: EXPIRES,
    tokenType: 'Bearer',
  });
});
