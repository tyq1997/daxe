/**
 * TAN-11053 返修端到端验收：Daxe → 设备反向隧道 → 设备本机轻量模型 → SSE。
 * 两轮真实流式对话；不调用任何外部付费 API。
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../apps/server/src/app.ts';
import { openDatabase } from '../apps/server/src/db/client.ts';
import { migrateDatabase } from '../apps/server/src/db/migrate.ts';
import { signToken } from '../apps/server/src/modules/auth/tokens.ts';
import { TunnelRegistry } from '../apps/server/src/modules/devices/tunnel.ts';
import { DeviceTunnel } from '../packages/device-agent/src/tunnel.ts';
import { startLocalModel } from './tan-11053-local-model.mjs';

const AUTH_SECRET = 'acceptance-b07-secret-0123456789abcdef';
const STATIC_TOKEN = 'acceptance-b07-static-token';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const dir = mkdtempSync(join(tmpdir(), 'daex-b07-acceptance-'));
const dbPath = join(dir, 'daex.db');
const modelPath = join(dir, 'tiny-lm.json');
const deviceToken = `device-${randomUUID()}`;
const registry = new TunnelRegistry();
let app;
let handle;
let tunnel;
let model;

const log = (stage, detail) =>
  process.stdout.write(`${JSON.stringify({ stage, ...detail })}\n`);

function seed() {
  handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = new Date().toISOString();
  const userId = 'user-acceptance';
  handle.sqlite
    .prepare(
      `INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at)
       VALUES (?, ?, ?, 'unused', 1, ?, ?)`,
    )
    .run(userId, 'acceptance@example.test', userId, now, now);
  const sessionId = `sess-${randomUUID()}`;
  handle.sqlite
    .prepare(
      `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionId, userId, `refresh-${randomUUID()}`, now, now, new Date(Date.now() + 3_600_000).toISOString());
  handle.sqlite
    .prepare(
      `INSERT INTO devices (id, name, public_key, fingerprint, token_hash, status, owner_id, team_id, paired_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'online', ?, NULL, ?, ?)`,
    )
    .run(
      'dev-acceptance',
      'acceptance-device',
      `public-${randomUUID()}`,
      sha256(`public-${randomUUID()}`),
      sha256(deviceToken),
      userId,
      now,
      now,
    );
  return signToken({ userId, sessionId, type: 'access', ttlSeconds: 3600 }, AUTH_SECRET);
}

async function main() {
  const jwt = seed();
  model = await startLocalModel({ modelPath });
  log('local-model', { baseUrl: model.baseUrl, modelId: 'tan-tiny-local-lm' });

  app = buildApp({
    env: {
      AUTH_TOKEN: STATIC_TOKEN,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_DB_PATH: dbPath,
      DAEX_MASTER_KEY_PATH: join(dir, 'master.key'),
      DAEX_RATE_LIMIT: 'off',
      LOG_LEVEL: 'silent',
    },
    devices: { registry },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  const serverUrl = `ws://127.0.0.1:${address.port}`;
  log('daxe', { serverUrl });

  // 隧道代理计数：证明请求确实经设备隧道，而不是服务端直接访问设备 localhost。
  let proxyCalls = 0;
  const originalProxy = registry.proxy.bind(registry);
  registry.proxy = async (deviceId, init) => {
    proxyCalls += 1;
    const result = await originalProxy(deviceId, init);
    return result;
  };

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('设备隧道上线超时')), 8000);
    tunnel = new DeviceTunnel({
      serverUrl,
      token: deviceToken,
      heartbeatMs: 1000,
      onStatus: (status) => {
            if (status === 'online') {
          clearTimeout(timer);
          resolve();
        }
        if (status === 'revoked') {
          clearTimeout(timer);
          reject(new Error('设备被拒绝'));
        }
      },
    });
    tunnel.connect();
  });
  log('tunnel', { status: tunnel.currentStatus() });

  const headers = {
    'x-daex-token': STATIC_TOKEN,
    authorization: `Bearer ${jwt}`,
    'content-type': 'application/json',
  };
  const created = await app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers,
    payload: {
      name: 'acceptance-device-model',
      scope: 'personal',
      protocol: 'ollama',
      baseUrl: model.baseUrl,
      credential: '',
      deviceId: 'dev-acceptance',
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const connectionId = JSON.parse(created.body).id;
  log('connection', { id: connectionId, deviceId: 'dev-acceptance' });

  const discovered = await app.inject({
    method: 'POST',
    url: `/api/model-connections/${connectionId}/models`,
    headers: { ...headers, 'x-daex-device-token': deviceToken },
    payload: {},
  });
  assert.equal(discovered.statusCode, 200, discovered.body);
  const discovery = JSON.parse(discovered.body);
  assert.equal(discovery.ok, true, discovered.body);
  assert.deepEqual(
    discovery.models.map((item) => item.id),
    ['tan-tiny-local-lm'],
  );
  assert.equal(discovery.backendCapabilities?.verified, 'backend');
  log('discovery', {
    models: discovery.models.map((item) => item.id),
    verified: discovery.backendCapabilities?.verified,
    tools: discovery.backendCapabilities?.tools,
  });

  const turns = [];
  for (const [index, content] of ['设备本机模型', '回环地址属于发起设备'].entries()) {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { ...headers, 'x-daex-connection': connectionId, 'x-daex-device-token': deviceToken },
      payload: {
        model: 'tan-tiny-local-lm',
        stream: true,
        messages: [
          ...(index ? [{ role: 'user', content: turns[0].prompt }, { role: 'assistant', content: turns[0].text }] : []),
          { role: 'user', content },
        ],
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.match(response.headers['content-type'] ?? '', /text\/event-stream/);
    const pieces = response.body
      .split('\n\n')
      .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
      .map((line) => {
        const payload = JSON.parse(line.slice('data: '.length));
        return payload?.choices?.[0]?.delta?.content ?? '';
      });
    assert.match(response.body, /\[DONE\]/, `第 ${index + 1} 轮缺少 [DONE]`);
    assert.ok(pieces.length > 1, `第 ${index + 1} 轮没有逐块 SSE`);
    const text = pieces.join('');
    assert.ok(text.length > 0);
    turns.push({ prompt: content, text, chunks: pieces.length });
    log('sse-turn', { turn: index + 1, chunks: pieces.length, chars: text.length, text });
  }
  assert.notEqual(turns[0].text, turns[1].text, '两轮输出不应是预设同一句话');
  assert.ok(proxyCalls >= 3, `隧道代理调用次数不足：${proxyCalls}`);
  log('result', { status: 'PASS', proxyCalls, turns: turns.length });

  // 跨设备请求必须 403：不能把 dev-acceptance 的 localhost 交给别的设备。
  handle.sqlite
    .prepare(
      `INSERT INTO devices (id, name, public_key, fingerprint, token_hash, status, owner_id, team_id, paired_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'online', ?, NULL, ?, ?)`,
    )
    .run(
      'dev-other',
      'other-device',
      `other-${randomUUID()}`,
      sha256(`other-${randomUUID()}`),
      sha256('other-device-token-acceptance'),
      'user-acceptance',
      new Date().toISOString(),
      new Date().toISOString(),
    );
  const denied = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { ...headers, 'x-daex-connection': connectionId, 'x-daex-device-token': 'other-device-token-acceptance' },
    payload: { model: 'tan-tiny-local-lm', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(denied.statusCode, 403, denied.body);
  log('isolation', { statusCode: denied.statusCode });
}

try {
  await main();
} catch (error) {
  log('result', { status: 'FAIL', error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
} finally {
  tunnel?.stop();
  await new Promise((resolve) => setTimeout(resolve, 250));
  await model?.close().catch(() => undefined);
  if (app) await app.close().catch(() => undefined);
  // 不主动关库：WS close 回调可能晚于 app.close()，那时 DeviceService 仍会访问连接。
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* Windows 句柄延迟 */
  }
}
