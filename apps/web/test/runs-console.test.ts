import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  filterLines,
  formatCost,
  formatDuration,
  groupToolCalls,
  isTerminal,
  mergeEvents,
  summarizeRun,
  toLogLines,
} from '../src/features/runs/runsModel.ts';
import { createRunApi, streamRun } from '../src/features/runs/api.ts';

test('运行详情、停止与事件流均跟随当前团队', async () => {
  let team = 'team-a';
  const seen: string[] = [];
  const api = createRunApi({ teamId: () => team, fetchImpl: async (_url, init) => {
    seen.push(new Headers(init?.headers).get('x-daex-team') ?? '');
    return new Response('{}');
  } });
  await api.get('run');
  await api.cancel('run');
  team = 'team-b';
  api.stream('run', { onEvent() {} }).abort();
  assert.deepEqual(seen, ['team-a', 'team-a', 'team-b']);
});

const events = [
  { seq: 1, type: 'text', payload: { text: '开始执行\n读取文件' }, at: '2026-01-01T00:00:00.000Z' },
  { seq: 2, type: 'stderr', payload: { text: 'W/ 磁盘空间不足' }, at: '2026-01-01T00:00:01.000Z' },
  { seq: 3, type: 'text', payload: { text: 'ERROR: 编译失败' }, at: '2026-01-01T00:00:02.000Z' },
  { seq: 4, type: 'tool_call', payload: { callId: 'c1', name: 'read_file', input: { path: 'a.ts' } }, at: '2026-01-01T00:00:03.000Z' },
  {
    seq: 5,
    type: 'tool_result',
    payload: { callId: 'c1', output: 'ok', durationMs: 12 },
    at: '2026-01-01T00:00:04.000Z',
  },
];

test('toLogLines：文本/错误流展开并识别级别', () => {
  const lines = toLogLines(events);
  assert.deepEqual(
    lines.map((line) => [line.text, line.level]),
    [
      ['开始执行', 'info'],
      ['读取文件', 'info'],
      ['W/ 磁盘空间不足', 'warn'],
      ['ERROR: 编译失败', 'error'],
    ],
  );
});

test('filterLines：级别过滤，all 不过滤', () => {
  const lines = toLogLines(events);
  assert.equal(filterLines(lines, 'all').length, 4);
  assert.deepEqual(
    filterLines(lines, 'warn').map((line) => line.level),
    ['warn', 'error'],
  );
  assert.deepEqual(
    filterLines(lines, 'error').map((line) => line.text),
    ['ERROR: 编译失败'],
  );
});

test('mergeEvents：按 seq 去重并排序（SSE 重连不重复）', () => {
  const merged = mergeEvents(
    [
      { seq: 2, v: 'b' },
      { seq: 1, v: 'a' },
    ],
    [
      { seq: 2, v: 'B' },
      { seq: 3, v: 'c' },
    ],
  );
  assert.deepEqual(merged, [
    { seq: 1, v: 'a' },
    { seq: 2, v: 'B' },
    { seq: 3, v: 'c' },
  ]);
});

test('groupToolCalls：tool_call 与 tool_result 按 callId 配对', () => {
  const cards = groupToolCalls(events);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0], {
    callId: 'c1',
    name: 'read_file',
    input: { path: 'a.ts' },
    output: 'ok',
    status: 'ok',
    durationMs: 12,
  });
});

test('summarizeRun：耗时/token/费用/退出码', () => {
  const summary = summarizeRun({
    state: 'succeeded',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:05.000Z',
    exitCode: 0,
    inputTokens: 120,
    outputTokens: 80,
    costMicroYuan: 12_345,
  });
  assert.equal(summary.durationMs, 65_000);
  assert.equal(summary.durationText, '1m05s');
  assert.equal(summary.tokens, 200);
  assert.equal(summary.costYuan, 0.012345);
  assert.equal(summary.exitCode, 0);
  assert.equal(isTerminal('succeeded'), true);
  assert.equal(isTerminal('running'), false);
  assert.equal(formatDuration(900), '900ms');
  assert.equal(formatCost(0), '¥0');
});

test('SSE：解析 log/done 事件，abort 后不再回调', async () => {
  const encoder = new TextEncoder();
  const received: number[] = [];
  let doneState = '';
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          'event: hello\ndata: {"runId":"r1"}\n\n' +
            'event: log\ndata: {"seq":1,"type":"text","payload":{"text":"第一行"},"at":"t"}\n\n' +
            'event: log\ndata: {"seq":2,"type":"text","payload":{"text":"第二行"},"at":"t"}\n\n' +
            'event: done\ndata: {"id":"r1","state":"succeeded"}\n\n',
        ),
      );
      controller.close();
    },
  });

  const controller = streamRun(
    '/api/runs/r1/stream',
    {},
    (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch,
    {
      onEvent: (event) => received.push(event.seq),
      onDone: (run) => {
        doneState = run.state;
      },
    },
  );

  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(received, [1, 2]);
  assert.equal(doneState, 'succeeded');
  controller.abort();
});

test('RunApi.list：解包 {items}', async () => {
  const api = createRunApi({
    fetchImpl: (async () =>
      new Response(JSON.stringify({ items: [{ id: 'r1', state: 'running' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch,
  });
  const runs = await api.list(10);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.id, 'r1');
});
