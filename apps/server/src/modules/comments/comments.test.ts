import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';

const AUTH = 'comments-token';
const SECRET = 'c'.repeat(40);

interface Ctx {
  app: ReturnType<typeof buildApp>;
  token: { alice: string; bob: string };
  ids: { alice: string; bob: string };
}

async function setup(t: TestContext): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-comments-'));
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
    const registered = await auth.register({ email: `${name}@example.com`, password: 'password-123', name });
    sql.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(registered.user.id);
    token[name] = (await auth.login({
      email: `${name}@example.com`,
      password: 'password-123',
    })).tokens.accessToken;
    ids[name] = registered.user.id;
    sql
      .prepare('INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run('team-1', registered.user.id, 'member', now, now);
  }
  sql
    .prepare(
      `INSERT INTO issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,created_at,updated_at,version)
       VALUES ('issue-1','DCL-1','T','todo','medium','user',?, 'team-1',?,?,1)`,
    )
    .run(ids['bob'], now, now);
  // 通过 API 再建 issue 时服务端会递增团队计数器；测试库需先有这一行。
  sql.prepare("INSERT INTO issue_counters (team_id, next_value) VALUES ('team-1', 2)").run();
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
    auth: { secret: SECRET },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows */
    }
  });
  return { app, token: token as Ctx['token'], ids: ids as Ctx['ids'] };
}

function auth(token: string): Record<string, string> {
  return {
    'x-daex-token': AUTH,
    authorization: `Bearer ${token}`,
    'x-daex-team': 'team-1',
    'content-type': 'application/json',
  };
}

test('@提及入 Inbox 未读；伪造 x-daex-user/query 一律 401', async (t) => {
  const { app, token, ids } = await setup(t);

  const forged = await app.inject({
    method: 'GET',
    url: `/api/inbox?userId=${ids['alice']}`,
    headers: { 'x-daex-token': AUTH, 'x-daex-user': ids['alice'] },
  });
  assert.equal(forged.statusCode, 401, forged.body);

  const created = await app.inject({
    method: 'POST',
    url: '/api/issues/issue-1/comments',
    headers: auth(token['bob']),
    payload: { body: '请 @alice 看下这个 diff' },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.deepEqual((created.json() as { mentions: string[] }).mentions, [ids['alice']]);

  const inbox = await app.inject({ method: 'GET', url: '/api/inbox?unread=1', headers: auth(token['alice']) });
  const body = inbox.json() as { items: Array<{ id: string; kind: string }>; unread: number };
  assert.equal(body.unread, 1);
  assert.equal(body.items[0]?.kind, 'mention');

  const read = await app.inject({
    method: 'POST',
    url: `/api/inbox/${body.items[0]!.id}/read`,
    headers: auth(token['alice']),
    payload: {},
  });
  assert.equal(read.statusCode, 200, read.body);
  const after = await app.inject({ method: 'GET', url: '/api/inbox?unread=1', headers: auth(token['alice']) });
  assert.equal((after.json() as { items: unknown[] }).items.length, 0, '已读刷新不出现');
});

test('TAN-11009：创建者取认证身份；订阅/取消与账号隔离、伪造身份失败', async (t) => {
  const { app, token, ids } = await setup(t);

  // 浏览器 POST 带空对象；同时伪造 actor 头不得覆盖 JWT 身份。
  const created = await app.inject({
    method: 'POST',
    url: '/api/issues',
    headers: { ...auth(token['alice']), 'x-daex-actor-type': 'agent', 'x-daex-actor-id': ids['bob'] },
    payload: { teamId: 'team-1', title: '创建者身份' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const issueId = (created.json() as { id: string }).id;
  assert.equal((created.json() as { creatorId: string }).creatorId, ids['alice']);

  const subscribe = () =>
    app.inject({ method: 'POST', url: `/api/issues/${issueId}/subscription`, headers: auth(token['alice']), payload: {} });
  const first = await subscribe();
  assert.equal(first.statusCode, 201, first.body);
  assert.deepEqual(first.json(), { subscribed: true });
  // 重复订阅是幂等的：仍返回 201/subscribed=true，列表不重复。
  assert.deepEqual((await subscribe()).json(), { subscribed: true });

  const status = await app.inject({
    method: 'GET', url: `/api/issues/${issueId}/subscription`, headers: auth(token['alice']),
  });
  assert.deepEqual(status.json(), { subscribed: true });

  const list = await app.inject({ method: 'GET', url: '/api/issue-subscriptions', headers: auth(token['alice']) });
  assert.deepEqual((list.json() as { issueIds: string[] }).issueIds.sort(), ['issue-1', issueId].sort());

  // 团队成员默认自动订阅团队内事项，退订后仅影响自己，不影响他人订阅。
  const otherStatus = await app.inject({
    method: 'GET', url: `/api/issues/${issueId}/subscription`, headers: auth(token['bob']),
  });
  assert.deepEqual(otherStatus.json(), { subscribed: true });
  const otherDelete = await app.inject({
    method: 'DELETE', url: `/api/issues/${issueId}/subscription`, headers: auth(token['bob']), payload: {},
  });
  assert.equal(otherDelete.statusCode, 204, otherDelete.body);
  const otherStatusAfter = await app.inject({
    method: 'GET', url: `/api/issues/${issueId}/subscription`, headers: auth(token['bob']),
  });
  assert.deepEqual(otherStatusAfter.json(), { subscribed: false }, '手动退订后不再自动订阅');
  const stillMine = await app.inject({ method: 'GET', url: '/api/issue-subscriptions', headers: auth(token['alice']) });
  assert.deepEqual((stillMine.json() as { issueIds: string[] }).issueIds.sort(), ['issue-1', issueId].sort(), '他人退订不影响原订阅');

  // 伪造头没有 JWT 一律 401。
  const forgedGet = await app.inject({
    method: 'GET', url: '/api/issue-subscriptions', headers: { 'x-daex-token': AUTH, 'x-daex-user': ids['alice'] },
  });
  assert.equal(forgedGet.statusCode, 401, forgedGet.body);
  const forgedPost = await app.inject({
    method: 'POST', url: `/api/issues/${issueId}/subscription`,
    headers: { 'x-daex-token': AUTH, 'x-daex-user': ids['alice'], 'content-type': 'application/json' }, payload: {},
  });
  assert.equal(forgedPost.statusCode, 401, forgedPost.body);
  const invalidToken = await app.inject({
    method: 'POST', url: '/api/issues',
    headers: { ...auth('not-a-token'), 'content-type': 'application/json' },
    payload: { teamId: 'team-1', title: '非法身份' },
  });
  assert.equal(invalidToken.statusCode, 401, invalidToken.body);

  const removed = await app.inject({
    method: 'DELETE', url: `/api/issues/${issueId}/subscription`, headers: auth(token['alice']), payload: {},
  });
  assert.equal(removed.statusCode, 204, removed.body);
  // 重复取消也不报错。
  assert.equal((await app.inject({
    method: 'DELETE', url: `/api/issues/${issueId}/subscription`, headers: auth(token['alice']), payload: {},
  })).statusCode, 204);
  const after = await app.inject({ method: 'GET', url: '/api/issue-subscriptions', headers: auth(token['alice']) });
  assert.deepEqual(after.json(), { issueIds: ['issue-1'], nextCursor: null });
});

test('TAN-11009：已订阅分页、参数校验、归档 issue 不进入列表', async (t) => {
  const { app, token } = await setup(t);
  const ids: string[] = [];
  for (const title of ['订阅一', '订阅二', '订阅三']) {
    const created = await app.inject({
      method: 'POST', url: '/api/issues', headers: auth(token['alice']),
      payload: { teamId: 'team-1', title },
    });
    assert.equal(created.statusCode, 201, created.body);
    ids.push((created.json() as { id: string }).id);
  }
  for (const id of ids) {
    const subscribed = await app.inject({
      method: 'POST', url: `/api/issues/${id}/subscription`, headers: auth(token['alice']), payload: {},
    });
    assert.equal(subscribed.statusCode, 201, subscribed.body);
  }

  const first = await app.inject({
    method: 'GET', url: '/api/issue-subscriptions?limit=2', headers: auth(token['alice']),
  });
  assert.equal(first.statusCode, 200, first.body);
  const page1 = first.json() as { issueIds: string[]; nextCursor: string | null };
  assert.equal(page1.issueIds.length, 2);
  assert.ok(page1.nextCursor, '第一页有游标');

  const second = await app.inject({
    method: 'GET', url: `/api/issue-subscriptions?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`,
    headers: auth(token['alice']),
  });
  const page2 = second.json() as { issueIds: string[]; nextCursor: string | null };
  assert.equal(page2.issueIds.length, 2);
  assert.equal(page2.nextCursor, null, '最后一页游标为空');
  assert.deepEqual([...page1.issueIds, ...page2.issueIds].sort(), ['issue-1', ...ids].sort());

  const badCursor = await app.inject({
    method: 'GET', url: '/api/issue-subscriptions?cursor=not-base64', headers: auth(token['alice']),
  });
  assert.equal(badCursor.statusCode, 400, badCursor.body);
  const badLimit = await app.inject({
    method: 'GET', url: '/api/issue-subscriptions?limit=101', headers: auth(token['alice']),
  });
  assert.equal(badLimit.statusCode, 400, badLimit.body);

  const archived = await app.inject({
    method: 'PATCH', url: `/api/issues/${ids[0]}`, headers: auth(token['alice']),
    payload: { version: 1, archived: true },
  });
  assert.equal(archived.statusCode, 200, archived.body);
  const afterArchive = await app.inject({
    method: 'GET', url: '/api/issue-subscriptions', headers: auth(token['alice']),
  });
  assert.deepEqual((afterArchive.json() as { issueIds: string[] }).issueIds.sort(), ['issue-1', ids[1], ids[2]].sort());
});

test('TAN-11009：退订后已生成的 Inbox 通知保留，后续评论不再通知', async (t) => {
  const { app, token } = await setup(t);
  const subscribed = await app.inject({
    method: 'POST', url: '/api/issues/issue-1/subscription', headers: auth(token['alice']), payload: {},
  });
  assert.equal(subscribed.statusCode, 201, subscribed.body);

  await app.inject({
    method: 'POST', url: '/api/issues/issue-1/comments', headers: auth(token['bob']), payload: { body: '第一条评论' },
  });
  const inbox = await app.inject({ method: 'GET', url: '/api/inbox?unread=1', headers: auth(token['alice']) });
  assert.equal((inbox.json() as { items: unknown[] }).items.length, 1, '订阅者收到评论通知');

  const removed = await app.inject({
    method: 'DELETE', url: '/api/issues/issue-1/subscription', headers: auth(token['alice']), payload: {},
  });
  assert.equal(removed.statusCode, 204, removed.body);
  const retained = await app.inject({ method: 'GET', url: '/api/inbox?unread=1', headers: auth(token['alice']) });
  assert.equal((retained.json() as { items: unknown[] }).items.length, 1, '退订不删除已生成通知');

  await app.inject({
    method: 'POST', url: '/api/issues/issue-1/comments', headers: auth(token['bob']), payload: { body: '第二条评论' },
  });
  const after = await app.inject({ method: 'GET', url: '/api/inbox?unread=1', headers: auth(token['alice']) });
  assert.equal((after.json() as { items: unknown[] }).items.length, 1, '退订后不再新增通知');
});

test('编辑评论：仅作者可编辑、editedAt 保留、编辑不重复发 Inbox', async (t) => {
  const { app, token } = await setup(t);
  const created = await app.inject({
    method: 'POST',
    url: '/api/issues/issue-1/comments',
    headers: auth(token['bob']),
    payload: { body: '第一版' },
  });
  const id = (created.json() as { id: string }).id;

  const forbidden = await app.inject({
    method: 'PATCH',
    url: `/api/comments/${id}`,
    headers: auth(token['alice']),
    payload: { body: '别人改' },
  });
  assert.equal(forbidden.statusCode, 403, forbidden.body);

  const edited = await app.inject({
    method: 'PATCH',
    url: `/api/comments/${id}`,
    headers: auth(token['bob']),
    payload: { body: '第二版（已编辑） @alice' },
  });
  assert.equal(edited.statusCode, 200, edited.body);
  const view = edited.json() as { editedAt: string | null; createdAt: string; mentions: string[] };
  assert.ok(view.editedAt);
  assert.equal(view.createdAt, created.json().createdAt);

  // 编辑不应新增 mention/Inbox：alice 未读仍为 0
  const inbox = await app.inject({ method: 'GET', url: '/api/inbox?unread=1', headers: auth(token['alice']) });
  assert.equal((inbox.json() as { items: unknown[] }).items.length, 0, '编辑不得重复通知');
});

test('UX03：作者名、单层 parentId 回复、@提及兼容与身份防伪造', async (t) => {
  const { app, token, ids } = await setup(t);

  const created = await app.inject({
    method: 'POST', url: '/api/issues/issue-1/comments', headers: auth(token['bob']),
    payload: { body: '根评论 @alice' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const root = created.json() as { id: string; authorId: string; authorName: string; mentions: string[] };
  assert.equal(root.authorId, ids['bob']);
  assert.equal(root.authorName, 'bob', '展示作者名而非内部 ID');
  assert.deepEqual(root.mentions, [ids['alice']], '@提及保持兼容');

  const reply = await app.inject({
    method: 'POST', url: '/api/issues/issue-1/comments', headers: auth(token['alice']),
    payload: { body: '我回复 @bob', parentId: root.id },
  });
  assert.equal(reply.statusCode, 201, reply.body);
  const child = reply.json() as { id: string; authorName: string; parentId: string | null };
  assert.equal(child.authorName, 'alice');
  assert.equal(child.parentId, root.id);

  const nested = await app.inject({
    method: 'POST', url: '/api/issues/issue-1/comments', headers: auth(token['bob']),
    payload: { body: '第三层', parentId: child.id },
  });
  assert.equal(nested.statusCode, 400, nested.body);
  assert.equal((nested.json() as { error: { code: string } }).error.code, 'VALIDATION_ERROR');

  const otherIssue = await app.inject({
    method: 'POST', url: '/api/issues', headers: auth(token['alice']),
    payload: { teamId: 'team-1', title: '另一个事项' },
  });
  const otherId = (otherIssue.json() as { id: string }).id;
  const wrongIssue = await app.inject({
    method: 'POST', url: `/api/issues/${otherId}/comments`, headers: auth(token['alice']),
    payload: { body: '跨事项回复', parentId: root.id },
  });
  assert.equal(wrongIssue.statusCode, 400, wrongIssue.body);

  const forged = await app.inject({
    method: 'POST', url: '/api/issues/issue-1/comments', headers: auth(token['alice']),
    payload: { body: '冒充 bob', authorId: ids['bob'] },
  });
  assert.equal(forged.statusCode, 403, forged.body);
  const empty = await app.inject({
    method: 'POST', url: '/api/issues/issue-1/comments', headers: auth(token['alice']),
    payload: { body: '   ' },
  });
  assert.equal(empty.statusCode, 400, empty.body);

  const list = await app.inject({ method: 'GET', url: '/api/issues/issue-1/comments', headers: auth(token['alice']) });
  const items = (list.json() as { items: Array<{ id: string; parentId: string | null; authorName: string }> }).items;
  assert.deepEqual(items.map((item) => item.id), [root.id, child.id], '根评论与回复都由服务端回读');
  assert.deepEqual(items.map((item) => item.authorName), ['bob', 'alice']);
});

test('UX03：clientKey 查回执 + 重复提交只落一条；匿名不能改登录用户评论', async (t) => {
  const { app, token } = await setup(t);
  await app.inject({
    method: 'POST', url: '/api/issues/issue-1/subscription', headers: auth(token['alice']), payload: {},
  });

  const payload = { body: '只发一次', clientKey: 'ux03-once' };
  const first = await app.inject({
    method: 'POST', url: '/api/issues/issue-1/comments', headers: auth(token['bob']), payload,
  });
  assert.equal(first.statusCode, 201, first.body);
  const firstId = (first.json() as { id: string }).id;

  const replay = await app.inject({
    method: 'POST', url: '/api/issues/issue-1/comments', headers: auth(token['bob']), payload,
  });
  assert.equal(replay.statusCode, 201, replay.body);
  assert.equal(replay.headers['x-daex-comment-replay'], '1');
  assert.equal((replay.json() as { id: string }).id, firstId, '镜像双击不能产生第二条');

  const receipt = await app.inject({
    method: 'GET', url: '/api/issues/issue-1/comments/receipt?clientKey=ux03-once', headers: auth(token['bob']),
  });
  assert.equal(receipt.statusCode, 200, receipt.body);
  assert.equal((receipt.json() as { id: string }).id, firstId, '超时后按回执查到原评论');
  const unknownReceipt = await app.inject({
    method: 'GET', url: '/api/issues/issue-1/comments/receipt?clientKey=never-sent', headers: auth(token['bob']),
  });
  assert.equal(unknownReceipt.statusCode, 202, unknownReceipt.body);

  const inbox = await app.inject({ method: 'GET', url: '/api/inbox?unread=1', headers: auth(token['alice']) });
  assert.equal((inbox.json() as { items: unknown[] }).items.length, 1, '重复提交不重复通知');

  const anonymousEdit = await app.inject({
    method: 'PATCH', url: `/api/comments/${firstId}`,
    headers: { 'x-daex-token': 'comments-token', 'content-type': 'application/json' },
    payload: { body: '匿名改动' },
  });
  assert.equal(anonymousEdit.statusCode, 403, anonymousEdit.body);
});
