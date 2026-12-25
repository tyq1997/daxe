import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildApp } from './app.ts';
import { appError } from './http/errors.ts';
import { ConfigError, loadConfig } from './config.ts';

const openEnv = { DAEX_ALLOW_NO_AUTH: '1', LOG_LEVEL: 'silent' };
const authEnv = { AUTH_TOKEN: 'secret-token', LOG_LEVEL: 'silent' };

test('GET /health → 200 {"ok":true}', async () => {
  const app = buildApp({ env: openEnv });
  try {
    const res = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true });
  } finally {
    await app.close();
  }
});

test('GET /ready → 200 ready=true', async () => {
  const app = buildApp({ env: openEnv });
  try {
    const res = await app.inject({ method: 'GET', url: '/ready' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().ready, true);
  } finally {
    await app.close();
  }
});

test('POST 无 token → 401 UNAUTHORIZED', async () => {
  const app = buildApp({ env: authEnv });
  try {
    const res = await app.inject({ method: 'POST', url: '/echo', payload: { hello: 'daex' } });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error.code, 'UNAUTHORIZED');
  } finally {
    await app.close();
  }
});

test('POST 带正确 token → 2xx', async () => {
  const app = buildApp({ env: authEnv });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'x-daex-token': 'secret-token' },
      payload: { hello: 'daex' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().ok, true);
  } finally {
    await app.close();
  }
});

test('POST 带错误 token → 401', async () => {
  const app = buildApp({ env: authEnv });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'x-daex-token': 'wrong' },
      payload: {},
    });
    assert.equal(res.statusCode, 401);
  } finally {
    await app.close();
  }
});

test('开发模式（显式 DAEX_ALLOW_NO_AUTH=1）不校验 token', async () => {
  const app = buildApp({ env: { DAEX_ALLOW_NO_AUTH: '1', LOG_LEVEL: 'silent' } });
  try {
    const res = await app.inject({ method: 'POST', url: '/echo', payload: { a: 1 } });
    assert.equal(res.statusCode, 200);
  } finally {
    await app.close();
  }
});

test('生产环境 AUTH_TOKEN 为空 → 启动即失败（不静默放开鉴权）', () => {
  assert.throws(
    () => buildApp({ env: { NODE_ENV: 'production', AUTH_TOKEN: '', LOG_LEVEL: 'silent' } }),
    ConfigError,
  );
});

test('生产环境带 AUTH_TOKEN → 正常构建，无 token POST 仍 401', async () => {
  const app = buildApp({
    env: {
      NODE_ENV: 'production',
      AUTH_TOKEN: 'prod-token',
      DAEX_AUTH_SECRET: 'prod-auth-secret-0123456789abcdef',
      LOG_LEVEL: 'silent',
    },
  });
  try {
    const res = await app.inject({ method: 'POST', url: '/echo', payload: {} });
    assert.equal(res.statusCode, 401);
  } finally {
    await app.close();
  }
  assert.equal(loadConfig({ NODE_ENV: 'production', AUTH_TOKEN: 'prod-token' }).authEnabled, true);
});

test('未知路由 → 404 NOT_FOUND', async () => {
  const app = buildApp({ env: openEnv });
  try {
    const res = await app.inject({ method: 'GET', url: '/missing' });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error.code, 'NOT_FOUND');
  } finally {
    await app.close();
  }
});

test('业务错误映射：CONFLICT → 409', async () => {
  const app = buildApp({ env: openEnv });
  app.get('/_test/conflict', async () => {
    throw appError('CONFLICT', 'duplicate');
  });
  try {
    const res = await app.inject({ method: 'GET', url: '/_test/conflict' });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'CONFLICT');
  } finally {
    await app.close();
  }
});

test('非法 JSON → 400 VALIDATION_ERROR', async () => {
  const app = buildApp({ env: authEnv });
  app.post('/_test/bad-json', async () => ({ ok: true }));
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/_test/bad-json',
      headers: { 'content-type': 'application/json', 'x-daex-token': 'secret-token' },
      payload: '{"broken":',
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, 'VALIDATION_ERROR');
  } finally {
    await app.close();
  }
});

test('DB_PATH 覆盖生效：server 读写指定的库文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-dbpath-'));
  const dbPath = join(dir, 'custom.db');
  const app = buildApp({ env: { ...openEnv, DB_PATH: dbPath } });
  try {
    const res = await app.inject({ method: 'GET', url: '/api/issues' });
    assert.equal(res.statusCode, 200);
    assert.equal(existsSync(dbPath), true, `应使用 DB_PATH 指定的库：${dbPath}`);
  } finally {
    await app.close();
  }
});

test('统一数据库路径：创建团队后 /api/agent-connections 与创建桥接智能体读取同一库', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-unified-db-'));
  const dbPath = join(dir, 'unified.db');
  const app = buildApp({
    env: {
      AUTH_TOKEN: 'secret-token',
      LOG_LEVEL: 'silent',
      DB_PATH: dbPath,
      DAEX_AUTH_SECRET: '0123456789abcdef0123456789abcdef',
      DAEX_MASTER_KEY_PATH: join(dir, 'master.key'),
    },
  });
  try {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'unified-db@example.com',
        name: '行简测试',
        password: 'password-12345',
      },
    });
    assert.equal(reg.statusCode, 201, reg.body);
    const { openDatabase, closeDatabase } = await import('./db/client.ts');
    const tempHandle = openDatabase(dbPath);
    try {
      tempHandle.sqlite
        .prepare("UPDATE users SET email_verified = 1 WHERE email = 'unified-db@example.com'")
        .run();
    } finally {
      closeDatabase(tempHandle);
    }
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: 'unified-db@example.com',
        password: 'password-12345',
      },
    });
    assert.equal(login.statusCode, 200, login.body);
    const token = (login.json() as { tokens: { accessToken: string } }).tokens.accessToken;
    const authHeaders = { authorization: `Bearer ${token}` };

    const teamRes = await app.inject({
      method: 'POST',
      url: '/api/teams',
      headers: authHeaders,
      payload: { name: '张行简', key: 'PRDO' },
    });
    assert.equal(teamRes.statusCode, 201, teamRes.body);
    const teamId = (teamRes.json() as { id: string }).id;

    const connsRes = await app.inject({
      method: 'GET',
      url: '/api/agent-connections',
      headers: { ...authHeaders, 'x-daex-team': teamId },
    });
    assert.equal(connsRes.statusCode, 200, connsRes.body);

    const agentRes = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: { ...authHeaders, 'x-daex-team': teamId },
      payload: {
        name: 'RemoteWorker',
        adapterType: 'external',
        scope: 'remote',
        teamId,
      },
    });
    assert.equal(agentRes.statusCode, 201, agentRes.body);
  } finally {
    await app.close();
  }
});
