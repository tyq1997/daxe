import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';
import { IssueService } from './service.ts';

const AUTH = 'triage-token';
const SECRET = 't'.repeat(40);
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };
const NOW = '2026-01-01T00:00:00.000Z';

interface Ctx {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  token: Record<string, string>;
  dir: string;
  dbPath: string;
}

async function setup(t: TestContext): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-triage-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const sql = handle.sqlite;
  // 两个团队：只有 team-1 开启分诊，验证「双团队独立配置」。
  sql.prepare(
    `INSERT INTO teams (id,name,key,triage_enabled,created_at,updated_at)
     VALUES ('team-1','One','ONE',1,?,?),
            ('team-2','Two','TWO',0,?,?)`,
  ).run(NOW, NOW, NOW, NOW);
  for (const [id, team, identifier] of [
    ['issue-1', 'team-1', 'ONE-1'],
    ['issue-2', 'team-2', 'TWO-1'],
    ['issue-dup', 'team-1', 'ONE-2'],
  ] as const) {
    sql
      .prepare(
        `INSERT INTO issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,created_at,updated_at,version)
         VALUES (?,?, 'T','todo','medium','user','u-owner',?,?,?,1)`,
      )
      .run(id, identifier, team, NOW, NOW);
  }

  const auth = new AuthService(handle, { secret: SECRET });
  const token: Record<string, string> = {};
  const users: Array<[string, 'viewer' | 'member' | 'admin' | 'owner', string]> = [
    ['viewer', 'viewer', 'team-1'],
    ['member', 'member', 'team-1'],
    ['admin', 'admin', 'team-1'],
    ['owner', 'owner', 'team-1'],
    ['other-admin', 'admin', 'team-2'],
  ];
  for (const [label, role, team] of users) {
    const registered = await auth.register({
      email: `${label}@example.com`,
      password: 'password-123',
      name: label,
    });
    sql.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(registered.user.id);
    token[label] = (await auth.login({ email: `${label}@example.com`, password: 'password-123' })).tokens.accessToken;
    sql
      .prepare('INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)')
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
  return { app, handle, token, dir, dbPath };
}

function triagePost(
  app: ReturnType<typeof buildApp>,
  issueId: string,
  body: Record<string, unknown>,
  token?: string,
  team?: string,
) {
  return app.inject({
    method: 'POST',
    url: `/api/issues/${issueId}/triage`,
    headers: {
      ...headers,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(team ? { 'x-daex-team': team } : {}),
    },
    payload: body,
  });
}

// ---------- service 层：动作、事务一致性、原因、版本、重复关系 ----------

test('service：入队 → 接受（带状态/优先级/原因）→ 活动同事务记录', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-triage-svc-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  t.after(() => {
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* ignore */
    }
  });
  migrateDatabase(handle);
  handle.sqlite
    .prepare(
      `INSERT INTO teams (id,name,key,triage_enabled) VALUES ('team-1','One','ONE',1)`,
    )
    .run();
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,version)
       VALUES ('issue-1','ONE-1','T','todo','low','user','u1','team-1',1)`,
    )
    .run();

  const service = new IssueService(handle);
  const actor = { type: 'user' as const, id: 'u-admin' };

  const enqueued = service.triage(
    'issue-1',
    { version: 1, action: 'enqueue', source: 'inbox', reason: '来自收件箱' },
    actor,
  );
  assert.equal(enqueued.triageState, 'pending');
  assert.equal(enqueued.triageSource, 'inbox');
  assert.equal(enqueued.version, 2);

  const accepted = service.triage(
    'issue-1',
    {
      version: 2,
      action: 'accept',
      reason: '确认有效',
      state: 'in_progress',
      priority: 'high',
    },
    actor,
  );
  assert.equal(accepted.triageState, 'accepted');
  assert.equal(accepted.state, 'in_progress');
  assert.equal(accepted.priority, 'high');
  assert.equal(accepted.triageReason, '确认有效');
  assert.equal(accepted.version, 3);

  const activities = handle.sqlite
    .prepare("SELECT kind, changes, metadata FROM activities WHERE issue_id = 'issue-1' ORDER BY created_at, id")
    .all() as Array<{ kind: string; changes: string; metadata: string }>;
  assert.ok(activities.some((a) => a.kind === 'issue.triage_enqueue'));
  const accept = activities.find((a) => a.kind === 'issue.triage_accept');
  assert.ok(accept, '应记录接受活动');
  assert.equal(JSON.parse(accept!.metadata).reason, '确认有效');
  assert.equal(JSON.parse(accept!.metadata).action, 'accept');
  assert.ok(activities.some((a) => a.kind === 'issue.state_changed' && JSON.parse(a.metadata).via === 'triage'));
});

test('service：标记重复建立 duplicate 关系（CHECK 已放宽）；跨团队原事项拒绝', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-triage-dup-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  t.after(() => {
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* ignore */
    }
  });
  migrateDatabase(handle);
  handle.sqlite
    .prepare(
      `INSERT INTO teams (id,name,key,triage_enabled) VALUES ('team-1','One','ONE',1),('team-2','Two','TWO',1)`,
    )
    .run();
  for (const [id, team] of [
    ['issue-1', 'team-1'],
    ['issue-dup', 'team-1'],
    ['issue-other', 'team-2'],
  ] as const) {
    handle.sqlite
      .prepare(
        `INSERT INTO issues (id,identifier,title,state,creator_type,creator_id,team_id,version)
         VALUES (?,?, 'T','todo','user','u1',?,1)`,
      )
      .run(id, id.toUpperCase(), team);
  }

  const service = new IssueService(handle);
  const actor = { type: 'user' as const, id: 'u-admin' };
  const result = service.triage(
    'issue-1',
    { version: 1, action: 'duplicate', reason: '与 ONE-2 重复', duplicateOfId: 'issue-dup' },
    actor,
  );
  assert.equal(result.triageState, 'duplicate');
  const relations = service.listRelations('issue-1');
  assert.ok(relations.some((r) => r.type === 'duplicate' && r.relatedIssueId === 'issue-dup'));

  assert.throws(
    () =>
      service.triage(
        'issue-1',
        { version: 2, action: 'duplicate', duplicateOfId: 'issue-other' },
        actor,
      ),
    /跨团队|不存在/,
  );
});

test('service：团队未开启分诊时拒绝；版本冲突拒绝', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-triage-off-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  t.after(() => {
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* ignore */
    }
  });
  migrateDatabase(handle);
  handle.sqlite.prepare("INSERT INTO teams (id,name,key,triage_enabled) VALUES ('team-2','Two','TWO',0)").run();
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id,identifier,title,state,creator_type,creator_id,team_id,version)
       VALUES ('issue-2','TWO-1','T','todo','user','u1','team-2',1)`,
    )
    .run();
  const service = new IssueService(handle);
  const actor = { type: 'user' as const, id: 'u-admin' };
  assert.throws(
    () => service.triage('issue-2', { version: 1, action: 'enqueue' }, actor),
    /未启用分诊/,
  );
  // 开一个启用团队，验证版本冲突。
  handle.sqlite.prepare("UPDATE teams SET triage_enabled = 1 WHERE id = 'team-2'").run();
  assert.throws(
    () => service.triage('issue-2', { version: 99, action: 'enqueue' }, actor),
    /版本冲突/,
  );
});

// ---------- HTTP 层：权限与团队隔离 ----------

test('HTTP：viewer/member 无权分诊 403；admin 可处理；跨团队 404', async (t) => {
  const { app, token } = await setup(t);

  const deniedViewer = await triagePost(
    app,
    'issue-1',
    { version: 1, action: 'enqueue', source: 'manual' },
    token['viewer'],
    'team-1',
  );
  assert.equal(deniedViewer.statusCode, 403, deniedViewer.body);

  const deniedMember = await triagePost(
    app,
    'issue-1',
    { version: 1, action: 'enqueue', source: 'manual' },
    token['member'],
    'team-1',
  );
  assert.equal(deniedMember.statusCode, 403, deniedMember.body);

  const allowed = await triagePost(
    app,
    'issue-1',
    { version: 1, action: 'enqueue', source: 'inbox', reason: '测试' },
    token['admin'],
    'team-1',
  );
  assert.equal(allowed.statusCode, 200, allowed.body);
  assert.equal(allowed.json().triageState, 'pending');

  // team-2 未开启分诊，且 other-admin 是 team-2 成员 → 跨团队访问 team-1 issue 应 404。
  const cross = await triagePost(
    app,
    'issue-1',
    { version: 1, action: 'enqueue' },
    token['other-admin'],
    'team-2',
  );
  assert.equal(cross.statusCode, 404, cross.body);
});

test('HTTP：双团队独立开关 —— team-2 关闭时其 admin 分诊被拒', async (t) => {
  const { app, token } = await setup(t);
  const res = await triagePost(
    app,
    'issue-2',
    { version: 1, action: 'enqueue', source: 'manual' },
    token['other-admin'],
    'team-2',
  );
  assert.equal(res.statusCode, 400, res.body);
  assert.match(res.json().error.message, /未启用分诊/);
});

test('HTTP：团队设置开关仅 owner/admin 可改，member 被拒', async (t) => {
  const { app, token } = await setup(t);
  const member = await app.inject({
    method: 'PATCH',
    url: '/api/teams/team-2/settings',
    headers: { ...headers, authorization: `Bearer ${token['other-admin']}` },
    payload: { triageEnabled: true },
  });
  // other-admin 是 team-2 的 admin，应有权限。
  assert.equal(member.statusCode, 200, member.body);
  assert.equal(member.json().triageEnabled, true);

  const viewer = await app.inject({
    method: 'PATCH',
    url: '/api/teams/team-1/settings',
    headers: { ...headers, authorization: `Bearer ${token['viewer']}` },
    payload: { triageEnabled: false },
  });
  assert.equal(viewer.statusCode, 403, viewer.body);
});

test('service：分诊结果通知事项创建者（user 且非操作者）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-triage-notify-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  t.after(() => {
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* ignore */
    }
  });
  migrateDatabase(handle);
  handle.sqlite.prepare("INSERT INTO teams (id,name,key,triage_enabled) VALUES ('team-1','One','ONE',1)").run();
  handle.sqlite
    .prepare(
      `INSERT INTO users (id,email,name,password_hash,created_at,updated_at)
       VALUES ('creator','creator@example.com','Creator','hash','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`,
    )
    .run();
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id,identifier,title,state,creator_type,creator_id,team_id,version)
       VALUES ('issue-1','ONE-1','T','todo','user','creator','team-1',1)`,
    )
    .run();
  const service = new IssueService(handle);
  service.triage(
    'issue-1',
    { version: 1, action: 'reject', reason: '重复提交' },
    { type: 'user', id: 'admin-1' },
  );
  const inbox = handle.sqlite
    .prepare("SELECT kind FROM inbox_items WHERE user_id = 'creator' AND issue_id = 'issue-1'")
    .all() as Array<{ kind: string }>;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0]?.kind, 'triage_reject');
});

// ---------- 创建入队与团队开关一致性 ----------

test('service：关闭分诊的团队 —— 普通创建成功且不入队，带来源创建被拒', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-triage-create-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  t.after(() => {
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });
  migrateDatabase(handle);
  // team-1 关闭分诊，team-2 开启，验证独立配置。
  handle.sqlite
    .prepare(
      `INSERT INTO teams (id,name,key,triage_enabled) VALUES
       ('team-1','One','ONE',0), ('team-2','Two','TWO',1)`,
    )
    .run();
  const service = new IssueService(handle);

  // 1) 关闭分诊的团队：普通创建（无来源）仍然成功，且 triageState 为 null。
  const plain = service.create({ teamId: 'team-1', title: '普通事项' });
  assert.equal(plain.triageState, null);
  assert.equal(plain.triageSource, null);
  const activities = handle.sqlite
    .prepare(`SELECT kind FROM activities WHERE issue_id = ?`)
    .all(plain.id) as Array<{ kind: string }>;
  assert.equal(activities.some((row) => row.kind === 'issue.triage_enqueue'), false);

  // 2) 关闭分诊的团队：带来源创建必须被拒，与手动 enqueue 规则一致。
  assert.throws(
    () => service.create({ teamId: 'team-1', title: '入队事项', triageSource: 'inbox' }),
    (error: unknown) => {
      const e = error as { code?: string; message?: string };
      return e.code === 'VALIDATION_ERROR' && /未启用分诊/.test(e.message ?? '');
    },
  );
  const count = (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM issues').get() as { n: number }).n;
  assert.equal(count, 1, '被拒的创建不得留下任何事项');

  // 3) 开启分诊的团队：带来源创建仍可入队（回归保护）。
  const queued = service.create({ teamId: 'team-2', title: '收件箱事项', triageSource: 'inbox' });
  assert.equal(queued.triageState, 'pending');
  assert.equal(queued.triageSource, 'inbox');
  // 入队后立即可接受，不出现「先入队再报未启用」的不一致。
  const accepted = service.triage(
    queued.id,
    { version: queued.version, action: 'accept', reason: '确认有效' },
    { type: 'user', id: 'admin-2' },
  );
  assert.equal(accepted.triageState, 'accepted');
});
