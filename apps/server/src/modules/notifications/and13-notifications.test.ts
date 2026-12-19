import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';
import { createNotification, listNotifications, notificationCursor } from './store.ts';

const AUTH = 'and13-token';
const SECRET = 'n'.repeat(40);

interface Ctx {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  dbPath: string;
  dir: string;
  token: { alice: string; bob: string };
  ids: { alice: string; bob: string };
}

function headers(token: string, team = 'team-1'): Record<string, string> {
  return {
    'x-daex-token': AUTH,
    authorization: `Bearer ${token}`,
    'x-daex-team': team,
    'content-type': 'application/json',
  };
}

async function setup(t: TestContext): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-and13-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = '2026-01-01T00:00:00.000Z';
  const sql = handle.sqlite;
  sql.prepare("INSERT INTO teams (id,name,key) VALUES ('team-1','Daex','DCL')").run();
  const auth = new AuthService(handle, { secret: SECRET });
  const token: Record<string, string> = {};
  const ids: Record<string, string> = {};
  for (const name of ['alice', 'bob'] as const) {
    const registered = await auth.register({
      email: `${name}@example.com`,
      password: 'password-123',
      name,
    });
    sql.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(registered.user.id);
    token[name] = (
      await auth.login({ email: `${name}@example.com`, password: 'password-123' })
    ).tokens.accessToken;
    ids[name] = registered.user.id;
    sql
      .prepare(
        'INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)',
      )
      .run('team-1', registered.user.id, 'member', now, now);
  }
  sql
    .prepare(
      `INSERT INTO issues
         (id,identifier,title,state,priority,creator_type,creator_id,assignee_type,assignee_id,team_id,created_at,updated_at,version)
       VALUES ('issue-1','DCL-1','Secret issue title','todo','medium','user',?,'user',?,'team-1',?,?,1)`,
    )
    .run(ids['alice'], ids['alice'], now, now);
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
    auth: { secret: SECRET },
  });
  t.after(async () => {
    await app.close().catch(() => {});
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows */
    }
  });
  return { app, handle, dbPath, dir, token: token as Ctx['token'], ids: ids as Ctx['ids'] };
}

async function comment(
  ctx: Ctx,
  token: string,
  body: string,
  extra: Record<string, unknown> = {},
): Promise<Awaited<ReturnType<Ctx['app']['inject']>>> {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/issues/issue-1/comments',
    headers: headers(token),
    payload: { body, ...extra },
  });
}

test('AND-13：提及/回复/事项变更通知只带目标引用，两端未读一致且回执幂等', async (t) => {
  const ctx = await setup(t);
  const { app, token, ids } = ctx;

  const mention = await comment(ctx, token['bob'], '请 @alice 看下这个 diff');
  assert.equal(mention.statusCode, 201, mention.body);

  const first = await app.inject({
    method: 'GET',
    url: '/api/notifications',
    headers: headers(token['alice']),
  });
  assert.equal(first.statusCode, 200, first.body);
  const firstBody = first.json() as {
    items: Array<{
      id: string;
      kind: string;
      issueId: string;
      commentId: string;
      targetType: string;
      targetId: string;
      title: string | null;
      body: string | null;
      payload: unknown;
    }>;
    unreadCount: number;
    cursor: { lastReadSeq: number; latestSeq: number; unreadCount: number };
  };
  assert.equal(firstBody.unreadCount, 1);
  assert.equal(firstBody.items.length, 1);
  const mentionItem = firstBody.items[0]!;
  assert.equal(mentionItem.kind, 'mention');
  assert.equal(mentionItem.issueId, 'issue-1');
  assert.ok(mentionItem.commentId);
  assert.equal(mentionItem.targetType, 'comment');
  assert.equal(mentionItem.targetId, mentionItem.commentId);
  assert.equal(mentionItem.title, null);
  assert.equal(mentionItem.body, null);
  assert.equal(mentionItem.payload, null, '提及通知不复制评论正文');

  // bob 改事项 → alice 是创建者/负责人，收到事项通知。
  const patched = await app.inject({
    method: 'PATCH',
    url: '/api/issues/issue-1',
    headers: headers(token['bob']),
    payload: { version: 1, state: 'in_progress' },
  });
  assert.equal(patched.statusCode, 200, patched.body);

  const second = await app.inject({
    method: 'GET',
    url: '/api/notifications',
    headers: headers(token['alice']),
  });
  const secondBody = second.json() as typeof firstBody;
  assert.equal(secondBody.unreadCount, 2);
  const issueItem = secondBody.items.find((item) => item.kind === 'issue_state');
  assert.ok(issueItem, '事项状态变更应通知创建者');
  assert.equal(issueItem!.title, null);
  assert.equal(issueItem!.body, null);
  assert.equal(issueItem!.targetType, 'issue');
  assert.equal(issueItem!.targetId, 'issue-1');
  assert.deepEqual(issueItem!.payload, { fields: ['state'] });

  // 同一账号第二台设备（PC / 手机）看到相同未读数与游标。
  const auth = new AuthService(ctx.handle, { secret: SECRET });
  const secondDevice = await auth.login({
    email: 'alice@example.com',
    password: 'password-123',
  });
  const pc = await app.inject({
    method: 'GET',
    url: '/api/notifications/unread-count',
    headers: headers(secondDevice.tokens.accessToken),
  });
  const pcBody = pc.json() as { unreadCount: number; lastReadSeq: number; latestSeq: number };
  assert.equal(pcBody.unreadCount, 2);
  assert.equal(pcBody.latestSeq, secondBody.cursor.latestSeq);

  const latest = secondBody.cursor.latestSeq;
  const read = await app.inject({
    method: 'POST',
    url: '/api/notifications/read',
    headers: headers(token['alice']),
    payload: { upToSeq: latest, receiptId: 'pc-read-1' },
  });
  assert.equal(read.statusCode, 200, read.body);
  const readBody = read.json() as {
    ok: boolean;
    changed: number;
    unreadCount: number;
    lastReadSeq: number;
  };
  assert.equal(readBody.ok, true);
  assert.equal(readBody.unreadCount, 0);
  assert.equal(readBody.lastReadSeq, latest);

  const mobile = await app.inject({
    method: 'GET',
    url: '/api/notifications/unread-count',
    headers: headers(token['alice']),
  });
  assert.equal((mobile.json() as { unreadCount: number }).unreadCount, 0, '手机端最终一致');

  const replay = await app.inject({
    method: 'POST',
    url: '/api/notifications/read',
    headers: headers(token['alice']),
    payload: { upToSeq: latest, receiptId: 'pc-read-1' },
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal((replay.json() as { replayed?: boolean }).replayed, true);
  assert.equal((replay.json() as { changed: number }).changed, readBody.changed);

  // 回复：alice 发根评论，bob 回复 → alice 收到 reply，且不会同时多一条 comment。
  const root = await comment(ctx, token['alice'], '根评论');
  assert.equal(root.statusCode, 201, root.body);
  const rootId = (root.json() as { id: string }).id;
  const reply = await comment(ctx, token['bob'], '回复 alice', { parentId: rootId });
  assert.equal(reply.statusCode, 201, reply.body);
  const afterReply = await app.inject({
    method: 'GET',
    url: '/api/notifications',
    headers: headers(token['alice']),
  });
  const afterReplyBody = afterReply.json() as typeof firstBody;
  const replyItems = afterReplyBody.items.filter((item) => item.kind === 'reply');
  assert.equal(replyItems.length, 1, '回复只生成一条 reply 通知');
  assert.equal(replyItems[0]!.commentId, (reply.json() as { id: string }).id);
  assert.equal(
    afterReplyBody.items.filter((item) => item.kind === 'comment').length,
    0,
    '回复者不应再收到泛化 comment',
  );
  assert.equal(afterReplyBody.unreadCount, 1);

  const single = await app.inject({
    method: 'POST',
    url: `/api/notifications/${replyItems[0]!.id}/read`,
    headers: headers(token['alice']),
    payload: {},
  });
  assert.equal(single.statusCode, 200, single.body);
  assert.equal(notificationCursor(ctx.handle, ids['alice']).unreadCount, 0);
});

test('AND-13：重复评论回执、重复来源与重复已读回执都不重复提醒', async (t) => {
  const ctx = await setup(t);
  const { app, handle, token, ids } = ctx;

  const first = await comment(ctx, token['bob'], '@alice 重复回执', { clientKey: 'dup-1' });
  assert.equal(first.statusCode, 201, first.body);
  const second = await comment(ctx, token['bob'], '@alice 重复回执', { clientKey: 'dup-1' });
  assert.equal(second.statusCode, 201, second.body);
  assert.equal(second.headers['x-daex-comment-replay'], '1');

  const list = await app.inject({
    method: 'GET',
    url: '/api/notifications',
    headers: headers(token['alice']),
  });
  const body = list.json() as { items: Array<{ id: string }>; unreadCount: number };
  assert.equal(body.items.length, 1, '同一 clientKey 不产生第二条通知');
  assert.equal(body.unreadCount, 1);

  const once = createNotification(handle, {
    userId: ids['alice'],
    teamId: 'team-1',
    issueId: 'issue-1',
    kind: 'patrol_result',
    sourceKey: 'patrol:issue-1:merged:abc123',
    targetType: 'patrol',
    targetId: 'issue-1',
    payload: { outcome: 'merged' },
  });
  const twice = createNotification(handle, {
    userId: ids['alice'],
    teamId: 'team-1',
    issueId: 'issue-1',
    kind: 'patrol_result',
    sourceKey: 'patrol:issue-1:merged:abc123',
    targetType: 'patrol',
    targetId: 'issue-1',
    payload: { outcome: 'merged' },
  });
  assert.equal(once.created, true);
  assert.equal(twice.created, false);
  assert.equal(twice.seq, once.seq);

  const mark = await app.inject({
    method: 'POST',
    url: `/api/notifications/${body.items[0]!.id}/read`,
    headers: headers(token['alice']),
    payload: { receiptId: 'same-read' },
  });
  assert.equal(mark.statusCode, 200, mark.body);
  const replay = await app.inject({
    method: 'POST',
    url: `/api/notifications/${body.items[0]!.id}/read`,
    headers: headers(token['alice']),
    payload: { receiptId: 'same-read' },
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal((replay.json() as { replayed?: boolean }).replayed, true);
  // patrol_result 仍未读；回执不应把它一起标掉。
  assert.equal(notificationCursor(handle, ids['alice']).unreadCount, 1);
});

test('AND-13：失去团队权限后列表与单条已读都不暴露内容；恢复权限后仍可查', async (t) => {
  const ctx = await setup(t);
  const { app, handle, token, ids } = ctx;
  await comment(ctx, token['bob'], '@alice 只有成员可见');
  const list = await app.inject({
    method: 'GET',
    url: '/api/notifications',
    headers: headers(token['alice']),
  });
  const item = (list.json() as { items: Array<{ id: string }> }).items[0]!;
  assert.ok(item.id);

  handle.sqlite
    .prepare('DELETE FROM memberships WHERE team_id = ? AND user_id = ?')
    .run('team-1', ids['alice']);
  // 让账号仍有另一个团队可选，验证 ACL 放行后通知路由自身按 membership 过滤 team-1。
  handle.sqlite
    .prepare("INSERT INTO teams (id,name,key) VALUES ('team-2','Other','OTH')")
    .run();
  handle.sqlite
    .prepare('INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run('team-2', ids['alice'], 'member', new Date().toISOString(), new Date().toISOString());

  const hidden = await app.inject({
    method: 'GET',
    url: '/api/notifications',
    headers: headers(token['alice'], 'team-2'),
  });
  assert.equal(hidden.statusCode, 200, hidden.body);
  const hiddenBody = hidden.json() as { items: unknown[]; unreadCount: number };
  assert.deepEqual(hiddenBody.items, [], '失去权限不返回通知内容');
  assert.equal(hiddenBody.unreadCount, 0);

  const read = await app.inject({
    method: 'POST',
    url: `/api/notifications/${item.id}/read`,
    headers: headers(token['alice'], 'team-2'),
    payload: {},
  });
  assert.equal(read.statusCode, 404, '无权通知按不存在处理');

  // 通知流水保留（便于恢复权限后查询），但对外不暴露。
  const stored = handle.sqlite
    .prepare('SELECT COUNT(*) AS count FROM inbox_items WHERE user_id = ?')
    .get(ids['alice']) as { count: number };
  assert.equal(stored.count, 1);

  handle.sqlite
    .prepare('INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run('team-1', ids['alice'], 'member', new Date().toISOString(), new Date().toISOString());
  const restored = await app.inject({
    method: 'GET',
    url: '/api/notifications',
    headers: headers(token['alice']),
  });
  assert.equal((restored.json() as { items: unknown[] }).items.length, 1);
});

test('AND-13：服务重启后通知与已读游标仍可查询', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-and13-restart-'));
  const dbPath = join(dir, 'daex.db');
  let handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = '2026-01-01T00:00:00.000Z';
  handle.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team-1','Daex','DCL')").run();
  const auth = new AuthService(handle, { secret: SECRET });
  const alice = await auth.register({
    email: 'alice@example.com',
    password: 'password-123',
    name: 'alice',
  });
  handle.sqlite.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(alice.user.id);
  const bob = await auth.register({
    email: 'bob@example.com',
    password: 'password-123',
    name: 'bob',
  });
  handle.sqlite.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(bob.user.id);
  for (const user of [alice.user.id, bob.user.id]) {
    handle.sqlite
      .prepare(
        'INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)',
      )
      .run('team-1', user, 'member', now, now);
  }
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id,identifier,title,state,creator_type,creator_id,team_id,created_at,updated_at,version)
       VALUES ('issue-1','DCL-1','T','todo','user',?,'team-1',?,?,1)`,
    )
    .run(alice.user.id, now, now);
  const aliceToken = (
    await auth.login({ email: 'alice@example.com', password: 'password-123' })
  ).tokens.accessToken;
  const bobToken = (
    await auth.login({ email: 'bob@example.com', password: 'password-123' })
  ).tokens.accessToken;
  const env = { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath };
  let app = buildApp({ env, auth: { secret: SECRET } });
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/issues/issue-1/comments',
      headers: headers(bobToken),
      payload: { body: '@alice 重启前' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const before = await app.inject({
      method: 'GET',
      url: '/api/notifications',
      headers: headers(aliceToken),
    });
    const latest = (before.json() as { cursor: { latestSeq: number } }).cursor.latestSeq;
    const read = await app.inject({
      method: 'POST',
      url: '/api/notifications/read',
      headers: headers(aliceToken),
      payload: { upToSeq: latest, receiptId: 'before-restart' },
    });
    assert.equal(read.statusCode, 200, read.body);

    await app.close();
    closeDatabase(handle);
    handle = openDatabase(dbPath);
    migrateDatabase(handle);
    app = buildApp({ env, auth: { secret: SECRET } });

    const after = await app.inject({
      method: 'GET',
      url: '/api/notifications',
      headers: headers(aliceToken),
    });
    assert.equal(after.statusCode, 200, after.body);
    const afterBody = after.json() as {
      items: Array<{ kind: string }>;
      unreadCount: number;
      cursor: { lastReadSeq: number; latestSeq: number };
    };
    assert.equal(afterBody.items.length, 1);
    assert.equal(afterBody.items[0]!.kind, 'mention');
    assert.equal(afterBody.unreadCount, 0);
    assert.ok(afterBody.cursor.lastReadSeq > 0, '账号级已读游标持久化');
    assert.equal(afterBody.cursor.lastReadSeq, afterBody.cursor.latestSeq);
  } finally {
    await app.close().catch(() => {});
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows */
    }
  }
});

test('AND-13：PC SSE 订阅只推送账号失效提示，不携带通知正文', async (t) => {
  const ctx = await setup(t);
  const { app, token } = ctx;
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const port = new URL(address).port;
  const controller = new AbortController();
  try {
    const response = await fetch(
      `http://127.0.0.1:${port}/api/notifications/stream?token=${encodeURIComponent(token['alice'])}`,
      { signal: controller.signal },
    );
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (needle: string): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (!text.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`SSE 等待 ${needle} 超时：${text}`);
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`SSE 提前结束：${text}`);
        text += decoder.decode(chunk.value, { stream: true });
      }
    };
    await readUntil('event: ready');
    const created = await comment(ctx, token['bob'], '@alice 订阅测试');
    assert.equal(created.statusCode, 201, created.body);
    await readUntil('event: invalidate');
    assert.match(text, /"unreadCount":1/);
    assert.doesNotMatch(text, /订阅测试/);
    assert.doesNotMatch(text, /Secret issue title/);
    controller.abort();
    await reader.cancel().catch(() => {});
  } finally {
    controller.abort();
  }
});

test('AND-13：轮巡结果通知落库、去重且只带轮巡目标引用', async (t) => {
  const ctx = await setup(t);
  const { app, handle, token, ids } = ctx;
  const input = {
    userId: ids['alice'],
    teamId: 'team-1',
    issueId: 'issue-1',
    kind: 'patrol_result',
    sourceKey: 'patrol:issue-1:blocked:2026-01-01T00:00:00.000Z',
    targetType: 'patrol',
    targetId: 'issue-1',
    actorType: 'agent',
    actorId: 'daxe',
    payload: { outcome: 'blocked' },
  } as const;
  assert.equal(createNotification(handle, input).created, true);
  assert.equal(createNotification(handle, input).created, false);

  const list = await app.inject({
    method: 'GET',
    url: '/api/notifications',
    headers: headers(token['alice']),
  });
  const body = list.json() as {
    items: Array<{
      kind: string;
      targetType: string;
      targetId: string;
      title: string | null;
      body: string | null;
      payload: unknown;
    }>;
    unreadCount: number;
  };
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0]!.kind, 'patrol_result');
  assert.equal(body.items[0]!.targetType, 'patrol');
  assert.equal(body.items[0]!.targetId, 'issue-1');
  assert.equal(body.items[0]!.title, null);
  assert.equal(body.items[0]!.body, null);
  assert.deepEqual(body.items[0]!.payload, { outcome: 'blocked' });
  assert.equal(body.unreadCount, 1);

  const rows = listNotifications(handle, ids['alice']);
  assert.equal(rows.items.length, 1);
});
