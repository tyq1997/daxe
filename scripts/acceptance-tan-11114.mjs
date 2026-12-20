// 从仓库根运行，先构建 web。真实回环 HTTP + 临时 SQLite，jsdom 驱动构建后的页面。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { buildApp } from '../apps/server/src/app.ts';
import { closeDatabase, openDatabase } from '../apps/server/src/db/client.ts';

test('两个团队从注册、邀请、创建和页面回读到成员降权与移除', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-collection-'));
  const path = join(dir, 'kb.db');
  const token = randomUUID();
  const verification = new Map();
  const oldUploadDir = process.env.DAEX_KB_UPLOAD_DIR;
  process.env.DAEX_KB_UPLOAD_DIR = join(dir, 'uploads');
  const app = buildApp({
    env: {
      AUTH_TOKEN: token, LOG_LEVEL: 'silent', DAEX_AUTH_SECRET: randomUUID(),
      DAEX_DB_PATH: path, DAEX_MASTER_KEY_PATH: join(dir, 'master.key'),
      DAEX_WEB_DIST: resolve('apps/web/dist'),
    },
    auth: { mailer: {
      async sendEmailVerification({ to, token }) { verification.set(to, token); },
      async sendPasswordReset() {},
    } },
  });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const db = openDatabase(path);
  const windows = [];
  t.after(async () => {
    for (const win of windows) win.close();
    await app.close();
    closeDatabase(db);
    if (oldUploadDir === undefined) delete process.env.DAEX_KB_UPLOAD_DIR;
    else process.env.DAEX_KB_UPLOAD_DIR = oldUploadDir;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function api(method, route, { user, team, body, status = 200 } = {}) {
    const headers = { 'x-daex-token': token };
    if (user) headers.authorization = `Bearer ${user.tokens.accessToken}`;
    if (team) headers['x-daex-team'] = team;
    if (body) headers['content-type'] = 'application/json';
    const response = await fetch(base + route, { method, headers, body: JSON.stringify(body) });
    assert.equal(response.status, status, `${method} ${route.split('?')[0]}`);
    return response.json();
  }

  async function register(name) {
    const email = name + '@example.test';
    const password = 'Daxe1!' + randomUUID();
    await api('POST', '/api/auth/register', { body: { email, password, name }, status: 201 });
    await api('POST', '/api/auth/email/verify', { body: { email, code: verification.get(email) } });
    return api('POST', '/api/auth/login', { body: { email, password } });
  }

  const owner = await register('owner');
  const member = await register('member');
  const outsider = await register('other');
  const a = (await api('POST', '/api/teams', { user: owner, body: { name: '设计团队 A', key: 'TKA' }, status: 201 })).id;
  const b = (await api('POST', '/api/teams', { user: outsider, body: { name: '设计团队 B', key: 'TKB' }, status: 201 })).id;
  const invite = await api('POST', `/api/teams/${a}/invites`, {
    user: owner, body: { email: member.user.email, role: 'member' }, status: 201,
  });
  await api('POST', '/api/teams/invites/accept', { user: member, body: { token: invite.token } });
  const collections = '/api/kb/collections';
  const statuses = [];
  const html = await (await fetch(base)).text();
  const bundle = await (await fetch(base + '/main.js')).text();

  // 使用真实登录返回的会话。仅浏览器原语由 jsdom 提供，页面发出的 KB 请求全部交给真实服务。
  function openPage(user, team) {
    const { window } = new JSDOM(html, { url: base + '/#/kb', runScripts: 'outside-only', pretendToBeVisual: true });
    windows.push(window);
    for (const [key, value] of Object.entries(user.tokens)) window.localStorage.setItem('daex.' + key, value);
    window.localStorage.setItem('daex.token', token);
    window.localStorage.setItem('daex.currentTeamId', team);
    window.AbortController = AbortController;
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    window.fetch = async (url, init) => {
      const target = new URL(url, base);
      assert.equal(target.origin, base);
      const response = await fetch(target, init);
      if (target.pathname.startsWith('/api/kb/')) statuses.push([init?.method ?? 'GET', target.pathname, response.status]);
      return response;
    };
    window.eval(bundle);
    return window;
  }
  async function until(read, label) {
    for (let i = 0; i < 120; i++) {
      const value = await read();
      if (value) return value;
      await delay(50);
    }
    assert.fail(label + ' ' + JSON.stringify(statuses.slice(-5)));
  }
  function fillInput(win, input, value) {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
  }
  async function submit(win, name, twice = false) {
    const input = await until(() => win.document.querySelector('.kb-create input'), '集合表单未出现');
    fillInput(win, input, name);
    const button = win.document.querySelector('.kb-create button');
    assert.equal(button.disabled, false);
    button.click();
    if (twice) button.click();
    return input;
  }

  const name = '团队手册';
  let page = openPage(member, a);
  await until(() => page.document.querySelector('.workflow-empty')?.textContent.includes('创建第一个'), '空列表');
  const input = await submit(page, name, true);
  await until(() => page.document.querySelector('.kb-main h1')?.textContent === name, '创建后应打开新集合');
  await until(() => input.value === '', '成功后清空输入');
  assert.match(page.document.querySelector('.kb-collection-name').textContent, /团队/);
  assert.ok(statuses.some(([method, path, status]) => method === 'POST' && path === collections && status === 200));
  const list = async (user, team) => (await api('GET', collections, { user, team })).items;
  const [created] = await list(member, a);
  assert.equal(created.teamId, a);
  assert.equal(created.name, name);
  assert.deepEqual(db.sqlite.prepare('SELECT collection_id, team_id FROM kb_collection_acl').all(),
    [{ collection_id: created.id, team_id: a }]);
  const fileInput = page.document.querySelector('input[aria-label="上传文件"]');
  Object.defineProperty(fileInput, 'files', { value: [new File(['团队记录'], 'notes.md')] });
  fileInput.dispatchEvent(new page.Event('change', { bubbles: true }));
  await until(() => page.document.querySelector('.kb-upload-results .ok'), '新集合上传文件应沿用创建时的团队');
  const sourceList = await api('GET', '/api/kb/sources?collection=' + encodeURIComponent(name), { user: member, team: a });
  assert.equal(sourceList.items.length, 1);
  assert.equal(sourceList.items[0].collection_id, created.id);
  page.close();
  page = openPage(member, a);
  await until(() => page.document.querySelector('.kb-main h1')?.textContent === name, '重新打开页面后应可读');
  assert.equal((await list(owner, a)).length, 1);
  assert.equal((await list(outsider, b)).length, 0);
  const otherPage = openPage(outsider, b);
  await until(() => otherPage.document.querySelector('.workflow-empty')?.textContent.includes('创建第一个'), 'B 应为空');
  otherPage.close();
  const ownB = await api('POST', collections, { user: outsider, team: b, body: { name: 'B 团队笔记' } });
  assert.deepEqual((await list(outsider, b)).map(item => item.id), [ownB.id]);
  assert.deepEqual((await list(member, a)).map(item => item.id), [created.id]);
  await api('GET', collections, { user: outsider, team: a, status: 403 });
  await api('GET', collections, { team: a, status: 401 });
  await api('GET', '/api/kb/sources?collection=' + encodeURIComponent(name), { user: outsider, team: b, status: 404 });
  await api('POST', collections, { user: member, team: 'expired-team', body: { name: '未创建' }, status: 403 });

  const duplicate = await submit(page, name);
  await until(() => page.document.querySelector('.kb-collections [role="alert"]'), '同名失败应有反馈');
  assert.equal(duplicate.value, name);
  const membership = `/api/teams/${a}/members/${member.user.id}`;
  await api('PATCH', membership, { user: owner, body: { role: 'viewer' } });
  const search = '/api/kb/search';
  const query = '团队记录';
  const getSearch = search + '?' + new URLSearchParams({ collection: name, q: query });
  const readable = await until(async () => {
    const result = await api('GET', getSearch, { user: member, team: a });
    return result.total > 0 && result;
  }, '等待上传的文件可检索');
  assert.equal(readable.total, 1);
  assert.equal(readable.hits[0].body, query);
  fillInput(page, page.document.querySelector('.kb-search-form input'), query);
  page.document.querySelector('.kb-search-form button').click();
  const [, , postStatus] = await until(() => statuses.find(([method, path]) => method === 'POST' && path === search), '页面未发出 POST 搜索');
  t.diagnostic(`A 只读成员搜索同一文件：GET 200（${readable.total} 项），页面 POST ${postStatus}`);
  assert.equal(postStatus, 200);
  await until(() => page.document.querySelector('.kb-hit-snippet')?.textContent === readable.hits[0].body, '页面应显示同一条命中');
  assert.equal(page.document.querySelectorAll('.kb-hit-snippet').length, readable.total);
  const otherCollection = await api('POST', search, { user: member, team: a, body: { collectionId: ownB.id, query }, status: 404 });
  assert.equal(otherCollection.hits, undefined);
  await api('POST', search, { user: outsider, team: b, body: { collection: name, query }, status: 404 });
  await api('POST', search, { user: outsider, team: a, body: { collection: name, query }, status: 403 });
  await api('POST', '/api/kb/sources/' + sourceList.items[0].id + '/retry', { user: member, team: a, status: 403 });
  const draft = await submit(page, '第二份手册');
  await until(() => page.document.querySelector('.kb-collections [role="alert"]')?.textContent.includes('权限'), '降为只读后应拒绝写入');
  assert.equal(draft.value, '第二份手册');
  assert.equal((await list(member, a)).length, 1);
  await api('PATCH', membership, { user: owner, body: { role: 'member' } });
  page.document.querySelector('.kb-create button').click();
  await until(() => page.document.querySelector('.kb-main h1')?.textContent === '第二份手册', '恢复权限后应可原名重试');
  assert.equal((await list(member, a)).length, 2);
  await api('DELETE', membership, { user: owner });
  await api('GET', collections, { user: member, team: a, status: 403 });
  await until(() => !page.document.querySelector('.kb-collection-name'), '成员被移除后应清除当前页面的集合');
  page.close();

  const personal = await api('POST', collections, { body: { name: '本机笔记' } });
  assert.equal(personal.teamId, null);
  assert.deepEqual((await list()).map(item => item.id), [personal.id]);
  assert.deepEqual((await list(outsider, b)).map(item => item.id), [ownB.id]);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM kb_collection_acl WHERE collection_id=?').get(personal.id).n, 0);
  t.diagnostic('A 创建/刷新 200 (1)，B 200 (0)，未登录 401，非成员/失效团队 403，本机 200 (1)');
  const writes = statuses.filter(([method, path]) => method === 'POST' && path === collections).map(([, , status]) => status);
  assert.deepEqual(writes, [200, 409, 403, 200]);
  t.diagnostic('页面创建请求状态 ' + writes.join(' / '));
});
