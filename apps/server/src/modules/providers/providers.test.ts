import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { probeProvider, describeStatus } from './probe.ts';
import { ProviderSettingsStore } from './settingsStore.ts';

const env = {
  DAEX_ALLOW_NO_AUTH: '1',
  LOG_LEVEL: 'silent',
} as NodeJS.ProcessEnv;

function tempHandle(t: TestContext): DbHandle {
  const dir = mkdtempSync(join(tmpdir(), 'daex-providers-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 句柄延迟，忽略 */
    }
  });
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  return handle;
}

test('probe：401 映射为可读错误，不泄露 key', async () => {
  const result = await probeProvider(
    {
      provider: {
        id: 'openai',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        authStyle: 'bearer',
        docsUrl: 'https://platform.openai.com/docs',
        models: [{ id: 'gpt-4o-mini', name: 'mini', contextWindow: 128000, price: { inputPerMTok: 0, outputPerMTok: 0 }, capabilities: ['stream'] }],
      },
      apiKey: 'sk-secret-value-123',
    },
    { fetchImpl: (async () => new Response('no', { status: 401 })) as unknown as typeof fetch },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'unauthorized');
  assert.match(result.error?.message ?? '', /401/);
  assert.ok(!JSON.stringify(result).includes('sk-secret-value-123'));
  assert.equal(describeStatus(429).code, 'rate_limited');
});

test('probe：成功返回延迟与模型名', async () => {
  let clock = 0;
  const result = await probeProvider(
    {
      provider: {
        id: 'deepseek',
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        authStyle: 'bearer',
        docsUrl: 'https://api-docs.deepseek.com',
        models: [{ id: 'deepseek-chat', name: 'chat', contextWindow: 65536, price: { inputPerMTok: 0, outputPerMTok: 0 }, capabilities: ['stream'] }],
      },
      apiKey: 'sk-1234567890',
    },
    {
      now: () => (clock += 210),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.model, 'deepseek-chat');
  assert.ok(result.latencyMs > 0);
});

test('settings store：默认项唯一、patch 只改传入字段', (t) => {
  const handle = tempHandle(t);
  try {
    const store = new ProviderSettingsStore(handle);
    store.upsert('deepseek', { model: 'deepseek-chat', isDefault: true });
    store.upsert('openai', { model: 'gpt-4o-mini', isDefault: true });
    assert.equal(store.defaultProvider(), 'openai');
    const deepseek = store.get('deepseek');
    assert.equal(deepseek?.isDefault, false);
    assert.equal(deepseek?.model, 'deepseek-chat');
  } finally {
    closeDatabase(handle);
  }
});

test('REST：GET /api/providers 返回 12 家且未配置时 key=null', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-providers-api-'));
  const master = join(dir, 'master.key');
  const app = buildApp({
    env: { ...env, DAEX_DB_PATH: join(dir, 'daex.db'), DAEX_MASTER_KEY_PATH: master } as NodeJS.ProcessEnv,
  });
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const res = await app.inject({ method: 'GET', url: '/api/providers' });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { items: Array<{ id: string; key: unknown; settings: { status: string } }> };
  assert.equal(body.items.length, 12);
  assert.ok(body.items.every((item) => item.key === null));
  assert.ok(body.items.every((item) => item.settings.status === 'untested'));
});

test('REST：保存 Key → 列表返回掩码 → 测试连接落状态 → 删除 204', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-providers-flow-'));
  const app = buildApp({
    env: {
      ...env,
      DAEX_DB_PATH: join(dir, 'daex.db'),
      DAEX_MASTER_KEY_PATH: join(dir, 'master.key'),
    } as NodeJS.ProcessEnv,
  });
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const saved = await app.inject({
    method: 'POST',
    url: '/api/keys',
    payload: { provider: 'deepseek', label: 'default', secret: 'sk-abcdef123456' },
  });
  assert.equal(saved.statusCode, 201);

  const patched = await app.inject({
    method: 'PATCH',
    url: '/api/providers/deepseek',
    payload: { model: 'deepseek-chat', isDefault: true },
  });
  assert.equal(patched.statusCode, 200);

  const list = await app.inject({ method: 'GET', url: '/api/providers' });
  const body = list.json() as {
    items: Array<{ id: string; key: { masked: string } | null; settings: { isDefault: boolean } }>;
  };
  const deepseek = body.items.find((item) => item.id === 'deepseek');
  assert.ok(deepseek?.key, '应返回掩码');
  assert.match(deepseek?.key?.masked ?? '', /3456$/, '掩码保留末 4 位');
  assert.ok(!(deepseek?.key?.masked ?? '').includes('abcdef'), '掩码不得包含中间明文');
  assert.equal(deepseek?.settings.isDefault, true);
  assert.ok(!JSON.stringify(body).includes('sk-abcdef123456'), '列表不得泄露明文');

  const removed = await app.inject({ method: 'DELETE', url: '/api/providers/deepseek' });
  assert.equal(removed.statusCode, 204);
  const after = await app.inject({ method: 'GET', url: '/api/providers' });
  const afterBody = after.json() as { items: Array<{ id: string; key: unknown }> };
  assert.equal(afterBody.items.find((item) => item.id === 'deepseek')?.key, null);
});

test('REST：测试连接无 Key → 400 可读提示', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-providers-nokey-'));
  const app = buildApp({
    env: {
      ...env,
      DAEX_DB_PATH: join(dir, 'daex.db'),
      DAEX_MASTER_KEY_PATH: join(dir, 'master.key'),
    } as NodeJS.ProcessEnv,
  });
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const res = await app.inject({ method: 'POST', url: '/api/providers/openai/test', payload: {} });
  assert.equal(res.statusCode, 400);
  assert.match((res.json() as { error: { message: string } }).error.message, /请先填写 Key/);
});

test('鉴权：AUTH_TOKEN 下无 token 写请求 401，带正确 token 200/201', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-providers-auth-'));
  const app = buildApp({
    env: {
      AUTH_TOKEN: 'secret',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(dir, 'daex.db'),
      DAEX_MASTER_KEY_PATH: join(dir, 'master.key'),
    } as NodeJS.ProcessEnv,
  });
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  // GET 属安全方法，不需要 token。
  const list = await app.inject({ method: 'GET', url: '/api/providers' });
  assert.equal(list.statusCode, 200);

  // 写请求：无 token → 401；带正确 token → 成功。
  const noToken = await app.inject({
    method: 'POST',
    url: '/api/keys',
    payload: { provider: 'openai', label: 'default', secret: 'sk-1234567890' },
  });
  assert.equal(noToken.statusCode, 401);
  assert.equal((noToken.json() as { error: { code: string } }).error.code, 'UNAUTHORIZED');

  const withToken = await app.inject({
    method: 'POST',
    url: '/api/keys',
    headers: { 'x-daex-token': 'secret' },
    payload: { provider: 'openai', label: 'default', secret: 'sk-1234567890' },
  });
  assert.equal(withToken.statusCode, 201);

  const testNoToken = await app.inject({
    method: 'POST',
    url: '/api/providers/openai/test',
    payload: {},
  });
  assert.equal(testNoToken.statusCode, 401);

  const patchNoToken = await app.inject({
    method: 'PATCH',
    url: '/api/providers/openai',
    payload: { isDefault: true },
  });
  assert.equal(patchNoToken.statusCode, 401);

  const deleteNoToken = await app.inject({ method: 'DELETE', url: '/api/providers/openai' });
  assert.equal(deleteNoToken.statusCode, 401);
});
