/**
 * TAN-11175：同步契约扩展验收。
 *
 * 覆盖：
 * 1. 同批 team/project/milestone/issue/comment 重复导入（换 clientId）零重复，
 *    事项保留正确的 projectId / milestoneId / parentId；
 * 2. 1000 条级事项分批导入，项目/里程碑/事项/评论事件按团队 ACL 隔离并可 pull；
 * 3. 评论 create/update/delete 幂等，pull 回写不产生回环增量事件；
 * 4. push 支持 project/milestone（含归档更新）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';

const AUTH = 'tan11175-token';
const SECRET = 't'.repeat(48);
const PASSWORD = 'password-123';
const NOW = '2026-12-21T00:00:00.000Z';
const TEAM_A = 'team-a';
const TEAM_B = 'team-b';

interface Ctx {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  token: Record<'alice' | 'bob', string>;
  userId: Record<'alice' | 'bob', string>;
}

async function setup(t: TestContext): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11175-'));
  const dbPath = join(dir, 'tan11175.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const sql = handle.sqlite;
  sql
    .prepare(
      "INSERT INTO teams (id,name,key,created_at,updated_at,version) VALUES ('team-a','A','TA',?,?,1),('team-b','B','TB',?,?,1)",
    )
    .run(NOW, NOW, NOW, NOW);

  const auth = new AuthService(handle, { secret: SECRET });
  const token: Record<string, string> = {};
  const userId: Record<string, string> = {};
  for (const [name, team, role] of [
    ['alice', TEAM_A, 'owner'],
    ['bob', TEAM_B, 'owner'],
  ] as const) {
    const registered = await auth.register({
      email: `${name}@tan11175.example.com`,
      password: PASSWORD,
      name,
    });
    userId[name] = registered.user.id;
    sql.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(registered.user.id);
    token[name] = (
      await auth.login({ email: `${name}@tan11175.example.com`, password: PASSWORD })
    ).tokens.accessToken;
    sql
      .prepare(
        'INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)',
      )
      .run(team, registered.user.id, role, NOW, NOW);
  }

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
      /* Windows 句柄 */
    }
  });
  return { app, handle, token: token as Ctx['token'], userId: userId as Ctx['userId'] };
}

const localHeaders = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

function jwt(token: string, team?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    ...(team ? { 'x-daex-team': team } : {}),
  };
}

function count(handle: DbHandle, table: string, where = '', params: unknown[] = []): number {
  return Number(
    (
      handle.sqlite
        .prepare(`SELECT COUNT(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ''}`)
        .get(...params) as { n: number }
    ).n,
  );
}

function mapping(handle: DbHandle, teamId: string, type: string, localId: string): string {
  const row = handle.sqlite
    .prepare(
      'SELECT cloud_id AS cloudId FROM sync_id_map WHERE team_id = ? AND entity_type = ? AND local_id = ?',
    )
    .get(teamId, type, localId) as { cloudId: string } | undefined;
  assert.ok(row, `缺少映射 ${type}:${localId}`);
  return row.cloudId;
}

async function previewAndApply(
  app: ReturnType<typeof buildApp>,
  teamId: string,
  clientId: string,
  items: Array<Record<string, unknown>>,
): Promise<{
  preview: { previewToken: string; counts: Record<string, number> };
  applied: {
    applied: number;
    created: number;
    linked: number;
    updated: number;
    skipped: number;
    conflict: number;
    results: Array<{ entityType: string; localId: string; cloudId?: string; action: string }>;
  };
}> {
  const payload = { clientId, teamId, items };
  const previewResponse = await app.inject({
    method: 'POST',
    url: '/api/sync/import/preview',
    headers: localHeaders,
    payload,
  });
  assert.equal(previewResponse.statusCode, 200, previewResponse.body);
  const preview = previewResponse.json() as {
    previewToken: string;
    counts: Record<string, number>;
  };
  const applyResponse = await app.inject({
    method: 'POST',
    url: '/api/sync/import/apply',
    headers: localHeaders,
    payload: { ...payload, previewToken: preview.previewToken },
  });
  assert.equal(applyResponse.statusCode, 200, applyResponse.body);
  const applied = applyResponse.json() as {
    applied: number;
    created: number;
    linked: number;
    updated: number;
    skipped: number;
    conflict: number;
    results: Array<{ entityType: string; localId: string; cloudId?: string; action: string }>;
  };
  return { preview, applied };
}

async function pullAll(
  app: ReturnType<typeof buildApp>,
  headers: Record<string, string>,
  team?: string,
): Promise<
  Array<{
    seq: number;
    entityType: string;
    entityId: string;
    op: string;
    fields: Record<string, unknown>;
    version: number;
    teamId: string | null;
    clientId: string;
    origin: { clientId: string; deviceId: string };
  }>
> {
  const changes: Array<{
    seq: number;
    entityType: string;
    entityId: string;
    op: string;
    fields: Record<string, unknown>;
    version: number;
    teamId: string | null;
    clientId: string;
    origin: { clientId: string; deviceId: string };
  }> = [];
  let cursor = 0;
  for (let page = 0; page < 20; page += 1) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/sync/pull?cursor=${cursor}&limit=500${team ? `&team=${team}` : ''}`,
      headers,
    });
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json() as {
      changes: typeof changes;
      nextCursor: number;
      hasMore: boolean;
    };
    changes.push(...body.changes);
    cursor = body.nextCursor;
    if (!body.hasMore) return changes;
  }
  throw new Error('pull 分页超过 20 页');
}

test('同批 team/project/milestone/issue/comment 换 clientId 重复导入零重复，引用全部改写成云端 ID', async (t) => {
  const { app, handle } = await setup(t);
  const items = [
    {
      entityType: 'team',
      localId: TEAM_A,
      localVersion: 1,
      fields: { name: 'A', key: 'TA', cloudTeamId: TEAM_A },
    },
    {
      entityType: 'project',
      localId: 'local-project',
      localVersion: 1,
      fields: { name: '导入项目', slug: 'imported-project', teamIds: [TEAM_A] },
    },
    {
      entityType: 'milestone',
      localId: 'local-ms',
      localVersion: 1,
      fields: { projectId: 'local-project', name: '里程碑一', state: 'open' },
    },
    {
      entityType: 'issue',
      localId: 'local-issue-1',
      localVersion: 1,
      fields: {
        identifier: 'DCL-9001',
        title: '父事项',
        state: 'todo',
        priority: 'high',
        projectId: 'local-project',
        milestoneId: 'local-ms',
      },
    },
    {
      entityType: 'issue',
      localId: 'local-issue-2',
      localVersion: 1,
      fields: {
        identifier: 'DCL-9002',
        title: '子事项',
        state: 'todo',
        priority: 'medium',
        projectId: 'local-project',
        milestoneId: 'local-ms',
        parentId: 'local-issue-1',
      },
    },
    {
      entityType: 'comment',
      localId: 'local-comment',
      localVersion: 1,
      fields: {
        issueId: 'local-issue-1',
        body: '导入评论',
        authorType: 'user',
        authorId: 'alice',
      },
    },
  ];

  const first = await previewAndApply(app, TEAM_A, 'client-import-a', items);
  assert.equal(first.preview.counts['create'], 5, JSON.stringify(first.preview.counts));
  assert.equal(first.preview.counts['link'], 1, JSON.stringify(first.preview.counts));
  assert.equal(first.applied.created, 5);
  assert.equal(first.applied.linked, 1);
  assert.equal(count(handle, 'projects'), 1);
  assert.equal(count(handle, 'milestones'), 1);
  assert.equal(count(handle, 'issues'), 2);
  assert.equal(count(handle, 'comments'), 1);
  assert.equal(count(handle, 'sync_id_map'), 6);

  const projectCloud = mapping(handle, TEAM_A, 'project', 'local-project');
  const milestoneCloud = mapping(handle, TEAM_A, 'milestone', 'local-ms');
  const parentCloud = mapping(handle, TEAM_A, 'issue', 'local-issue-1');
  const childCloud = mapping(handle, TEAM_A, 'issue', 'local-issue-2');
  const commentCloud = mapping(handle, TEAM_A, 'comment', 'local-comment');

  const child = handle.sqlite
    .prepare('SELECT project_id AS projectId, milestone_id AS milestoneId, parent_id AS parentId FROM issues WHERE id = ?')
    .get(childCloud) as { projectId: string; milestoneId: string; parentId: string };
  assert.equal(child.projectId, projectCloud, 'projectId 必须映射为云端项目');
  assert.equal(child.milestoneId, milestoneCloud, 'milestoneId 必须映射为云端里程碑');
  assert.equal(child.parentId, parentCloud, 'parentId 必须映射为云端父事项');
  assert.notEqual(projectCloud, 'local-project');
  assert.notEqual(milestoneCloud, 'local-ms');

  const comment = handle.sqlite
    .prepare('SELECT issue_id AS issueId, author_type AS authorType, author_id AS authorId FROM comments WHERE id = ?')
    .get(commentCloud) as { issueId: string; authorType: string; authorId: string };
  assert.equal(comment.issueId, parentCloud);
  assert.equal(comment.authorType, 'user');
  assert.equal(comment.authorId, 'alice');

  const eventsBefore = count(handle, 'sync_changes');
  const second = await previewAndApply(app, TEAM_A, 'client-import-b', items);
  assert.equal(second.preview.counts['skip'], 6, JSON.stringify(second.preview.counts));
  assert.equal(second.applied.created, 0);
  assert.equal(second.applied.skipped, 6);
  assert.equal(count(handle, 'projects'), 1, '重复导入不得重复建项目');
  assert.equal(count(handle, 'milestones'), 1, '重复导入不得重复建里程碑');
  assert.equal(count(handle, 'issues'), 2, '重复导入不得重复建事项');
  assert.equal(count(handle, 'comments'), 1, '重复导入不得重复建评论');
  assert.equal(count(handle, 'sync_changes'), eventsBefore, '重复导入不得写新事件');
  for (const result of second.applied.results) {
    if (result.cloudId) {
      assert.equal(
        result.cloudId,
        mapping(handle, TEAM_A, result.entityType, result.localId),
        '第二次必须复用首次云端 ID',
      );
    }
  }

  assert.equal(count(handle, "sync_changes", "entity_type = 'project'"), 1);
  assert.equal(count(handle, "sync_changes", "entity_type = 'milestone'"), 1);
  assert.equal(count(handle, "sync_changes", "entity_type = 'issue'"), 2);
  assert.equal(count(handle, "sync_changes", "entity_type = 'comment'"), 1);
});

test('1000 条事项分批导入，项目/里程碑/事项/评论事件按团队 ACL 隔离并可 pull', async (t) => {
  const { app, handle, token } = await setup(t);
  const baseIssue = (index: number) => ({
    entityType: 'issue',
    localId: `local-a-i-${index}`,
    localVersion: 1,
    fields: {
      identifier: `DCL-A-${index}`,
      title: `A 事项 ${index}`,
      state: 'todo',
      priority: 'medium',
      projectId: 'local-a-project',
      milestoneId: 'local-a-ms',
    },
  });

  const firstBatch = [
    {
      entityType: 'project',
      localId: 'local-a-project',
      localVersion: 1,
      fields: { name: 'A 项目', slug: 'a-imported-project', teamIds: [TEAM_A] },
    },
    {
      entityType: 'milestone',
      localId: 'local-a-ms',
      localVersion: 1,
      fields: { projectId: 'local-a-project', name: 'A 里程碑', state: 'open' },
    },
    ...Array.from({ length: 250 }, (_, index) => baseIssue(index)),
  ];
  const first = await previewAndApply(app, TEAM_A, 'batch-client', firstBatch);
  assert.equal(first.applied.created, 252);
  assert.equal(first.applied.skipped, 0, JSON.stringify(first.applied.results.filter((r) => r.action === 'error')));

  for (let batch = 1; batch < 4; batch += 1) {
    const items: Array<Record<string, unknown>> = Array.from({ length: 250 }, (_, offset) =>
      baseIssue(batch * 250 + offset),
    );
    if (batch === 3) {
      items.push({
        entityType: 'comment',
        localId: 'local-a-comment',
        localVersion: 1,
        fields: {
          issueId: 'local-a-i-0',
          body: 'A 项目评论',
          authorType: 'user',
          authorId: 'alice',
        },
      });
    }
    const result = await previewAndApply(app, TEAM_A, `batch-client-${batch}`, items);
    assert.equal(result.applied.skipped, 0, JSON.stringify(result.applied.results.filter((r) => r.action === 'error')));
    assert.equal(result.applied.created, items.length);
  }

  const secondTeam = await previewAndApply(app, TEAM_B, 'batch-client-b', [
    {
      entityType: 'project',
      localId: 'local-b-project',
      localVersion: 1,
      fields: { name: 'B 项目', slug: 'b-imported-project', teamIds: [TEAM_B] },
    },
    {
      entityType: 'milestone',
      localId: 'local-b-ms',
      localVersion: 1,
      fields: { projectId: 'local-b-project', name: 'B 里程碑', state: 'open' },
    },
    {
      entityType: 'issue',
      localId: 'local-b-issue',
      localVersion: 1,
      fields: {
        identifier: 'DCL-B-1',
        title: 'B 事项',
        state: 'todo',
        priority: 'medium',
        projectId: 'local-b-project',
        milestoneId: 'local-b-ms',
      },
    },
    {
      entityType: 'comment',
      localId: 'local-b-comment',
      localVersion: 1,
      fields: {
        issueId: 'local-b-issue',
        body: 'B 评论',
        authorType: 'user',
        authorId: 'bob',
      },
    },
  ]);
  assert.equal(secondTeam.applied.created, 4, JSON.stringify(secondTeam.applied.results));

  assert.equal(count(handle, 'issues'), 1001);
  const projectCloud = mapping(handle, TEAM_A, 'project', 'local-a-project');
  const milestoneCloud = mapping(handle, TEAM_A, 'milestone', 'local-a-ms');
  assert.equal(
    count(handle, 'issues', 'project_id = ? AND milestone_id = ?', [projectCloud, milestoneCloud]),
    1000,
    '1000 条事项都必须保留项目/里程碑映射',
  );

  // 分批导出：五类实体合计 1004 条，按 offset/limit 稳定分页。
  const exportPage0 = await app.inject({
    method: 'GET',
    url: `/api/sync/export?team=${TEAM_A}&entityTypes=team,project,milestone,issue,comment&limit=500&offset=0`,
    headers: localHeaders,
  });
  assert.equal(exportPage0.statusCode, 200, exportPage0.body);
  const exportBody0 = exportPage0.json() as {
    total: number;
    hasMore: boolean;
    counts: Record<string, number>;
    items: Array<{ entityType: string }>;
  };
  assert.equal(exportBody0.total, 1004);
  assert.equal(exportBody0.items.length, 500);
  assert.equal(exportBody0.hasMore, true);
  assert.equal(exportBody0.counts['project'], 1);
  assert.equal(exportBody0.counts['milestone'], 1);
  assert.equal(exportBody0.counts['issue'], 1000);
  assert.equal(exportBody0.counts['comment'], 1);
  assert.equal(exportBody0.items[0]?.entityType, 'team');
  assert.equal(exportBody0.items[1]?.entityType, 'project');
  assert.equal(exportBody0.items[2]?.entityType, 'milestone');
  assert.equal(exportBody0.items[3]?.entityType, 'issue');

  const exportPage2 = await app.inject({
    method: 'GET',
    url: `/api/sync/export?team=${TEAM_A}&entityTypes=team,project,milestone,issue,comment&limit=500&offset=1000`,
    headers: localHeaders,
  });
  assert.equal(exportPage2.statusCode, 200, exportPage2.body);
  const exportBody2 = exportPage2.json() as { hasMore: boolean; items: Array<{ entityType: string }> };
  assert.equal(exportBody2.hasMore, false);
  assert.equal(exportBody2.items.length, 4);

  const aliceEvents = await pullAll(app, jwt(token.alice), TEAM_A);
  assert.ok(aliceEvents.length >= 1003, `事件数不足：${aliceEvents.length}`);
  assert.ok(
    aliceEvents.every((event) => event.teamId === TEAM_A),
    'alice 只能拉到自己团队的事件',
  );
  assert.equal(aliceEvents.filter((event) => event.entityType === 'project').length, 1);
  assert.equal(aliceEvents.filter((event) => event.entityType === 'milestone').length, 1);
  assert.equal(aliceEvents.filter((event) => event.entityType === 'issue').length, 1000);
  assert.equal(aliceEvents.filter((event) => event.entityType === 'comment').length, 1);
  assert.ok(aliceEvents.every((event) => event.origin.clientId.length > 0));

  const bobEvents = await pullAll(app, jwt(token.bob), TEAM_B);
  assert.equal(bobEvents.filter((event) => event.entityType === 'issue').length, 1);
  assert.equal(bobEvents.filter((event) => event.entityType === 'comment').length, 1);
  assert.ok(
    bobEvents.every((event) => event.teamId === TEAM_B),
    'bob 只能拉到 team-b 的事件',
  );
  assert.ok(
    !bobEvents.some((event) => event.entityId === projectCloud),
    'bob 不得看到 team-a 的项目事件',
  );

  // 伪造 team 参数必须被拒绝，不能借查询参数越权。
  const forged = await app.inject({
    method: 'GET',
    url: `/api/sync/pull?cursor=0&team=${TEAM_A}`,
    headers: jwt(token.bob),
  });
  assert.equal(forged.statusCode, 403, forged.body);
});

test('评论 create/update/delete 幂等；pull 回写抑制不产生回环事件', async (t) => {
  const { app, handle } = await setup(t);
  const sql = handle.sqlite;
  sql
    .prepare(
      `INSERT INTO issues
         (id, identifier, title, state, priority, creator_type, creator_id, team_id, created_at, updated_at, version)
       VALUES ('issue-c', 'DCL-C-1', '评论宿主', 'todo', 'medium', 'user', 'alice', ?, ?, ?, 1)`,
    )
    .run(TEAM_A, NOW, NOW);

  const push = (
    mutations: Array<Record<string, unknown>>,
    clientId = 'client-comment',
  ): Promise<{ statusCode: number; body: string }> =>
    app.inject({
      method: 'POST',
      url: '/api/sync/push',
      headers: localHeaders,
      payload: { clientId, deviceId: 'pc', mutations },
    });

  const commentMutation = (overrides: Record<string, unknown>): Record<string, unknown> => ({
    id: 'c-create-1',
    entityType: 'comment',
    entityId: 'issue-c',
    op: 'create',
    fields: {
      commentId: 'comment-1',
      body: '第一版',
      authorType: 'user',
      authorId: 'alice',
    },
    baseVersion: 0,
    clientAt: '2026-12-21T00:00:01.000Z',
    deviceId: 'pc',
    clientId: 'client-comment',
    ...overrides,
  });

  const created = await push([commentMutation({})]);
  assert.equal(created.statusCode, 200, created.body);
  assert.equal((JSON.parse(created.body) as { results: Array<{ ok: boolean; version: number }> }).results[0]?.ok, true);
  assert.equal(count(handle, 'sync_changes', "entity_type = 'comment'"), 1);

  // 同一条创建 mutation 换 id 重放：评论已存在，不新增事件。
  const replayCreate = await push([
    commentMutation({ id: 'c-create-2', clientAt: '2026-12-21T00:00:01.500Z' }),
  ]);
  assert.equal(replayCreate.statusCode, 200, replayCreate.body);
  assert.equal(count(handle, 'sync_changes', "entity_type = 'comment'"), 1);

  const updated = await push([
    commentMutation({
      id: 'c-update-1',
      op: 'update',
      fields: { commentId: 'comment-1', body: '第二版' },
      baseVersion: 1,
      clientAt: '2026-12-21T00:00:02.000Z',
    }),
  ]);
  assert.equal(updated.statusCode, 200, updated.body);
  const updateBody = JSON.parse(updated.body) as {
    results: Array<{ ok: boolean; version: number; accepted?: string[] }>;
  };
  assert.equal(updateBody.results[0]?.ok, true);
  assert.equal(updateBody.results[0]?.version, 2);
  assert.deepEqual(updateBody.results[0]?.accepted, ['body']);
  assert.equal(count(handle, 'sync_changes', "entity_type = 'comment'"), 2);

  const row = handle.sqlite
    .prepare('SELECT body, author_type AS authorType, author_id AS authorId, edited_at AS editedAt, version FROM comments WHERE id = ?')
    .get('comment-1') as {
    body: string;
    authorType: string;
    authorId: string;
    editedAt: string | null;
    version: number;
  };
  assert.equal(row.body, '第二版');
  assert.equal(row.authorType, 'user');
  assert.equal(row.authorId, 'alice');
  assert.ok(row.editedAt);
  assert.equal(row.version, 2);

  // 同一编辑换 mutation id 重放：无差异，不递增版本、不写新事件。
  const replayUpdate = await push([
    commentMutation({
      id: 'c-update-2',
      op: 'update',
      fields: { commentId: 'comment-1', body: '第二版' },
      baseVersion: 2,
      clientAt: '2026-12-21T00:00:02.500Z',
    }),
  ]);
  assert.equal(replayUpdate.statusCode, 200, replayUpdate.body);
  assert.equal(
    (handle.sqlite.prepare('SELECT version FROM comments WHERE id = ?').get('comment-1') as { version: number }).version,
    2,
  );
  assert.equal(count(handle, 'sync_changes', "entity_type = 'comment'"), 2);

  const deleted = await push([
    commentMutation({
      id: 'c-delete-1',
      op: 'delete',
      fields: { commentId: 'comment-1' },
      baseVersion: 2,
      clientAt: '2026-12-21T00:00:03.000Z',
    }),
  ]);
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(count(handle, 'sync_changes', "entity_type = 'comment'"), 3);
  assert.ok(
    (handle.sqlite.prepare('SELECT deleted_at AS deletedAt FROM comments WHERE id = ?').get('comment-1') as { deletedAt: string | null }).deletedAt,
  );

  const replayDelete = await push([
    commentMutation({
      id: 'c-delete-2',
      op: 'delete',
      fields: { commentId: 'comment-1' },
      baseVersion: 3,
      clientAt: '2026-12-21T00:00:03.500Z',
    }),
  ]);
  assert.equal(replayDelete.statusCode, 200, replayDelete.body);
  assert.equal(count(handle, 'sync_changes', "entity_type = 'comment'"), 3);

  const events = await pullAll(app, localHeaders, TEAM_A);
  const commentEvents = events.filter((event) => event.entityType === 'comment');
  assert.deepEqual(
    commentEvents.map((event) => event.op),
    ['create', 'update', 'delete'],
  );
  assert.equal(commentEvents[0]?.fields['authorType'], 'user');
  assert.equal(commentEvents[0]?.fields['authorId'], 'alice');
  assert.equal(commentEvents[1]?.fields['body'], '第二版');
  const updateSeq = commentEvents[1]!.seq;
  const eventCountBeforeEcho = count(handle, 'sync_changes');

  // 应用远端事件后错误回写：带 origin=pull + echoOfSeq，服务端抑制且不写新事件。
  const echo = await push(
    [
      commentMutation({
        id: 'c-echo-1',
        op: 'update',
        fields: { commentId: 'comment-1', body: '第二版' },
        baseVersion: 3,
        clientAt: '2026-12-21T00:00:04.000Z',
        origin: 'pull',
        echoOfSeq: updateSeq,
      }),
    ],
    'client-echo',
  );
  assert.equal(echo.statusCode, 200, echo.body);
  const echoBody = JSON.parse(echo.body) as {
    results: Array<{ ok: boolean; suppressed?: boolean }>;
  };
  assert.equal(echoBody.results[0]?.ok, true);
  assert.equal(echoBody.results[0]?.suppressed, true);
  assert.equal(count(handle, 'sync_changes'), eventCountBeforeEcho, '回写不得产生增量事件');

  // 字段不一致时不得静默吞掉真实编辑。
  const mismatch = await push(
    [
      commentMutation({
        id: 'c-echo-2',
        op: 'update',
        fields: { commentId: 'comment-1', body: '真实本地编辑' },
        baseVersion: 3,
        clientAt: '2026-12-21T00:00:05.000Z',
        origin: 'pull',
        echoOfSeq: updateSeq,
      }),
    ],
    'client-echo',
  );
  const mismatchBody = JSON.parse(mismatch.body) as {
    results: Array<{ ok: boolean; error?: string }>;
  };
  assert.equal(mismatchBody.results[0]?.ok, false);
  assert.match(mismatchBody.results[0]?.error ?? '', /不一致/);
  assert.equal(count(handle, 'sync_changes'), eventCountBeforeEcho);
});

test('push 支持 project/milestone 创建与归档更新，pull 字段带云端引用', async (t) => {
  const { app, handle } = await setup(t);
  const push = (mutations: Array<Record<string, unknown>>) =>
    app.inject({
      method: 'POST',
      url: '/api/sync/push',
      headers: localHeaders,
      payload: { clientId: 'client-project', deviceId: 'pc', mutations },
    });

  const linkedTeam = await push([
    {
      id: 't-link',
      entityType: 'team',
      entityId: 'local-team-a',
      op: 'create',
      fields: { cloudTeamId: TEAM_A },
      baseVersion: 0,
      clientAt: '2026-12-21T00:00:00.500Z',
      deviceId: 'pc',
      clientId: 'client-project',
    },
  ]);
  assert.equal(linkedTeam.statusCode, 200, linkedTeam.body);
  assert.equal(
    (JSON.parse(linkedTeam.body) as { results: Array<{ ok: boolean; entityId: string }> })
      .results[0]?.entityId,
    TEAM_A,
  );
  assert.equal(mapping(handle, TEAM_A, 'team', 'local-team-a'), TEAM_A);

  const createdProject = await push([
    {
      id: 'p-create',
      entityType: 'project',
      entityId: 'local-push-project',
      op: 'create',
      fields: {
        teamId: TEAM_A,
        teamIds: [TEAM_A],
        name: '推送项目',
        slug: 'pushed-project',
      },
      baseVersion: 0,
      clientAt: '2026-12-21T00:00:01.000Z',
      deviceId: 'pc',
      clientId: 'client-project',
    },
  ]);
  assert.equal(createdProject.statusCode, 200, createdProject.body);
  const projectResult = (JSON.parse(createdProject.body) as {
    results: Array<{ ok: boolean; entityId: string }>;
  }).results[0]!;
  assert.equal(projectResult.ok, true);
  assert.notEqual(projectResult.entityId, 'local-push-project');

  const createdMilestone = await push([
    {
      id: 'm-create',
      entityType: 'milestone',
      entityId: 'local-push-ms',
      op: 'create',
      fields: { projectId: 'local-push-project', name: '推送里程碑', state: 'open' },
      baseVersion: 0,
      clientAt: '2026-12-21T00:00:02.000Z',
      deviceId: 'pc',
      clientId: 'client-project',
    },
  ]);
  assert.equal(createdMilestone.statusCode, 200, createdMilestone.body);
  assert.equal(
    (JSON.parse(createdMilestone.body) as { results: Array<{ ok: boolean }> }).results[0]?.ok,
    true,
  );
  assert.equal(count(handle, 'milestones'), 1);

  const issueCreate = await push([
    {
      id: 'i-create',
      entityType: 'issue',
      entityId: 'local-push-issue',
      op: 'create',
      fields: {
        teamId: TEAM_A,
        identifier: 'DCL-P-1',
        title: '推送事项',
        state: 'todo',
        priority: 'medium',
        projectId: 'local-push-project',
        milestoneId: 'local-push-ms',
      },
      baseVersion: 0,
      clientAt: '2026-12-21T00:00:02.500Z',
      deviceId: 'pc',
      clientId: 'client-project',
    },
  ]);
  assert.equal(issueCreate.statusCode, 200, issueCreate.body);
  const issueCloudId = (JSON.parse(issueCreate.body) as {
    results: Array<{ ok: boolean; entityId: string }>;
  }).results[0]!.entityId;
  const milestoneCloudId = mapping(handle, TEAM_A, 'milestone', 'local-push-ms');
  const issueRow = handle.sqlite
    .prepare('SELECT project_id AS projectId, milestone_id AS milestoneId FROM issues WHERE id = ?')
    .get(issueCloudId) as { projectId: string; milestoneId: string };
  assert.equal(issueRow.projectId, projectResult.entityId);
  assert.equal(issueRow.milestoneId, milestoneCloudId);

  const issueUpdate = await push([
    {
      id: 'i-update',
      entityType: 'issue',
      entityId: 'local-push-issue',
      op: 'update',
      fields: {
        title: '推送事项改',
        projectId: 'local-push-project',
        milestoneId: 'local-push-ms',
      },
      baseVersion: 1,
      clientAt: '2026-12-21T00:00:02.700Z',
      deviceId: 'pc',
      clientId: 'client-project',
    },
  ]);
  assert.equal(issueUpdate.statusCode, 200, issueUpdate.body);
  const updatedIssue = handle.sqlite
    .prepare('SELECT project_id AS projectId, milestone_id AS milestoneId FROM issues WHERE id = ?')
    .get(issueCloudId) as { projectId: string; milestoneId: string };
  assert.equal(updatedIssue.projectId, projectResult.entityId, 'push update 必须把本地 projectId 改写成云端 ID');
  assert.equal(updatedIssue.milestoneId, milestoneCloudId, 'push update 必须把本地 milestoneId 改写成云端 ID');

  const archived = await push([
    {
      id: 'p-archive',
      entityType: 'project',
      entityId: 'local-push-project',
      op: 'update',
      fields: { archived: true },
      baseVersion: 1,
      clientAt: '2026-12-21T00:00:03.000Z',
      deviceId: 'pc',
      clientId: 'client-project',
    },
  ]);
  assert.equal(archived.statusCode, 200, archived.body);
  assert.equal(
    (JSON.parse(archived.body) as { results: Array<{ ok: boolean; version: number }> }).results[0]
      ?.version,
    2,
  );
  const projectRow = handle.sqlite
    .prepare('SELECT id, archived_at AS archivedAt FROM projects WHERE id = ?')
    .get(projectResult.entityId) as { id: string; archivedAt: string | null };
  assert.ok(projectRow.archivedAt, '归档必须写 archived_at');

  const events = await pullAll(app, localHeaders, TEAM_A);
  const projectCreate = events.find(
    (event) => event.entityType === 'project' && event.op === 'create',
  );
  assert.ok(projectCreate);
  assert.equal(projectCreate?.fields['projectId'], projectResult.entityId);
  assert.deepEqual(projectCreate?.fields['teamIds'], [TEAM_A]);
  const projectArchive = events.find(
    (event) => event.entityType === 'project' && event.op === 'update',
  );
  assert.ok(projectArchive?.fields['archivedAt']);
  const milestoneCreate = events.find(
    (event) => event.entityType === 'milestone' && event.op === 'create',
  );
  assert.ok(milestoneCreate);
  assert.equal(milestoneCreate?.fields['projectId'], projectResult.entityId);
  assert.equal(milestoneCreate?.fields['name'], '推送里程碑');
});

test('REST 项目/里程碑业务写在同一事务桥接 sync_changes，归档后 pull 可见', async (t) => {
  const { app, handle, token } = await setup(t);
  const headers = { ...jwt(token.alice, TEAM_A), 'x-daex-token': AUTH };
  const created = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers,
    payload: { name: 'REST 项目', slug: 'rest-project', teamIds: [TEAM_A] },
  });
  assert.equal(created.statusCode, 201, created.body);
  const project = created.json() as { id: string; version: number };
  assert.ok(project.id);

  const milestone = await app.inject({
    method: 'POST',
    url: `/api/projects/${project.id}/milestones`,
    headers,
    payload: { name: 'REST 里程碑' },
  });
  assert.equal(milestone.statusCode, 201, milestone.body);
  const milestoneBody = milestone.json() as { id: string };
  assert.ok(milestoneBody.id);

  const archived = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${project.id}`,
    headers,
    payload: { version: project.version, archived: true },
  });
  assert.equal(archived.statusCode, 200, archived.body);

  assert.equal(count(handle, "sync_changes", "entity_type = 'project' AND entity_id = ?", [project.id]), 2);
  assert.equal(
    count(handle, "sync_changes", "entity_type = 'milestone' AND entity_id = ?", [milestoneBody.id]),
    1,
  );
  const events = await pullAll(app, jwt(token.alice), TEAM_A);
  const projectCreate = events.find(
    (event) =>
      event.entityType === 'project' && event.entityId === project.id && event.op === 'create',
  );
  assert.ok(projectCreate);
  assert.equal(projectCreate?.teamId, TEAM_A);
  assert.deepEqual(projectCreate?.fields['teamIds'], [TEAM_A]);
  const projectArchive = events.find(
    (event) =>
      event.entityType === 'project' && event.entityId === project.id && event.op === 'update',
  );
  assert.ok(projectArchive?.fields['archivedAt']);
  const milestoneCreate = events.find(
    (event) => event.entityType === 'milestone' && event.entityId === milestoneBody.id,
  );
  assert.ok(milestoneCreate);
  assert.equal(milestoneCreate?.fields['projectId'], project.id);
});
