import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createProvidersApi, displayMask, readStoredToken, saveStoredToken, statusLabel, validateKey } from './api.ts';
import { filterProviders, renderGroups } from './index.ts';
import type { ProviderView } from './types.ts';

function provider(overrides: Partial<ProviderView> = {}): ProviderView {
  return {
    id: 'deepseek',
    name: 'DeepSeek',
    group: '国内',
    baseUrl: 'https://api.deepseek.com/v1',
    authStyle: 'bearer',
    docsUrl: 'https://api-docs.deepseek.com',
    defaultModel: 'deepseek-chat',
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    key: null,
    settings: {
      provider: 'deepseek',
      baseUrl: '',
      model: '',
      note: '',
      isDefault: false,
      status: 'untested',
      latencyMs: null,
      testedModel: null,
      errorMessage: null,
      updatedAt: '2026-11-26T00:00:00.000Z',
    },
    ...overrides,
  };
}

function fakeFetch(handler: (url: string, init?: RequestInit) => Response) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test('validateKey 拒绝空值/过短/空白/占位符', () => {
  assert.equal(validateKey('').ok, false);
  assert.equal(validateKey('short').ok, false);
  assert.equal(validateKey('sk-abc def ghi').ok, false);
  assert.equal(validateKey('<your-key>').ok, false);
  assert.equal(validateKey('sk-1234567890').ok, true);
});

test('displayMask 只显示服务端掩码，未配置显示「未配置」', () => {
  assert.equal(displayMask(provider()), '未配置');
  assert.equal(
    displayMask(provider({ key: { id: 'k1', label: 'default', masked: 'sk-a…3456', last4: '3456', updatedAt: 'x' } })),
    'sk-a…3456',
  );
  assert.equal(statusLabel('ok'), '可用');
});

test('搜索过滤不丢焦点依赖的纯函数：按名称/分组/备注过滤', () => {
  const list = [provider(), provider({ id: 'openai', name: 'OpenAI', group: '国际', settings: { ...provider().settings, provider: 'openai', note: '工作账号' } })];
  assert.equal(filterProviders(list, '').length, 2);
  assert.equal(filterProviders(list, 'open').length, 1);
  assert.equal(filterProviders(list, '国内').length, 1);
  assert.equal(filterProviders(list, '工作').length, 1);
  assert.equal(filterProviders(list, 'nope').length, 0);
});

test('renderGroups 渲染掩码与状态徽标（空 key 显示未配置）', () => {
  const state = {
    providers: [
      provider({ key: { id: 'k1', label: 'default', masked: 'sk-a…3456', last4: '3456', updatedAt: 'x' }, settings: { ...provider().settings, status: 'ok', latencyMs: 210, isDefault: true } }),
    ],
    filter: '',
    editing: null,
    draft: { providerId: '', key: '', label: 'default', baseUrl: '', model: '', note: '' },
    formError: '',
    testing: null,
    testResults: {},
    pendingDelete: null,
    loading: false,
    loadError: '',
  };
  const html = renderGroups(state as never);
  assert.match(html, /sk-a…3456/);
  assert.match(html, /is-ok/);
  assert.match(html, /默认/);
  assert.match(html, /210ms/);
});

test('API：列表/保存/更新/测试/删除全部走同源 /api/*', async () => {
  const { impl, calls } = fakeFetch((url) => {
    if (url === '/api/providers') return new Response(JSON.stringify({ items: [provider()] }), { status: 200 });
    if (url === '/api/keys') return new Response(JSON.stringify({ id: 'k1' }), { status: 201 });
    if (url.startsWith('/api/keys/')) return new Response(JSON.stringify({ id: 'k1' }), { status: 200 });
    if (url === '/api/providers/deepseek') return new Response('', { status: 200 });
    if (url === '/api/providers/deepseek/test') {
      return new Response(JSON.stringify({ ok: false, latencyMs: 12, error: { code: 'unauthorized', message: 'Key 无效或已过期（401）', hint: '重新生成' } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  });
  const api = createProvidersApi({ fetchImpl: impl });

  const items = await api.list();
  assert.equal(items.length, 1);

  await api.saveKey({ provider: 'deepseek', key: 'sk-1234567890', label: 'default' });
  await api.saveKey({ provider: 'deepseek', key: 'sk-1234567890', label: 'default', existingKeyId: 'k1' });
  await api.updateSettings('deepseek', { model: 'deepseek-chat', isDefault: true });
  await api.test('deepseek');
  await api.remove('deepseek');

  assert.ok(calls.every((call) => call.url.startsWith('/api/')), '必须同源 /api/*');
  assert.ok(!calls.some((call) => call.url.includes('api.deepseek.com')), '浏览器不得直连厂商');
  assert.deepEqual(calls.map((call) => call.method), ['GET', 'POST', 'PATCH', 'PATCH', 'POST', 'DELETE']);
});

test('API：401 错误体映射成可读 message', async () => {
  const { impl } = fakeFetch(
    () => new Response(JSON.stringify({ error: { code: 'key_missing', message: '该 provider 还没有保存 Key' } }), { status: 404 }),
  );
  const api = createProvidersApi({ fetchImpl: impl });
  await assert.rejects(() => api.test('openai'), /还没有保存 Key/);
});

test('集成约束：模型与密钥路由挂载设置页，且不直连厂商、不依赖 lib/api', () => {
  const page = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const api = readFileSync(new URL('./api.ts', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../../../main.ts', import.meta.url), 'utf8');
  assert.ok(main.includes('mountProviderSettings'), '模型与密钥设置路由已挂载');
  assert.match(main, /startsWith\('#\/settings\/providers'\)/);
  assert.ok(!page.includes('lib/api'), '不依赖 9825 的 lib/api.ts');
  assert.ok(!api.includes('api.deepseek.com'), '浏览器侧不得直连厂商');
});

test('API：带 deps.token 时所有请求都带 x-daex-token', async () => {
  const seen: Array<Record<string, string>> = [];
  const impl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push((init?.headers ?? {}) as Record<string, string>);
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  }) as unknown as typeof fetch;
  const api = createProvidersApi({ fetchImpl: impl, token: 'secret-token' });
  await api.list();
  await api.test('openai');
  assert.ok(seen.every((headers) => headers['x-daex-token'] === 'secret-token'));
});

test('token 存取：localStorage 键为 daex.token，空值不写入', () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
  };
  saveStoredToken('  secret  ', storage);
  assert.equal(map.get('daex.token'), 'secret');
  assert.equal(readStoredToken(storage), 'secret');
  saveStoredToken('', storage);
  assert.equal(readStoredToken(storage), 'secret', '空值不覆盖已有令牌');
});
