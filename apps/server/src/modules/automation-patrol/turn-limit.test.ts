import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_PATROL_MINUTES, patrolKeepGoing, patrolTurnLimit } from './turn-limit.ts';

test('轮巡单轮默认 90 分钟，环境变量可覆盖且有界', () => {
  assert.equal(DEFAULT_PATROL_MINUTES, 90);
  assert.equal(patrolTurnLimit(undefined), 90 * 60_000);
  for (const input of ['', '-1', '29', 'abc', '721']) assert.equal(patrolTurnLimit(input), 90 * 60_000);
  assert.equal(patrolTurnLimit('60'), 60 * 60_000);
  assert.equal(patrolTurnLimit('720'), 720 * 60_000);
});

test('开跑前读环境变量：DAXE_PATROL_MAX_MINUTES 生效', () => {
  const previous = process.env['DAXE_PATROL_MAX_MINUTES'];
  process.env['DAXE_PATROL_MAX_MINUTES'] = '45';
  try {
    assert.equal(patrolTurnLimit(), 45 * 60_000);
  } finally {
    if (previous === undefined) delete process.env['DAXE_PATROL_MAX_MINUTES'];
    else process.env['DAXE_PATROL_MAX_MINUTES'] = previous;
  }
});

test('到点仍在正常执行就续期，只有心跳或超出续期窗口才不续', () => {
  const start = Date.parse('2026-12-13T00:00:00.000Z');
  const over = start + 91 * 60_000;
  // 刚有进展：继续。
  assert.equal(patrolKeepGoing({ firstResponseAt: new Date(start).toISOString(),
    lastProgressAt: new Date(start + 89 * 60_000).toISOString() }, over), true);
  // 进展已沉默超过续期窗口：不续。
  assert.equal(patrolKeepGoing({ firstResponseAt: new Date(start).toISOString(),
    lastProgressAt: new Date(start + 40 * 60_000).toISOString() }, over), false);
  // 续期窗口边界：29 分钟前算活跃；31 分钟前不续。
  const edge = start + 62 * 60_000;
  assert.equal(patrolKeepGoing({ firstResponseAt: new Date(start).toISOString(),
    lastProgressAt: new Date(edge).toISOString() }, over), true);
  assert.equal(patrolKeepGoing({ firstResponseAt: new Date(start).toISOString(),
    lastProgressAt: new Date(edge - 2 * 60_000).toISOString() }, over), false);
});

test('没有接收/首个响应时不续期，避免把空转回合无限拉长', () => {
  const now = Date.parse('2026-12-13T02:00:00.000Z');
  assert.equal(patrolKeepGoing(undefined, now), false);
  assert.equal(patrolKeepGoing({}, now), false);
  // 只有心跳（无 lastProgressAt、无 firstResponseAt）也不续。
  assert.equal(patrolKeepGoing({ firstResponseAt: undefined, lastProgressAt: undefined }, now), false);
});
