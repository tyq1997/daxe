import assert from 'node:assert/strict';
import test from 'node:test';
import type { NativeChatSnapshot } from '@daex/adapters';
import { startsProjectChat } from './native-routes.ts';

test('预建的 DSH 和 WorkBuddy CLI 只在空会话的第一条消息前加载项目记忆', async () => {
  const session = { id: 'prepared', cwd: '', title: '', updatedAt: '' };
  const check = (patch: Partial<NativeChatSnapshot>) => startsProjectChat({
    prepareNewSession: async () => {}, read: async () => ({ session, messages: [], busy: false, ...patch }),
  }, session.id);
  assert.equal(await check({}), true);
  assert.equal(await check({ session: { ...session, workBuddySource: 'cli' } }), true);
  assert.equal(await check({ session: { ...session, workBuddySource: 'desktop' } }), false);
  assert.equal(await check({ messages: [{ id: 'm', role: 'user', status: 'done', content: '已有消息', createdAt: '' }] }), false);
  assert.equal(await check({ busy: true }), false);
  assert.equal(await check({ hasQueuedMessages: true }), false);
  assert.equal(await check({ historyCursor: 'previous' }), false);
});

test('普通新建保持加载，分叉、续接或历史读取失败时不附加私有资料', async () => {
  const provider = { read: async () => { throw new Error('unavailable'); } };
  assert.equal(await startsProjectChat(provider), true);
  assert.equal(await startsProjectChat(provider, 'old'), false);
  assert.equal(await startsProjectChat(provider, 'old', true), false);
  assert.equal(await startsProjectChat({ ...provider, prepareNewSession: true }, 'old'), false);
});
