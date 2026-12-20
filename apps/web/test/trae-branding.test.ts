import assert from 'node:assert/strict';
import test from 'node:test';
import { agentPlatformLabel } from '../src/features/agents/logic.ts';
import { resolveAgentIconKind } from '../src/features/chat/ChatAgentIcon.tsx';

test('TAN-11242：Trae 与 Grok 在列表/表单/会话共用品牌图标和名称', () => {
  assert.equal(resolveAgentIconKind({ adapterType: 'acp', platformId: 'trae', name: '我的助手' }), 'trae');
  assert.equal(resolveAgentIconKind({ adapterType: 'acp', name: 'traecli 主力' }), 'trae');
  assert.equal(resolveAgentIconKind({ adapterType: 'acp', platformId: 'grok', name: '我的助手' }), 'grok');
  assert.equal(resolveAgentIconKind({ adapterType: 'acp', platformId: 'grok', name: 'xAI' }), 'grok');
  assert.equal(agentPlatformLabel({ platformId: 'trae', adapterType: 'acp' }), 'Trae');
  assert.equal(agentPlatformLabel({ platformId: 'grok', adapterType: 'acp' }), 'Grok');
});
