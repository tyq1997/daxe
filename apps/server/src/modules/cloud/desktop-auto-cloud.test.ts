import { IssueService } from '../issues/service.ts';
/**
 * TAN-11183 验收：桌面登录后自动配对、隧道保活与多智能体云桥托管。
 *
 * 真实 Fastify 回环（云端 + 桌面两个隔离库）覆盖：
 * - 带云端 JWT 首次启动自动注册、加密凭据桥落盘、隧道在线、5 个本机智能体上云；
 * - 本地改模型/停用无需重启即刷新云端状态；
 * - 手机端吊销设备后 WS 4001 立即断开、凭据清理、不无限重试；
 * - 不配置任何 DAEX_CHAT_* 环境变量，自动领取手机回合并回传增量；
 * - 应用关闭时隧道与桥接器干净停止。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';
import { CloudTokenManager, MemoryCloudSessionBridge } from '../auth/cloud-session.ts';
import type { ChatProvider } from '../chat/native-sessions.ts';
import { ensureRemoteChatTables } from '../chat/remote-chat.ts';
import { MemoryDeviceCredentialBridge } from './device-credentials.ts';

const AUTH = 'tan11183-local-token';
const SECRET = 't'.repeat(48);
const PASSWORD = 'password-123';
const NOW_ISO = new Date().toISOString();

interface Fixture {
  cloud: ReturnType<typeof buildApp>;
  desktop: ReturnType<typeof buildApp>;
  cloudBase: string;
  cloudDb: string;
  desktopDb: string;
  ownerBearer: string;
  userId: string;
  credentials: MemoryDeviceCredentialBridge;
  fake: FakeState;
  dirs: string[];
}

interface FakeState {
  release?: () => void;
  steered?: string[];
  prompts: string[];
  selection?: [string | undefined, string | undefined];
  sessions: string[];
  prepares: number;
}

function fakeProvider(state: FakeState): ChatProvider {
  let counter = 0;
  const provider: ChatProvider = {
    mode: 'native',
    canCreate: true,
    detail: 'TAN-11183 fixture',
    list: async () => [],
    read: async (id) => ({
      session: { id, title: 'fixture', cwd: '/fixture', updatedAt: NOW_ISO },
      messages: [],
      busy: false,
    }),
    send: async (turn) => {
      state.prompts.push(turn.prompt);
      state.selection = [turn.model, turn.effort];
      const id = turn.sessionId ?? `native-auto-${++counter}`;
      state.sessions.push(id);
      turn.onSession({ id, title: 'fixture', cwd: '/fixture', updatedAt: NOW_ISO });
      turn.onDelta('第一段');
      if (turn.prompt === '云桥自动回合') {
        turn.onSteerReady?.('fixture-turn', async text => {
          (state.steered ??= []).push(text);
          return true;
        });
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 12000);
          state.release = () => { clearTimeout(timer); resolve(); };
        });
      }
      turn.onDelta('第二段');
      turn.onFinalText?.('第一段第二段');
    },
    prepareNewSession: async () => {
      state.prepares += 1;
      return {
        session: {
          id: `native-pre-${state.prepares}`,
          title: 'fixture',
          cwd: '/fixture',
          updatedAt: NOW_ISO,
        },
        settings: { models: [] },
      };
    },
  };
  return provider;
}

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows SQLite 句柄。
    }
  });
  return dir;
}

function seedLocalAgents(desktopDb: string): void {
  const db = openDatabase(desktopDb);
  ensureRemoteChatTables(db);
  const sql = db.sqlite;
  sql
    .prepare(
      `INSERT INTO teams (id, name, key, created_at, updated_at, version)
       VALUES ('team-a', '团队 A', 'TA', ?, ?, 1)`,
    )
    .run(NOW_ISO, NOW_ISO);
  sql.prepare("INSERT OR IGNORE INTO users (id,email,name,password_hash,created_at,updated_at) VALUES ('local-user','local@example.com','Local','x',?,?)").run(NOW_ISO, NOW_ISO);
  sql.prepare("INSERT OR IGNORE INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES ('team-a','local-user','owner',?,?)").run(NOW_ISO, NOW_ISO);
  // TAN-11178 的团队映射；云端团队 ID 由同步 worker 对齐后写入。
  sql
    .prepare(
      `INSERT INTO sync_id_map
         (team_id, entity_type, local_id, cloud_id, client_id, local_version, created_at, updated_at)
       VALUES ('team-a', 'team', 'team-a', 'team-a', 'desktop-fixture', 1, ?, ?)`,
    )
    .run(NOW_ISO, NOW_ISO);
  const insert = sql.prepare(
    `INSERT INTO agents
       (id, owner_user_id, name, adapter_type, team_id, enabled, health, connection_state,
        model_ref, available_models, cwd, adapter_config, scope, created_at, updated_at, version)
     VALUES (?, 'local-user', ?, ?, 'team-a', 1, 'connected', 'connected', ?, ?, ?, ?, 'local', ?, ?, 1)`,
  );
  const agents = [
    ['local-dsh-1', '本机 DSH', 'dsh', 'deepseek-v4.1-flash', '["deepseek-v4.1-flash"]', '{}'],
    ['local-workbuddy-1', 'WorkBuddy 桌面', 'workbuddy', 'wb-hy4-flash', '["wb-hy4-flash"]', '{}'],
    ['local-codex-1', 'Codex CLI', 'codex', 'gpt-5-codex', '["gpt-5-codex"]', '{}'],
    [
      'local-antigravity-1',
      '反重力',
      'antigravity',
      'gemini-2.5-pro',
      '["gemini-2.5-pro"]',
      '{}',
    ],
    [
      'local-external-1',
      '远程 DSH',
      'external',
      'remote-dsh-model',
      '["remote-dsh-model"]',
      '{"runtime":{"accessMode":"authorized-worker","mcpChannel":"bridge"}}',
    ],
  ] as const;
  for (const [id, name, adapter, model, models, config] of agents) {
    insert.run(id, name, adapter, model, models, process.cwd(), config, NOW_ISO, NOW_ISO);
  }
  sql.prepare("INSERT INTO automation_patrol_configs(id,team_id,owner_id,settings,name) VALUES (?,?,?,?,?)")
    .run('desktop-patrol', 'team-a', 'local-user', JSON.stringify({ dispatch: { agentId: 'local-dsh-1' }, projects: null }), '桌面轮巡验收');
  sql.prepare("INSERT INTO automation_patrol_configs(id,team_id,owner_id,settings,name) VALUES (?,?,?,?,?)")
    .run('legacy-patrol', 'team-a', 'local-user', '{}', '旧配置');
  sql.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('test-project','手机验收','mobile','team-a')").run();
  const issue = new IssueService(db).create({ teamId: 'team-a', title: '阻塞事项', projectId: 'test-project', state: 'todo' });
  const task = { issueId: issue.id, patrolId: 'desktop-patrol', projectId: 'test-project',
    identifier: issue.identifier, title: issue.title, projectName: '手机验收', phase: 'blocked', repairs: 0,
    runner: { agentId: 'local-dsh-1', model: 'm1', permission: 'workspace-write' },
    blocker: { at: NOW_ISO, reason: '等待人工确认', suggestion: '请提供说明', resume: 'ready', mode: 'manual' } };
  sql.prepare('INSERT INTO automation_patrol_tasks(issue_id,team_id,project_id,phase,data) VALUES (?,?,?,?,?)')
    .run(issue.id, 'team-a', 'test-project', task.phase, JSON.stringify(task));
  // 远程 external 智能体只有在真实桥接轮询时才算在线；夹具写入最近心跳。
  sql
    .prepare(
      `INSERT INTO remote_chat_presence (agent_id, first_poll, last_poll)
       VALUES ('local-external-1', ?, ?)`,
    )
    .run(new Date(Date.now() - 1_000).toISOString(), NOW_ISO);
  closeDatabase(db);
}

async function setup(t: TestContext): Promise<Fixture> {
  const cloudDir = tempDir(t, 'daex-tan11183-cloud-');
  const desktopDir = tempDir(t, 'daex-tan11183-desktop-');
  const cloudDb = join(cloudDir, 'cloud.db');
  const desktopDb = join(desktopDir, 'desktop.db');

  const cloudHandle = openDatabase(cloudDb);
  migrateDatabase(cloudHandle);
  const sql = cloudHandle.sqlite;
  sql
    .prepare(
      `INSERT INTO teams (id, name, key, created_at, updated_at, version)
       VALUES ('team-a', '团队 A', 'TA', ?, ?, 1)`,
    )
    .run(NOW_ISO, NOW_ISO);
  const auth = new AuthService(cloudHandle, { secret: SECRET });
  const owner = await auth.register({
    email: 'tan11183-owner@example.com',
    password: PASSWORD,
    name: 'owner',
  });
  sql.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(owner.user.id);
  sql
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at)
       VALUES ('team-a', ?, 'owner', ?, ?)`,
    )
    .run(owner.user.id, NOW_ISO, NOW_ISO);
  const login = await auth.login({
    email: 'tan11183-owner@example.com',
    password: PASSWORD,
    context: { deviceId: 'phone-fixture' },
  });
  closeDatabase(cloudHandle);

  const cloud = buildApp({
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: cloudDb, LOG_LEVEL: 'silent' },
    auth: { secret: SECRET },
  });
  t.after(async () => cloud.close().catch(() => undefined));
  await cloud.listen({ port: 0, host: '127.0.0.1' });
  const address = cloud.server.address();
  assert.ok(address && typeof address === 'object');
  const cloudBase = `http://127.0.0.1:${address.port}`;

  const desktopSeed = openDatabase(desktopDb);
  migrateDatabase(desktopSeed);
  closeDatabase(desktopSeed);
  seedLocalAgents(desktopDb);

  const cloudSessionBridge = new MemoryCloudSessionBridge();
  await cloudSessionBridge.save({
    accessToken: login.tokens.accessToken,
    refreshToken: login.tokens.refreshToken,
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  });
  const session = new CloudTokenManager({
    centralBase: cloudBase,
    bridge: cloudSessionBridge,
  });
  const credentials = new MemoryDeviceCredentialBridge();
  const fake: FakeState = { prompts: [], sessions: [], prepares: 0 };
  const desktop = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      DAEX_DB_PATH: desktopDb,
      LOG_LEVEL: 'silent',
      DAEX_AUTO_SYNC: '0',
    },
    auth: { secret: SECRET, cloudSession: session },
    desktopCloud: {
      enabled: true,
      origin: cloudBase,
      credentials,
      providerFactory: ({ agent }) => {
        const provider = fakeProvider(fake);
        if (agent.adapterType === 'codex') {
          const session = { id: 'pc-discussion', title: '桌面新建讨论', updatedAt: NOW_ISO, cwd: '/fixture' };
          provider.list = async () => [session];
          provider.read = async () => ({ session, busy: false, messages: [
            { id: 'question', role: 'user', content: '来自电脑', createdAt: NOW_ISO, status: 'done' },
            { id: 'answer', role: 'assistant', content: '电脑回答', createdAt: NOW_ISO, status: 'done' },
          ] });
        }
        if (agent.adapterType === 'codex') provider.settings = async () => ({
          models: [{ id: 'desktop-codex', label: 'Desktop Codex', efforts: [{ id: 'high', label: '高' }] }],
          defaultModel: 'desktop-codex',
        });
        return provider;
      },
      bridgePollMs: 50,
      reconcileMs: 300,
      agentDebounceMs: 40,
      retryBaseMs: 100,
      retryMaxMs: 500,
      validateMs: 5_000,
      deviceName: 'TAN-11183 测试桌面',
      version: '0.2.27',
    },
  });
  t.after(async () => desktop.close().catch(() => undefined));
  await desktop.ready();

  return {
    cloud,
    desktop,
    cloudBase,
    cloudDb,
    desktopDb,
    ownerBearer: `Bearer ${login.tokens.accessToken}`,
    userId: owner.user.id,
    credentials,
    fake,
    dirs: [cloudDir, desktopDir],
  };
}

function managerHeaders(fixture: Fixture): Record<string, string> {
  return {
    authorization: fixture.ownerBearer,
    'x-daex-team': 'team-a',
    'content-type': 'application/json',
  };
}

async function waitFor<T>(
  label: string,
  check: () => Promise<T | null | false | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${label} 超时${last ? `：${String(last)}` : ''}`);
}

async function deviceList(fixture: Fixture) {
  const response = await fixture.cloud.inject({
    method: 'GET',
    url: '/api/devices',
    headers: managerHeaders(fixture),
  });
  assert.equal(response.statusCode, 200, response.body);
  return (response.json() as {
    items: Array<{ id: string; status: string; name: string }>;
  }).items;
}

async function deviceAgents(fixture: Fixture, deviceId: string) {
  const response = await fixture.cloud.inject({
    method: 'GET',
    url: `/api/devices/${deviceId}/agents`,
    headers: managerHeaders(fixture),
  });
  if (response.statusCode !== 200) {
    return null;
  }
  return (response.json() as {
    items: Array<{
      agentId: string;
      localAgentId: string;
      name: string;
      adapterType: string;
      status: string;
      enabled: boolean;
      models: string[];
      defaultModel: string | null;
      chatBridgeReady: boolean;
    }>;
  }).items;
}

async function cloudStatuses(fixture: Fixture, deviceId: string) {
  const response = await fixture.cloud.inject({
    method: 'GET',
    url: `/api/agents/status?deviceId=${encodeURIComponent(deviceId)}&teamId=team-a`,
    headers: managerHeaders(fixture),
  });
  assert.equal(response.statusCode, 200, response.body);
  return (response.json() as {
    items: Array<{
      id: string;
      name: string;
      status: string;
      models: string[];
      defaultModel: string | null;
      chatBridgeReady: boolean;
    }>;
  }).items;
}

async function desktopCloudStatus(fixture: Fixture) {
  const response = await fixture.desktop.inject({
    method: 'GET',
    url: '/api/desktop/cloud/status',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(response.statusCode, 200, response.body);
  return (response.json() as {
    status: {
      enabled: boolean;
      state: string;
      revoked: boolean;
      tunnelStatus: string;
      deviceId: string | null;
      credentialsStored: boolean;
      bridges: number;
      agents: Array<{
        agentId: string;
        bridge: string;
        status: string;
        detail?: string;
      }>;
      lastError: string | null;
    };
  }).status;
}

test('桌面首次带云端 JWT 启动：自动注册、加密凭据、隧道在线并同步 5 个智能体', async (t) => {
  const fixture = await setup(t);

  const device = await waitFor('自动注册设备', async () => {
    const items = await deviceList(fixture);
    const first = items.length === 1 ? items[0] : null;
    return first && fixture.credentials.record?.deviceId === first.id ? first : null;
  });
  assert.equal(device.name, 'TAN-11183 测试桌面');
  assert.equal(fixture.credentials.record?.deviceId, device.id);
  assert.ok(fixture.credentials.record?.deviceToken);

  await waitFor('5 个智能体上云', async () => {
    const items = await cloudStatuses(fixture, device.id);
    return items.length === 5 ? items : null;
  });
  const synced = await deviceAgents(fixture, device.id);
  assert.ok(synced, '设备在线后必须能读取智能体清单');
  const byLocal = new Map(synced.map((item) => [item.localAgentId, item]));
  assert.equal(byLocal.get('local-dsh-1')?.name, '本机 DSH');
  assert.equal(byLocal.get('local-dsh-1')?.adapterType, 'dsh');
  assert.equal(byLocal.get('local-dsh-1')?.status, 'ok');
  assert.deepEqual(byLocal.get('local-dsh-1')?.models, ['deepseek-v4.1-flash']);
  assert.equal(byLocal.get('local-dsh-1')?.defaultModel, 'deepseek-v4.1-flash');

  const status = await waitFor('桥接器启动', async () => {
    const current = await desktopCloudStatus(fixture);
    return current.state === 'online' && current.bridges === 5 ? current : null;
  });
  assert.equal(status.tunnelStatus, 'online');
  assert.equal(status.credentialsStored, true);
  assert.equal(status.agents.length, 5);
  const pcRead = async (url: string) => {
    const response = await fixture.cloud.inject({ method: 'GET', url, headers: {
      authorization: fixture.ownerBearer, 'x-daex-team': 'team-a', 'x-daex-device-id': 'phone-fixture',
    } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().items as Array<{ agentId: string; agentName: string; name: string; desktopOnly: boolean;
      desktop: { key: string; models: { id: string; efforts: { id: string }[] }[] } }>;
  };
  const directory = await waitFor('桌面模型菜单与设备分组', async () => {
    const rows = await pcRead('/api/chat/cloud/desktop-directory?teamId=team-a');
    return rows.find(row => row.agentName === 'Codex CLI')?.desktop.models[0]?.id === 'desktop-codex' ? rows : null;
  });
  assert.equal(directory.find(r => r.agentName === 'Codex CLI')?.desktop.models[0]?.efforts[0]?.id, 'high');
  assert.equal(new Set(directory.map(r => r.desktop.key)).size, 2);
  // The physical host also keeps historical probe rows that are absent from the current desktop picker.
  const probeDb = openDatabase(fixture.cloudDb);
  try {
    assert.ok(probeDb.sqlite.prepare(`SELECT 1 FROM device_agent_capabilities
      WHERE device_id=? AND source='probe' AND enabled=1`).get(device.id));
  } finally { closeDatabase(probeDb); }
  const planning = await fixture.cloud.inject({ url: '/api/smart-issues/team-a/capabilities',
    headers: { authorization: fixture.ownerBearer, 'x-daex-team': 'team-a', 'x-daex-device-id': 'phone-fixture' } });
  assert.equal(planning.statusCode, 200, planning.body);
  const choices = planning.json().devices.find((d: {id: string}) => d.id === device.id).agents;
  assert.equal(choices.length, directory.length);
  assert.deepEqual(choices.map((choice: {agentId: string}) => choice.agentId).sort(), directory.map(row => row.agentId).sort());
  const imported = await waitFor('手机能读到电脑新建的原生会话', async () => {
    const res = await fixture.cloud.inject({ url: '/api/chat/cloud/threads?teamId=team-a',
      headers: { authorization: fixture.ownerBearer, 'x-daex-device-id': 'phone-fixture' } });
    return res.json().items.find((item: { title: string; lastMessagePreview: string }) =>
      item.title === '桌面新建讨论' && item.lastMessagePreview === '电脑回答') ?? null;
  });
  assert.equal(imported.targetDeviceId, device.id);
  await waitFor('桌面真实轮巡显示在手机', async () => (await pcRead('/api/automation/patrol'))
    .find(r => r.name === '桌面轮巡验收' && r.desktopOnly) ?? null);
  const exec = (command: object, host = device.id) => fixture.cloud.inject({
    method: 'POST', url: '/api/automation/mobile-execution', headers: {
      authorization: fixture.ownerBearer, 'x-daex-team': 'team-a', 'x-daex-device-id': 'phone-fixture',
    }, payload: { deviceId: host, teamId: 'team-a', command },
  });
  const queue = await exec({ op: 'queue', patrolId: 'desktop-patrol' });
  assert.equal(queue.statusCode, 200, queue.body);
  assert.equal(queue.json().items.length, 1, queue.body);
  const issueId = queue.json().items[0].issueId;
  const options = await exec({ op: 'patrol-options' });
  assert.equal(options.statusCode, 200, options.body);
  assert.equal(options.json().items[0].issueId, issueId);
  assert.ok(options.json().projects.some((p: {id: string}) => p.id === 'test-project'));
  assert.ok(options.json().agents.some((a: {id: string}) => a.id === 'local-dsh-1'));
  assert.deepEqual((await exec({ op: 'patrol-options', offset: 200 })).json(), { items: [], total: 1 });
  const create = { op: 'create-patrol', requestId: '48704095-953b-46c9-aefb-2e228c1c15c1', name: '手机指定事项',
    settings: { projects: ['test-project'], issueIds: [issueId], milestoneIds: null, enabled: false,
      intervalMinutes: 5, instructions: '', issueRoutes: [], capacity: { automatic: false },
      dispatch: { agentId: 'local-dsh-1', permission: 'workspace-write' },
      executor: { agentIds: ['local-dsh-1'], agents: [{ agentId: 'local-dsh-1', permission: 'auto' }] } } };
  assert.equal((await exec(create, 'other-host')).statusCode, 403);
  assert.equal((await exec({ ...create, settings: { ...create.settings, projects: [] } })).statusCode, 400);
  assert.equal((await exec({ ...create, settings: { ...create.settings, issueIds: ['missing'] } })).statusCode, 409);
  const created = await exec(create);
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().enabled, false);
  assert.ok(created.json().id);
  assert.deepEqual((await exec(create)).json(), created.json());
  assert.equal((await exec({ op: 'queue', patrolId: created.json().id })).json().items[0].issueId, issueId);
  const inspect = await exec({ op: 'inspect', patrolId: 'desktop-patrol', issueId });
  assert.equal(inspect.statusCode, 200, inspect.body);
  assert.equal(inspect.json().blocker.at, NOW_ISO);
  const resolve = { op: 'resolve', patrolId: 'desktop-patrol', issueId, text: '已确认', at: NOW_ISO };
  assert.equal((await exec({ ...resolve, at: 'obsolete' })).statusCode, 409);
  const queued = await exec(resolve);
  assert.equal(queued.statusCode, 200, queued.body);
  assert.equal(queued.json().queued, true);
  assert.equal((await exec(resolve)).statusCode, 409);
  const comment = await exec({ op: 'comment', issueId, text: '手机评审意见' });
  assert.equal(comment.statusCode, 200, comment.body);
  const global = await exec({ op: 'inspect', issueId });
  assert.equal(global.statusCode, 200, global.body);
  assert.ok(global.json().comments.includes('手机评审意见'));
  assert.equal((await exec({ op: 'queue' }, 'other-host')).statusCode, 403);
  assert.equal((await exec({ op: 'state', patrolId: 'not-here', enabled: true })).statusCode, 409);
  const pause = await exec({ op: 'state', patrolId: 'desktop-patrol', enabled: false });
  assert.equal(pause.statusCode, 200, pause.body);
  assert.equal(pause.json().enabled, false);
  await waitFor('远程智能体桥接就绪', async () => {
    const items = await cloudStatuses(fixture, device.id);
    return items.find((item) => item.name === '远程 DSH')?.chatBridgeReady ? true : null;
  });

  // 工作目录非法的智能体只跳过自身，诊断原因可见，其余桥接不受影响。
  const badDb = openDatabase(fixture.desktopDb);
  badDb.sqlite
    .prepare(
      `INSERT INTO agents
         (id, owner_user_id, name, adapter_type, team_id, enabled, health, connection_state,
          model_ref, available_models, cwd, adapter_config, scope, created_at, updated_at, version)
       VALUES ('local-bad-cwd', 'local-user', '坏目录 DSH', 'dsh', 'team-a', 1, 'connected',
               'connected', 'deepseek-v4.1-flash', '["deepseek-v4.1-flash"]', 'relative/path',
               '{}', 'local', ?, ?, 1)`,
    )
    .run(NOW_ISO, NOW_ISO);
  closeDatabase(badDb);
  const skipped = await waitFor('坏目录智能体被跳过', async () => {
    const current = await desktopCloudStatus(fixture);
    const bad = current.agents.find((item) => item.agentId === 'local-bad-cwd');
    return bad?.bridge === 'skipped' && /绝对路径/.test(bad.detail ?? '') ? current : null;
  });
  assert.equal(skipped.bridges, 5, '坏目录不能影响其余 5 个智能体的桥接');

  // 无需重启：改模型 + 停用 WorkBuddy，云端状态自动刷新。
  const patch = await fixture.desktop.inject({
    method: 'PATCH',
    url: '/api/agents/local-dsh-1',
    headers: { 'x-daex-token': AUTH, 'content-type': 'application/json' },
    payload: { modelRef: 'deepseek-v4.1', version: 1 },
  });
  assert.equal(patch.statusCode, 200, patch.body);
  const disable = await fixture.desktop.inject({
    method: 'POST',
    url: '/api/agents/local-workbuddy-1/enabled',
    headers: { 'x-daex-token': AUTH, 'content-type': 'application/json' },
    payload: { enabled: false },
  });
  assert.equal(disable.statusCode, 200, disable.body);

  const updated = await waitFor('云端模型/停用状态刷新', async () => {
    const items = await cloudStatuses(fixture, device.id);
    const dsh = items.find((item) => item.name === '本机 DSH');
    const workbuddy = items.find((item) => item.name === 'WorkBuddy 桌面');
    return dsh?.defaultModel === 'deepseek-v4.1' && workbuddy?.status === 'paused'
      ? { dsh, workbuddy }
      : null;
  });
  assert.deepEqual(updated.dsh.models, ['deepseek-v4.1-flash', 'deepseek-v4.1']);

  // 云端创建手机线程并发送回合：桌面自动领取、执行、回传两段增量与 final。
  const agentId = synced.find((item) => item.localAgentId === 'local-dsh-1')!.agentId;
  const thread = await fixture.cloud.inject({
    method: 'POST',
    url: '/api/chat/cloud/threads',
    headers: {
      authorization: fixture.ownerBearer,
      'content-type': 'application/json',
      'x-daex-device-id': 'phone-fixture',
    },
    payload: {
      teamId: 'team-a',
      targetDeviceId: device.id,
      agentId,
      clientThreadId: 'tan11183-thread-1',
      title: 'TAN-11183 云桥',
    },
  });
  assert.equal(thread.statusCode, 201, thread.body);
  const threadId = (thread.json() as { thread: { id: string } }).thread.id;
  const send = await fixture.cloud.inject({
    method: 'POST',
    url: `/api/chat/cloud/threads/${threadId}/turns`,
    headers: {
      authorization: fixture.ownerBearer,
      'content-type': 'application/json',
      'x-daex-device-id': 'phone-fixture',
    },
    payload: { clientMessageId: 'tan11183-msg-1', prompt: '云桥自动回合', model: 'deepseek-v4.1-flash', effort: 'high' },
  });
  assert.equal(send.statusCode, 202, send.body);
  const turnId = (send.json() as { turn: { id: string } }).turn.id;

  await waitFor('插话通道', async () => fixture.fake.release ?? null, 15000);
  const steer = () => fixture.cloud.inject({
    method: 'POST', url: `/api/chat/cloud/threads/${threadId}/turns/${turnId}/steers`,
    headers: { authorization: fixture.ownerBearer, 'x-daex-device-id': 'phone-fixture' },
    payload: { clientSteerId: 'steer-test', text: '补充说明', attachmentIds: [] },
  });
  try {
    const first = await steer();
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().steer.status, 'inserted');
    assert.equal((await steer()).json().duplicate, true);
    assert.deepEqual(fixture.fake.steered, ['补充说明']);
  } finally {
    fixture.fake.release?.();
  }
  await waitFor(
    '云桥回合完成',
    async () => {
      const response = await fixture.cloud.inject({
        method: 'GET',
        url: `/api/chat/cloud/threads/${threadId}`,
        headers: {
          authorization: fixture.ownerBearer,
          'x-daex-device-id': 'phone-fixture',
        },
      });
      assert.equal(response.statusCode, 200, response.body);
      const detail = response.json() as {
        messages: Array<{ role: string; content: string; turnId: string | null }>;
        turns: Array<{ id: string; status: string }>;
      };
      const turn = detail.turns.find((item) => item.id === turnId);
      const assistant = detail.messages.find(
        (item) => item.role === 'assistant' && item.turnId === turnId,
      );
      return turn?.status === 'completed' && assistant?.content === '第一段第二段'
        ? { detail }
        : null;
    },
    20_000,
  );
  assert.deepEqual(fixture.fake.prompts, ['云桥自动回合']);
  assert.deepEqual(fixture.fake.selection, ['deepseek-v4.1-flash', 'high']);
  const events = openDatabase(fixture.cloudDb);
  const deltaCount = (
    events.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM chat_cloud_events WHERE turn_id = ? AND type = 'turn.delta'",
      )
      .get(turnId) as { n: number }
  ).n;
  closeDatabase(events);
  assert.equal(deltaCount, 2, '桥接必须回传两段增量');

  // Resume the imported desktop thread itself, not another mobile-only conversation.
  const follow = await fixture.cloud.inject({
    method: 'POST', url: `/api/chat/cloud/threads/${imported.id}/turns`,
    headers: { ...managerHeaders(fixture), 'x-daex-device-id': 'phone-fixture' },
    payload: { clientMessageId: 'mobile-follow-up', prompt: '手机续聊', model: 'desktop-codex', effort: 'high' },
  });
  assert.equal(follow.statusCode, 202, follow.body);
  await waitFor('手机续聊回到同一桌面原线程', async () => {
    const detail = await fixture.cloud.inject({
      url: `/api/chat/cloud/threads/${imported.id}`,
      headers: { authorization: fixture.ownerBearer, 'x-daex-device-id': 'phone-fixture' },
    });
    const messages = detail.json().messages.map((row: {content: string}) => row.content);
    return messages.length === 4 && messages[3] === '第一段第二段' ? messages : null;
  });
  assert.equal(fixture.fake.sessions.at(-1), 'pc-discussion');
  assert.deepEqual(fixture.fake.selection, ['desktop-codex', 'high']);

  // 手机端吊销：WS 4001 → 立即停止重连、清理设备凭据。
  const revoke = await fixture.cloud.inject({
    method: 'POST',
    url: `/api/devices/${device.id}/revoke`,
    headers: managerHeaders(fixture),
    payload: {},
  });
  assert.equal(revoke.statusCode, 200, revoke.body);
  const revoked = await waitFor('桌面收到吊销', async () => {
    const current = await desktopCloudStatus(fixture);
    return current.revoked && current.state === 'revoked' ? current : null;
  });
  assert.equal(revoked.enabled, false);
  assert.equal(revoked.tunnelStatus, 'stopped');
  assert.equal(revoked.credentialsStored, false);
  assert.equal(fixture.credentials.record, null, '吊销后必须清理本地设备凭据');
  assert.ok(fixture.credentials.clears >= 1);

  // 等一段时间，不得自动重建隧道/重新注册（不无限重试）。
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.equal((await deviceList(fixture)).length, 1, '吊销后不得自动注册新设备');
  const stillRevoked = await desktopCloudStatus(fixture);
  assert.equal(stillRevoked.state, 'revoked');
  assert.equal(fixture.credentials.record, null);

  // 用户一键重连：换新 installId 重新配对，旧吊销设备不复活。
  const reconnect = await fixture.desktop.inject({
    method: 'POST',
    url: '/api/desktop/cloud/reconnect',
    headers: { 'x-daex-token': AUTH, 'content-type': 'application/json' },
    payload: {},
  });
  assert.equal(reconnect.statusCode, 200, reconnect.body);
  const reconnected = await waitFor('一键重连新设备', async () => {
    const items = await deviceList(fixture);
    const online = items.find((item) => item.status !== 'revoked' && item.id !== device.id);
    if (!online) return null;
    const current = await desktopCloudStatus(fixture);
    return current.state === 'online' && current.deviceId === online.id ? current : null;
  });
  assert.equal(reconnected.revoked, false);
  assert.equal((await deviceList(fixture)).length, 2, '重连应新建设备而不是复活 revoked 行');

  // 在线状态下的一键重连：复用有效凭据重开隧道并恢复全部桥接。
  const onlineReconnect = await fixture.desktop.inject({
    method: 'POST',
    url: '/api/desktop/cloud/reconnect',
    headers: { 'x-daex-token': AUTH, 'content-type': 'application/json' },
    payload: {},
  });
  assert.equal(onlineReconnect.statusCode, 200, onlineReconnect.body);
  await waitFor('在线重连恢复桥接', async () => {
    const current = await desktopCloudStatus(fixture);
    // WorkBuddy 在前面的步骤已被停用，所以在线重连只应恢复其余 4 个。
    return current.state === 'online' && current.bridges === 4 ? current : null;
  });

  // 退出：隧道关闭后云端设备立即离线，桥接器随 app onClose 停止。
  await fixture.desktop.close();
  const offline = await waitFor('桌面退出后设备离线', async () => {
    const items = await deviceList(fixture);
    const current = items.find((item) => item.id === reconnected.deviceId);
    return current?.status === 'offline' ? current : null;
  });
  assert.equal(offline.status, 'offline');
});
