import assert from 'node:assert/strict';
import test from 'node:test';
import { createInboxApi } from '../src/features/inbox/api.ts';

interface Call {
  path: string;
  method?: string;
  query?: Record<string, unknown>;
  body?: unknown;
}

test('AND-13：PC 收件箱走账号级通知接口与未读数接口', async () => {
  const calls: Call[] = [];
  const client = {
    async request(path: string, options: Call = { path }) {
      calls.push({ path, ...options });
      if (path === '/api/notifications/unread-count') return { unreadCount: 3 };
      if (path === '/api/notifications') {
        return {
          items: [
            {
              id: 'n1',
              userId: 'u1',
              teamId: 'team-1',
              issueId: 'issue-1',
              commentId: 'c1',
              kind: 'mention',
              unread: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
              readAt: null,
              seq: 7,
              targetType: 'comment',
              targetId: 'c1',
              targetAvailable: true,
            },
          ],
        };
      }
      return { ok: true };
    },
  };
  const api = createInboxApi(client as never);

  const items = await api.list({ unreadOnly: true });
  assert.equal(items[0]?.kind, 'mention');
  assert.equal(items[0]?.seq, 7);
  assert.deepEqual(calls.at(-1), {
    path: '/api/notifications',
    method: 'GET',
    query: { unread: 1 },
  });

  assert.equal(await api.unreadCount?.(), 3);
  assert.equal(calls.at(-1)?.path, '/api/notifications/unread-count');

  await api.markRead('n1');
  assert.deepEqual(calls.at(-1), {
    path: '/api/notifications/n1/read',
    method: 'POST',
    body: {},
  });

  await api.markAllRead();
  assert.deepEqual(calls.at(-1), {
    path: '/api/notifications/read-all',
    method: 'POST',
    body: {},
  });
});
