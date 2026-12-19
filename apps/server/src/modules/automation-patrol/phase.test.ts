import assert from 'node:assert/strict';
import test from 'node:test';
import { PHASES, isPhase } from './contracts.ts';

test('已知阶段枚举可识别，非法阶段一律拒绝', () => {
  for (const phase of PHASES) assert.equal(isPhase(phase), true, phase);
  assert.equal(isPhase('paused'), false, '人工改库留下的非法阶段不能当合法阶段派发');
  assert.equal(isPhase('unknown'), false);
  assert.equal(isPhase(undefined), false);
  assert.equal(isPhase(42), false);
});
