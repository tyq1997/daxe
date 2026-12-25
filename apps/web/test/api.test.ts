import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, createApiClient } from '../src/lib/api.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('HTTP 错误归一为 ApiError，解析 error.code/message 且保留 status', async () => {
  const client = createApiClient({
    baseUrl: 'http://daex.test',
    retries: 0,
    onError: () => undefined,
    fetchImpl: async () =>
      jsonResponse({ error: { code: 'CONFLICT', message: '版本冲突' } }, 409),
  });
  await assert.rejects(
    client.get('/api/issues/1'),
    (error: unknown) =>
      error instanceof ApiError &&
      error.code === 'CONFLICT' &&
      error.status === 409 &&
      error.message === '版本冲突' &&
      error.retryable === false,
  );
});

test('非 JSON/HTML 错误不把整页内容抛给 UI', async () => {
  const client = createApiClient({
    baseUrl: 'http://daex.test',
    retries: 0,
    onError: () => undefined,
    fetchImpl: async () => new Response('<html>bad gateway</html>', { status: 502 }),
  });
  const error = await client.get('/api/issues').then(
    () => undefined,
    (value: unknown) => value,
  );
  assert.ok(error instanceof ApiError);
  assert.equal(error.code, 'SERVER_ERROR');
  assert.equal(error.retryable, true);
  assert.equal(error.message.includes('<html>'), false);
});

test('写请求默认不重试：POST/PATCH/DELETE 最多 1 次', async () => {
  for (const method of ['post', 'patch', 'delete'] as const) {
    let calls = 0;
    const client = createApiClient({
      baseUrl: 'http://daex.test',
      retries: 2,
      onError: () => undefined,
      fetchImpl: async () => {
        calls += 1;
        throw new TypeError('offline');
      },
    });
    await assert.rejects(
      method === 'delete'
        ? client.delete('/api/issues/1')
        : method === 'patch'
          ? client.patch('/api/issues/1', { title: 'x' })
          : client.post('/api/issues', { title: 'x' }),
      ApiError,
    );
    assert.equal(calls, 1, `${method} 不应重试`);
  }
});

test('断网重试最多 3 次（初始 + 2），最终只 toast 一次', async () => {
  let calls = 0;
  let toasts = 0;
  const client = createApiClient({
    baseUrl: 'http://daex.test',
    retries: 2,
    getToken: () => 'local-token',
    onError: () => {
      toasts += 1;
    },
    fetchImpl: async (input, init) => {
      calls += 1;
      assert.equal(new Headers(init?.headers).get('x-daex-token'), 'local-token');
      assert.equal(String(input), 'http://daex.test/api/issues?state=open');
      throw new TypeError('offline');
    },
  });
  await assert.rejects(client.get('/api/issues', { query: { state: 'open' } }), ApiError);
  assert.equal(calls, 3);
  assert.equal(toasts, 1);
});

test('超时归一为 TIMEOUT，且不无限等待', async () => {
  const client = createApiClient({
    baseUrl: 'http://daex.test',
    retries: 0,
    timeoutMs: 20,
    onError: () => undefined,
    fetchImpl: async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
  });
  await assert.rejects(
    client.get('/api/slow'),
    (error: unknown) => error instanceof ApiError && error.code === 'TIMEOUT',
  );
});

test('成功响应解析 JSON，204 返回 undefined', async () => {
  const client = createApiClient({
    baseUrl: 'http://daex.test',
    retries: 0,
    fetchImpl: async (input) =>
      String(input).endsWith('/empty') ? new Response(null, { status: 204 }) : jsonResponse({ ok: true }),
  });
  assert.deepEqual(await client.get('/api/ok'), { ok: true });
  assert.equal(await client.delete('/api/empty'), undefined);
});

test('HTTP 429 不自动短间隔重试，并解析 retry-after 秒数', async () => {
  let calls = 0;
  const client = createApiClient({
    baseUrl: 'http://daex.test',
    retries: 2,
    onError: () => undefined,
    fetchImpl: async () => {
      calls += 1;
      return new Response(
        JSON.stringify({ error: { code: 'RATE_LIMITED', message: '请求过于频繁，请在 12s 后重试' } }),
        { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '12' } },
      );
    },
  });
  const error = await client.get('/api/chat/native/a/sessions').then(
    () => undefined,
    (value: unknown) => value,
  );
  assert.equal(calls, 1, '429 不应被 ApiClient 自动重试放大限流');
  assert.ok(error instanceof ApiError);
  assert.equal(error.status, 429);
  assert.equal(error.code, 'RATE_LIMITED');
  assert.equal(error.retryable, false);
  assert.equal(error.retryAfterSec, 12);
});
