import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunEventInput } from '@daex/protocol';
import { DshEmbed } from './embed.ts';
import {
  buildDshCliArgs,
  isSupportedDshVersion,
  mapDshEvent,
  parseDshJsonl,
  resolveDshBin,
} from './types.ts';

/** 真实 0.2.2-rc.5 输出采样（PoC 实跑，去掉大段 tool result 文本）。 */
const SAMPLE = [
  '{"type":"session","sessionId":"session-a210d85e","cwd":"C:/repo"}',
  '{"type":"status","phase":"turn_start","turn":1}',
  '{"type":"status","phase":"step_start","turn":1,"step":1}',
  '{"type":"thinking","text":""}',
  '{"type":"tool_call","callId":"call_1","tool":"read","input":{"file_path":"README.md","limit":1}}',
  '{"type":"tool_result","callId":"call_1","status":"completed","result":"# Daex"}',
  '{"type":"status","phase":"step_end","turn":1,"step":1,"usage":{"inputTokens":604,"outputTokens":55}}',
  '{"type":"status","phase":"step_start","turn":1,"step":2}',
  '{"type":"text","text":"# Daex"}',
  '{"type":"status","phase":"step_end","turn":1,"step":2,"usage":{"inputTokens":220,"outputTokens":4}}',
  '{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}',
  '{"type":"final","sessionId":"session-a210d85e","reason":{"kind":"completed"},"text":"# Daex"}',
].join('\n');

function collect(sample: string): RunEventInput[] {
  const out: RunEventInput[] = [];
  for (const event of parseDshJsonl(sample).events) out.push(...mapDshEvent(event));
  return out;
}

test('parseDshJsonl：解析真实事件，坏行计数不抛错', () => {
  const { events, invalid } = parseDshJsonl(`${SAMPLE}\nnot-json\n{"noType":1}`);
  assert.equal(invalid, 2);
  assert.ok(events.some((event) => event.type === 'tool_call'));
  assert.ok(events.some((event) => event.type === 'final'));
});

test('mapDshEvent：text / tool_call / tool_result / usage / done', () => {
  const mapped = collect(SAMPLE);
  const types = mapped.map((event) => event.type);
  assert.ok(types.includes('text'));
  assert.ok(types.includes('tool_call'));
  assert.ok(types.includes('tool_result'));
  assert.ok(types.includes('usage'));
  assert.equal(types.at(-1), 'done');

  const call = mapped.find((event) => event.type === 'tool_call');
  assert.equal(call?.payload['name'], 'read');
  const usage = mapped.find((event) => event.type === 'usage');
  assert.deepEqual(usage?.payload, { inputTokens: 604, outputTokens: 55 });
});

test('mapDshEvent：final.text 不重复输出正文（只收尾一次）', () => {
  const mapped = collect(SAMPLE);
  const texts = mapped.filter((event) => event.type === 'text').map((event) => event.payload['text']);
  assert.deepEqual(texts, ['# Daex'], '正文只能出现一次（text 事件），final.text 不得重复');

  // 完全没有 text 事件时，final.text 也不输出（由 text 事件负责正文），但仍有 done。
  const onlyFinal = mapDshEvent({ type: 'final', text: '答案', reason: { kind: 'completed' } });
  assert.deepEqual(onlyFinal, [{ type: 'done', payload: { status: 'succeeded' } }]);
});

test('mapDshEvent：错误 reason → error + failed done', () => {
  const mapped = mapDshEvent({
    type: 'final',
    reason: { kind: 'error', error: { code: 'MISSING_CREDENTIAL', message: 'no API key' } },
    text: '',
  });
  assert.equal(mapped[0]?.type, 'error');
  assert.equal(mapped[0]?.payload['code'], 'MISSING_CREDENTIAL');
  assert.deepEqual(mapped[1], { type: 'done', payload: { status: 'failed' } });
});

test('CLI 参数：任务走 stdin（`-`），prompt 不进 argv', () => {
  assert.deepEqual(buildDshCliArgs({}, null), ['--profile', 'headless', '--json', '-']);
  assert.deepEqual(buildDshCliArgs({ profile: 'web', extraArgs: ['--session-id', 's1'] }, null), [
    '--profile',
    'web',
    '--json',
    '--session-id',
    's1',
    '-',
  ]);
  assert.equal(resolveDshBin({ bin: '/opt/dsh' }), '/opt/dsh');
  assert.equal(resolveDshBin({ env: { DAEX_DSH_BIN: 'C:/dsh/dsh.cmd' } }), 'C:/dsh/dsh.cmd');
});

test('版本窗口：仅 0.2.x 支持，0.1/0.3/1.x 降级', () => {
  assert.equal(isSupportedDshVersion('0.2.2-rc.5'), true);
  assert.equal(isSupportedDshVersion('0.2.9'), true);
  assert.equal(isSupportedDshVersion('0.3.0'), false);
  assert.equal(isSupportedDshVersion('0.1.9'), false);
  assert.equal(isSupportedDshVersion('1.2.3'), false);
  assert.equal(isSupportedDshVersion('garbage'), false);
});

test('resolveMode：版本不在窗口 → native（1.2.3 / 0.1.9）', async () => {
  const version = (v: string) =>
    new DshEmbed({}, { probeVersion: async () => v, runCli: async () => 0 });
  assert.equal(await version('0.2.2-rc.5').resolveMode(), 'cli');
  assert.equal(await version('1.2.3').resolveMode(), 'native');
  assert.equal(await version('0.1.9').resolveMode(), 'native');
  assert.equal(await new DshEmbed({}, { probeVersion: async () => null }).resolveMode(), 'native');
});

test('DshEmbed CLI：任务写 stdin、分块流式、无尾换行 flush、sessionId', async () => {
  const events: RunEventInput[] = [];
  const seen: Array<{ command: string; args: string[]; stdin: string }> = [];
  const embed = new DshEmbed(
    { bin: 'dsh', env: {} },
    {
      probeVersion: async () => '0.2.2-rc.5',
      runCli: async (spec, onData) => {
        seen.push(spec);
        // 故意按半行切块，最后一行不带换行。
        const lines = SAMPLE.split('\n');
        const half = Math.floor(lines.length / 2);
        onData(`${lines.slice(0, half).join('\n')}\n${lines[half]?.slice(0, 10)}`);
        onData(`${lines[half]?.slice(10)}\n${lines.slice(half + 1).join('\n')}`);
        return 0;
      },
    },
  );

  const task = '读 README 第一行 & echo pwned';
  const result = await embed.run({ task, emit: (event) => events.push(event) });

  assert.equal(result.mode, 'cli');
  assert.equal(result.sessionId, 'session-a210d85e');
  assert.equal(result.invalidLines, 0);
  assert.equal(seen[0]?.stdin, task, 'task 必须经 stdin 传入');
  assert.equal(seen[0]?.args.at(-1), '-', 'argv 末尾是 -，不携带 prompt');
  assert.ok(!seen[0]?.args.some((arg) => arg.includes('pwned')), 'argv 不得出现用户文本');
  const texts = events.filter((event) => event.type === 'text').map((event) => event.payload['text']);
  assert.deepEqual(texts, ['# Daex'], '正文只出现一次');
});

test('DshEmbed：版本探测失败 → 降级 native，不调用 CLI', async () => {
  let cliCalls = 0;
  let nativeCalls = 0;
  const embed = new DshEmbed(
    {},
    {
      probeVersion: async () => null,
      runCli: async () => {
        cliCalls += 1;
        return 0;
      },
      native: async () => {
        nativeCalls += 1;
        return 0;
      },
    },
  );
  const result = await embed.run({ task: 'x', emit: () => {} });
  assert.equal(result.mode, 'native');
  assert.equal(cliCalls, 0);
  assert.equal(nativeCalls, 1);
});

test('DshEmbed：永不 resolve 的 CLI 在 timeoutMs 后失败（DSH_TIMEOUT）', async () => {
  const events: RunEventInput[] = [];
  const embed = new DshEmbed(
    { timeoutMs: 30, env: {} },
    {
      probeVersion: async () => '0.2.2-rc.5',
      runCli: () => new Promise<number | null>(() => {}), // 永不 resolve
    },
  );
  const started = Date.now();
  const result = await embed.run({ task: 'hang', emit: (event) => events.push(event) });
  const elapsed = Date.now() - started;

  assert.equal(result.mode, 'cli');
  assert.equal(result.exitCode, null);
  assert.ok(elapsed >= 25, `应在超时后返回（实际 ${elapsed}ms）`);
  const timeoutEvent = events.find((event) => event.type === 'error');
  assert.equal(timeoutEvent?.payload['code'], 'DSH_TIMEOUT');
  assert.equal(timeoutEvent?.payload['retryable'], true);
});

test('DshEmbed：显式 http 模式在 spike 中明确未实现', async () => {
  const embed = new DshEmbed({ mode: 'http', endpoint: 'http://127.0.0.1:9999' }, { runCli: async () => 0 });
  await assert.rejects(() => embed.run({ task: 'x', emit: () => {} }), /尚未实现/);
});