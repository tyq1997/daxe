import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { McpAuthService } from './service.ts';

const NOW = new Date('2026-12-18T12:00:00.000Z');

function setup(t: TestContext): { handle: DbHandle; auth: McpAuthService } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-mcp-renewal-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  t.after(() => closeDatabase(handle));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-1', 'Team', 'T1')").run();
  handle.sqlite.prepare(
    `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
     VALUES ('user-1', 'user-1@example.test', 'User', 'x', ?, ?)`,
  ).run(NOW.toISOString(), NOW.toISOString());
  const auth = new McpAuthService(handle, {
    verifyUser: () => ({ userId: 'user-1', displayName: 'User' }),
    listTeams: () => [{ id: 'team-1', role: 'owner' }],
    now: () => NOW,
  });
  return { handle, auth };
}

test('TAN-11173：续期只延长有效期，不改变作用域、团队或令牌', (t) => {
  const { handle, auth } = setup(t);
  const issued = auth.issue('user-1', {
    name: 'dsh:daxe',
    scopes: ['read', 'write'],
    teamIds: ['team-1'],
    binding: 'local',
    ttlSeconds: 30,
  });
  const before = auth.inspectCredential(issued.token);
  assert.ok(before);
  assert.deepEqual(before?.scopes, ['read', 'write']);
  assert.deepEqual(before?.teamIds, ['team-1']);

  const renewed = auth.renewCredential(issued.token, 30 * 24 * 3600);
  assert.equal(renewed.credentialId, before?.id);
  assert.equal(renewed.previousExpiresAt, before?.expiresAt);
  const after = auth.inspectCredential(issued.token);
  assert.ok(after);
  assert.deepEqual(after?.scopes, before?.scopes, '续期不得扩大工具权限');
  assert.deepEqual(after?.teamIds, before?.teamIds, '续期不得扩大团队范围');
  assert.ok(Date.parse(after!.expiresAt) > Date.parse(before!.expiresAt));

  auth.restoreCredentialExpiry(renewed.credentialId, renewed.previousExpiresAt);
  assert.equal(auth.inspectCredential(issued.token)?.expiresAt, before?.expiresAt);
  assert.equal(
    (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM mcp_credentials').get() as { n: number }).n,
    1,
    '续期不能新建第二份凭据',
  );
});

test('TAN-11173：已撤销凭据拒绝续期，也不允许恢复有效期', (t) => {
  const { auth } = setup(t);
  const issued = auth.issue('user-1', {
    name: 'dsh:daxe',
    scopes: ['read'],
    teamIds: ['team-1'],
    binding: 'local',
    ttlSeconds: 30,
  });
  auth.revoke('user-1', issued.credential.id);
  assert.throws(() => auth.renewCredential(issued.token), /撤销/);
  assert.equal(auth.inspectCredential(issued.token)?.revokedAt !== null, true);
});
