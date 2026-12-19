import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';

const SECRET = 'forum-tests-secret-0123456789abcdef';
const PASSWORD = 'Passw0rd!';
const NOW = Date.parse('2026-12-06T00:00:00.000Z');

interface Fixture {
  app: FastifyInstance;
  tokens: Record<string, string>;
  ids: Record<string, string>;
}

async function setup(t: TestContext): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-forum-api-'));
  const dbPath = join(dir, 'daex.db');
  // buildApp 会初始化密钥保险库；测试环境避免使用生产 ACL 失败路径与用户目录。
  const previousNodeEnv = process.env['NODE_ENV'];
  process.env['NODE_ENV'] = 'test';
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const auth = new AuthService(handle, { secret: SECRET, now: () => NOW });

  const accounts = [
    ['author', 'author@example.invalid', '作者甲'],
    ['other', 'other@example.invalid', '作者乙'],
    ['announcer', 'announcer@example.invalid', '公告员'],
    ['moderator', 'moderator@example.invalid', '审核员'],
    ['teamAdmin', 'team-admin@example.invalid', '团队管理员'],
    ['platformAdmin', 'platform-admin@example.invalid', '平台管理员'],
  ] as const;
  const ids: Record<string, string> = {};
  for (const [key, email, name] of accounts) {
    const user = await auth.syncCentralIdentity({
      email,
      name,
      password: PASSWORD,
      emailVerified: true,
    });
    ids[key] = user.id;
  }
  handle.sqlite.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(ids['platformAdmin']);
  handle.sqlite
    .prepare("INSERT INTO forum_role_assignments (user_id, role) VALUES (?, 'announcer')")
    .run(ids['announcer']);
  handle.sqlite
    .prepare("INSERT INTO forum_role_assignments (user_id, role) VALUES (?, 'moderator')")
    .run(ids['moderator']);
  const now = new Date(NOW).toISOString();
  handle.sqlite
    .prepare(
      'INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)',
    )
    .run('team-a', 'A 团队', 'ALP', now, now);
  handle.sqlite
    .prepare(
      'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run('team-a', ids['teamAdmin'], 'owner', now, now);
  closeDatabase(handle);

  const app = buildApp({
    env: {
      DAEX_DB_PATH: dbPath,
      DAEX_MASTER_KEY_PATH: join(dir, 'master.key'),
      AUTH_TOKEN: 'test-token',
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
    },
    auth: { secret: SECRET, now: () => NOW },
  });
  t.after(async () => {
    await app.close();
    if (previousNodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = previousNodeEnv;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const tokens: Record<string, string> = {};
  for (const [key, email] of accounts) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: PASSWORD },
    });
    assert.equal(response.statusCode, 200, `${key} 登录失败：${response.body}`);
    tokens[key] = (response.json() as { tokens: { accessToken: string } }).tokens.accessToken;
  }
  return { app, tokens, ids };
}

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function createTopic(
  fixture: Fixture,
  token: string,
  boardSlug: string,
  title: string,
  bodyMarkdown: string,
  submit?: boolean,
): Promise<Record<string, unknown>> {
  const response = await fixture.app.inject({
    method: 'POST',
    url: '/api/forum/topics',
    headers: auth(token),
    payload: { boardSlug, title, bodyMarkdown, ...(submit === undefined ? {} : { submit }) },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json() as Record<string, unknown>;
}

async function queueItem(
  fixture: Fixture,
  ref: string,
): Promise<{ revisionId: string; version: number }> {
  const queue = await fixture.app.inject({
    method: 'GET',
    url: '/api/admin/forum/queue?status=pending',
    headers: auth(fixture.tokens['moderator'] as string),
  });
  assert.equal(queue.statusCode, 200, queue.body);
  const items = (
    queue.json() as { items: Array<{ topicRef: string; revisionId: string; version: number }> }
  ).items;
  const item = items.find((row) => row.topicRef === ref);
  assert.ok(item, `审核队列缺少 ${ref}`);
  return { revisionId: item.revisionId, version: item.version };
}

test('TAN-11118 板块种子与公开/作者边界：游客只读 published，作者只读自己的私有版本', async (t) => {
  const fixture = await setup(t);
  const guestBoards = await fixture.app.inject({ method: 'GET', url: '/api/forum/boards' });
  assert.equal(guestBoards.statusCode, 200);
  assert.deepEqual(
    (guestBoards.json() as { items: Array<{ slug: string }> }).items.map((board) => board.slug),
    ['start', 'practice', 'agent', 'models', 'mcp', 'memory', 'share', 'daxe'],
  );

  const topic = await createTopic(
    fixture,
    fixture.tokens['author'] as string,
    'start',
    '私有待审主题',
    '正文 A',
  );
  const ref = String(topic['ref']);
  assert.equal(topic['status'], 'draft');
  assert.equal(topic['reviewStatus'], 'pending');

  const guestList = await fixture.app.inject({ method: 'GET', url: '/api/forum/topics' });
  assert.equal((guestList.json() as { items: unknown[] }).items.length, 0, '游客不能看到待审主题');
  const guestDetail = await fixture.app.inject({ method: 'GET', url: `/api/forum/topics/${ref}` });
  assert.equal(guestDetail.statusCode, 404);
  const guestMine = await fixture.app.inject({ method: 'GET', url: '/api/forum/me/topics' });
  assert.equal(guestMine.statusCode, 401);

  const ownDetail = await fixture.app.inject({
    method: 'GET',
    url: `/api/forum/me/topics/${ref}`,
    headers: auth(fixture.tokens['author'] as string),
  });
  assert.equal(ownDetail.statusCode, 200);
  assert.equal(
    (ownDetail.json() as { bodyMarkdown?: string; latestRevision: { bodyMarkdown: string } })
      .latestRevision.bodyMarkdown,
    '正文 A',
  );

  const otherDetail = await fixture.app.inject({
    method: 'GET',
    url: `/api/forum/me/topics/${ref}`,
    headers: auth(fixture.tokens['other'] as string),
  });
  assert.equal(otherDetail.statusCode, 404, '其他作者不能读取私有版本');
});

test('TAN-11118 审核权限矩阵：普通用户/团队管理员/游客不得查管理 API，审核员不得进主站后台', async (t) => {
  const fixture = await setup(t);
  const ref = String(
    (await createTopic(fixture, fixture.tokens['author'] as string, 'start', '待审事项', '正文'))
      .ref,
  );

  const matrix: Array<[string, string, number]> = [
    ['guest', '', 401],
    ['author', fixture.tokens['author'] as string, 403],
    ['other', fixture.tokens['other'] as string, 403],
    ['announcer', fixture.tokens['announcer'] as string, 403],
    ['teamAdmin', fixture.tokens['teamAdmin'] as string, 403],
    ['moderator', fixture.tokens['moderator'] as string, 200],
    ['platformAdmin', fixture.tokens['platformAdmin'] as string, 200],
  ];
  for (const [label, token, expected] of matrix) {
    const response = await fixture.app.inject({
      method: 'GET',
      url: '/api/admin/forum/queue',
      ...(token ? { headers: auth(token) } : {}),
    });
    assert.equal(response.statusCode, expected, `${label} 访问论坛管理 API 状态码不符合矩阵`);
  }

  const moderatorAdmin = await fixture.app.inject({
    method: 'GET',
    url: '/api/admin/users',
    headers: auth(fixture.tokens['moderator'] as string),
  });
  assert.equal(moderatorAdmin.statusCode, 403, '论坛审核员不能获得主站后台权限');
  const platformAdminUsers = await fixture.app.inject({
    method: 'GET',
    url: '/api/admin/users',
    headers: auth(fixture.tokens['platformAdmin'] as string),
  });
  assert.equal(platformAdminUsers.statusCode, 200);

  // 审核员也不能给自己/他人授予审核角色；角色管理属于平台管理员。
  const grant = await fixture.app.inject({
    method: 'POST',
    url: '/api/admin/forum/roles',
    headers: auth(fixture.tokens['moderator'] as string),
    payload: { userId: fixture.ids['other'], role: 'moderator' },
  });
  assert.equal(grant.statusCode, 403);
  assert.ok(ref);
});

test('TAN-11118 发布版本与并发 version：待审不覆盖旧公开版本，批准后原子切换', async (t) => {
  const fixture = await setup(t);
  const created = await createTopic(
    fixture,
    fixture.tokens['author'] as string,
    'start',
    '第一版',
    '旧正文',
  );
  const ref = String(created['ref']);
  const firstReview = await queueItem(fixture, ref);
  const firstApprove = await fixture.app.inject({
    method: 'POST',
    url: `/api/admin/forum/topics/${ref}/decision`,
    headers: auth(fixture.tokens['moderator'] as string),
    payload: {
      revisionId: firstReview.revisionId,
      decision: 'approve',
      version: firstReview.version,
    },
  });
  assert.equal(firstApprove.statusCode, 200, firstApprove.body);
  assert.equal((firstApprove.json() as { status: string }).status, 'published');

  const guestBefore = await fixture.app.inject({ method: 'GET', url: `/api/forum/topics/${ref}` });
  assert.equal(guestBefore.statusCode, 200);
  assert.equal((guestBefore.json() as { bodyMarkdown: string }).bodyMarkdown, '旧正文');
  const publicAuthor = (guestBefore.json() as { author: Record<string, unknown> }).author;
  assert.deepEqual(
    Object.keys(publicAuthor).sort(),
    ['avatarUrl', 'name'],
    '公开作者只允许昵称与头像',
  );
  assert.equal(publicAuthor['email'], undefined);
  assert.equal(publicAuthor['id'], undefined);

  const ownBefore = await fixture.app.inject({
    method: 'GET',
    url: `/api/forum/me/topics/${ref}`,
    headers: auth(fixture.tokens['author'] as string),
  });
  const topicVersion = (ownBefore.json() as { version: number }).version;

  const revise = await fixture.app.inject({
    method: 'PATCH',
    url: `/api/forum/topics/${ref}`,
    headers: auth(fixture.tokens['author'] as string),
    payload: { version: topicVersion, title: '第二版', bodyMarkdown: '新正文', submit: true },
  });
  assert.equal(revise.statusCode, 200, revise.body);
  assert.equal((revise.json() as { status: string }).status, 'published', '新稿待审时公开状态不变');
  assert.equal((revise.json() as { reviewStatus: string }).reviewStatus, 'pending');

  const guestDuringReview = await fixture.app.inject({
    method: 'GET',
    url: `/api/forum/topics/${ref}`,
  });
  assert.equal((guestDuringReview.json() as { bodyMarkdown: string }).bodyMarkdown, '旧正文');
  assert.equal((guestDuringReview.json() as { title: string }).title, '第一版');

  const secondReview = await queueItem(fixture, ref);
  const staleApprove = await fixture.app.inject({
    method: 'POST',
    url: `/api/admin/forum/topics/${ref}/decision`,
    headers: auth(fixture.tokens['platformAdmin'] as string),
    payload: {
      revisionId: secondReview.revisionId,
      decision: 'approve',
      version: secondReview.version + 1,
    },
  });
  assert.equal(staleApprove.statusCode, 409, '过期审核版本必须冲突');

  const approve = await fixture.app.inject({
    method: 'POST',
    url: `/api/admin/forum/topics/${ref}/decision`,
    headers: auth(fixture.tokens['platformAdmin'] as string),
    payload: {
      revisionId: secondReview.revisionId,
      decision: 'approve',
      version: secondReview.version,
    },
  });
  assert.equal(approve.statusCode, 200, approve.body);
  const guestAfter = await fixture.app.inject({ method: 'GET', url: `/api/forum/topics/${ref}` });
  assert.equal((guestAfter.json() as { bodyMarkdown: string }).bodyMarkdown, '新正文');
  assert.equal((guestAfter.json() as { title: string }).title, '第二版');

  const rejectOrApproveAgain = await fixture.app.inject({
    method: 'POST',
    url: `/api/admin/forum/topics/${ref}/decision`,
    headers: auth(fixture.tokens['moderator'] as string),
    payload: {
      revisionId: secondReview.revisionId,
      decision: 'approve',
      version: secondReview.version + 1,
    },
  });
  assert.equal(rejectOrApproveAgain.statusCode, 409, '已审版本不能重复批准');
});

test('TAN-11118 公告角色、置顶排序与软删除', async (t) => {
  const fixture = await setup(t);
  const forbidden = await fixture.app.inject({
    method: 'POST',
    url: '/api/forum/topics',
    headers: auth(fixture.tokens['author'] as string),
    payload: { boardSlug: 'daxe', title: '普通作者公告', bodyMarkdown: '不应成功' },
  });
  assert.equal(forbidden.statusCode, 403);

  const announcement = await createTopic(
    fixture,
    fixture.tokens['announcer'] as string,
    'daxe',
    '公告',
    '公告正文',
  );
  const normalA = await createTopic(
    fixture,
    fixture.tokens['author'] as string,
    'start',
    '普通 A',
    '正文 A',
  );
  const normalB = await createTopic(
    fixture,
    fixture.tokens['author'] as string,
    'start',
    '普通 B',
    '正文 B',
  );
  const refs = [String(announcement['ref']), String(normalA['ref']), String(normalB['ref'])];
  for (const ref of refs) {
    const review = await queueItem(fixture, ref);
    const approve = await fixture.app.inject({
      method: 'POST',
      url: `/api/admin/forum/topics/${ref}/decision`,
      headers: auth(fixture.tokens['moderator'] as string),
      payload: { revisionId: review.revisionId, decision: 'approve', version: review.version },
    });
    assert.equal(approve.statusCode, 200, approve.body);
  }

  const adminA = await fixture.app.inject({
    method: 'GET',
    url: `/api/admin/forum/topics/${String(normalA['ref'])}`,
    headers: auth(fixture.tokens['moderator'] as string),
  });
  const pin = await fixture.app.inject({
    method: 'POST',
    url: `/api/admin/forum/topics/${String(normalA['ref'])}/actions`,
    headers: auth(fixture.tokens['moderator'] as string),
    payload: { action: 'pin', version: (adminA.json() as { version: number }).version },
  });
  assert.equal(pin.statusCode, 200, pin.body);

  const list = await fixture.app.inject({ method: 'GET', url: '/api/forum/topics?limit=10' });
  const items = (list.json() as { items: Array<{ ref: string; pinned: boolean }> }).items;
  assert.equal(items[0]?.ref, String(normalA['ref']), '置顶主题必须排在最前');
  assert.equal(items[0]?.pinned, true);
  assert.equal(items.length, 3);

  const adminA2 = await fixture.app.inject({
    method: 'GET',
    url: `/api/admin/forum/topics/${String(normalA['ref'])}`,
    headers: auth(fixture.tokens['moderator'] as string),
  });
  const hide = await fixture.app.inject({
    method: 'POST',
    url: `/api/admin/forum/topics/${String(normalA['ref'])}/actions`,
    headers: auth(fixture.tokens['moderator'] as string),
    payload: { action: 'hide', version: (adminA2.json() as { version: number }).version },
  });
  assert.equal(hide.statusCode, 200, hide.body);
  assert.equal(
    (
      await fixture.app.inject({
        method: 'GET',
        url: `/api/forum/topics/${String(normalA['ref'])}`,
      })
    ).statusCode,
    404,
  );

  const adminA3 = await fixture.app.inject({
    method: 'GET',
    url: `/api/admin/forum/topics/${String(normalA['ref'])}`,
    headers: auth(fixture.tokens['moderator'] as string),
  });
  const deleteResponse = await fixture.app.inject({
    method: 'POST',
    url: `/api/admin/forum/topics/${String(normalA['ref'])}/actions`,
    headers: auth(fixture.tokens['moderator'] as string),
    payload: {
      action: 'delete',
      version: (adminA3.json() as { version: number }).version,
      reason: '测试软删除',
    },
  });
  assert.equal(deleteResponse.statusCode, 200, deleteResponse.body);
  assert.equal(
    (
      await fixture.app.inject({
        method: 'GET',
        url: `/api/forum/topics/${String(normalA['ref'])}`,
      })
    ).statusCode,
    404,
  );
  const ownAfterDelete = await fixture.app.inject({
    method: 'GET',
    url: '/api/forum/me/topics',
    headers: auth(fixture.tokens['author'] as string),
  });
  assert.ok(
    !(ownAfterDelete.json() as { items: Array<{ ref: string }> }).items.some(
      (item) => item.ref === String(normalA['ref']),
    ),
    '默认作者列表不应包含软删主题',
  );
  const ownIncludeDeleted = await fixture.app.inject({
    method: 'GET',
    url: '/api/forum/me/topics?includeDeleted=1',
    headers: auth(fixture.tokens['author'] as string),
  });
  assert.ok(
    (ownIncludeDeleted.json() as { items: Array<{ ref: string }> }).items.some(
      (item) => item.ref === String(normalA['ref']),
    ),
    'includeDeleted=1 时作者仍能查看自己的软删记录',
  );
});

test('TAN-11118 返修：公告角色撤销后不能继续编辑/提交 daxe 草稿', async (t) => {
  const fixture = await setup(t);
  const draft = await createTopic(
    fixture,
    fixture.tokens['announcer'] as string,
    'daxe',
    '公告草稿',
    '公告正文',
    false,
  );
  const ref = String(draft['ref']);
  assert.equal(draft['reviewStatus'], 'none');

  const revoke = await fixture.app.inject({
    method: 'DELETE',
    url: `/api/admin/forum/roles/${fixture.ids['announcer']}/announcer`,
    headers: auth(fixture.tokens['platformAdmin'] as string),
  });
  assert.equal(revoke.statusCode, 200, revoke.body);

  const submit = await fixture.app.inject({
    method: 'POST',
    url: `/api/forum/topics/${ref}/submit`,
    headers: auth(fixture.tokens['announcer'] as string),
    payload: { version: draft['version'] },
  });
  assert.equal(submit.statusCode, 403, '撤销公告角色后不能提交 daxe 草稿');

  const edit = await fixture.app.inject({
    method: 'PATCH',
    url: `/api/forum/topics/${ref}`,
    headers: auth(fixture.tokens['announcer'] as string),
    payload: { version: draft['version'], title: '撤销后改名' },
  });
  assert.equal(edit.statusCode, 403, '撤销公告角色后不能编辑 daxe 草稿');

  // 撤销公告角色只影响公告板块，普通板块作者权限保留。
  const normal = await createTopic(
    fixture,
    fixture.tokens['announcer'] as string,
    'start',
    '普通草稿',
    '普通正文',
  );
  assert.equal(normal['status'], 'draft');
});

test('TAN-11118 返修：rejected 队列只显示当前退回版本，重提后不残留旧版本', async (t) => {
  const fixture = await setup(t);
  const created = await createTopic(
    fixture,
    fixture.tokens['author'] as string,
    'start',
    '退回主题',
    '第一版正文',
  );
  const ref = String(created['ref']);
  const first = await queueItem(fixture, ref);
  const reject = await fixture.app.inject({
    method: 'POST',
    url: `/api/admin/forum/topics/${ref}/decision`,
    headers: auth(fixture.tokens['moderator'] as string),
    payload: {
      revisionId: first.revisionId,
      decision: 'reject',
      reason: '请补充版本信息',
      version: first.version,
    },
  });
  assert.equal(reject.statusCode, 200, reject.body);

  const rejectedQueue = await fixture.app.inject({
    method: 'GET',
    url: '/api/admin/forum/queue?status=rejected',
    headers: auth(fixture.tokens['moderator'] as string),
  });
  assert.ok(
    (rejectedQueue.json() as { items: Array<{ topicRef: string }> }).items.some(
      (item) => item.topicRef === ref,
    ),
    '当前被退回的版本应在 rejected 队列',
  );

  const own = await fixture.app.inject({
    method: 'GET',
    url: `/api/forum/me/topics/${ref}`,
    headers: auth(fixture.tokens['author'] as string),
  });
  const version = (own.json() as { version: number }).version;
  const resubmit = await fixture.app.inject({
    method: 'PATCH',
    url: `/api/forum/topics/${ref}`,
    headers: auth(fixture.tokens['author'] as string),
    payload: { version, bodyMarkdown: '第二版正文', submit: true },
  });
  assert.equal(resubmit.statusCode, 200, resubmit.body);

  const rejectedAfter = await fixture.app.inject({
    method: 'GET',
    url: '/api/admin/forum/queue?status=rejected',
    headers: auth(fixture.tokens['moderator'] as string),
  });
  assert.ok(
    !(rejectedAfter.json() as { items: Array<{ topicRef: string }> }).items.some(
      (item) => item.topicRef === ref,
    ),
    '重提后旧 rejected 版本不应残留在队列',
  );
  const pendingAfter = await queueItem(fixture, ref);
  assert.notEqual(pendingAfter.revisionId, first.revisionId, '重提应生成新的 pending 版本');
});

test('TAN-11118 返修：审核日志保留 actor 快照，用户删除后仍可追溯', async (t) => {
  const fixture = await setup(t);
  const created = await createTopic(
    fixture,
    fixture.tokens['author'] as string,
    'start',
    '审计主题',
    '审计正文',
  );
  const ref = String(created['ref']);
  const review = await queueItem(fixture, ref);
  const approve = await fixture.app.inject({
    method: 'POST',
    url: `/api/admin/forum/topics/${ref}/decision`,
    headers: auth(fixture.tokens['moderator'] as string),
    payload: { revisionId: review.revisionId, decision: 'approve', version: review.version },
  });
  assert.equal(approve.statusCode, 200, approve.body);

  const before = await fixture.app.inject({
    method: 'GET',
    url: '/api/admin/forum/audit',
    headers: auth(fixture.tokens['platformAdmin'] as string),
  });
  const event = (
    before.json() as {
      items: Array<{ id: string; actorId: string | null; actorName: string; action: string }>;
    }
  ).items.find((item) => item.action === 'revision.publish');
  assert.ok(event, '缺少 revision.publish 审计事件');
  assert.equal(event.actorId, fixture.ids['moderator']);
  assert.equal(event.actorName, '审核员');

  const drop = await fixture.app.inject({
    method: 'DELETE',
    url: `/api/admin/users/${fixture.ids['moderator']}`,
    headers: auth(fixture.tokens['platformAdmin'] as string),
  });
  assert.equal(drop.statusCode, 200, drop.body);

  const after = await fixture.app.inject({
    method: 'GET',
    url: '/api/admin/forum/audit',
    headers: auth(fixture.tokens['platformAdmin'] as string),
  });
  const persisted = (
    after.json() as {
      items: Array<{ id: string; actorId: string | null; actorName: string }>;
    }
  ).items.find((item) => item.id === event.id);
  assert.ok(persisted, '删除用户后审计事件不应消失');
  assert.equal(persisted.actorId, null);
  assert.equal(persisted.actorName, '审核员', '删除用户后仍保留 actor 昵称快照');
});
