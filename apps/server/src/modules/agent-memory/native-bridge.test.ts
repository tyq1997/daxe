import { rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AgentService } from '../agents/service.ts';
import { CreateAgentSchema } from '../agents/schemas.ts';
import { AgentMemoryConnections } from './connections.ts';
import { SqliteMemoryBackend } from './sqlite-memory.ts';
import { nativeBridge } from './native-bridge.ts';
import { installClientMcpRouting, installNativeHook } from './native-install.ts';
import {
  DAXE_DELEGATION_GUIDE,
  DAXE_MCP_ROUTING_RULE_END,
  DAXE_MCP_ROUTING_RULE_START,
  buildDaxeIntentHint,
} from '@daex/core/mcp-guide';

test('Codex 本机首次接入须确认精确命令，信任保留且不影响其他钩子', async t => {
  if (spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['codex']).status !== 0) return t.skip('无本机 Codex CLI');
  const home = mkdtempSync(join(tmpdir(), 'daxe-codex-review-'));
  const token = 'test-desktop-native-memory';
  const root = join(home, '.codex');
  mkdirSync(root);
  const config = join(root, 'config.toml');
  writeFileSync(config, '[hooks.state."another"]\ntrusted_hash = "untouched"\n');
  const app = buildApp({
    nativeMemoryHome: home,
    env: { NODE_ENV: 'test', ELECTRON_RUN_AS_NODE: '1', AUTH_TOKEN: token, LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(home, 'new.db'), DAEX_BOOTSTRAP_DEFAULT_TEAM: '0' },
  });
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const headers = { 'x-daex-token': token };
  const res = await app.inject({ method: 'POST', url: '/api/agents', headers,
    payload: { name: 'Codex', adapterType: 'codex', command: 'codex' } });
  assert.equal(res.statusCode, 201, res.body);
  const url = '/api/agents/' + res.json().id + '/memory/codex-hook';
  const read = () => app.inject({ method: 'GET', url, headers });
  const accept = (fingerprint: string, confirm = true) => app.inject({ method: 'POST', url, headers, payload: { confirm, fingerprint } });
  const status = await read();
  assert.equal(status.statusCode, 200, status.body);
  const { command, trusted, fingerprint } = status.json();
  assert.equal(trusted, false);
  assert.ok(command.includes(root.replaceAll('\\', '/')));
  assert.equal((await app.inject({ method: 'GET', url, headers, remoteAddress: '192.0.2.1' })).statusCode, 403);
  assert.ok((await accept(fingerprint, false)).statusCode >= 400);
  assert.ok((await accept('0'.repeat(64))).statusCode >= 400);
  assert.equal((await read()).json().trusted, false);
  const accepted = await accept(fingerprint);
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(accepted.json().trusted, true);
  const file = join(root, 'hooks.json');
  const settings = JSON.parse(readFileSync(file, 'utf8'));
  settings.hooks.UserPromptSubmit.push({ hooks: [{ type: 'command', command: 'other' }] });
  writeFileSync(file, JSON.stringify(settings));
  installNativeHook('codex', root, '{}');
  assert.equal((await read()).json().trusted, true);
  assert.match(readFileSync(config, 'utf8'), /untouched/);
  assert.equal(readFileSync(config, 'utf8').match(/trusted_hash/g)?.length, 2);
  writeFileSync(join(root, 'daxe-memory.mjs'), 'changed');
  assert.ok((await accept(fingerprint)).statusCode >= 400);
  await app.inject({ method: 'POST', url: '/api/agents/' + res.json().id + '/memory/consent', headers, payload: { granted: false } });
  assert.equal((await read()).statusCode, 403);
});

test('临时桌面服务未指定客户端根目录时，即使是开发模式也不接管记忆钩子', async t => {
  const home = mkdtempSync(join(tmpdir(), 'daxe-no-client-home-'));
  const root = join(home, '.dsh');
  const token = 'test-desktop-native-memory';
  const app = buildApp({
    env: { NODE_ENV: 'development', ELECTRON_RUN_AS_NODE: '1', AUTH_TOKEN: token, LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(home, 'new.db'), DAEX_BOOTSTRAP_DEFAULT_TEAM: '0', DSH_HOME: root },
  });
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const res = await app.inject({ method: 'POST', url: '/api/agents', headers: { 'x-daex-token': token },
    payload: { name: 'dsh', adapterType: 'dsh', command: 'dsh' } });
  assert.equal(res.statusCode, 201, res.body);
  for (const file of ['daxe-memory.mjs', 'daxe-memory.json']) assert.equal(existsSync(join(root, file)), false);
});

test('桌面首次接入走真实添加接口，返回前落下配置，撤回授权不必重启', async t => {
  const home = mkdtempSync(join(tmpdir(), 'daxe-first-run-'));
  const token = 'test-desktop-native-memory';
  const app = buildApp({
    nativeMemoryHome: home,
    env: { NODE_ENV: 'test', ELECTRON_RUN_AS_NODE: '1', AUTH_TOKEN: token, LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(home, 'new.db'), DAEX_BOOTSTRAP_DEFAULT_TEAM: '0' },
  });
  t.after(async () => { await app.close(); rmSync(home, { recursive: true, force: true }); });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const headers = { 'x-daex-token': token };
  for (const client of ['workbuddy', 'dsh']) {
    const endpoint = join(home, '.' + client, 'daxe-memory.json');
    assert.equal(existsSync(endpoint), false);
    const res = await app.inject({ method: 'POST', url: '/api/agents', headers,
      payload: { name: client, adapterType: client, command: client } });
    assert.equal(res.statusCode, 201, res.body);
    assert.ok(existsSync(endpoint));
    const revoke = await app.inject({ method: 'POST', url: '/api/agents/' + res.json().id + '/memory/consent',
      headers, payload: { granted: false } });
    assert.equal(revoke.statusCode, 200, revoke.body);
    assert.equal(existsSync(endpoint), false);
  }
});

test('新用户首次添加本机智能体即安装，按账号和目录判断权限，停用后撤销', async t => {
  const home = mkdtempSync(join(tmpdir(), 'daxe-native-'));
  const db = openDatabase(join(home, 'test.db'));
  migrateDatabase(db);
  const registry = new AgentService(db);
  const connections = new AgentMemoryConnections(() => db, () => new SqliteMemoryBackend(db));
  const bridge = nativeBridge({
    db: () => db, access: (id, teamId) => connections.assertAllowed({ id, teamId }, { write: true }),
    context: async () => ['fixture'], personal: async () => ['owner-note'], log: () => {},
  }, {}, home);
  t.after(() => { bridge.close(); closeDatabase(db); rmSync(home, { recursive: true, force: true }); });
  await bridge.start();
  const sessionId = 'abcd1234-2222-3333-4444-555555555555';
  for (const client of ['dsh', 'workbuddy'] as const) {
    const root = join(home, '.' + client);
    const endpoint = join(root, 'daxe-memory.json');
    assert.equal(existsSync(endpoint), false);
    const created = registry.create(CreateAgentSchema.parse({ name: client, adapterType: client, command: client }));
    bridge.reconcile();
    const { port, token } = JSON.parse(readFileSync(endpoint, 'utf8'));
    const config = join(root, client === 'dsh' ? 'profiles/desktop/cordis.patch.yml' : 'settings.json');
    const contents = readFileSync(config, 'utf8');
    assert.match(contents, /daxe-memory\.mjs/);
    assert.ok(!contents.includes(token));
    bridge.reconcile('local-user', true);
    assert.equal(readFileSync(config, 'utf8'), contents);
    const query = async (auth: string, cwd = home) => fetch('http://127.0.0.1:' + port + '/recall', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth },
      body: JSON.stringify({ sessionId, cwd, prompt: '个人记忆中我的偏好是什么' }),
    });
    if (client === 'workbuddy') {
      const buddy = new Database(join(root, 'workbuddy.db'));
      buddy.exec('CREATE TABLE sessions(id, cwd, user_id, deleted_at)');
      buddy.prepare('INSERT INTO sessions VALUES(?,?,?,NULL)').run(sessionId, home, 'aaaaaaaa-2222-3333-4444-555555555555');
      buddy.close();
      assert.equal((await query(token, join(home, 'foreign'))).status, 403);
      assert.equal(existsSync(join(home, 'workbuddy-desktop.json')), false);
    }
    assert.equal((await query('wrong')).status, 403);
    assert.match(await (await query(token)).text(), /owner-note/);
    db.sqlite.prepare("UPDATE agent_memory_connections SET consent='withdrawn' WHERE agent_id=?").run(created.id);
    assert.equal((await query(token)).status, 403);
    bridge.reconcile();
    assert.equal(existsSync(endpoint), false);
    assert.doesNotMatch(readFileSync(config, 'utf8'), /daxe-memory\.mjs/);
  }
});

test('合并保留原有插件和钩子，格式错误时不覆盖', t => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'profiles/desktop'), { recursive: true });
  const dsh = join(root, 'profiles/desktop/cordis.patch.yml');
  const wb = join(root, 'settings.json');
  const before = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'other' }] }] }, other: true };
  writeFileSync(wb, JSON.stringify(before));
  writeFileSync(dsh, '# my profile\n- insert:\n    - id: my-plugin\n');
  for (const client of ['dsh', 'workbuddy'] as const) {
    installNativeHook(client, root, '{}');
    installNativeHook(client, root, null);
  }
  assert.deepEqual(JSON.parse(readFileSync(wb, 'utf8')), before);
  assert.equal(readFileSync(dsh, 'utf8'), '# my profile\n- insert:\n    - id: my-plugin\n');
  writeFileSync(wb, '{invalid');
  assert.throws(() => installNativeHook('workbuddy', root, '{}'));
  assert.equal(readFileSync(wb, 'utf8'), '{invalid');
});

test('跨智能体自动同步 MCP 路由规则与 Skill：保留用户内容、幂等更新、停用清理且标记损坏不覆盖', t => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-routing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cases = [
    { client: 'dsh', file: 'AGENTS.md', hasSkill: true },
    { client: 'antigravity', file: 'GEMINI.md', hasSkill: true },
    { client: 'claude', file: 'CLAUDE.md', hasSkill: false },
    { client: 'codex', file: 'AGENTS.md', hasSkill: false },
    { client: 'gemini', file: 'GEMINI.md', hasSkill: false },
    { client: 'workbuddy', file: 'AGENTS.md', hasSkill: false },
    { client: 'grok', file: 'AGENTS.md', hasSkill: false },
  ] as const;
  for (const { client, file, hasSkill } of cases) {
    const dir = join(root, client);
    mkdirSync(dir, { recursive: true });
    const rulePath = join(dir, file);
    writeFileSync(rulePath, '# 用户自定义规则\n保留我\n');
    installClientMcpRouting(client, dir, true);
    const first = readFileSync(rulePath, 'utf8');
    assert.match(first, /^# 用户自定义规则\n保留我/);
    assert.ok(first.includes(DAXE_MCP_ROUTING_RULE_START));
    assert.ok(first.includes('read_agent_session'));
    assert.ok(first.includes('dispatch_issue_to_agent'));
    assert.ok(first.includes(DAXE_MCP_ROUTING_RULE_END));
    // 幂等性
    installClientMcpRouting(client, dir, true);
    assert.equal(readFileSync(rulePath, 'utf8'), first);
    if (hasSkill) {
      const skillPath = join(dir, 'skills', 'daxe-mcp', 'SKILL.md');
      assert.ok(existsSync(skillPath));
      assert.match(readFileSync(skillPath, 'utf8'), /name: daxe-mcp/);
    }
    // 停用后仅移除受管块，用户内容完整保留
    installClientMcpRouting(client, dir, false);
    assert.equal(readFileSync(rulePath, 'utf8'), '# 用户自定义规则\n保留我\n');
    if (hasSkill) {
      assert.equal(existsSync(join(dir, 'skills', 'daxe-mcp', 'SKILL.md')), false);
    }
  }
  // 无原有内容时，停用后自动清理空文件
  const cleanDir = join(root, 'clean-codex');
  installClientMcpRouting('codex', cleanDir, true);
  assert.ok(existsSync(join(cleanDir, 'AGENTS.md')));
  installClientMcpRouting('codex', cleanDir, false);
  assert.equal(existsSync(join(cleanDir, 'AGENTS.md')), false);
  // 标记不完整时拒绝覆盖
  const brokenDir = join(root, 'broken');
  mkdirSync(brokenDir, { recursive: true });
  writeFileSync(join(brokenDir, 'CLAUDE.md'), `${DAXE_MCP_ROUTING_RULE_START}\nbroken`);
  assert.throws(() => installClientMcpRouting('claude', brokenDir, true), /标记不完整/);
  assert.equal(readFileSync(join(brokenDir, 'CLAUDE.md'), 'utf8'), `${DAXE_MCP_ROUTING_RULE_START}\nbroken`);
});

test('MCP 指引倒金字塔置顶，且意图提示精准覆盖跨会话/派单/轮巡/知识库/事项', () => {
  assert.ok(DAXE_DELEGATION_GUIDE.startsWith('【Daxe MCP 优先路由速查】'));
  assert.match(buildDaxeIntentHint('请继续 codex://threads/01a22b45 未完成任务'), /read_agent_session/);
  assert.match(buildDaxeIntentHint('把这条任务派单给 Codex 执行'), /dispatch_issue_to_agent/);
  assert.match(buildDaxeIntentHint('查一下轮巡阻塞原因'), /list_patrol_blockers/);
  assert.match(buildDaxeIntentHint('查一下知识库和团队记忆'), /search_kb/);
  assert.match(buildDaxeIntentHint('帮我拆分并新建事项'), /create_issue/);
  assert.equal(buildDaxeIntentHint('今天天气怎么样'), '');
});

test('更新七个平台的受管钩子，只保留一份记忆入口和用户插件', t => {
  const home = mkdtempSync(join(tmpdir(), 'daxe-hook-upgrade-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const clients = { dsh: 'profiles/desktop/cordis.patch.yml', workbuddy: 'settings.json', claude: 'settings.json',
    codex: 'hooks.json', antigravity: 'hooks.json', gemini: 'settings.json', grok: 'hooks/daxe-memory.json' } as const;
  for (const client of Object.keys(clients) as Array<keyof typeof clients>) {
    const root = join(home, client);
    const config = join(root, clients[client]);
    const oldConfig = config.replace('daxe-memory.json', 'daxe-honcho.json');
    const oldScript = join(root, 'daxe-honcho.mjs');
    const oldEndpoint = join(root, 'daxe-honcho.json');
    const descriptor = JSON.stringify({ port: 18888, token: 'a'.repeat(64) });
    mkdirSync(join(root, 'profiles/desktop'), { recursive: true });
    mkdirSync(join(root, 'hooks'), { recursive: true });
    const custom = client === 'dsh' ? '- insert:\n    - id: user-plugin\n' : '{"other":"user-plugin"}';
    writeFileSync(config, client === 'grok' ? '{}' : custom);
    installNativeHook(client, root, descriptor);
    const old = readFileSync(config, 'utf8').replaceAll('daxe-memory.mjs', 'daxe-honcho.mjs')
      .replaceAll('id: daxe-memory\n', 'id: daxe-honcho-memory\n').replaceAll('"daxe-memory":', '"daxe-honcho-memory":')
      .replaceAll('Daxe Memory', 'Daxe Honcho');
    writeFileSync(oldConfig, old);
    const source = readFileSync(join(root, 'daxe-memory.mjs'), 'utf8')
      .replaceAll('daxe-memory', 'daxe-honcho').replace("name = 'daxe-honcho'", "name = 'daxe-honcho-memory'");
    writeFileSync(oldScript, source);
    writeFileSync(oldEndpoint, descriptor);
    rmSync(join(root, 'daxe-memory.mjs'));
    rmSync(join(root, 'daxe-memory.json'));
    if (client === 'grok') rmSync(config);
    installNativeHook(client, root, descriptor);
    const first = readFileSync(config, 'utf8');
    assert.doesNotMatch(first, /honcho/i, client);
    assert.match(first, /daxe-memory\.mjs/, client);
    if (client !== 'grok') assert.match(first, /user-plugin/, client);
    assert.equal(existsSync(oldScript) || existsSync(oldEndpoint), false, client);
    if (client === 'grok') assert.equal(existsSync(oldConfig), false);
    installNativeHook(client, root, descriptor);
    assert.equal(readFileSync(config, 'utf8'), first);
  }
});
