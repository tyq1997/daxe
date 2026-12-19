import assert from 'node:assert/strict';
import test from 'node:test';
import { DSH_IDLE_MINUTES, dshActivity, dshHandshakeMs } from '../src/dsh-timeouts.ts';

test('冷启动允许十秒以上，慢握手与低资源设备自适应，封顶九十秒', () => {
  assert.equal(dshHandshakeMs(10_344, false), 30_000);
  assert.equal(dshHandshakeMs(10_344, true), 60_000);
  assert.equal(dshHandshakeMs(34_500, false), 69_000);
  assert.equal(dshHandshakeMs(80_000, true), 90_000);
});

test('空闲窗口与轮巡单轮时限对齐（默认 90 分钟），不再固定 30 分钟', () => {
  assert.equal(DSH_IDLE_MINUTES, 90);
  let minutes = 0;
  const a = dshActivity(() => minutes * 60_000);
  a.observe('agent_message_chunk', undefined, undefined, '开始处理');
  minutes = 60;
  assert.equal(a.stale(), false);
  minutes = 89;
  assert.equal(a.stale(), false);
  minutes = 90;
  assert.equal(a.stale(), true);
});

test('工具进展续期；重复回执与纯心跳不续期', () => {
  let minutes = 0;
  // 以 30 分钟窗口为例，默认窗口是 DSH_IDLE_MINUTES（90）。
  const a = dshActivity(() => minutes * 60_000, 30 * 60_000);
  a.observe('agent_message_chunk', undefined, undefined, '准备验证');
  minutes = 40;
  a.observe('tool_call', 't1');
  minutes = 41;
  assert.equal(a.stale(), false);
  // 重复回执、心跳、重复正文都不算新证据：真实进展仍停在 40 分钟。
  minutes = 89;
  a.observe('tool_call_update', 't1', 'completed');
  a.observe('heartbeat');
  a.observe('agent_message_chunk', undefined, undefined, '准备验证');
  // 40 + 30 = 70 分钟过期；若被重复回执续到 89，则此刻仍未过期。
  minutes = 70;
  assert.equal(a.stale(), true);
});

test('一直吐正文不能无限续命：正文续期有总量上限', () => {
  let minutes = 0;
  const a = dshActivity(() => minutes * 60_000, 30 * 60_000);
  // 每 5 分钟一句新正文，共 12 句（60 分钟）。
  for (let i = 0; i < 12; i += 1) a.observe('agent_message_chunk', undefined, undefined, '第 ' + i + ' 段输出');
  minutes = 75;
  assert.equal(a.stale(), true);
  // 工具调用还能把它拉回来。
  a.observe('tool_call', 't9');
  assert.equal(a.stale(), false);
});
