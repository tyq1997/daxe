import { strict as assert } from 'node:assert';
import test from 'node:test';
import { TURN_IDLE_MS, acpProgressKey, turnProgress } from '../src/turn-progress.ts';

test('90 分钟空闲窗口只因新的消息和工具进展续期', () => {
  assert.equal(TURN_IDLE_MS, 5_400_000);
  const fresh = turnProgress();
  const note = { sessionUpdate: 'agent_message_chunk', content: { text: '正在编译' } };
  assert.equal(fresh(acpProgressKey(note)), true);
  assert.equal(fresh(acpProgressKey(note)), false);
  assert.equal(fresh(acpProgressKey({ sessionUpdate: 'heartbeat' })), false);
  const tool = { sessionUpdate: 'tool_call_update', toolCallId: 'run1', status: 'pending' };
  assert.equal(fresh(acpProgressKey(tool)), true);
  assert.equal(fresh(acpProgressKey(tool)), false);
  assert.equal(fresh(acpProgressKey({ ...tool, status: 'completed' })), true);
});
