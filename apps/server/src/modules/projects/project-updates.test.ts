import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Mailer } from '../auth/mailer.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

/** TAN-11020：三种角色对项目状态更新的真实 HTTP 权限与失败反馈。 */
test('TAN-11020：成员可发布、只读被拒、撤销保留历史且健康度同步', async (t) => {
  const { buildApp } = await import('../../app.ts');
  const dir = mkdtempSync(join(tmpdir(), 'daex-project-updates-'));
  const dbPath = join(dir, 'updates.db');
  const secret = 'project-updates-real-auth-secret-0123456789';
  const tokens: string[] = [];
  const mailer: Mailer = {
    async sendPasswordReset() {},
    async sendEmailVerification(mail) { tokens.push(mail.token); },
  };

  let handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite.prepare("insert into teams (id, name, key) values ('ta', 'Team A', 'TA')").run();
  handle.sqlite
    .prepare("insert into projects (id, name, slug, state, health, team_id, version) values ('p1', 'P1', 'p1', 'in_progress', 'on_track', 'ta', 1)")
    .run();
  handle.sqlite.prepare("insert into project_teams (project_id, team_id, is_primary) values ('p1', 'ta', 1)").run();
  closeDatabase(handle);

  const app = buildApp({
    env: { AUTH_TOKEN: 'dev-token', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath, DAEX_AUTH_SECRET: secret },
    auth: {
      secret,
      mailer,
      rateLimits: {
        register: { limit: 100, windowMs: 60_000 },
        'verify-email': { limit: 100, windowMs: 60_000 },
        login: { limit: 100, windowMs: 60_000 },
      },
    },
  });
  t.after(async () => { await app.close(); });

  const baseHeaders = { 'x-daex-token': 'dev-token', 'content-type': 'application/json' };
  const register = async (email: string, name: string): Promise<{ id: string; token: string }> => {
    const created = await app.inject({
      method: 'POST', url: '/api/auth/register', headers: baseHeaders,
      payload: { email, name, password: 'Passw0rd!' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const verified = await app.inject({
      method: 'POST', url: '/api/auth/email/verify', headers: baseHeaders,
      payload: { email, code: tokens.at(-1) },
    });
    assert.equal(verified.statusCode, 200, verified.body);
    const logged = await app.inject({
      method: 'POST', url: '/api/auth/login', headers: baseHeaders,
      payload: { email, password: 'Passw0rd!' },
    });
    assert.equal(logged.statusCode, 200, logged.body);
    const body = logged.json() as { user: { id: string }; tokens: { accessToken: string } };
    return { id: body.user.id, token: body.tokens.accessToken };
  };
  const editor = await register('updates-editor@example.com', '编辑者');
  const member = await register('updates-member@example.com', '普通成员');
  const viewer = await register('updates-viewer@example.com', '只读用户');
  const other = await register('updates-other@example.com', '另一成员');

  handle = openDatabase(dbPath);
  const membership = handle.sqlite.prepare(
    'insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)',
  );
  const at = new Date().toISOString();
  membership.run('ta', editor.id, 'admin', at, at);
  membership.run('ta', member.id, 'member', at, at);
  membership.run('ta', viewer.id, 'viewer', at, at);
  membership.run('ta', other.id, 'member', at, at);
  handle.sqlite
    .prepare('insert into project_members (project_id, user_id, created_at) values (?, ?, ?)')
    .run('p1', member.id, at);
  closeDatabase(handle);

  const as = (user: { token: string }): Record<string, string> => ({
    authorization: `Bearer ${user.token}`,
    'x-daex-team': 'ta',
    'x-daex-token': 'dev-token',
    'content-type': 'application/json',
  });

  const denied = await app.inject({
    method: 'POST', url: '/api/projects/p1/updates', headers: as(viewer),
    payload: { body: '只读用户不应发布', health: 'at_risk' },
  });
  assert.equal(denied.statusCode, 403, denied.body);

  const published = await app.inject({
    method: 'POST', url: '/api/projects/p1/updates', headers: as(member),
    payload: { body: '普通成员发布更新', health: 'at_risk' },
  });
  assert.equal(published.statusCode, 201, published.body);
  const created = published.json() as { id: string; authorName: string; health: string; selectedRecipientIds: string[] };
  assert.equal(created.authorName, '普通成员');
  assert.equal(created.health, 'at_risk');
  assert.deepEqual(created.selectedRecipientIds, [], '只有作者一人时没有选定通知对象');

  const detail = await app.inject({ method: 'GET', url: '/api/projects/p1', headers: as(member) });
  assert.equal(detail.statusCode, 200, detail.body);
  assert.equal((detail.json() as { health: string }).health, 'at_risk', '列表/详情同源字段已同步');

  const foreignEdit = await app.inject({
    method: 'PATCH', url: `/api/projects/p1/updates/${created.id}`, headers: as(other),
    payload: { version: 1, body: '成员改他人更新' },
  });
  assert.equal(foreignEdit.statusCode, 403, foreignEdit.body);

  const adminEdit = await app.inject({
    method: 'PATCH', url: `/api/projects/p1/updates/${created.id}`, headers: as(editor),
    payload: { version: 1, body: '编辑者更正', health: 'off_track' },
  });
  assert.equal(adminEdit.statusCode, 200, adminEdit.body);
  const edited = adminEdit.json() as { id: string; kind: string; supersedesId: string };
  assert.equal(edited.kind, 'update_edited');
  assert.equal(edited.supersedesId, created.id);

  const revoked = await app.inject({
    method: 'POST', url: `/api/projects/p1/updates/${edited.id}/revoke`, headers: as(editor),
    payload: { version: 1, reason: '撤销更正' },
  });
  assert.equal(revoked.statusCode, 200, revoked.body);

  const timeline = await app.inject({ method: 'GET', url: '/api/projects/p1/updates', headers: as(viewer) });
  assert.equal(timeline.statusCode, 200, timeline.body);
  const items = (timeline.json() as { items: Array<{ kind: string; editable: boolean }> }).items;
  assert.deepEqual(items.map((item) => item.kind).sort(), ['update', 'update_edited', 'update_revoked']);
  assert.equal(items.find((item) => item.kind === 'update')?.editable, false, '只读用户看到的历史不可编辑');

  const after = await app.inject({ method: 'GET', url: '/api/projects/p1', headers: as(viewer) });
  assert.equal((after.json() as { health: string }).health, 'at_risk', '撤销后回退到原更新健康度');

  // TAN-11020 返修：只保存选定通知对象，不写 inbox_items（无投递回执）。
  handle = openDatabase(dbPath);
  handle.sqlite.prepare('UPDATE projects SET lead_id = ? WHERE id = ?').run(editor.id, 'p1');
  for (const userId of [editor.id, other.id]) {
    handle.sqlite
      .prepare('INSERT OR IGNORE INTO project_members (project_id, user_id, created_at) VALUES (?, ?, ?)')
      .run('p1', userId, new Date().toISOString());
  }
  closeDatabase(handle);

  const withRecipients = await app.inject({
    method: 'POST', url: '/api/projects/p1/updates', headers: as(member),
    payload: { body: '选择通知对象', health: 'on_track' },
  });
  assert.equal(withRecipients.statusCode, 201, withRecipients.body);
  const selected = (withRecipients.json() as { selectedRecipientIds: string[] }).selectedRecipientIds;
  assert.deepEqual([...selected].sort(), [editor.id, other.id].sort(), '选定负责人与项目成员，排除作者');

  const withoutRecipients = await app.inject({
    method: 'POST', url: '/api/projects/p1/updates', headers: as(member),
    payload: { body: '不选通知对象', health: 'on_track', notify: false },
  });
  assert.equal(withoutRecipients.statusCode, 201, withoutRecipients.body);
  assert.deepEqual(
    (withoutRecipients.json() as { selectedRecipientIds: string[] }).selectedRecipientIds,
    [],
    'notify:false 保存空列表',
  );

  const beforeFailure = await app.inject({ method: 'GET', url: '/api/projects/p1/updates', headers: as(member) });
  const countBefore = (beforeFailure.json() as { items: unknown[] }).items.length;
  const failed = await app.inject({
    method: 'POST', url: '/api/projects/p1/updates', headers: as(member),
    payload: { body: '非法健康度', health: 'bogus' },
  });
  assert.equal(failed.statusCode, 400, failed.body);
  const afterFailure = await app.inject({ method: 'GET', url: '/api/projects/p1/updates', headers: as(member) });
  assert.equal((afterFailure.json() as { items: unknown[] }).items.length, countBefore, '失败不写入记录');

  handle = openDatabase(dbPath);
  const inboxCount = (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM inbox_items').get() as { count: number }).count;
  closeDatabase(handle);
  assert.equal(inboxCount, 0, '项目更新不触发站内信投递');
});
