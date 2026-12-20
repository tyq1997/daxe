import assert from 'node:assert/strict';
import test from 'node:test';
import { findAgentPlatform } from './platforms.ts';

test('Grok 平台元数据保留 ACP 启动契约并带默认候选模型', () => {
  const grok = findAgentPlatform('grok');
  assert.ok(grok);
  assert.equal(grok.label, 'Grok');
  assert.equal(grok.adapterType, 'acp');
  assert.equal(grok.command, 'grok');
  assert.deepEqual(grok.args, ['--no-auto-update', 'agent', 'stdio']);
  assert.equal(grok.adapterImplemented, true);
  assert.equal(grok.reason, null);
  assert.equal(grok.capabilities.streaming, true);
  assert.equal(grok.capabilities.toolCalls, true);
  assert.equal(grok.capabilities.resumable, true);
  assert.ok(grok.models.length > 0, '创建时可给出默认候选模型');
  assert.ok(grok.models.includes('grok-4.7'));
});

test('WorkBuddy 平台元数据标记适配器已就绪', () => {
  const workbuddy = findAgentPlatform('workbuddy');
  assert.ok(workbuddy);
  assert.equal(workbuddy.adapterImplemented, true);
});
