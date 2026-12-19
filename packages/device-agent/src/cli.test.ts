import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../../apps/server/src/app.ts';
import {
  generateDeviceKeypair,
  loginWithCode,
  pairWithCode,
  registerWorker,
  type DeviceConfig,
} from './cli.ts';

const AUTH = 'cli-test-token';

async function setup(t: TestContext): Promise<{ base: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-device-cli-'));
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: join(dir, 'daex.db'), LOG_LEVEL: 'silent' },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });
  return { base: `http://127.0.0.1:${address.port}` };
}

async function pairingCode(base: string): Promise<string> {
  const response = await fetch(`${base}/api/devices/pairing`, {
    method: 'POST',
    headers: { 'x-daex-token': AUTH, 'content-type': 'application/json' },
    body: '{}',
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  const body = JSON.parse(text) as { code: string };
  return body.code;
}

test('keypair：ed25519 公钥 ≥32 字节，满足 PairSchema.publicKey', () => {
  const keypair = generateDeviceKeypair();
  assert.ok(keypair.publicKey.length >= 32);
  assert.ok(keypair.privateKey.length >= 32);
  assert.notEqual(keypair.publicKey, keypair.privateKey);
});

test('真实 HTTP 配对：带 publicKey → 201；缺 publicKey → 400', async (t) => {
  const { base } = await setup(t);
  const code = await pairingCode(base);

  const paired = await pairWithCode({ serverUrl: base, code, name: 'CLI 设备' });
  assert.ok(paired.token.length > 8);
  assert.ok(paired.deviceId.length > 0);
  assert.equal(paired.deviceName, 'CLI 设备');

  const missing = await fetch(`${base}/api/devices/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: await pairingCode(base), name: '无公钥' }),
  });
  assert.equal(missing.status, 400, await missing.text());
});

test('loginWithCode：落盘 token/publicKey/privateKey', async (t) => {
  const { base } = await setup(t);
  const code = await pairingCode(base);
  const dir = mkdtempSync(join(tmpdir(), 'daex-device-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'device.json');

  let savedPath = '';
  const config = await loginWithCode(
    { serverUrl: base, code, name: '配置设备', configPath },
    (value: DeviceConfig, path: string) => {
      savedPath = path;
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, JSON.stringify(value));
    },
  );

  assert.equal(savedPath, configPath);
  assert.equal(config.name, '配置设备');
  assert.ok(config.publicKey && config.privateKey);

  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as { publicKey?: string; token?: string };
  assert.ok(raw.publicKey);
  assert.ok(raw.token);
});

test('registerWorker：主动注册只返回非敏感摘要，凭据仅进入请求头/请求体', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({
      id: 'reg-1', deviceId: 'dev-1', status: 'active', presence: 'online',
      accountRef: 'acct-1', platformId: 'doubao',
    }), { status: 201, headers: { 'content-type': 'application/json' } });
  };
  const result = await registerWorker({
    serverUrl: 'http://127.0.0.1:5181/',
    workerKey: 'placeholder-worker-key',
    deviceId: 'dev-1',
    deviceToken: 'placeholder-device-token',
    accountRef: 'acct-1',
    allowedDirs: ['/work/project'],
    capabilities: ['dispatcher', 'mcp'],
    fetchImpl,
  });

  assert.equal(result.id, 'reg-1');
  assert.equal(result.deviceId, 'dev-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'http://127.0.0.1:5181/api/agent-worker/register');
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers['authorization'], 'Bearer placeholder-worker-key');
  const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
  assert.deepEqual(body['allowedDirs'], ['/work/project']);
  assert.deepEqual(body['capabilities'], ['dispatcher', 'mcp']);
  assert.ok(!JSON.stringify(result).includes('placeholder'));
});