import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { StudioRuntimeManager } from './runtime-manager.ts';

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
      /* Windows 句柄延迟 */
    }
  });
  return dir;
}

test('TAN-11270 路由集成：会话级 changes / diff / rollback 与校验，回滚保留工作区未涉及文件', async (t) => {
  const dir = tempDir(t, 'daex-studio-rollback-routes-');
  const workspace = tempDir(t, 'daex-studio-rollback-ws-');
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  const manager = new StudioRuntimeManager({ handle, idleSweepIntervalMs: 0 });
  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(dir, 'daex.db'),
      DAEX_STUDIO_SCREENSHOTS_DIR: join(dir, 'screenshots'),
    },
    studio: { manager },
  });
  t.after(async () => {
    await app.close();
    await manager.close();
    closeDatabase(handle);
  });

  writeFileSync(join(workspace, 'a.txt'), 'hello\n');
  writeFileSync(join(workspace, 'untouched.txt'), 'user original\n');

  const registered = await app.inject({
    method: 'POST',
    url: '/api/studio/projects',
    payload: { workspacePath: workspace, name: 'Rollback Routes', projectType: 'web', adapterId: 'vite-web' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const project = registered.json() as { id: string };
  manager.store.createSession({
    id: 'sess-route-1',
    studioProjectId: project.id,
    serviceId: 'web',
    adapterId: 'vite-web',
    phase: 'stopped',
  });

  // 1) 开始一轮 AI 修改（非 Git 工作区自动退化为内容寻址文件快照）
  const begun = await app.inject({
    method: 'POST',
    url: '/api/studio/sessions/sess-route-1/turns/begin',
    payload: { route: '/', prompt: '把 hello 改成欢迎语并新增文件' },
  });
  assert.equal(begun.statusCode, 201, begun.body);
  const turn = begun.json() as {
    id: string;
    status: string;
    snapshotKind: string;
    baselineScreenshotError?: string;
  };
  assert.equal(turn.status, 'open');
  assert.equal(turn.snapshotKind, 'files');
  assert.ok(turn.baselineScreenshotError, '无活跃预览会话时应明确记录基线截图失败原因而不阻断快照');

  // AI 修改 a.txt 并新增 b.txt；untouched.txt 保持原样
  writeFileSync(join(workspace, 'a.txt'), 'hello AI\n');
  writeFileSync(join(workspace, 'b.txt'), 'new by AI\n');

  const finished = await app.inject({
    method: 'POST',
    url: '/api/studio/sessions/sess-route-1/turns/finish',
    payload: { turnId: turn.id },
  });
  assert.equal(finished.statusCode, 200, finished.body);
  const finishedTurn = finished.json() as {
    id: string;
    status: string;
    changes: Array<{ path: string; kind: string }>;
  };
  assert.equal(finishedTurn.status, 'completed');
  assert.deepEqual(
    finishedTurn.changes.map((item) => `${item.kind}:${item.path}`),
    ['modify:a.txt', 'create:b.txt'],
  );

  // 2) 改动列表
  const changes = await app.inject({ method: 'GET', url: '/api/studio/sessions/sess-route-1/changes' });
  assert.equal(changes.statusCode, 200, changes.body);
  const changesBody = changes.json() as {
    items: Array<{ path: string }>;
    canRollback: boolean;
    turn: { id: string };
  };
  assert.equal(changesBody.turn.id, turn.id);
  assert.equal(changesBody.items.length, 2);
  assert.equal(changesBody.canRollback, true);

  // 3) 单文件 Unified Diff
  const diff = await app.inject({
    method: 'GET',
    url: '/api/studio/sessions/sess-route-1/diff?path=a.txt',
  });
  assert.equal(diff.statusCode, 200, diff.body);
  const diffBody = diff.json() as { path: string; diff: string; additions: number; deletions: number };
  assert.equal(diffBody.path, 'a.txt');
  assert.match(diffBody.diff, /-hello\n\+hello AI/);
  assert.equal(diffBody.additions, 1);
  assert.equal(diffBody.deletions, 1);

  // 非法查询 / 未知 turn 的明确错误
  const badDiff = await app.inject({ method: 'GET', url: '/api/studio/sessions/sess-route-1/diff' });
  assert.equal(badDiff.statusCode, 400);
  assert.equal(badDiff.json().error.code, 'VALIDATION_ERROR');
  const unknownTurn = await app.inject({
    method: 'POST',
    url: '/api/studio/sessions/sess-route-1/rollback',
    payload: { turnId: 'no-such-turn' },
  });
  assert.equal(unknownTurn.statusCode, 404);
  assert.equal(unknownTurn.json().error.code, 'NOT_FOUND');
  const stoppedBuild = await app.inject({
    method: 'POST',
    url: '/api/studio/sessions/sess-route-1/build',
    payload: {},
  });
  assert.equal(stoppedBuild.statusCode, 409);
  assert.match(stoppedBuild.json().error.message, /未在运行/);

  // 4) 一键撤销：还原 a.txt、删除 b.txt，未涉及文件原样保留
  const rolled = await app.inject({
    method: 'POST',
    url: '/api/studio/sessions/sess-route-1/rollback',
    payload: { turnId: turn.id },
  });
  assert.equal(rolled.statusCode, 200, rolled.body);
  const rolledBody = rolled.json() as {
    ok: boolean;
    restored: string[];
    deleted: string[];
    conflicts: unknown[];
    turn: { status: string };
  };
  assert.equal(rolledBody.ok, true);
  assert.deepEqual(rolledBody.restored, ['a.txt']);
  assert.deepEqual(rolledBody.deleted, ['b.txt']);
  assert.deepEqual(rolledBody.conflicts, []);
  assert.equal(rolledBody.turn.status, 'rolled-back');
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'hello\n');
  assert.equal(existsSync(join(workspace, 'b.txt')), false);
  assert.equal(readFileSync(join(workspace, 'untouched.txt'), 'utf8'), 'user original\n');

  const after = await app.inject({ method: 'GET', url: '/api/studio/sessions/sess-route-1/changes' });
  assert.equal(after.statusCode, 200, after.body);
  assert.equal((after.json() as { canRollback: boolean }).canRollback, false);

  // 5) 项目级别名：同一轮 Diff/改动可读
  const projectChanges = await app.inject({
    method: 'GET',
    url: `/api/studio/projects/${encodeURIComponent(project.id)}/changes`,
  });
  assert.equal(projectChanges.statusCode, 200, projectChanges.body);
  assert.equal((projectChanges.json() as { turn: { id: string } }).turn.id, turn.id);
});
