import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Mailer } from '../auth/mailer.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

/** TAN-11018：日期调整必须由服务端按团队角色校验，列表/详情同步下发可编辑标记。 */
test('TAN-11018 HTTP：日期写入权限、乐观锁与回读一致', async (t) => {
  const { buildApp } = await import('../../app.ts');
  const dir = mkdtempSync(join(tmpdir(), 'daex-proj-dates-'));
  const dbPath = join(dir, 'dates.db');
  const secret = 'project-dates-real-auth-secret-0123456789';
  const verificationTokens: string[] = [];
  const mailer: Mailer = {
    async sendPasswordReset() {},
    async sendEmailVerification(mail) { verificationTokens.push(mail.token); },
  };

  let handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite.prepare("insert into teams (id, name, key) values ('ta', 'Team A', 'TA')").run();
  handle.sqlite.prepare("insert into projects (id,name,slug,state,version) values ('alpha','Alpha','alpha','planned',1)").run();
  handle.sqlite.prepare("insert into project_teams (project_id,team_id,is_primary) values ('alpha','ta',1)").run();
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

  const authHeaders = { 'x-daex-token': 'dev-token', 'content-type': 'application/json' };
  const register = async (email: string, name: string): Promise<{ id: string; token: string }> => {
    const registered = await app.inject({
      method: 'POST', url: '/api/auth/register', headers: authHeaders,
      payload: { email, name, password: 'Passw0rd!' },
    });
    assert.equal(registered.statusCode, 201, registered.body);
    const token = verificationTokens.at(-1);
    assert.ok(token);
    await app.inject({ method: 'POST', url: '/api/auth/email/verify', headers: authHeaders, payload: { email, code: token } });
    const login = await app.inject({
      method: 'POST', url: '/api/auth/login', headers: authHeaders,
      payload: { email, password: 'Passw0rd!' },
    });
    assert.equal(login.statusCode, 200, login.body);
    const body = login.json() as { user: { id: string }; tokens: { accessToken: string } };
    return { id: body.user.id, token: body.tokens.accessToken };
  };
  const viewer = await register('dates-viewer@example.com', 'Viewer');
  const writer = await register('dates-writer@example.com', 'Writer');
  handle = openDatabase(dbPath);
  const at = new Date().toISOString();
  handle.sqlite.prepare(
    'insert into memberships (team_id,user_id,role,created_at,updated_at) values (?,?,?,?,?)',
  ).run('ta', viewer.id, 'viewer', at, at);
  handle.sqlite.prepare(
    'insert into memberships (team_id,user_id,role,created_at,updated_at) values (?,?,?,?,?)',
  ).run('ta', writer.id, 'admin', at, at);
  closeDatabase(handle);

  const as = (user: { token: string }): Record<string, string> => ({
    authorization: `Bearer ${user.token}`, 'x-daex-team': 'ta', 'x-daex-token': 'dev-token',
  });

  const viewerList = await app.inject({ method: 'GET', url: '/api/projects', headers: as(viewer) });
  assert.equal(viewerList.statusCode, 200, viewerList.body);
  assert.equal((viewerList.json() as Array<{ canEditDates: boolean }>)[0]?.canEditDates, false);
  const writerDetail = await app.inject({ method: 'GET', url: '/api/projects/alpha', headers: as(writer) });
  assert.equal((writerDetail.json() as { canEditDates: boolean }).canEditDates, true);

  const denied = await app.inject({
    method: 'PATCH', url: '/api/projects/alpha', headers: as(viewer),
    payload: { version: 1, startAt: '2026-12-01T00:00:00.000Z' },
  });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.match(denied.json().error.message, /权限/);

  const saved = await app.inject({
    method: 'PATCH', url: '/api/projects/alpha', headers: as(writer),
    payload: {
      version: 1,
      startAt: '2026-12-01T00:00:00.000Z',
      targetAt: '2026-12-05T00:00:00.000Z',
    },
  });
  assert.equal(saved.statusCode, 200, saved.body);
  const body = saved.json() as { startAt: string; targetAt: string; version: number };
  assert.equal(body.startAt, '2026-12-01T00:00:00.000Z');
  assert.equal(body.targetAt, '2026-12-05T00:00:00.000Z');
  assert.equal(body.version, 2);

  const stale = await app.inject({
    method: 'PATCH', url: '/api/projects/alpha', headers: as(writer),
    payload: { version: 1, targetAt: '2026-12-06T00:00:00.000Z' },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.match(stale.json().error.message, /版本冲突/);

  const reread = await app.inject({ method: 'GET', url: '/api/projects/alpha', headers: as(writer) });
  const rereadBody = reread.json() as { startAt: string; targetAt: string; version: number };
  assert.deepEqual(
    { startAt: rereadBody.startAt, targetAt: rereadBody.targetAt, version: rereadBody.version },
    { startAt: body.startAt, targetAt: body.targetAt, version: body.version },
  );
});
