import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { registerErrorHandling } from '../../http/errors.ts';
import { registerDevSourceUpdateRoutes, type SourceUpdateStatus } from './routes.ts';

function sampleStatus(overrides: Partial<SourceUpdateStatus> = {}): SourceUpdateStatus {
  return {
    supported: true,
    status: 'available',
    reason: null,
    error: null,
    canApply: true,
    currentVersion: '0.2.38',
    branch: 'main',
    upstream: 'origin/main',
    currentCommit: 'aaaa111',
    remoteCommit: 'bbbb222',
    behindCount: 2,
    aheadCount: 0,
    dirty: false,
    commits: ['bbbb222 fix: test update'],
    startupAutoUpdateFailed: true,
    checkedAt: '2026-12-25T07:00:00.000Z',
    ...overrides,
  };
}

test('dev-update 路由：生产环境与 Electron 打包模式自动禁用', async () => {
  for (const env of [{ NODE_ENV: 'production' }, { NODE_ENV: 'development', ELECTRON_RUN_AS_NODE: '1' }]) {
    const app = Fastify({ logger: false });
    registerErrorHandling(app);
    registerDevSourceUpdateRoutes(app, { env, checkUpdate: async () => sampleStatus() });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/dev/source-update', remoteAddress: '127.0.0.1' });
      assert.equal(res.statusCode, 200);
      assert.equal((res.json() as { enabled: boolean }).enabled, false);
      const applyRes = await app.inject({ method: 'POST', url: '/api/dev/source-update/apply', remoteAddress: '127.0.0.1' });
      assert.equal(applyRes.statusCode, 403);
    } finally {
      await app.close();
    }
  }
});

test('dev-update 路由：支持检查更新、校验守护/脏工作区并触发一键更新重启', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-dev-update-api-'));
  const statePath = join(dir, 'source-update-state.json');
  let current = sampleStatus();
  let restarted = 0;

  const app = Fastify({ logger: false });
  registerErrorHandling(app);
  registerDevSourceUpdateRoutes(app, {
    env: { NODE_ENV: 'development', DAEX_DEV_SUPERVISOR: '1' },
    repoRoot: dir,
    statePath,
    checkUpdate: async () => current,
    triggerRestart: () => {
      restarted += 1;
    },
  });

  try {
    const checkRes = await app.inject({ method: 'POST', url: '/api/dev/source-update/check', remoteAddress: '127.0.0.1' });
    assert.equal(checkRes.statusCode, 200);
    const checked = checkRes.json() as { enabled: boolean; supervisorAvailable: boolean; behindCount: number };
    assert.equal(checked.enabled, true);
    assert.equal(checked.supervisorAvailable, true);
    assert.equal(checked.behindCount, 2);

    const getRes = await app.inject({ method: 'GET', url: '/api/dev/source-update', remoteAddress: '127.0.0.1' });
    assert.equal(getRes.statusCode, 200);
    assert.equal((getRes.json() as { remoteCommit: string }).remoteCommit, 'bbbb222');

    const forbidden = await app.inject({ method: 'GET', url: '/api/dev/source-update', remoteAddress: '10.0.0.5' });
    assert.equal(forbidden.statusCode, 403);

    current = sampleStatus({ status: 'dirty', canApply: false, dirty: true, error: '工作区存在未提交改动' });
    const blocked = await app.inject({ method: 'POST', url: '/api/dev/source-update/apply', remoteAddress: '127.0.0.1' });
    assert.equal(blocked.statusCode, 409);
    assert.equal(restarted, 0);

    current = sampleStatus();
    const applyRes = await app.inject({ method: 'POST', url: '/api/dev/source-update/apply', remoteAddress: '127.0.0.1' });
    assert.equal(applyRes.statusCode, 202);
    assert.equal((applyRes.json() as { restarting: boolean }).restarting, true);
    assert.equal(restarted, 1);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dev-update 路由：未由 pnpm dev 守护启动时 apply 返回 409 并提示 CLI 命令', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-dev-update-nosup-'));
  const app = Fastify({ logger: false });
  registerErrorHandling(app);
  registerDevSourceUpdateRoutes(app, {
    env: { NODE_ENV: 'development' },
    repoRoot: dir,
    statePath: join(dir, 'state.json'),
    checkUpdate: async () => sampleStatus(),
  });
  try {
    const res = await app.inject({ method: 'POST', url: '/api/dev/source-update/apply', remoteAddress: '127.0.0.1' });
    assert.equal(res.statusCode, 409);
    assert.match((res.json() as { command: string }).command, /pnpm daxe:update/);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
