import assert from 'node:assert/strict';
import test from 'node:test';
import { loadAgentsFromApi } from '../src/features/issues/assignee-model.ts';

test('loadAgentsFromApi：带 x-daex-token（真实浏览器不再 401）', async () => {
  const calls: Array<Record<string, string>> = [];
  const previous = (globalThis as unknown as { localStorage?: unknown }).localStorage;
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (key: string) => (key === 'daex.token' ? 'tok-1' : null),
  };
  try {
    const agents = await loadAgentsFromApi((async (url: string, init: RequestInit = {}) => {
      calls.push((init.headers ?? {}) as Record<string, string>);
      const items = url === '/api/agents'
        ? [{ id: 'a1', name: 'Hermes', enabled: true }]
        : [{ agentId: 'a1', status: 'idle' }, { agentId: 'deleted', status: 'idle' }];
      return new Response(JSON.stringify({ items }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch);
    assert.equal(calls[0]?.['x-daex-token'], 'tok-1');
    assert.deepEqual(agents.map(({ id, status }) => ({ id, status })), [{ id: 'a1', status: 'idle' }]);
  } finally {
    (globalThis as unknown as { localStorage?: unknown }).localStorage = previous;
  }
});

test('loadAgentsFromApi：401 时抛出可读错误', async () => {
  await assert.rejects(
    () =>
      loadAgentsFromApi((async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch),
    /加载智能体失败（HTTP 401）/,
  );
});