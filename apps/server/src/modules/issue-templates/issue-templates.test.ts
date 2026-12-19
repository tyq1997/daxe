import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { teams } from '../../db/schema.ts';
import { signToken } from '../auth/tokens.ts';

const AUTH = 'test-token';
const SECRET = 'issue-templates-test-secret-0123456789-abcdef';
const NOW = '2025-01-01T00:00:00.000Z';

type TeamId = 'team-a' | 'team-b';
type User = 'owner-a' | 'member-a' | 'owner-b' | 'viewer-b';
type App = ReturnType<typeof buildApp>;

interface Fixture {
  app: App;
  handle: DbHandle;
  as: (user: User, team?: TeamId | 'none') => Record<string, string>;
  asNoBody: (user: User, team?: TeamId | 'none') => Record<string, string>;
  staticAdmin: () => Record<string, string>;
}

interface TemplateView {
  id: string;
  name: string;
  teamId: string | null;
  isActive: boolean;
  isDefault: boolean;
  version: number;
  source: string;
  values: {
    title?: string;
    description?: string;
    priority?: string;
    projectId?: string | null;
    labelIds?: string[];
    customFieldValues?: Record<string, string | number | boolean | null>;
  };
  customFields: Array<{ key: string; label: string; required: boolean; type: string; options?: string[] }>;
}

interface MutationResponse {
  template: TemplateView;
  warnings: Array<{
    code: string;
    field?: string;
    recoverable: boolean;
    hint?: string;
    action?: string;
    replacedBy?: string;
  }>;
}

interface ApplicationResponse {
  values: TemplateView['values'];
  customFields: TemplateView['customFields'];
  warnings: MutationResponse['warnings'];
  errors: Array<{ field: string; message: string }>;
  canSubmit: boolean;
}

function setup(t: TestContext): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'daex-issue-templates-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.db.insert(teams).values([
    { id: 'team-a', name: 'Team A', key: 'TA' },
    { id: 'team-b', name: 'Team B', key: 'TB' },
  ]).run();

  const users: Array<[User, string]> = [
    ['owner-a', 'owner-a@example.com'],
    ['member-a', 'member-a@example.com'],
    ['owner-b', 'owner-b@example.com'],
    ['viewer-b', 'viewer-b@example.com'],
  ];
  for (const [id, email] of users) {
    handle.sqlite
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
         VALUES (?, ?, ?, 'x', ?, ?)`,
      )
      .run(id, email, id, NOW, NOW);
  }
  handle.sqlite
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES
       ('team-a','owner-a','owner',?,?),
       ('team-a','member-a','member',?,?),
       ('team-b','owner-b','owner',?,?),
       ('team-b','viewer-b','viewer',?,?)`,
    )
    .run(...Array(4).fill([NOW, NOW]).flat());

  const token = (user: User): string => {
    const sessionId = `sess-${user}-${randomUUID()}`;
    handle.sqlite
      .prepare(
        `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, user, `hash-${sessionId}`, NOW, NOW, '2030-01-01T00:00:00.000Z');
    return signToken({ userId: user, sessionId, type: 'access', ttlSeconds: 3600 }, SECRET);
  };
  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: dbPath,
      DAEX_AUTH_SECRET: SECRET,
    },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄可能延迟释放 */
    }
  });
  const authHeaders = (user: User, team: TeamId | 'none' = 'team-a'): Record<string, string> => ({
    'x-daex-token': AUTH,
    authorization: `Bearer ${token(user)}`,
    ...(team === 'none' ? {} : { 'x-daex-team': team }),
  });
  return {
    app,
    handle,
    as: (user, team = 'team-a') => ({
      ...authHeaders(user, team),
      'content-type': 'application/json',
    }),
    asNoBody: authHeaders,
    staticAdmin: () => ({ 'x-daex-token': AUTH, 'content-type': 'application/json' }),
  };
}

const customFields = [
  { key: 'severity', label: '严重程度', type: 'select', required: true, options: ['低', '中', '高'] },
  { key: 'branch', label: '分支', type: 'text', required: false },
];

async function createWorkspaceTemplate(fx: Fixture): Promise<TemplateView> {
  const res = await fx.app.inject({
    method: 'POST',
    url: '/api/issue-templates',
    headers: fx.as('owner-a'),
    payload: {
      name: '缺陷报告',
      teamId: null,
      values: {
        title: '[缺陷] ',
        description: '复现步骤：',
        priority: 'high',
        projectId: 'proj-template',
        labelIds: ['label-bug'],
        customFieldValues: { severity: '高', branch: 'main' },
      },
      customFields,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return (res.json() as MutationResponse).template;
}

async function allowCustomFields(fx: Fixture, archived: boolean): Promise<void> {
  const res = await fx.app.inject({
    method: 'PUT',
    url: '/api/teams/team-a/template-policy',
    headers: fx.as('owner-a'),
    payload: {
      allowedFields: [
        'title', 'description', 'state', 'priority', 'assigneeType', 'assigneeId',
        'labelIds', 'projectId', 'estimate', 'dueAt',
        'severity', 'release_branch', ...(archived ? [] : ['branch']),
      ],
      archivedFields: archived
        ? [{ key: 'branch', replacedBy: 'release_branch', reason: '字段改名' }]
        : [],
    },
  });
  assert.equal(res.statusCode, 200, res.body);
}

test('TAN-11012：迁移、权限、工作区/团队模板与默认值', async (t) => {
  const fx = setup(t);
  const table = fx.handle.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='issue_templates'")
    .get() as { name: string } | undefined;
  assert.equal(table?.name, 'issue_templates');

  const forbidden = await fx.app.inject({
    method: 'POST',
    url: '/api/issue-templates',
    headers: fx.as('member-a'),
    payload: { name: '成员模板', teamId: 'team-a' },
  });
  assert.equal(forbidden.statusCode, 403, forbidden.body);

  const template = await createWorkspaceTemplate(fx);
  assert.equal(template.teamId, null);
  assert.equal(template.source, 'workspace');
  assert.equal(template.version, 1);

  const setDefault = await fx.app.inject({
    method: 'POST',
    url: `/api/issue-templates/${template.id}/default`,
    headers: fx.as('owner-a'),
    payload: { version: template.version },
  });
  assert.equal(setDefault.statusCode, 200, setDefault.body);
  const defaultRes = await fx.app.inject({
    method: 'GET',
    url: '/api/issue-templates/default?teamId=team-a',
    headers: fx.asNoBody('owner-a', 'none'),
  });
  assert.equal(defaultRes.statusCode, 400, '云端读取默认模板必须带 x-daex-team');
  const defaultWithTeam = await fx.app.inject({
    method: 'GET',
    url: '/api/issue-templates/default?teamId=team-a',
    headers: fx.asNoBody('owner-a'),
  });
  assert.equal(defaultWithTeam.statusCode, 200, defaultWithTeam.body);
  assert.equal((defaultWithTeam.json() as { item: TemplateView | null }).item?.id, template.id);

  const copied = await fx.app.inject({
    method: 'POST',
    url: `/api/issue-templates/${template.id}/copy`,
    headers: fx.as('owner-b', 'team-b'),
    payload: { name: '团队 B 缺陷报告', teamId: 'team-b' },
  });
  assert.equal(copied.statusCode, 201, copied.body);
  const copiedBody = copied.json() as MutationResponse;
  assert.equal(copiedBody.template.teamId, 'team-b');
  assert.equal(copiedBody.template.isDefault, false);
  assert.ok(copiedBody.warnings.some((w) => w.code === 'FIELD_NOT_ALLOWED' && w.recoverable));

  const edited = await fx.app.inject({
    method: 'PATCH',
    url: `/api/issue-templates/${template.id}`,
    headers: fx.as('owner-a'),
    payload: { version: 2, name: '缺陷报告 v2', description: '更新说明' },
  });
  assert.equal(edited.statusCode, 200, edited.body);
  assert.equal((edited.json() as MutationResponse).template.version, 3);

  const deactivated = await fx.app.inject({
    method: 'POST',
    url: `/api/issue-templates/${template.id}/deactivate`,
    headers: fx.as('owner-a'),
    payload: { version: 3 },
  });
  assert.equal(deactivated.statusCode, 200, deactivated.body);
  assert.equal((deactivated.json() as MutationResponse).template.isActive, false);
  assert.equal((deactivated.json() as MutationResponse).template.isDefault, false);

  const crossTeam = await fx.app.inject({
    method: 'GET',
    url: `/api/issue-templates/${copiedBody.template.id}`,
    headers: fx.as('owner-a', 'team-a'),
  });
  assert.equal(crossTeam.statusCode, 404, crossTeam.body);
});

test('TAN-11012：应用模板合并项目上下文/用户编辑，校验与恢复提示', async (t) => {
  const fx = setup(t);
  const template = await createWorkspaceTemplate(fx);
  await allowCustomFields(fx, false);

  const ok = await fx.app.inject({
    method: 'POST',
    url: `/api/issue-templates/${template.id}/apply`,
    headers: fx.as('owner-a'),
    payload: {
      teamId: 'team-a',
      projectContext: { projectId: 'proj-context', priority: 'urgent' },
      current: { title: '用户已改标题', priority: 'low' },
      editedFields: ['title', 'priority'],
    },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  const applied = ok.json() as ApplicationResponse;
  assert.equal(applied.values.title, '用户已改标题');
  assert.equal(applied.values.priority, 'low');
  assert.equal(applied.values.projectId, 'proj-context');
  assert.equal(applied.values.customFieldValues?.severity, '高');
  assert.equal(applied.canSubmit, true);
  assert.deepEqual(applied.errors, []);

  const invalid = await fx.app.inject({
    method: 'POST',
    url: `/api/issue-templates/${template.id}/apply`,
    headers: fx.as('owner-a'),
    payload: {
      teamId: 'team-a',
      current: { customFieldValues: { severity: '极高' } },
      editedFields: ['custom:severity'],
    },
  });
  assert.equal(invalid.statusCode, 200, invalid.body);
  const invalidBody = invalid.json() as ApplicationResponse;
  assert.equal(invalidBody.canSubmit, false);
  assert.ok(invalidBody.errors.some((error) => error.message.includes('下拉选项')));

  await allowCustomFields(fx, true);
  const archived = await fx.app.inject({
    method: 'POST',
    url: `/api/issue-templates/${template.id}/apply`,
    headers: fx.as('owner-a'),
    payload: { teamId: 'team-a' },
  });
  assert.equal(archived.statusCode, 200, archived.body);
  const archivedBody = archived.json() as ApplicationResponse;
  assert.equal(archivedBody.values.customFieldValues?.branch, undefined);
  assert.ok(archivedBody.warnings.some((w) =>
    w.code === 'FIELD_ARCHIVED' && w.recoverable && w.replacedBy === 'release_branch' && w.action === 'restore-field',
  ));

  const restored = await fx.app.inject({
    method: 'POST',
    url: '/api/teams/team-a/template-fields/branch/restore',
    headers: fx.as('owner-a'),
    payload: {},
  });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.ok(
    (restored.json() as { policy: { allowedFields: string[]; archivedFields: unknown[] } })
      .policy.allowedFields.includes('branch'),
  );

  const ordinary = await fx.app.inject({
    method: 'POST',
    url: '/api/issues',
    headers: fx.as('owner-a'),
    payload: { teamId: 'team-a', title: '普通建单无回归' },
  });
  assert.equal(ordinary.statusCode, 201, ordinary.body);
  assert.equal((ordinary.json() as { title: string }).title, '普通建单无回归');
});

test('TAN-11012：跨团队模板在桌面本地模式给出可恢复提示', async (t) => {
  const fx = setup(t);
  const created = await fx.app.inject({
    method: 'POST',
    url: '/api/issue-templates',
    headers: fx.staticAdmin(),
    payload: {
      name: '团队 B 模板',
      teamId: 'team-b',
      values: { title: '跨团队模板', description: '原始说明' },
      customFields: [],
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const template = (created.json() as MutationResponse).template;
  const applied = await fx.app.inject({
    method: 'POST',
    url: `/api/issue-templates/${template.id}/apply`,
    headers: fx.staticAdmin(),
    payload: { teamId: 'team-a' },
  });
  assert.equal(applied.statusCode, 200, applied.body);
  const body = applied.json() as ApplicationResponse;
  assert.ok(body.warnings.some((w) => w.code === 'TEMPLATE_TEAM_MISMATCH' && w.action === 'copy-to-team'));
  assert.equal(body.values.title, '跨团队模板');
});
