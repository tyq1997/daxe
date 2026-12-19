import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';
import { CloudTokenManager, MemoryCloudSessionBridge } from '../auth/cloud-session.ts';
import { signToken, verifyToken } from '../auth/tokens.ts';

const SECRET = 'tan11178-test-secret-0123456789-abcdef';
const PASSWORD = 'Sync-pass-1234';
const DESKTOP_TOKEN = 'tan11178-desktop-token';
/** 除「900 条全量上云」用例外，其余用例只需要覆盖增量/冲突路径，避免拖慢全仓验证。 */
const SMALL_ISSUES = 12;
const SMALL_COMMENTS = 12;

interface CloudContext {
  app: ReturnType<typeof buildApp>;
  db: DbHandle;
  base: string;
  accessToken: string;
  refreshToken: string;
  userId: string;
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11178-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄释放可能稍慢 */
    }
  });
  return dir;
}

async function startCloud(t: TestContext, dir: string): Promise<CloudContext> {
  const dbPath = join(dir, 'cloud.db');
  const db = openDatabase(dbPath);
  migrateDatabase(db);
  const app = buildApp({
    env: {
      AUTH_TOKEN: 'cloud-local-token',
      DAEX_AUTH_SECRET: SECRET,
      DAEX_DB_PATH: dbPath,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
    },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('云端测试服务未监听');
  const base = `http://127.0.0.1:${address.port}`;
  const auth = new AuthService(db, { secret: SECRET });
  const registered = await auth.register({
    email: `sync-${Date.now()}@example.com`,
    name: 'Sync User',
    password: PASSWORD,
  });
  db.sqlite.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(registered.user.id);
  const login = await auth.login({
    email: (
      db.sqlite.prepare('SELECT email FROM users WHERE id = ?').get(registered.user.id) as {
        email: string;
      }
    ).email,
    password: PASSWORD,
  });
  return {
    app,
    db,
    base,
    accessToken: login.tokens.accessToken,
    refreshToken: login.tokens.refreshToken,
    userId: registered.user.id,
  };
}

function seedDesktop(db: DbHandle, issueCount = 900, commentCount = 20): void {
  const now = '2026-01-01T00:00:00.000Z';
  db.sqlite
    .prepare(
      "INSERT INTO teams (id, name, key, created_at, updated_at) VALUES ('team-local','Daex','DCL',?,?)",
    )
    .run(now, now);
  db.sqlite
    .prepare(
      `INSERT INTO projects (id, name, slug, description, state, priority, health, team_id, created_at, updated_at)
       VALUES ('project-local','桌面项目','desktop-project','全量上云测试','in_progress','medium','on_track','team-local',?,?)`,
    )
    .run(now, now);
  db.sqlite
    .prepare(
      "INSERT INTO project_teams (project_id, team_id, is_primary) VALUES ('project-local','team-local',1)",
    )
    .run();
  db.sqlite
    .prepare(
      `INSERT INTO milestones (id, project_id, name, description, state, position, created_at, updated_at)
       VALUES ('milestone-local','project-local','M6 同步','', 'open', 0, ?, ?)`,
    )
    .run(now, now);
  const insertIssue = db.sqlite.prepare(
    `INSERT INTO issues
       (id, identifier, title, description, state, priority, creator_type, creator_id, team_id,
        project_id, milestone_id, created_at, updated_at, version)
     VALUES (?, ?, ?, '', ?, 'medium', 'user', 'local-user', 'team-local', 'project-local',
             'milestone-local', ?, ?, 1)`,
  );
  const insertComment = db.sqlite.prepare(
    `INSERT INTO comments (id, issue_id, author_type, author_id, body, created_at, updated_at, version)
     VALUES (?, ?, 'user', 'local-user', ?, ?, ?, 1)`,
  );
  const seed = db.sqlite.transaction(() => {
    for (let index = 1; index <= issueCount; index += 1) {
      const id = `issue-${String(index).padStart(4, '0')}`;
      insertIssue.run(
        id,
        `DCL-${index}`,
        `存量事项 ${index}`,
        index % 3 === 0 ? 'done' : 'todo',
        now,
        now,
      );
      if (index <= Math.min(commentCount, issueCount)) {
        insertComment.run(
          `comment-${String(index).padStart(4, '0')}`,
          id,
          `存量评论 ${index}`,
          now,
          now,
        );
      }
    }
    db.sqlite
      .prepare("INSERT INTO issue_counters (team_id, next_value) VALUES ('team-local', ?)")
      .run(issueCount + 1);
  });
  seed();
}

function desktopEnv(
  dir: string,
  cloudBase: string,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return {
    AUTH_TOKEN: DESKTOP_TOKEN,
    DAEX_AUTH_SECRET: 'desktop-auth-secret-tan11178-0123456789',
    DAEX_AUTH_API_BASE_URL: cloudBase,
    DAEX_DB_PATH: join(dir, 'desktop.db'),
    DAEX_DESKTOP_CLOUD: '0',
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    ELECTRON_RUN_AS_NODE: '1',
    DAEX_SYNC_POLL_MS: '50',
    DAEX_SYNC_DEBOUNCE_MS: '20',
    DAEX_SYNC_BATCH_SIZE: '150',
    DAEX_SYNC_RETRY_BASE_MS: '30',
    ...overrides,
  };
}

async function cloudManager(
  cloud: CloudContext,
  fetchImpl?: typeof fetch,
): Promise<CloudTokenManager> {
  const bridge = new MemoryCloudSessionBridge();
  const manager = new CloudTokenManager({
    centralBase: cloud.base,
    bridge,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  await manager.saveFromCentral({
    accessToken: cloud.accessToken,
    refreshToken: cloud.refreshToken,
    expiresIn: 900,
  });
  return manager;
}

async function waitFor<T>(
  predicate: () => T | Promise<T>,
  message: string,
  timeoutMs = 60_000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${message}`);
    await new Promise((done) => setTimeout(done, 40));
  }
}

function count(db: DbHandle, table: string): number {
  return Number((db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

function mappedCloudId(db: DbHandle, localId: string): string {
  const row = db.sqlite
    .prepare(
      "SELECT cloud_id AS cloudId FROM sync_id_map WHERE entity_type = 'issue' AND local_id = ?",
    )
    .get(localId) as { cloudId: string } | undefined;
  if (!row) throw new Error(`缺少映射：${localId}`);
  return row.cloudId;
}

test('TAN-11178：启动后自动建云端团队并全量上传 900 事项，重启零重复', async (t) => {
  const dir = tempDir(t);
  const cloud = await startCloud(t, dir);
  const desktopDb = openDatabase(join(dir, 'desktop.db'));
  migrateDatabase(desktopDb);
  seedDesktop(desktopDb);
  const manager = await cloudManager(cloud);
  let desktop = buildApp({ env: desktopEnv(dir, cloud.base), auth: { cloudSession: manager } });
  t.after(async () => {
    await desktop.close();
    await cloud.app.close();
    closeDatabase(desktopDb);
    closeDatabase(cloud.db);
  });
  await desktop.ready();

  await waitFor(
    () =>
      count(cloud.db, 'issues') === 900 &&
      count(cloud.db, 'projects') === 1 &&
      count(cloud.db, 'milestones') === 1 &&
      count(cloud.db, 'comments') === 20,
    '900 条事项 + 项目/里程碑/评论全量上云',
  );
  assert.equal(count(cloud.db, 'projects'), 1);
  assert.equal(count(cloud.db, 'milestones'), 1);
  assert.equal(count(cloud.db, 'comments'), 20);
  assert.equal(count(cloud.db, 'teams'), 1);
  const team = cloud.db.sqlite.prepare('SELECT name, key FROM teams').get() as {
    name: string;
    key: string;
  };
  assert.deepEqual(team, { name: 'Daex', key: 'DCL' });

  const mappings = desktopDb.sqlite
    .prepare(
      "SELECT COUNT(*) AS n, COUNT(DISTINCT cloud_id) AS distinctCloud FROM sync_id_map WHERE entity_type = 'issue'",
    )
    .get() as { n: number; distinctCloud: number };
  assert.equal(mappings.n, 900);
  assert.equal(mappings.distinctCloud, 900);
  const cloudMappings = cloud.db.sqlite
    .prepare("SELECT COUNT(*) AS n FROM sync_id_map WHERE entity_type = 'issue'")
    .get() as { n: number };
  assert.equal(cloudMappings.n, 900);

  // 重启：同一桌面库、同一云端账号；全量导入再次执行也必须零重复。
  await desktop.close();
  desktop = buildApp({ env: desktopEnv(dir, cloud.base), auth: { cloudSession: manager } });
  await desktop.ready();
  await new Promise((done) => setTimeout(done, 500));
  assert.equal(count(cloud.db, 'issues'), 900, '重启后不得重复创建事项');
  assert.equal(count(cloud.db, 'comments'), 20, '重启后不得重复创建评论');
  const afterRestart = cloud.db.sqlite
    .prepare("SELECT COUNT(*) AS n FROM sync_id_map WHERE entity_type = 'issue'")
    .get() as { n: number };
  assert.equal(afterRestart.n, 900, '云端映射不得膨胀');
});

test('TAN-11178：本地新建/更新/评论自动推送；手机端变更自动 pull 且不回环', async (t) => {
  const dir = tempDir(t);
  const cloud = await startCloud(t, dir);
  const desktopDb = openDatabase(join(dir, 'desktop.db'));
  migrateDatabase(desktopDb);
  seedDesktop(desktopDb, SMALL_ISSUES, SMALL_COMMENTS);
  const manager = await cloudManager(cloud);
  const desktop = buildApp({ env: desktopEnv(dir, cloud.base), auth: { cloudSession: manager } });
  t.after(async () => {
    await desktop.close();
    await cloud.app.close();
    closeDatabase(desktopDb);
    closeDatabase(cloud.db);
  });
  await desktop.ready();
  await waitFor(() => count(cloud.db, 'issues') === SMALL_ISSUES, '首轮全量同步完成');

  const headers = { 'x-daex-token': DESKTOP_TOKEN, 'content-type': 'application/json' };
  const created = await desktop.inject({
    method: 'POST',
    url: '/api/issues',
    headers,
    payload: { teamId: 'team-local', title: '自动推送的新事项', description: '无需点同步' },
  });
  assert.ok([200, 201].includes(created.statusCode), created.body);
  const localIssue = created.json() as { id: string; version: number };
  await waitFor(
    () =>
      Boolean(
        cloud.db.sqlite.prepare("SELECT 1 FROM issues WHERE title = '自动推送的新事项'").get(),
      ),
    '本地新建事项自动推送',
  );

  const updated = await desktop.inject({
    method: 'PATCH',
    url: `/api/issues/${localIssue.id}`,
    headers,
    payload: { version: localIssue.version, state: 'done', priority: 'high' },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  await waitFor(() => {
    const row = cloud.db.sqlite
      .prepare("SELECT state, priority FROM issues WHERE title = '自动推送的新事项'")
      .get() as { state: string; priority: string } | undefined;
    return row?.state === 'done' && row.priority === 'high';
  }, '本地更新自动推送');

  const comment = await desktop.inject({
    method: 'POST',
    url: `/api/issues/${localIssue.id}/comments`,
    headers,
    payload: { body: '桌面端自动评论' },
  });
  assert.ok([200, 201].includes(comment.statusCode), comment.body);
  await waitFor(
    () =>
      Boolean(
        cloud.db.sqlite.prepare("SELECT 1 FROM comments WHERE body = '桌面端自动评论'").get(),
      ),
    '本地评论自动推送',
  );

  // 手机端：云端直接新建事项 / 改状态 / 发评论；桌面必须在几秒内自动拉取。
  const cloudTeam = cloud.db.sqlite.prepare('SELECT id FROM teams LIMIT 1').get() as {
    id: string;
  };
  const authHeaders = {
    authorization: `Bearer ${cloud.accessToken}`,
    'x-daex-token': 'cloud-local-token',
    'x-daex-team': cloudTeam.id,
    'content-type': 'application/json',
  };
  const phoneIssue = await cloud.app.inject({
    method: 'POST',
    url: '/api/issues',
    headers: authHeaders,
    payload: { teamId: cloudTeam.id, title: '手机端新建的事项', state: 'todo' },
  });
  assert.ok([200, 201].includes(phoneIssue.statusCode), phoneIssue.body);
  const phone = phoneIssue.json() as { id: string; version: number };
  await waitFor(
    () =>
      Boolean(
        desktopDb.sqlite.prepare("SELECT 1 FROM issues WHERE title = '手机端新建的事项'").get(),
      ),
    '手机端新事项落库桌面',
  );
  const phoneLocal = desktopDb.sqlite
    .prepare("SELECT id, version FROM issues WHERE title = '手机端新建的事项'")
    .get() as { id: string; version: number };

  const phoneUpdate = await cloud.app.inject({
    method: 'PATCH',
    url: `/api/issues/${phone.id}`,
    headers: authHeaders,
    payload: { version: phone.version, state: 'in_progress' },
  });
  assert.equal(phoneUpdate.statusCode, 200, phoneUpdate.body);
  await waitFor(() => {
    const row = desktopDb.sqlite
      .prepare('SELECT state FROM issues WHERE id = ?')
      .get(phoneLocal.id) as { state: string } | undefined;
    return row?.state === 'in_progress';
  }, '手机端状态更新落库桌面');

  const phoneComment = await cloud.app.inject({
    method: 'POST',
    url: `/api/issues/${phone.id}/comments`,
    headers: authHeaders,
    payload: { body: '手机端评论' },
  });
  assert.ok([200, 201].includes(phoneComment.statusCode), phoneComment.body);
  await waitFor(
    () =>
      Boolean(desktopDb.sqlite.prepare("SELECT 1 FROM comments WHERE body = '手机端评论'").get()),
    '手机端评论落库桌面',
  );

  // 防回环：拉取回写不得新增本地 sync_changes，也不得在云端产生重复。
  await new Promise((done) => setTimeout(done, 300));
  const desktopEvents = count(desktopDb, 'sync_changes');
  const cloudIssueCount = count(cloud.db, 'issues');
  await new Promise((done) => setTimeout(done, 500));
  assert.equal(count(desktopDb, 'sync_changes'), desktopEvents, 'pull 回写不得新增本地事件');
  assert.equal(count(cloud.db, 'issues'), cloudIssueCount, 'pull 回写不得在云端重复建事项');
  assert.equal(
    count(cloud.db, 'comments'),
    SMALL_COMMENTS + 2,
    '评论不得回环重复（存量 + 桌面 + 手机）',
  );
});

test('TAN-11178：401 自动刷新 JWT、断网 5xx 指数退避后恢复', async (t) => {
  const dir = tempDir(t);
  const cloud = await startCloud(t, dir);
  const desktopDb = openDatabase(join(dir, 'desktop.db'));
  migrateDatabase(desktopDb);
  seedDesktop(desktopDb, SMALL_ISSUES, SMALL_COMMENTS);

  const refreshCalls: string[] = [];
  let applyFailures = 3;
  const flakyFetch: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/api/auth/refresh')) refreshCalls.push(url);
    if (url.includes('/api/sync/import/apply') && applyFailures > 0) {
      applyFailures -= 1;
      throw new TypeError('ECONNRESET');
    }
    return fetch(input, init);
  };
  const refreshPayload = verifyToken(cloud.refreshToken, SECRET, 'refresh');
  const expiredAccess = signToken(
    {
      userId: refreshPayload.sub,
      sessionId: refreshPayload.sid,
      type: 'access',
      ttlSeconds: 1,
    },
    SECRET,
    Date.now() - 60_000,
  );
  const bridge = new MemoryCloudSessionBridge();
  const manager = new CloudTokenManager({
    centralBase: cloud.base,
    bridge,
    fetchImpl: flakyFetch,
  });
  // expiresAt 故意给未来值：让第一次请求真的拿到 401 TOKEN_EXPIRED，而不是预刷新。
  await manager.saveFromCentral({
    accessToken: expiredAccess,
    refreshToken: cloud.refreshToken,
    expiresIn: 900,
  });
  const desktop = buildApp({
    env: desktopEnv(dir, cloud.base, { DAEX_SYNC_RETRY_BASE_MS: '20' }),
    auth: { cloudSession: manager },
  });
  t.after(async () => {
    await desktop.close();
    await cloud.app.close();
    closeDatabase(desktopDb);
    closeDatabase(cloud.db);
  });
  await desktop.ready();

  await waitFor(
    () =>
      count(cloud.db, 'issues') === SMALL_ISSUES && count(cloud.db, 'comments') === SMALL_COMMENTS,
    '刷新 JWT 并重试后完成全量同步',
  );
  await waitFor(async () => {
    const status = await desktop.inject({
      method: 'GET',
      url: '/api/sync/status',
      headers: { 'x-daex-token': DESKTOP_TOKEN },
    });
    return (status.json() as { status: { lastError: string | null } }).status.lastError === null;
  }, '退避重试成功后清空错误');
  assert.ok(refreshCalls.length >= 1, '收到 401 后必须调用 TAN-11176 刷新接口');
  const status = await desktop.inject({
    method: 'GET',
    url: '/api/sync/status',
    headers: { 'x-daex-token': DESKTOP_TOKEN },
  });
  const body = status.json() as {
    status: { reauthRequired: boolean; lastError: string | null; synced: number };
  };
  assert.equal(body.status.reauthRequired, false);
  assert.equal(body.status.lastError, null);
});

test('TAN-11178：同字段冲突保留本地/采用云端，均不静默覆盖', async (t) => {
  const dir = tempDir(t);
  const cloud = await startCloud(t, dir);
  const desktopDb = openDatabase(join(dir, 'desktop.db'));
  migrateDatabase(desktopDb);
  seedDesktop(desktopDb, SMALL_ISSUES, SMALL_COMMENTS);
  const manager = await cloudManager(cloud);
  const desktop = buildApp({
    env: desktopEnv(dir, cloud.base, {
      DAEX_SYNC_POLL_MS: '60000',
      DAEX_SYNC_DEBOUNCE_MS: '60000',
    }),
    auth: { cloudSession: manager },
  });
  t.after(async () => {
    await desktop.close();
    await cloud.app.close();
    closeDatabase(desktopDb);
    closeDatabase(cloud.db);
  });
  await desktop.ready();
  await waitFor(() => count(cloud.db, 'issues') === SMALL_ISSUES, '全量同步完成');
  await waitFor(async () => {
    const status = await desktop.inject({
      method: 'GET',
      url: '/api/sync/status',
      headers: { 'x-daex-token': DESKTOP_TOKEN },
    });
    const body = status.json() as { status: { running: boolean; pending: number } };
    return !body.status.running && body.status.pending === 0;
  }, '首轮同步空闲');

  const cloudTeam = cloud.db.sqlite.prepare('SELECT id FROM teams LIMIT 1').get() as {
    id: string;
  };
  const authHeaders = {
    authorization: `Bearer ${cloud.accessToken}`,
    'x-daex-token': 'cloud-local-token',
    'x-daex-team': cloudTeam.id,
    'content-type': 'application/json',
  };
  const cloudIssueId = mappedCloudId(cloud.db, 'issue-0001');
  const phoneEdit = await cloud.app.inject({
    method: 'PATCH',
    url: `/api/issues/${cloudIssueId}`,
    headers: authHeaders,
    payload: { version: 1, state: 'done' },
  });
  assert.equal(phoneEdit.statusCode, 200, phoneEdit.body);

  // 手机更新先到云端，本地随后离线编辑同字段；手动 tick 必须先 pull 再 push。
  const localEdit = await desktop.inject({
    method: 'PATCH',
    url: '/api/issues/issue-0001',
    headers: { 'x-daex-token': DESKTOP_TOKEN, 'content-type': 'application/json' },
    payload: { version: 1, state: 'in_progress' },
  });
  assert.equal(localEdit.statusCode, 200, localEdit.body);
  await desktop.inject({
    method: 'POST',
    url: '/api/sync/now',
    headers: { 'x-daex-token': DESKTOP_TOKEN },
  });
  await waitFor(async () => {
    const conflicts = await desktop.inject({
      method: 'GET',
      url: '/api/sync/conflicts',
      headers: { 'x-daex-token': DESKTOP_TOKEN },
    });
    return (conflicts.json() as { items: unknown[] }).items.length > 0;
  }, '冲突进入待裁决队列');
  const desktopState = desktopDb.sqlite
    .prepare('SELECT state FROM issues WHERE id = ?')
    .get('issue-0001') as { state: string };
  assert.equal(desktopState.state, 'in_progress', '冲突未裁决前本地值不能被静默覆盖');
  const cloudState = cloud.db.sqlite
    .prepare('SELECT state FROM issues WHERE id = ?')
    .get(cloudIssueId) as { state: string };
  assert.equal(cloudState.state, 'done', '冲突未裁决前不得自动推送覆盖云端');

  const conflictsBody = (
    await desktop.inject({
      method: 'GET',
      url: '/api/sync/conflicts',
      headers: { 'x-daex-token': DESKTOP_TOKEN },
    })
  ).json() as { items: Array<{ id: string; field: string }> };
  const conflict = conflictsBody.items.find((item) => item.field === 'state');
  assert.ok(conflict, '必须记录 state 字段冲突');
  const resolved = await desktop.inject({
    method: 'POST',
    url: `/api/sync/conflicts/${conflict!.id}/resolve`,
    headers: { 'x-daex-token': DESKTOP_TOKEN, 'content-type': 'application/json' },
    payload: { choice: 'local' },
  });
  assert.equal(resolved.statusCode, 200, resolved.body);
  await desktop.inject({
    method: 'POST',
    url: '/api/sync/now',
    headers: { 'x-daex-token': DESKTOP_TOKEN },
  });
  await waitFor(() => {
    const row = cloud.db.sqlite
      .prepare('SELECT state FROM issues WHERE id = ?')
      .get(cloudIssueId) as { state: string } | undefined;
    return row?.state === 'in_progress';
  }, '保留本地后云端接受本地值');
  assert.equal(
    (
      desktopDb.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get('issue-0001') as {
        state: string;
      }
    ).state,
    'in_progress',
  );

  // 第二个同字段冲突选择「采用云端」：本地待推送字段被撤销，云端值回写后不再回环。
  await waitFor(() => {
    const row = cloud.db.sqlite
      .prepare('SELECT state FROM issues WHERE id = ?')
      .get(cloudIssueId) as { state: string } | undefined;
    return row?.state === 'in_progress';
  }, '本地裁决后云端已更新');
  const cloudBefore = cloud.db.sqlite
    .prepare('SELECT version FROM issues WHERE id = ?')
    .get(cloudIssueId) as { version: number };
  const localBefore = desktopDb.sqlite
    .prepare('SELECT version FROM issues WHERE id = ?')
    .get('issue-0001') as { version: number };
  const phoneSecond = await cloud.app.inject({
    method: 'PATCH',
    url: `/api/issues/${cloudIssueId}`,
    headers: authHeaders,
    payload: { version: cloudBefore.version, state: 'done' },
  });
  assert.equal(phoneSecond.statusCode, 200, phoneSecond.body);
  const localSecond = await desktop.inject({
    method: 'PATCH',
    url: '/api/issues/issue-0001',
    headers: { 'x-daex-token': DESKTOP_TOKEN, 'content-type': 'application/json' },
    payload: { version: localBefore.version, state: 'todo' },
  });
  assert.equal(localSecond.statusCode, 200, localSecond.body);
  await desktop.inject({
    method: 'POST',
    url: '/api/sync/now',
    headers: { 'x-daex-token': DESKTOP_TOKEN },
  });
  const secondConflict = await waitFor(async () => {
    const conflicts = await desktop.inject({
      method: 'GET',
      url: '/api/sync/conflicts',
      headers: { 'x-daex-token': DESKTOP_TOKEN },
    });
    return (
      (conflicts.json() as { items: Array<{ id: string; field: string }> }).items.find(
        (item) => item.field === 'state',
      ) ?? null
    );
  }, '第二个冲突进入待裁决队列');
  const resolvedCloud = await desktop.inject({
    method: 'POST',
    url: `/api/sync/conflicts/${secondConflict!.id}/resolve`,
    headers: { 'x-daex-token': DESKTOP_TOKEN, 'content-type': 'application/json' },
    payload: { choice: 'cloud' },
  });
  assert.equal(resolvedCloud.statusCode, 200, resolvedCloud.body);
  await desktop.inject({
    method: 'POST',
    url: '/api/sync/now',
    headers: { 'x-daex-token': DESKTOP_TOKEN },
  });
  await waitFor(() => {
    const row = desktopDb.sqlite
      .prepare('SELECT state FROM issues WHERE id = ?')
      .get('issue-0001') as { state: string } | undefined;
    return row?.state === 'done';
  }, '采用云端后本地回写为 done');
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(
    (
      cloud.db.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get(cloudIssueId) as {
        state: string;
      }
    ).state,
    'done',
    '采用云端后不得回环把本地旧值推回云端',
  );
});

test('TAN-11178：未登录云端启动进入 reauth 后，重新登录保存云端 JWT 立即自动恢复全量上云', async (t) => {
  const dir = tempDir(t);
  const cloud = await startCloud(t, dir);
  const desktopDb = openDatabase(join(dir, 'desktop.db'));
  migrateDatabase(desktopDb);
  seedDesktop(desktopDb, SMALL_ISSUES, SMALL_COMMENTS);

  // 模拟全新安装或升级后尚未登录云端（安全存储无云端 JWT）。
  const bridge = new MemoryCloudSessionBridge();
  const manager = new CloudTokenManager({
    centralBase: cloud.base,
    bridge,
  });
  const desktop = buildApp({
    env: desktopEnv(dir, cloud.base, { DAEX_SYNC_POLL_MS: '60000' }),
    auth: { cloudSession: manager },
  });
  t.after(async () => {
    await desktop.close();
    await cloud.app.close();
    closeDatabase(desktopDb);
    closeDatabase(cloud.db);
  });
  await desktop.ready();

  await waitFor(async () => {
    const res = await desktop.inject({
      method: 'GET',
      url: '/api/sync/status',
      headers: { 'x-daex-token': DESKTOP_TOKEN },
    });
    const body = res.json() as { status: { state: string; reauthRequired: boolean } };
    return body.status.state === 'reauth' && body.status.reauthRequired === true;
  }, '无云端令牌时进入 reauth 状态');
  assert.equal(count(cloud.db, 'teams'), 0);

  // 用户在界面重新登录并写入云端 JWT：无需重启服务，后台自动解除 reauth 并推送全部存量。
  await manager.saveFromCentral({
    accessToken: cloud.accessToken,
    refreshToken: cloud.refreshToken,
    expiresIn: 900,
  });

  await waitFor(
    () =>
      count(cloud.db, 'teams') === 1 &&
      count(cloud.db, 'issues') === SMALL_ISSUES &&
      count(cloud.db, 'comments') === SMALL_COMMENTS,
    '重新登录后自动对齐团队并导入存量',
  );
  const after = await desktop.inject({
    method: 'GET',
    url: '/api/sync/status',
    headers: { 'x-daex-token': DESKTOP_TOKEN },
  });
  const afterBody = after.json() as {
    status: { reauthRequired: boolean; lastError: string | null; teams: Array<{ cloudTeamId: string }> };
  };
  assert.equal(afterBody.status.reauthRequired, false);
  assert.equal(afterBody.status.lastError, null);
  assert.equal(afterBody.status.teams.length, 1);
});

test('TAN-11178：云端 POST /api/teams 返回 x-daex-token 401 时展示详细错误且不误判 reauth', async (t) => {
  const dir = tempDir(t);
  const cloud = await startCloud(t, dir);
  const desktopDb = openDatabase(join(dir, 'desktop.db'));
  migrateDatabase(desktopDb);
  seedDesktop(desktopDb, SMALL_ISSUES, SMALL_COMMENTS);

  let rejectPostTeams = true;
  const legacyFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (rejectPostTeams && method === 'POST' && url.endsWith('/api/teams')) {
      return new Response(
        JSON.stringify({
          error: { code: 'UNAUTHORIZED', message: 'Missing or invalid x-daex-token' },
        }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    }
    return fetch(input, init);
  };
  const bridge = new MemoryCloudSessionBridge();
  const manager = new CloudTokenManager({
    centralBase: cloud.base,
    bridge,
    fetchImpl: legacyFetch,
  });
  await manager.saveFromCentral({
    accessToken: cloud.accessToken,
    refreshToken: cloud.refreshToken,
    expiresIn: 900,
  });

  const desktop = buildApp({
    env: desktopEnv(dir, cloud.base, { DAEX_SYNC_RETRY_BASE_MS: '20', DAEX_SYNC_POLL_MS: '50' }),
    auth: { cloudSession: manager },
  });
  t.after(async () => {
    await desktop.close();
    await cloud.app.close();
    closeDatabase(desktopDb);
    closeDatabase(cloud.db);
  });
  await desktop.ready();

  const failing = await waitFor(async () => {
    const res = await desktop.inject({
      method: 'GET',
      url: '/api/sync/status',
      headers: { 'x-daex-token': DESKTOP_TOKEN },
    });
    const body = res.json() as {
      status: { state: string; reauthRequired: boolean; lastError: string | null };
    };
    return body.status.lastError && body.status.state === 'error' ? body.status : null;
  }, '记录详细的 401 诊断信息');
  assert.equal(failing!.state, 'error');
  assert.equal(failing!.reauthRequired, false);
  assert.match(failing!.lastError ?? '', /POST \/api\/teams/);
  assert.match(failing!.lastError ?? '', /Missing or invalid x-daex-token/);

  // 模拟云端升级完成：不再要求 x-daex-token，后台退避自动恢复同步。
  rejectPostTeams = false;
  await waitFor(
    () => count(cloud.db, 'teams') === 1 && count(cloud.db, 'issues') === SMALL_ISSUES,
    '云端升级后自动恢复同步',
  );
});
