import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents } from '../../db/schema.ts';
import { isAuthorizedChatCwd } from './worktree-routes.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

test('原生会话 Worktree 路由：只读状态、Diff、创建隔离 Worktree 与安全清理', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daex-chat-wt-'));

  const repo = join(root, 'demo-repo');
  const outside = join(root, 'outside');
  mkdirSync(repo, { recursive: true });
  mkdirSync(outside, { recursive: true });

  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test User');
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const dbPath = join(root, 'data', 'daex.db');
  mkdirSync(join(root, 'data'), { recursive: true });
  const db = openDatabase(dbPath);
  migrateDatabase(db);
  const auth = 'wt-test-token';
  const headers = { 'x-daex-token': auth, 'x-daex-desktop': '1' };
  const app = buildApp({
    dbHandle: db,
    env: { DAEX_DB_PATH: dbPath, ELECTRON_RUN_AS_NODE: '1', AUTH_TOKEN: auth, LOG_LEVEL: 'silent' },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  db.db
    .insert(agents)
    .values({
      id: 'agent-wt',
      name: 'DSH',
      adapterType: 'dsh',
      scope: 'local',
      command: process.execPath,
      cwd: repo,
      health: 'connected',
      enabled: true,
      env: '{}',
    })
    .run();

  // Dirty the main repo with 1 modified and 1 untracked file.
  writeFileSync(join(repo, 'README.md'), 'hello modified\n');
  writeFileSync(join(repo, 'notes.txt'), 'untracked\n');

  const inspectRes = await app.inject({
    method: 'GET',
    url: '/api/chat/native/agent-wt/worktree',
    headers,
  });
  assert.equal(inspectRes.statusCode, 200, inspectRes.body);
  const inspectBody = inspectRes.json() as {
    isGitRepo: boolean;
    repoName: string;
    dirtyCount: number;
    modified: number;
    added: number;
    deleted: number;
    idleWorktrees: unknown[];
  };
  assert.equal(inspectBody.isGitRepo, true);
  assert.equal(inspectBody.repoName, 'demo-repo');
  assert.equal(inspectBody.dirtyCount, 2);
  assert.equal(inspectBody.modified, 1);
  assert.equal(inspectBody.added, 1);
  assert.equal(inspectBody.deleted, 0);

  // Diff endpoint returns modified file & diff text.
  const diffRes = await app.inject({
    method: 'GET',
    url: '/api/chat/native/agent-wt/worktree/diff',
    headers,
  });
  assert.equal(diffRes.statusCode, 200, diffRes.body);
  const diffBody = diffRes.json() as { files: Array<{ path: string; status: string }>; diff: string };
  assert.ok(diffBody.files.some((f) => f.path === 'README.md' && f.status === 'M'));
  assert.match(diffBody.diff, /hello modified/);

  // Create two isolated worktrees: one clean idle, one dirty.
  const createClean = await app.inject({
    method: 'POST',
    url: '/api/chat/native/agent-wt/worktree',
    headers,
    payload: { branch: 'chat/clean-wt' },
  });
  assert.equal(createClean.statusCode, 201, createClean.body);
  const cleanWt = createClean.json() as { path: string; branch: string };
  assert.equal(cleanWt.branch, 'chat/clean-wt');
  assert.equal(existsSync(cleanWt.path), true);

  // Verify created isolated worktree is authorized for agent sessions, while outside dir is denied.
  const agentRow = {
    id: 'agent-wt',
    adapterType: 'dsh',
    adapterConfig: '{}',
    args: '[]',
    command: process.execPath,
    cwd: repo,
    deviceId: null,
    env: '{}',
    enabled: 1,
    modelRef: null,
  };
  assert.equal(isAuthorizedChatCwd(cleanWt.path, agentRow, dbPath), true);
  assert.equal(isAuthorizedChatCwd(outside, agentRow, dbPath), false);

  // Registered Daxe Studio project directories (and their subdirectories) are authorized across all native chat providers.
  const studioDir = join(root, 'studio-project-outside');
  mkdirSync(join(studioDir, 'src'), { recursive: true });
  const nowIso = new Date().toISOString();
  db.sqlite
    .prepare(
      'INSERT INTO studio_projects (id, name, workspace_path, project_type, preview_kind, adapter_id, config_summary_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run('studio-proj-1', 'Studio Test', studioDir, 'web', 'web', 'vite-web', '{}', nowIso, nowIso);
  assert.equal(isAuthorizedChatCwd(studioDir, agentRow, dbPath, db), true);
  assert.equal(isAuthorizedChatCwd(join(studioDir, 'src'), agentRow, dbPath, db), true);
  assert.equal(isAuthorizedChatCwd(outside, agentRow, dbPath, db), false);

  const createDirty = await app.inject({
    method: 'POST',
    url: '/api/chat/native/agent-wt/worktree',
    headers,
    payload: { branch: 'chat/dirty-wt' },
  });
  assert.equal(createDirty.statusCode, 201, createDirty.body);
  const dirtyWt = createDirty.json() as { path: string; branch: string };
  writeFileSync(join(dirtyWt.path, 'dirty.txt'), 'uncommitted\n');

  // Re-inspect: only cleanWt is listed in idleWorktrees.
  const inspectAfter = await app.inject({
    method: 'GET',
    url: '/api/chat/native/agent-wt/worktree',
    headers,
  });
  const idleList = (inspectAfter.json() as { idleWorktrees: Array<{ path: string }> }).idleWorktrees;
  assert.equal(idleList.length, 1);
  assert.equal(idleList[0]!.path, cleanWt.path);

  // Cleanup: removes cleanWt, skips dirtyWt and main repo!
  const cleanupRes = await app.inject({
    method: 'POST',
    url: '/api/chat/native/agent-wt/worktree/cleanup',
    headers,
    payload: { paths: [cleanWt.path, dirtyWt.path, repo] },
  });
  assert.equal(cleanupRes.statusCode, 200, cleanupRes.body);
  const cleanupBody = cleanupRes.json() as {
    removed: string[];
    skipped: Array<{ path: string; reason: string }>;
  };
  assert.deepEqual(cleanupBody.removed, [cleanWt.path]);
  assert.equal(existsSync(cleanWt.path), false);
  assert.equal(existsSync(dirtyWt.path), true);
  assert.equal(cleanupBody.skipped.length, 2);

  // Outside cwd is rejected with 403.
  const forbiddenRes = await app.inject({
    method: 'GET',
    url: `/api/chat/native/agent-wt/worktree?cwd=${encodeURIComponent(outside)}`,
    headers,
  });
  assert.equal(forbiddenRes.statusCode, 403);
});
