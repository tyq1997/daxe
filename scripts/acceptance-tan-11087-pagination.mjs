#!/usr/bin/env node
/**
 * TAN-11087 返修验收：真实 Daxe 服务 + 前端 createApiClient + fetchIssueByReference。
 *
 * 复现审核记录：登录成员创建 AAA-1，再创建 101 个标题含 AAA-1 的事项；
 * 第一页 100 条模糊命中且目标在第二页，GET /api/issues/AAA-1 按内部主键返回 404，
 * 不能据此判定公开编号不存在。最后覆盖真正不存在的编号。
 *
 * 用法：node scripts/acceptance-tan-11087-pagination.mjs [--port 5297]
 * 只写临时 SQLite；不接触真实团队、账号或桌面用户数据。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApiClient } from '../apps/web/src/lib/api.ts';
import { fetchIssueByReference } from '../apps/web/src/features/issues/issue-selection.ts';
import { prepareDataset, USERS } from './tan11003-data.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? (args[index + 1] ?? fallback) : fallback;
};
const PORT = Number(argValue('port', '5297'));
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'tan11087-pagination-token';
const AUTH_SECRET = 'tan11087-pagination-local-secret-0123456789abcdef';
const DATA_DIR = resolve(argValue('root', join(tmpdir(), 'daex-tan-11087-pagination')));
const DB_PATH = join(DATA_DIR, 'pagination.db');
const EVIDENCE = resolve(argValue('out', join(DATA_DIR, 'evidence.json')));
const DECOYS = 101;

const checks = [];
function check(name, detail) {
  checks.push({ name, detail, at: new Date().toISOString() });
  console.log(`[TAN-11087] ✓ ${name}: ${JSON.stringify(detail)}`);
}

async function waitHealth() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      // 服务尚未监听
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`server 60s 内未通过 /health: ${BASE}`);
}

async function main() {
  mkdirSync(DATA_DIR, { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${DB_PATH}${suffix}`, { force: true });
  await prepareDataset('fresh', DB_PATH, ROOT);

  const logPath = join(DATA_DIR, 'server.log');
  const logFd = openSync(logPath, 'w');
  const server = spawn(process.execPath, [join(ROOT, 'apps/server/src/server.ts')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(PORT),
      AUTH_TOKEN: TOKEN,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_DB_PATH: DB_PATH,
      DAEX_WEB_DIST: join(ROOT, 'apps/web/dist'),
      NODE_ENV: 'production',
      LOG_LEVEL: 'warn',
      DAEX_DISPATCH_LOOP: '0',
      DAEX_RATE_LIMIT: 'off',
      DAEX_BOOTSTRAP_DEFAULT_TEAM: '0',
    },
    stdio: ['ignore', logFd, logFd],
  });

  try {
    await waitHealth();
    const member = USERS[1];
    const loginResponse = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-daex-token': TOKEN },
      body: JSON.stringify({ email: member.email, password: member.password }),
    });
    const loginText = await loginResponse.text();
    assert.equal(loginResponse.status, 200, `登录失败：${loginText}`);
    const loginBody = JSON.parse(loginText);
    const accessToken = loginBody.tokens.accessToken;
    check('真实账号登录', { email: member.email });

    const api = createApiClient({
      baseUrl: BASE,
      getToken: () => TOKEN,
      bearerToken: () => accessToken,
      headers: () => ({ 'x-daex-team': teamId }),
      retries: 0,
      onError: () => undefined,
    });
    let teamId = '';

    const team = await api.post('/api/teams', { name: 'TAN-11087 验收团队', key: 'AAA' });
    assert.equal(team.key, 'AAA');
    teamId = team.id;
    check('登录成员创建 AAA 团队', { teamId, key: team.key });

    const target = await api.post('/api/issues', {
      teamId,
      title: 'AAA-1 目标旧事项',
      state: 'todo',
    });
    assert.equal(target.identifier, 'AAA-1', `编号不符：${JSON.stringify(target)}`);
    check('登录成员创建目标事项', { id: target.id, identifier: target.identifier });

    for (let index = 0; index < DECOYS; index += 1) {
      const created = await api.post('/api/issues', {
        teamId,
        title: `AAA-1 模糊命中 ${index + 1}`,
        state: 'todo',
      });
      assert.equal(created.status !== 400, true);
    }
    check('创建 101 个标题含 AAA-1 的干扰事项', { count: DECOYS });

    const page1 = await api.get('/api/issues', {
      query: { search: 'AAA-1', limit: 100, includeArchived: true, teamId },
    });
    assert.equal(page1.items.length, 100);
    assert.equal(page1.items.some((row) => row.identifier === 'AAA-1'), false);
    assert.ok(page1.nextCursor, '第一页应有 nextCursor');
    const page2 = await api.get('/api/issues', {
      query: {
        search: 'AAA-1',
        limit: 100,
        includeArchived: true,
        teamId,
        cursor: page1.nextCursor,
      },
    });
    assert.equal(page2.items.some((row) => row.identifier === 'AAA-1'), true);
    check('真实 API 确认第一页 100 条模糊命中、第二页确有目标', {
      firstPage: page1.items.length,
      nextCursor: page1.nextCursor,
      secondPageHasTarget: true,
    });

    const byId = await api.get('/api/issues/AAA-1').then(
      () => 'unexpected-200',
      (error) => error.code,
    );
    assert.equal(byId, 'NOT_FOUND');
    check('GET /api/issues/AAA-1 按内部主键仍返回 404，不作为编号不存在证据', { code: byId });

    const found = await fetchIssueByReference('AAA-1', { client: api, teamId });
    assert.equal(found.status, 'ready', JSON.stringify(found));
    assert.equal(found.issue?.id, target.id);
    check('前端 fetchIssueByReference 跨页精确命中并打开目标', {
      status: found.status,
      id: found.issue?.id,
      identifier: found.issue?.identifier,
    });

    const forbiddenClient = createApiClient({
      baseUrl: BASE,
      getToken: () => TOKEN,
      bearerToken: () => accessToken,
      headers: () => ({ 'x-daex-team': 'team-forbidden-11087' }),
      retries: 0,
      onError: () => undefined,
    });
    const forbidden = await fetchIssueByReference('AAA-1', {
      client: forbiddenClient,
      teamId: 'team-forbidden-11087',
    });
    assert.notEqual(forbidden.status, 'not-found', JSON.stringify(forbidden));
    check('403 不被后续查询覆盖成不存在', { status: forbidden.status, detail: forbidden.detail });

    const missing = await fetchIssueByReference('AAA-99999', { client: api, teamId });
    assert.equal(missing.status, 'not-found', JSON.stringify(missing));
    check('真正不存在的编号仍判 not-found', { status: missing.status, detail: missing.detail });

    writeFileSync(EVIDENCE, JSON.stringify({ checks, firstCursor: page1.nextCursor }, null, 2));
    console.log(`[TAN-11087] 全部 ${checks.length} 项通过；证据：${EVIDENCE}`);
  } finally {
    server.kill();
    closeSync(logFd);
  }
}

main().catch((error) => {
  console.error('[TAN-11087] 验收失败：', error);
  process.exitCode = 1;
});
