import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

const AUTH = 'reorder-token';
const AUTH_SECRET = 'reorder-local-secret-0123456789abcdef';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

interface Seed {
  id: string;
  state: string;
  sortOrder: number;
  version?: number;
}

function setup(t: TestContext, seeds: Seed[]): { app: ReturnType<typeof buildApp>; handle: DbHandle; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-reorder-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team-1','Daex','TST')").run();
  const now = '2026-01-01T00:00:00.000Z';
  const insert = handle.sqlite.prepare(
    `INSERT INTO issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,created_at,updated_at,version,sort_order)
     VALUES (?,?,?,'todo','medium','user','u1','team-1',?,?,?,?)`,
  );
  for (const seed of seeds) {
    insert.run(seed.id, seed.id.toUpperCase(), seed.id, now, now, seed.version ?? 1, seed.sortOrder);
    if (seed.state !== 'todo') {
      handle.sqlite.prepare('UPDATE issues SET state = ? WHERE id = ?').run(seed.state, seed.id);
    }
  }
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, DAEX_AUTH_SECRET: AUTH_SECRET, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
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
  return { app, handle, dbPath };
}

function order(handle: DbHandle): Array<{ id: string; state: string; sortOrder: number; version: number }> {
  return handle.sqlite
    .prepare('SELECT id, state, sort_order AS sortOrder, version FROM issues ORDER BY state, sort_order, id')
    .all() as Array<{ id: string; state: string; sortOrder: number; version: number }>;
}

test('PUT /api/issues/order：重复/稀疏旧值归一，末张到首位后整列顺序落库', async (t) => {
  const { app, handle } = setup(t, [
    { id: 'issue-a', state: 'todo', sortOrder: 0 },
    { id: 'issue-b', state: 'todo', sortOrder: 0 },
    { id: 'issue-c', state: 'todo', sortOrder: 7 },
  ]);
  const response = await app.inject({
    method: 'PUT',
    url: '/api/issues/order',
    headers,
    payload: {
      items: [
        { id: 'issue-c', version: 1, state: 'todo', sortOrder: 0 },
        { id: 'issue-a', version: 1, state: 'todo', sortOrder: 1 },
        { id: 'issue-b', version: 1, state: 'todo', sortOrder: 2 },
      ],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(
    order(handle).map((row) => [row.id, row.sortOrder, row.version]),
    [
      ['issue-c', 0, 2],
      ['issue-a', 1, 2],
      ['issue-b', 2, 2],
    ],
  );
  const list = await app.inject({ method: 'GET', url: '/api/issues?limit=10', headers });
  const items = (list.json() as { items: Array<{ id: string; sortOrder: number }> }).items;
  assert.equal(items.find((item) => item.id === 'issue-c')?.sortOrder, 0);
});

test('PUT /api/issues/order：跨列插到已有卡片前，两列都按 0..n-1 落库', async (t) => {
  const { app, handle } = setup(t, [
    { id: 'issue-a', state: 'todo', sortOrder: 0 },
    { id: 'issue-b', state: 'todo', sortOrder: 1 },
    { id: 'issue-d', state: 'done', sortOrder: 0 },
    { id: 'issue-f', state: 'done', sortOrder: 3 },
  ]);
  const response = await app.inject({
    method: 'PUT',
    url: '/api/issues/order',
    headers,
    payload: {
      items: [
        { id: 'issue-b', version: 1, state: 'todo', sortOrder: 0 },
        { id: 'issue-a', version: 1, state: 'done', sortOrder: 0 },
        { id: 'issue-d', version: 1, state: 'done', sortOrder: 1 },
        { id: 'issue-f', version: 1, state: 'done', sortOrder: 2 },
      ],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(
    order(handle).map((row) => [row.id, row.state, row.sortOrder]),
    [
      ['issue-a', 'done', 0],
      ['issue-d', 'done', 1],
      ['issue-f', 'done', 2],
      ['issue-b', 'todo', 0],
    ],
  );
});

test('PUT /api/issues/order：版本冲突或漏项整单拒绝，数据库无部分写入', async (t) => {
  const { app, handle } = setup(t, [
    { id: 'issue-a', state: 'todo', sortOrder: 0 },
    { id: 'issue-b', state: 'todo', sortOrder: 1 },
    { id: 'issue-c', state: 'todo', sortOrder: 2 },
  ]);
  const before = order(handle);

  const stale = await app.inject({
    method: 'PUT',
    url: '/api/issues/order',
    headers,
    payload: {
      items: [
        { id: 'issue-c', version: 1, state: 'todo', sortOrder: 0 },
        { id: 'issue-a', version: 1, state: 'todo', sortOrder: 1 },
        { id: 'issue-b', version: 99, state: 'todo', sortOrder: 2 },
      ],
    },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.deepEqual(order(handle), before, '版本冲突时不能只写前两项');

  const incomplete = await app.inject({
    method: 'PUT',
    url: '/api/issues/order',
    headers,
    payload: {
      items: [
        { id: 'issue-c', version: 1, state: 'todo', sortOrder: 0 },
        { id: 'issue-a', version: 1, state: 'todo', sortOrder: 1 },
      ],
    },
  });
  assert.equal(incomplete.statusCode, 400, incomplete.body);
  assert.deepEqual(order(handle), before, '漏项时不能部分写入');
});

test('PUT /api/issues/order：JWT + x-daex-team 下不被 ACL 误判为单个 issue', async (t) => {
  const { app, handle } = setup(t, [
    { id: 'issue-a', state: 'todo', sortOrder: 0 },
    { id: 'issue-b', state: 'todo', sortOrder: 1 },
  ]);
  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers,
    payload: { email: 'reorder@example.com', name: 'owner', password: 'password-123' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const userId = (registered.json() as { user: { id: string } }).user.id;
  const now = '2026-01-01T00:00:00.000Z';
  handle.sqlite.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(userId);
  handle.sqlite
    .prepare('INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run('team-1', userId, 'owner', now, now);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers,
    payload: { email: 'reorder@example.com', password: 'password-123' },
  });
  assert.equal(login.statusCode, 200, login.body);
  const accessToken = (login.json() as { tokens: { accessToken: string } }).tokens.accessToken;
  const response = await app.inject({
    method: 'PUT',
    url: '/api/issues/order',
    headers: { ...headers, authorization: `Bearer ${accessToken}`, 'x-daex-team': 'team-1' },
    payload: {
      items: [
        { id: 'issue-b', version: 1, state: 'todo', sortOrder: 0 },
        { id: 'issue-a', version: 1, state: 'todo', sortOrder: 1 },
      ],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(order(handle).map((row) => row.id), ['issue-b', 'issue-a']);
});

test('PUT /api/issues/order：重复 id 在写入前拒绝', async (t) => {
  const { app, handle } = setup(t, [
    { id: 'issue-a', state: 'todo', sortOrder: 0 },
    { id: 'issue-b', state: 'todo', sortOrder: 1 },
  ]);
  const before = order(handle);
  const response = await app.inject({
    method: 'PUT',
    url: '/api/issues/order',
    headers,
    payload: {
      items: [
        { id: 'issue-b', version: 1, state: 'todo', sortOrder: 0 },
        { id: 'issue-b', version: 1, state: 'todo', sortOrder: 1 },
      ],
    },
  });
  assert.equal(response.statusCode, 400, response.body);
  assert.deepEqual(order(handle), before);
});


test('PUT /api/issues/order ignores archived cards and rejects reordering an archived card', async (t) => {
  const { app, handle } = setup(t, [
    { id: 'issue-a', state: 'todo', sortOrder: 0 },
    { id: 'issue-b', state: 'todo', sortOrder: 1 },
    { id: 'old-archived', state: 'todo', sortOrder: 2 },
  ]);
  handle.sqlite
    .prepare('UPDATE issues SET archived_at = ? WHERE id = ?')
    .run('2026-01-02T00:00:00.000Z', 'old-archived');

  const moved = await app.inject({
    method: 'PUT',
    url: '/api/issues/order',
    headers,
    payload: {
      items: [
        { id: 'issue-b', version: 1, state: 'todo', sortOrder: 0 },
        { id: 'issue-a', version: 1, state: 'todo', sortOrder: 1 },
      ],
    },
  });
  assert.equal(moved.statusCode, 200, moved.body);
  const saved = order(handle);
  assert.deepEqual(saved.map(({ id, version }) => [id, version]), [
    ['issue-b', 2],
    ['issue-a', 2],
    ['old-archived', 1],
  ]);

  const rejected = await app.inject({
    method: 'PUT',
    url: '/api/issues/order',
    headers,
    payload: {
      items: [{ id: 'old-archived', version: 1, state: 'todo', sortOrder: 0 }],
    },
  });
  assert.equal(rejected.statusCode, 400, rejected.body);
  assert.deepEqual(order(handle), saved);
});
