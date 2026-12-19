import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RunEventInput } from '@daex/protocol';
import { SuperAgentAdapter } from '../src/superagent.ts';

interface FakeCall {
  method: string;
  url: string;
  body?: unknown;
}

function harness(handler: (call: FakeCall) => unknown) {
  const calls: FakeCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const value = handler({ method, url, body });
    return new Response(JSON.stringify(value ?? {}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function runInput(events: RunEventInput[]) {
  return {
    runId: 'run-1',
    prompt: '请只回复 OK',
    signal: new AbortController().signal,
    emit: (event: RunEventInput) => events.push(event),
    heartbeat: () => undefined,
  };
}

test('acceptance: intake 异步受理，ticket 完成后回传 summary', async () => {
  const { calls, fetchImpl } = harness(({ method, url }) => {
    if (method === 'POST' && url.endsWith('/intake')) {
      return { ok: true, triggerId: 'trigger-1', thread: 'daxe-w1:m1', result: 'stored' };
    }
    if (method === 'GET' && url.includes('/threads/')) return { tickets: [{ id: 'ticket-1' }] };
    if (method === 'GET' && url.includes('/tickets/')) {
      return {
        id: 'ticket-1',
        state: 'ended',
        stage: { stage: 'ended', action: 'ready' },
        summary: 'OK · 未修改文件',
      };
    }
    return {};
  });
  const adapter = new SuperAgentAdapter({
    fetchImpl,
    baseUrl: 'http://127.0.0.1:3082',
    chatId: 'daxe-w1',
    actorId: 'daxe',
  });
  const events: RunEventInput[] = [];
  const result = await adapter.start(runInput(events));

  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    events.map((event) => event.type),
    ['status', 'status', 'text', 'done'],
  );
  assert.deepEqual(events.find((event) => event.type === 'text')?.payload, {
    text: 'OK · 未修改文件',
  });
  assert.equal((events.at(-1) as { payload: { status: string } }).payload.status, 'succeeded');
  const intake = calls.find((call) => call.url.endsWith('/intake'));
  assert.equal(intake?.method, 'POST');
  assert.deepEqual(intake?.body, {
    text: '请只回复 OK',
    chatId: 'daxe-w1',
    actorId: 'daxe',
    messageId: 'daxe-run-1',
    addressed: 'direct',
  });
  assert.equal(
    calls.every((call) => call.url.startsWith('http://127.0.0.1:3082/orchestrator/api/')),
    true,
  );
});

test('setup 未完成时 trigger 只入队：报明确阻塞而不伪造结果', async () => {
  const { fetchImpl } = harness(({ method, url }) => {
    if (method === 'POST' && url.endsWith('/intake')) {
      return { ok: true, triggerId: 'trigger-2', thread: 'daxe-w1:m2', result: 'stored' };
    }
    if (method === 'GET' && url.includes('/threads/')) return { tickets: [] };
    if (method === 'GET' && url.endsWith('/state')) {
      return {
        setup: {
          problem: { code: 'repositoryUnset', detail: 'The GitHub Source names no repository.' },
        },
        health: { runtime: { state: 'paused' } },
      };
    }
    return {};
  });
  const adapter = new SuperAgentAdapter({ fetchImpl });
  const events: RunEventInput[] = [];
  const result = await adapter.start(runInput(events));

  assert.equal(result.exitCode, 1);
  const error = events.find((event) => event.type === 'error');
  assert.equal(error?.payload.code, 'SUPERAGENT_SETUP_PENDING');
  assert.match(error?.payload.message ?? '', /repositoryUnset/);
  assert.equal(
    events.some((event) => event.type === 'text'),
    false,
  );
});

test('失败票据回写 failed 退出码，不把失败当成功', async () => {
  const { fetchImpl } = harness(({ method, url }) => {
    if (method === 'POST') return { ok: true, thread: 'daxe-w1:m3' };
    if (url.includes('/threads/')) return { tickets: [{ id: 'ticket-3' }] };
    if (url.includes('/tickets/')) {
      return {
        id: 'ticket-3',
        state: 'open',
        stage: { stage: 'person', action: 'failed' },
        summary: 'blocked by permission',
      };
    }
    return {};
  });
  const adapter = new SuperAgentAdapter({ fetchImpl });
  const events: RunEventInput[] = [];
  const result = await adapter.start(runInput(events));
  assert.equal(result.exitCode, 1);
  assert.equal((events.at(-1) as { payload: { status: string } }).payload.status, 'failed');
});

test('非 loopback 地址不发起请求；cancel 只停止已映射的票据', async () => {
  const { calls, fetchImpl } = harness(() => ({ ok: true }));
  const remote = new SuperAgentAdapter({ fetchImpl, baseUrl: 'https://superagent.example' });
  assert.deepEqual(await remote.probe(), {
    reachable: false,
    status: 'unreachable',
    detail: '管理 API 只支持本机回环地址， refusing non-loopback URL',
    version: null,
  });
  assert.equal(calls.length, 0);
  assert.equal(remote.capabilities().resumable, false);
  await assert.rejects(() => remote.resume(), /暂不支持会话恢复/);
  await remote.cancel('run-never-started');
  assert.equal(calls.length, 0);
});

test('detect 区分 setup-pending 与不可达', async () => {
  const pending = new SuperAgentAdapter({
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({ setup: { problem: { code: 'repositoryUnset', detail: 'unset' } } }),
        { status: 200 },
      )) as typeof fetch,
  });
  assert.equal(await pending.detect(), true);
  assert.equal((await pending.probe()).status, 'setup-pending');

  const down = new SuperAgentAdapter({
    fetchImpl: (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch,
  });
  assert.equal(await down.detect(), false);
  assert.equal((await down.probe()).status, 'unreachable');
});
