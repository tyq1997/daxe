import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeRepairAttempts } from './merge-repair.ts';

test('同一 dev 基线内返修次数连续累计', () => {
  assert.equal(mergeRepairAttempts(undefined, 'base-a'), 0);
  assert.equal(mergeRepairAttempts({ base: 'base-a', attempts: 1 }, 'base-a'), 1);
  assert.equal(mergeRepairAttempts({ base: 'base-a', attempts: 2 }, 'base-a'), 2);
});

test('dev 基线前进后重新给返修额度，不把上一轮的失败算到新冲突上', () => {
  assert.equal(mergeRepairAttempts({ base: 'base-a', attempts: 2 }, 'base-b'), 0);
});
