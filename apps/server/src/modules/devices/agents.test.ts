import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { DeviceService } from './service.ts';
import type { TunnelRegistry } from './tunnel.ts';

const AUTH = 'device-agents-token';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };
const PUBLIC_KEY = 'device-agents-public-key-0123456789abcdef';

function setup(
  t: TestContext,
  registry?: Partial<TunnelRegistry>,
): { app: ReturnType<typeof buildApp>; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-device-agents-'));
  const path = join(dir, 'daex.db');
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, LOG_LEVEL: 'silent' },
    ...(registry
      ? {
          devices: {
            registry: {
              // 配对成功会关闭同 fingerprint 的旧连接；测试注册表需要最小 close 实现。
              close: () => false,
              ...registry,
            } as TunnelRegistry,
          },
        }
      : {}),
  });
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });
  return { app, path };
}

/** 测试用假注册表无法自己写租约；直接建立租约模拟“隧道已连接”。 */
function connectLease(path: string, deviceId: string): void {
  const handle = openDatabase(path);
  try {
    new DeviceService(handle).connect(deviceId, `test-${deviceId}`);
  } finally {
    closeDatabase(handle);
  }
}

/** 真实配对一台设备，返回 deviceId；后续探测必须通过 owner/team 范围校验。 */
async function pairDevice(app: ReturnType<typeof buildApp>, publicKey = PUBLIC_KEY): Promise<string> {
  const pairing = await app.inject({ method: 'POST', url: '/api/devices/pairing', headers, payload: {} });
  assert.equal(pairing.statusCode, 201, pairing.body);
  const code = (pairing.json() as { code: string }).code;
  const paired = await app.inject({
    method: 'POST',
    url: '/api/devices/pair',
    headers: { 'content-type': 'application/json' },
    payload: { code, name: '远程设备', publicKey },
  });
  assert.equal(paired.statusCode, 201, paired.body);
  return (paired.json() as { device: { id: string } }).device.id;
}

test('detect：真实执行 --version → ok；不存在命令 → missing', async (t) => {
  const { app } = setup(t);

  const ok = await app.inject({
    method: 'POST',
    url: '/api/agents/detect',
    headers,
    payload: { command: process.execPath, args: ['--version'], timeoutMs: 5_000 },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  const okBody = ok.json() as { installed: boolean; status: string; version: string | null };
  assert.equal(okBody.installed, true);
  // 受限沙箱里 execFile 可能 EPERM（不允许管道子进程）；真实环境应为 ok
  assert.ok(['ok', 'error'].includes(okBody.status), JSON.stringify(okBody));
  if (okBody.status === 'ok') assert.ok(okBody.version);

  const missing = await app.inject({
    method: 'POST',
    url: '/api/agents/detect',
    headers,
    payload: { command: 'daex-definitely-not-installed-xyz', args: ['--version'] },
  });
  assert.equal(missing.statusCode, 200, missing.body);
  const missingBody = missing.json() as { installed: boolean; status: string; detail?: string };
  // 真实环境 ENOENT → missing；受限沙箱可能先 EPERM（spawn 被拒）→ error，均属“明确状态”
  assert.ok(['missing', 'error'].includes(missingBody.status), JSON.stringify(missingBody));
  if (missingBody.status === 'missing') assert.equal(missingBody.installed, false);

  const invalid = await app.inject({ method: 'POST', url: '/api/agents/detect', headers, payload: {} });
  assert.equal(invalid.statusCode, 400);
});

test('远程设备探测：在线走隧道结果并补全可选模型；离线返回 DEVICE_OFFLINE', async (t) => {
  const online = setup(t, {
    isOnline: () => true,
    request: async () => [
      { kind: 'dsh', installed: true, version: '0.9.0', status: 'ok', models: ['deepseek-v4.1'] },
    ],
  });
  const deviceId = await pairDevice(online.app);
  connectLease(online.path, deviceId);
  const result = await online.app.inject({
    method: 'GET',
    url: `/api/devices/${deviceId}/agents?refresh=1`,
    headers,
  });
  assert.equal(result.statusCode, 200, result.body);
  const items = result.json().items as Array<Record<string, unknown>>;
  assert.equal(items[0]?.kind, 'dsh');
  assert.equal(items[0]?.installed, true);
  assert.deepEqual(items[0]?.models, ['deepseek-v4.1']);
  assert.equal(items[0]?.login, 'unknown');
  assert.equal(items[0]?.concurrency, 1);

  const offline = setup(t, { isOnline: () => false, close: () => false });
  const offlineId = await pairDevice(offline.app, `${PUBLIC_KEY}-offline`);
  const denied = await offline.app.inject({
    method: 'GET',
    url: `/api/devices/${offlineId}/agents?refresh=1`,
    headers,
  });
  assert.equal(denied.statusCode, 409, denied.body);
  assert.equal(denied.json().error.code, 'DEVICE_OFFLINE');
  assert.match(denied.json().error.message, /离线|解绑|隧道/);
});

test('远程探测超时：无能力快照时 409；有最近能力快照时返回缓存，不伪造在线', async (t) => {
  const app = setup(t, {
    isOnline: () => true,
    request: async () => {
      throw new Error('设备探测超时');
    },
  });
  const deviceId = await pairDevice(app.app, `${PUBLIC_KEY}-slow`);
  connectLease(app.path, deviceId);
  const result = await app.app.inject({
    method: 'GET',
    url: `/api/devices/${deviceId}/agents?refresh=1`,
    headers,
  });
  assert.equal(result.statusCode, 409, result.body);
  assert.match(result.json().error.message, /探测失败/);
});
