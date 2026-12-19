import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase, rollbackLastMigration } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';
import { ProjectService, ProjectServiceError } from '../projects/service.ts';

const AUTH = 'and6-token';
const SECRET = 'a'.repeat(48);

interface Context {
  app: ReturnType<typeof buildApp>;
  app2: ReturnType<typeof buildApp> | null;
  token: Record<'alice' | 'bob' | 'charlie', string>;
  ids: Record<'alice' | 'bob' | 'charlie', string>;
  projectId: string;
  milestoneId: string;
  issueId: string;
  relationId: string;
  commentId: string;
  secondProjectId: string;
  foreignMilestoneId: string;
  foreignIssueId: string;
  deleteTargetId: string;
  dbPath: string;
  dir: string;
}

function auth(token: string): Record<string, string> {
  return {
    'x-daex-token': AUTH,
    authorization: `Bearer ${token}`,
    'x-daex-team': 'team-1',
    'content-type': 'application/json',
  };
}

async function setup(t: TestContext): Promise<Context> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-and6-'));
  const dbPath = join(dir, 'and6.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = '2026-12-13T00:00:00.000Z';
  handle.sqlite
    .prepare("INSERT INTO teams (id,name,key,created_at,updated_at,version) VALUES ('team-1','Team','AND',?,?,1)")
    .run(now, now);
  const authService = new AuthService(handle, { secret: SECRET });
  const token: Record<string, string> = {};
  const ids: Record<string, string> = {};
  for (const [name, role] of [
    ['alice', 'owner'],
    ['bob', 'member'],
    ['charlie', 'viewer'],
  ] as const) {
    const registered = await authService.register({
      email: `${name}@example.com`,
      password: 'password-123',
      name,
    });
    handle.sqlite.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(registered.user.id);
    token[name] = (
      await authService.login({ email: `${name}@example.com`, password: 'password-123' })
    ).tokens.accessToken;
    ids[name] = registered.user.id;
    handle.sqlite
      .prepare(
        'INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)',
      )
      .run('team-1', registered.user.id, role, now, now);
  }
  handle.sqlite.prepare("INSERT INTO issue_counters (team_id, next_value) VALUES ('team-1', 1)").run();
  closeDatabase(handle);

  const env = { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath };
  const app = buildApp({ env, auth: { secret: SECRET } });
  let app2: ReturnType<typeof buildApp> | null = null;
  t.after(async () => {
    await app.close();
    if (app2) await app2.close();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 文件句柄可能延迟释放 */
    }
  });

  const createProject = async (name: string, slug: string) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: auth(token['alice']!),
      payload: {
        name,
        slug,
        teamId: 'team-1',
        leadId: ids['alice'],
        memberIds: [ids['alice'], ids['bob'], ids['charlie']],
      },
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json() as { id: string; version: number };
  };

  const project = await createProject('AND-6 项目', 'and6-project');
  const secondProject = await createProject('其它项目', 'and6-other');

  const milestoneResponse = await app.inject({
    method: 'POST',
    url: `/api/projects/${project.id}/milestones`,
    headers: auth(token['alice']!),
    payload: { name: 'M1', targetAt: '2026-12-31T00:00:00.000Z' },
  });
  assert.equal(milestoneResponse.statusCode, 201, milestoneResponse.body);
  const milestone = milestoneResponse.json() as { id: string };

  const foreignMilestoneResponse = await app.inject({
    method: 'POST',
    url: `/api/projects/${secondProject.id}/milestones`,
    headers: auth(token['alice']!),
    payload: { name: 'Foreign' },
  });
  assert.equal(foreignMilestoneResponse.statusCode, 201, foreignMilestoneResponse.body);
  const foreignMilestone = foreignMilestoneResponse.json() as { id: string };

  const createIssue = async (title: string, milestoneId: string | null, projectId: string) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: auth(token['alice']!),
      payload: { title, teamId: 'team-1', projectId, milestoneId },
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json() as { id: string; version: number };
  };
  const issue = await createIssue('事项一', milestone.id, project.id);
  const secondIssue = await createIssue('事项二', null, project.id);
  const deleteTarget = await createIssue('待删事项', null, project.id);

  const relationResponse = await app.inject({
    method: 'POST',
    url: `/api/issues/${issue.id}/relations`,
    headers: auth(token['alice']!),
    payload: { type: 'related', relatedIssueId: secondIssue.id },
  });
  assert.equal(relationResponse.statusCode, 201, relationResponse.body);
  const relation = relationResponse.json() as { id: string };

  const commentResponse = await app.inject({
    method: 'POST',
    url: `/api/issues/${issue.id}/comments`,
    headers: auth(token['alice']!),
    payload: { body: 'AND-6 评论' },
  });
  assert.equal(commentResponse.statusCode, 201, commentResponse.body);
  const comment = commentResponse.json() as { id: string };

  const context: Context = {
    app,
    get app2() {
      return app2;
    },
    set app2(value) {
      app2 = value;
    },
    token: token as Context['token'],
    ids: ids as Context['ids'],
    projectId: project.id,
    milestoneId: milestone.id,
    issueId: issue.id,
    relationId: relation.id,
    commentId: comment.id,
    secondProjectId: secondProject.id,
    foreignMilestoneId: foreignMilestone.id,
    foreignIssueId: secondIssue.id,
    deleteTargetId: deleteTarget.id,
    dbPath,
    dir,
  };
  return context;
}

test('AND-6：成员角色/关系/评论/归档持久化，重启后数据与关联完整', async (t) => {
  const ctx = await setup(t);
  const { app, ids, token } = ctx;

  // 成员角色：负责人默认 owner，bob 提升为 admin，viewer 不能改项目。
  const membersBefore = await app.inject({
    method: 'GET',
    url: `/api/projects/${ctx.projectId}/members`,
    headers: auth(token['alice']!),
  });
  assert.equal(membersBefore.statusCode, 200, membersBefore.body);
  assert.equal(
    (membersBefore.json() as { items: Array<{ userId: string; role: string }> }).items.find(
      (item) => item.userId === ids['alice'],
    )?.role,
    'owner',
  );
  const roleResponse = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${ctx.projectId}/members/${ids['bob']}`,
    headers: auth(token['alice']!),
    payload: { role: 'admin' },
  });
  assert.equal(roleResponse.statusCode, 200, roleResponse.body);
  const roleChanges = await app.inject({
    method: 'GET',
    url: `/api/projects/${ctx.projectId}/changes`,
    headers: auth(token['alice']!),
  });
  assert.equal(roleChanges.statusCode, 200, roleChanges.body);
  assert.ok(
    (roleChanges.json() as { items: Array<{ entityType: string; action: string }> }).items.some(
      (item) => item.entityType === 'project_member' && item.action === 'role_changed',
    ),
  );

  // 归档 / 恢复走同一乐观锁，旧版本必须返回冲突与最新版本。
  const staleArchive = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${ctx.projectId}`,
    headers: auth(token['alice']!),
    payload: { version: 1, archived: true },
  });
  assert.equal(staleArchive.statusCode, 409, staleArchive.body);
  assert.ok(
    typeof (staleArchive.json() as { error: { details: { latestVersion: number } } }).error.details
      .latestVersion === 'number',
  );
  const archive = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${ctx.projectId}`,
    headers: auth(token['alice']!),
    payload: { version: 2, archived: true },
  });
  assert.equal(archive.statusCode, 200, archive.body);
  assert.ok((archive.json() as { archivedAt: string | null }).archivedAt);
  const restore = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${ctx.projectId}`,
    headers: auth(token['alice']!),
    payload: { version: 3, archived: false },
  });
  assert.equal(restore.statusCode, 200, restore.body);
  assert.equal((restore.json() as { archivedAt: string | null }).archivedAt, null);

  // 重启后项目、里程碑、成员角色、事项关系与评论仍在。
  await app.close();
  const restarted = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: ctx.dbPath },
    auth: { secret: SECRET },
  });
  ctx.app2 = restarted;
  const project = await restarted.inject({
    method: 'GET',
    url: `/api/projects/${ctx.projectId}`,
    headers: auth(token['alice']!),
  });
  assert.equal(project.statusCode, 200, project.body);
  const projectBody = project.json() as {
    milestones: Array<{ id: string }>;
    memberIds: string[];
  };
  assert.equal(projectBody.milestones[0]?.id, ctx.milestoneId);
  assert.ok(projectBody.memberIds.includes(ids['bob']));
  const members = await restarted.inject({
    method: 'GET',
    url: `/api/projects/${ctx.projectId}/members`,
    headers: auth(token['bob']!),
  });
  assert.equal(
    (members.json() as { items: Array<{ userId: string; role: string }> }).items.find(
      (item) => item.userId === ids['bob'],
    )?.role,
    'admin',
  );
  const relations = await restarted.inject({
    method: 'GET',
    url: `/api/issues/${ctx.issueId}/relations`,
    headers: auth(token['alice']!),
  });
  assert.deepEqual(
    (relations.json() as { items: Array<{ id: string }> }).items.map((item) => item.id),
    [ctx.relationId],
  );
  const comments = await restarted.inject({
    method: 'GET',
    url: `/api/issues/${ctx.issueId}/comments`,
    headers: auth(token['alice']!),
  });
  assert.deepEqual(
    (comments.json() as { items: Array<{ id: string }> }).items.map((item) => item.id),
    [ctx.commentId],
  );

  // 删除标记：评论与关系软删除，事项硬删但账本保留 deleted 事件。
  const deleteComment = await restarted.inject({
    method: 'DELETE',
    url: `/api/comments/${ctx.commentId}`,
    headers: auth(token['alice']!),
    payload: {},
  });
  assert.equal(deleteComment.statusCode, 204, deleteComment.body);
  const afterDelete = await restarted.inject({
    method: 'GET',
    url: `/api/issues/${ctx.issueId}/comments`,
    headers: auth(token['alice']!),
  });
  assert.deepEqual((afterDelete.json() as { items: unknown[] }).items, []);

  const deleteRelation = await restarted.inject({
    method: 'DELETE',
    url: `/api/issues/${ctx.issueId}/relations/${ctx.relationId}`,
    headers: auth(token['alice']!),
    payload: {},
  });
  assert.equal(deleteRelation.statusCode, 204, deleteRelation.body);
  const relationAfterDelete = await restarted.inject({
    method: 'GET',
    url: `/api/issues/${ctx.issueId}/relations`,
    headers: auth(token['alice']!),
  });
  assert.deepEqual((relationAfterDelete.json() as { items: unknown[] }).items, []);

  const deleteIssue = await restarted.inject({
    method: 'DELETE',
    url: `/api/issues/${ctx.deleteTargetId}`,
    headers: auth(token['alice']!),
    payload: {},
  });
  assert.equal(deleteIssue.statusCode, 204, deleteIssue.body);

  await restarted.close();
  ctx.app2 = null;
  const inspect = openDatabase(ctx.dbPath);
  try {
    const commentRow = inspect.sqlite
      .prepare('SELECT deleted_at AS deletedAt, version FROM comments WHERE id = ?')
      .get(ctx.commentId) as { deletedAt: string | null; version: number };
    assert.ok(commentRow.deletedAt, '评论必须保留软删除标记');
    assert.equal(commentRow.version, 2);
    const relationRow = inspect.sqlite
      .prepare('SELECT deleted_at AS deletedAt, version FROM issue_relations WHERE id = ?')
      .get(ctx.relationId) as { deletedAt: string | null; version: number };
    assert.ok(relationRow.deletedAt, '关系必须保留软删除标记');
    assert.equal(relationRow.version, 2);
    assert.equal(
      (
        inspect.sqlite.prepare('SELECT COUNT(*) AS n FROM issues WHERE id = ?').get(ctx.deleteTargetId) as {
          n: number;
        }
      ).n,
      0,
    );
    const deletedChange = inspect.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM entity_changes WHERE entity_type = 'issue' AND entity_id = ? AND action = 'deleted'",
      )
      .get(ctx.deleteTargetId) as { n: number };
    assert.equal(deletedChange.n, 1, '事项删除必须在同一事务写入变更账本');
  } finally {
    closeDatabase(inspect);
  }
});

test('AND-6：拒绝跨项目里程碑、只读角色越权写入；旧版本返回冲突和最新版本', async (t) => {
  const ctx = await setup(t);
  const { app, token } = ctx;

  const crossMilestone = await app.inject({
    method: 'POST',
    url: '/api/issues',
    headers: auth(token['alice']!),
    payload: {
      title: '跨项目里程碑',
      teamId: 'team-1',
      projectId: ctx.projectId,
      milestoneId: ctx.foreignMilestoneId,
    },
  });
  assert.ok(
    crossMilestone.statusCode === 400 || crossMilestone.statusCode === 404,
    crossMilestone.body,
  );
  assert.match(crossMilestone.body, /milestoneId/);

  const viewerWrite = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${ctx.projectId}`,
    headers: auth(token['charlie']!),
    payload: { version: 1, name: 'viewer 不该改' },
  });
  assert.equal(viewerWrite.statusCode, 403, viewerWrite.body);

  const viewerIssue = await app.inject({
    method: 'POST',
    url: '/api/issues',
    headers: auth(token['charlie']!),
    payload: { title: 'viewer 不该建', teamId: 'team-1' },
  });
  assert.equal(viewerIssue.statusCode, 403, viewerIssue.body);

  const current = (
    await app.inject({
      method: 'GET',
      url: `/api/issues/${ctx.issueId}`,
      headers: auth(token['alice']!),
    })
  ).json() as { version: number };
  const update = await app.inject({
    method: 'PATCH',
    url: `/api/issues/${ctx.issueId}`,
    headers: auth(token['alice']!),
    payload: { version: current.version, title: '更新后的标题' },
  });
  assert.equal(update.statusCode, 200, update.body);
  assert.equal((update.json() as { version: number }).version, current.version + 1);
  const stale = await app.inject({
    method: 'PATCH',
    url: `/api/issues/${ctx.issueId}`,
    headers: auth(token['alice']!),
    payload: { version: current.version, title: '旧版本覆盖' },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  const staleBody = stale.json() as {
    error: { code: string; details: { latestVersion: number; latest: { title: string } } };
  };
  assert.equal(staleBody.error.code, 'CONFLICT');
  assert.equal(staleBody.error.details.latestVersion, current.version + 1);
  assert.equal(staleBody.error.details.latest.title, '更新后的标题');

  const changes = await app.inject({
    method: 'GET',
    url: `/api/projects/${ctx.projectId}/changes`,
    headers: auth(token['alice']!),
  });
  assert.equal(changes.statusCode, 200, changes.body);
  const actions = (changes.json() as { items: Array<{ action: string; entityType: string }> }).items;
  assert.ok(actions.some((item) => item.entityType === 'milestone' && item.action === 'created'));

  const issueChanges = await app.inject({
    method: 'GET',
    url: `/api/issues/${ctx.issueId}/changes`,
    headers: auth(token['alice']!),
  });
  assert.equal(issueChanges.statusCode, 200, issueChanges.body);
  assert.ok(
    (issueChanges.json() as { items: Array<{ action: string }> }).items.some(
      (item) => item.action === 'updated',
    ),
  );
});

test('AND-6：变更账本与业务更新同事务；失败时业务写入回滚', () => {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  try {
    handle.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team-1','T','AND')").run();
    const service = new ProjectService(handle);
    const project = service.createProject({ name: 'Before', slug: 'txn' });
    handle.sqlite.exec(`
      CREATE TRIGGER and6_fail_ledger BEFORE INSERT ON entity_changes
      WHEN NEW.entity_id = '${project.id}' AND NEW.action = 'updated'
      BEGIN SELECT RAISE(ABORT, 'ledger failed'); END;
    `);
    assert.throws(
      () => service.updateProject(project.id, { version: project.version, name: 'After' }),
      (error: unknown) =>
        error instanceof ProjectServiceError ||
        (error instanceof Error && /ledger failed/.test(error.message)),
    );
    const row = handle.sqlite
      .prepare('SELECT name, version FROM projects WHERE id = ?')
      .get(project.id) as { name: string; version: number };
    assert.equal(row.name, 'Before', '账本写入失败必须回滚业务更新');
    assert.equal(row.version, project.version);
    assert.equal(
      (
        handle.sqlite
          .prepare("SELECT COUNT(*) AS n FROM entity_changes WHERE entity_id = ? AND action = 'updated'")
          .get(project.id) as { n: number }
      ).n,
      0,
    );
  } finally {
    closeDatabase(handle);
  }
});

test('AND-6：0078 迁移可回滚并可重新应用', () => {
  const handle = openDatabase(':memory:');
  try {
    const applied = migrateDatabase(handle);
    assert.ok(applied.includes('0078_and6_persistence.sql'));
    const columns = (table: string) =>
      (handle.sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
        (column) => column.name,
      );
    assert.ok(columns('project_members').includes('role'));
    assert.ok(columns('comments').includes('deleted_at'));
    assert.ok(columns('issue_relations').includes('deleted_at'));

    // 回滚顺序与迁移顺序相反：TAN-11200 的 0094 用量效率与预算审计、TAN-11187 的 0093 手机智能预览、
    // TAN-11178 的 0092 桌面自动同步、
    // TAN-11189 的 0091 轮巡 ID 隔离、0090 设备本地智能体同步、0089 轮巡归档、AND-17 的 0088、
    // AND-21 的 0087、AND-20 的 0086、AND-13 的 0085、多轮巡 0084、AND-8 的 0083、AND-15 的 0082、
    // TAN-11163 的 0081、AND-7 的 0080，最后回到 AND-6 的 0078 之前。
    const rolledBackUsageBudget = rollbackLastMigration(handle);
    assert.equal(rolledBackUsageBudget.name, '0094_usage_efficiency_budget.sql');
    assert.equal(
      handle.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage_budget_audit'",
        )
        .get(),
      undefined,
    );
    assert.ok(!columns('usage_records').includes('issue_id'));
    assert.ok(!columns('usage_budgets').includes('period'));
    const rolledBackPreview = rollbackLastMigration(handle);
    assert.equal(rolledBackPreview.name, '0093_smart_preview_jobs.sql');
    assert.equal(
      handle.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'smart_preview_jobs'",
        )
        .get(),
      undefined,
    );
    const rolledBackAutoSync = rollbackLastMigration(handle);
    assert.equal(rolledBackAutoSync.name, '0092_desktop_auto_sync.sql');
    const rolledBackPatrolScope = rollbackLastMigration(handle);
    assert.equal(rolledBackPatrolScope.name, '0091_patrol_id_scope.sql');
    const rolledBackLocalAgents = rollbackLastMigration(handle);
    assert.equal(rolledBackLocalAgents.name, '0090_device_agent_local_sync.sql');
    const rolledBackArchive = rollbackLastMigration(handle);
    assert.equal(rolledBackArchive.name, '0089_patrol_archive.sql');
    const rolledBackBridge = rollbackLastMigration(handle);
    assert.equal(rolledBackBridge.name, '0088_and17_cloud_bridge.sql');
    assert.equal(
      handle.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chat_cloud_native_threads'",
        )
        .get(),
      undefined,
    );
    assert.equal(
      handle.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chat_cloud_bridge_claims'",
        )
        .get(),
      undefined,
    );
    const rolledBackReport = rollbackLastMigration(handle);
    assert.equal(rolledBackReport.name, '0087_patrol_report.sql');
    assert.equal(
      handle.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'automation_patrol_reports'")
        .get(),
      undefined,
    );

    const rolledBackControl = rollbackLastMigration(handle);
    assert.equal(rolledBackControl.name, '0086_patrol_control.sql');
    assert.equal(
      handle.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'automation_patrol_leases'")
        .get(),
      undefined,
    );
    assert.ok(!columns('automation_patrol_configs').includes('version'));

    const rolledBackAnd13 = rollbackLastMigration(handle);
    assert.equal(rolledBackAnd13.name, '0085_and13_notifications.sql');
    assert.equal(
      handle.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notification_read_cursors'",
        )
        .get(),
      undefined,
    );
    assert.ok(!columns('inbox_items').includes('seq'));
    assert.ok(!columns('inbox_items').includes('source_key'));

    const rolledBackPatrolMulti = rollbackLastMigration(handle);
    assert.equal(rolledBackPatrolMulti.name, '0084_patrol_multi.sql');
    const patrolColumnsAfterRollback = (handle.sqlite.prepare('PRAGMA table_info(automation_patrol_configs)').all() as Array<{ name: string }>)
      .map((column) => column.name);
    assert.ok(patrolColumnsAfterRollback.includes('team_id'));
    assert.ok(!patrolColumnsAfterRollback.includes('name'), '回滚后轮巡表恢复为每团队一条（无 name 列）');

    const rolledBackAnd8 = rollbackLastMigration(handle);
    assert.equal(rolledBackAnd8.name, '0083_and8_sync_id_map.sql');
    assert.equal(
      handle.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_id_map'")
        .get(),
      undefined,
    );

    const rolledBackCloudChat = rollbackLastMigration(handle);
    assert.equal(rolledBackCloudChat.name, '0082_and15_cloud_chat.sql');
    assert.equal(
      handle.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chat_cloud_threads'")
        .get(),
      undefined,
    );

    const rolledBackCapacity = rollbackLastMigration(handle);
    assert.equal(rolledBackCapacity.name, '0081_patrol_capacity.sql');
    assert.equal(
      handle.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'patrol_capacity_leases'",
        )
        .get(),
      undefined,
    );
    assert.ok(!columns('device_leases').includes('resource_sample'));

    const rolledBackSync = rollbackLastMigration(handle);
    assert.equal(rolledBackSync.name, '0080_and7_sync_scope.sql');
    assert.equal(
      handle.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_tombstones'")
        .get(),
      undefined,
    );
    assert.ok(!columns('sync_mutations').includes('team_id'));
    // 0079 属 AND-4 且无 down 脚本；本用例不验证它，移出登记以便继续回滚 0078。
    handle.sqlite
      .prepare("DELETE FROM schema_migrations WHERE name = '0079_device_lease_capabilities.sql'")
      .run();

    const rolledBack = rollbackLastMigration(handle);
    assert.equal(rolledBack.name, '0078_and6_persistence.sql');
    assert.ok(!columns('project_members').includes('role'));
    assert.ok(!columns('comments').includes('deleted_at'));
    assert.equal(
      handle.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'entity_changes'")
        .get(),
      undefined,
    );
    assert.deepEqual(migrateDatabase(handle), [
      '0078_and6_persistence.sql',
      '0079_device_lease_capabilities.sql',
      '0080_and7_sync_scope.sql',
      '0081_patrol_capacity.sql',
      '0082_and15_cloud_chat.sql',
      '0083_and8_sync_id_map.sql',
      '0084_patrol_multi.sql',
      '0085_and13_notifications.sql',
      '0086_patrol_control.sql',
      '0087_patrol_report.sql',
      '0088_and17_cloud_bridge.sql',
      '0089_patrol_archive.sql',
      '0090_device_agent_local_sync.sql',
      '0091_patrol_id_scope.sql',
      '0092_desktop_auto_sync.sql',
      '0093_smart_preview_jobs.sql',
      '0094_usage_efficiency_budget.sql',
    ]);
    assert.ok(columns('project_members').includes('role'));
    assert.ok(columns('device_leases').includes('resource_sample'));
    assert.ok(columns('automation_patrol_configs').includes('version'));
  } finally {
    closeDatabase(handle);
  }
});
