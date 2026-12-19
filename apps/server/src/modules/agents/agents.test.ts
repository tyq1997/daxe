import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { issueLabels, issues, labels, runs, teams } from '../../db/schema.ts';
import { RunService } from '../runs/service.ts';
import { DispatcherService } from '../dispatcher/service.ts';
import { AgentService } from './service.ts';
import { AGENT_PRESETS } from './schemas.ts';
import { signToken } from '../auth/tokens.ts';

const AUTH = 'test-token';

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-agents-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows 上 SQLite WAL 句柄可能短暂占用目录；清理失败不影响断言。
    }
  });
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  closeDatabase(handle);
  return path;
}

function appWith(path: string) {
  return buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path } });
}

const headers = { 'x-daex-token': AUTH };

test('CRUD：创建 → 编辑 → 克隆 → 删除；重启（新 app）后配置仍在', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers,
      payload: {
        name: '我的 Claude',
        adapterType: 'claude',
        command: 'claude',
        args: ['-p', '--output-format', 'stream-json'],
        env: { ANTHROPIC_BASE_URL: 'https://example.invalid' },
        deviceId: 'dev-1',
        scope: 'local',
        models: ['claude-sonnet-4'],
        autoProcessMode: 'all',
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const agent = created.json();
    assert.equal(agent.name, '我的 Claude');
    assert.deepEqual(agent.args, ['-p', '--output-format', 'stream-json']);
    assert.equal(agent.health, 'unknown');
    assert.equal(agent.maxConcurrentRuns, null, '新建未明确指定时不限并发');
    assert.equal(agent.autoProcessMode, 'all', 'autoProcessMode 应随创建落库并回显');

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/agents/${agent.id}`,
      headers,
      payload: {
        version: 1,
        name: '改名后的 Claude',
        maxConcurrentRuns: 2,
        autoProcessMode: 'assigned',
      },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.equal(patched.json().name, '改名后的 Claude');
    assert.equal(patched.json().version, 2);
    assert.equal(patched.json().maxConcurrentRuns, 2);
    assert.equal(patched.json().autoProcessMode, 'assigned', 'autoProcessMode 可更新');

    const cloned = await app.inject({
      method: 'POST',
      url: `/api/agents/${agent.id}/clone`,
      headers,
      payload: { name: '副本' },
    });
    assert.equal(cloned.statusCode, 201, cloned.body);
    assert.equal(cloned.json().name, '副本');
    assert.equal(cloned.json().maxConcurrentRuns, 2);
    assert.notEqual(cloned.json().id, agent.id);
    assert.equal(cloned.json().presetKey, null, '克隆不带 presetKey，避免唯一冲突');

    const cleared = await app.inject({
      method: 'PATCH',
      url: `/api/agents/${cloned.json().id}`,
      headers,
      payload: { version: cloned.json().version, maxConcurrentRuns: null },
    });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(cleared.json().maxConcurrentRuns, null);

    const removed = await app.inject({ method: 'DELETE', url: `/api/agents/${agent.id}`, headers });
    assert.equal(removed.statusCode, 204);
    const gone = await app.inject({ method: 'GET', url: `/api/agents/${agent.id}`, headers });
    assert.equal(gone.statusCode, 404);
  } finally {
    await app.close();
  }

  // 重启：新 app 指向同一 DB，克隆出来的 agent 仍在。
  const restarted = appWith(path);
  try {
    const list = await restarted.inject({ method: 'GET', url: '/api/agents', headers });
    assert.equal(list.statusCode, 200);
    const names = (list.json().items as Array<{ name: string }>).map((item) => item.name);
    assert.ok(names.includes('副本'), `重启后配置应保留，实际：${names.join(',')}`);
  } finally {
    await restarted.close();
  }
});

test('删除保护：有活跃 run → 409 且数据不丢；取消后可删', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers,
      payload: { name: 'busy', adapterType: 'custom', command: 'node' },
    });
    const id = created.json().id as string;

    const handle = openDatabase(path);
    handle.db.insert(runs).values({ id: 'run-active', agentId: id, status: 'running' }).run();
    closeDatabase(handle);

    const blocked = await app.inject({ method: 'DELETE', url: `/api/agents/${id}`, headers });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(blocked.json().error.code, 'CONFLICT');
    assert.equal(blocked.json().error.details.activeRuns[0].id, 'run-active');

    const still = await app.inject({ method: 'GET', url: `/api/agents/${id}`, headers });
    assert.equal(still.statusCode, 200, '409 后 agent 不能丢');

    const handle2 = openDatabase(path);
    handle2.db.update(runs).set({ status: 'succeeded' }).run();
    closeDatabase(handle2);

    const removed = await app.inject({ method: 'DELETE', url: `/api/agents/${id}`, headers });
    assert.equal(removed.statusCode, 204);
  } finally {
    await app.close();
  }
});

test('预设：内置 6 个；可从预设克隆；presetKey 唯一（重复 409）', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  try {
    const presets = await app.inject({ method: 'GET', url: '/api/agents/presets', headers });
    assert.equal(presets.statusCode, 200);
    const keys = (presets.json().items as Array<{ key: string }>).map((item) => item.key);
    for (const key of ['dsh', 'codex', 'claude', 'gemini', 'coze', 'workbuddy']) {
      assert.ok(keys.includes(key), `缺少预设 ${key}`);
    }

    const fromPreset = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers,
      payload: { name: 'Claude 预设', presetKey: 'claude' },
    });
    assert.equal(fromPreset.statusCode, 201, fromPreset.body);
    assert.equal(fromPreset.json().command, 'claude');

    const dup = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers,
      payload: { name: '重复预设', presetKey: 'claude' },
    });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error.code, 'CONFLICT');

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers,
      payload: { name: 'x', presetKey: 'nope' },
    });
    assert.equal(unknown.statusCode, 400);
  } finally {
    await app.close();
  }
});

test('探测：未安装 → missing + 安装提示；探测不抛错', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers,
      payload: {
        name: 'missing cli',
        adapterType: 'custom',
        command: 'definitely-not-installed-daex-xyz',
      },
    });
    const id = created.json().id as string;

    const probed = await app.inject({ method: 'POST', url: `/api/agents/${id}/probe`, headers });
    assert.equal(probed.statusCode, 200, probed.body);
    assert.equal(probed.json().health, 'missing');
    assert.match(probed.json().healthDetail, /请先安装/);
    assert.ok(probed.json().lastHeartbeatAt);
  } finally {
    await app.close();
  }
});

test('参数校验：缺 command 的本地 agent / 未知字段 / 版本冲突', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  try {
    const noCommand = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers,
      payload: { name: 'no cmd', adapterType: 'custom' },
    });
    assert.equal(noCommand.statusCode, 400);

    const extra = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers,
      payload: { name: 'x', command: 'node', hacker: true },
    });
    assert.equal(extra.statusCode, 400);

    const created = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers,
      payload: { name: 'ver', command: 'node' },
    });
    const id = created.json().id as string;
    const stale = await app.inject({
      method: 'PATCH',
      url: `/api/agents/${id}`,
      headers,
      payload: { version: 99, name: 'x' },
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.details.expectedVersion, 1);
  } finally {
    await app.close();
  }
});

test('启停：POST /enabled 切换并持久化', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers,
      payload: { name: 'toggle', command: 'node' },
    });
    const id = created.json().id as string;
    const disabled = await app.inject({
      method: 'POST',
      url: `/api/agents/${id}/enabled`,
      headers,
      payload: { enabled: false },
    });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().enabled, false);

    const list = await app.inject({ method: 'GET', url: '/api/agents?enabled=false', headers });
    assert.equal(
      (list.json().items as Array<{ id: string }>).some((item) => item.id === id),
      true,
    );
  } finally {
    await app.close();
  }
});

test('probe 只用 detectArgs（默认 --version），绝不执行运行时业务 args', async (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  migrateDatabase(handle);
  const calls: Array<{ command: string; args: string[] }> = [];
  const service = new AgentService(handle, {
    detect: async (command, args) => {
      calls.push({ command, args });
      return {
        status: 'connected',
        path: '/usr/bin/node',
        version: 'v24.0.0',
        detail: '可用',
        durationMs: 1,
      };
    },
  });
  try {
    const created = service.create({
      name: '带业务参数的自定义 agent',
      adapterType: 'custom',
      command: 'node',
      // 如果被当成探测参数执行，会真的跑脚本；必须只看到 --version
      args: ['-e', "console.log('script ran')"],
    });
    const probed = await service.probe(created.id);

    assert.deepEqual(calls, [{ command: 'node', args: ['--version'] }]);
    assert.equal(probed.health, 'connected');
    assert.equal(probed.installedVersion, 'v24.0.0');

    // 显式 detectArgs 生效，且仍不含运行 args
    const custom = service.create({
      name: '自定义 detectArgs',
      adapterType: 'custom',
      command: 'node',
      args: ['-e', 'boom'],
      detectArgs: ['-v'],
    });
    await service.probe(custom.id);
    assert.deepEqual(calls.at(-1), { command: 'node', args: ['-v'] });
  } finally {
    closeDatabase(handle);
  }
});

test('预设命令与真实适配器契约一致（DSH/Gemini/Coze）', () => {
  const dsh = AGENT_PRESETS.find((preset) => preset.key === 'dsh');
  assert.deepEqual(dsh?.args, ['--profile', 'headless', '--json', '-']);
  assert.deepEqual(dsh?.detectArgs, ['--version']);

  const gemini = AGENT_PRESETS.find((preset) => preset.key === 'gemini');
  assert.deepEqual(gemini?.args, ['--output-format', 'json']);
  assert.equal(gemini?.args.includes('--json'), false);

  const coze = AGENT_PRESETS.find((preset) => preset.key === 'coze');
  assert.equal(coze?.command, null, 'Coze 是 HTTP+SSE，没有本地 CLI');
  assert.equal(coze?.localCli, false);

  const external = AGENT_PRESETS.find((preset) => preset.key === 'external');
  assert.equal(external?.command, null);
  assert.equal(external?.localCli, false);
  const superagent = AGENT_PRESETS.find((preset) => preset.key === 'superagent');
  assert.equal(superagent?.command, null, 'SuperAgent 走 HTTP 管理 API，没有本机命令');
  assert.deepEqual(superagent?.detectArgs, [], 'SuperAgent 通过管理 API 探测，不跑 CLI --version');

  // TAN-11032：WorkBuddy 桌面端没有公开 CLI，不能编造默认命令与探测参数。
  const workbuddy = AGENT_PRESETS.find((preset) => preset.key === 'workbuddy');
  assert.equal(workbuddy?.command, null);
  assert.equal(workbuddy?.localCli, false);
  assert.deepEqual(workbuddy?.detectArgs, []);

  for (const preset of AGENT_PRESETS.filter(
    (item) => item.key !== 'external' && item.key !== 'workbuddy' && item.key !== 'superagent',
  )) {
    assert.deepEqual(preset.detectArgs, ['--version'], `${preset.key} 的探测参数必须是 --version`);
  }
});

test('从 Coze 预设克隆不需要 command；DSH 预设克隆后 probe 只跑 --version', async (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  migrateDatabase(handle);
  const calls: string[][] = [];
  const service = new AgentService(handle, {
    detect: async (_command, args) => {
      calls.push(args);
      return { status: 'missing', path: null, version: null, detail: '未安装', durationMs: 1 };
    },
  });
  try {
    const coze = service.create({ name: 'Coze', presetKey: 'coze' });
    assert.equal(coze.command, null);
    assert.equal(coze.adapterType, 'coze');

    const dsh = service.create({ name: 'DSH', presetKey: 'dsh' });
    assert.deepEqual(dsh.args, ['--profile', 'headless', '--json', '-']);
    await service.probe(dsh.id);
    assert.deepEqual(calls, [['--version']], 'DSH probe 不能跑 run --json');
  } finally {
    closeDatabase(handle);
  }
});

test('自动处理模式：API 设为 all 后 dispatcher 实际领取；off 时不领取', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  t.after(async () => {
    await app.close();
  });

  const created = await app.inject({
    method: 'POST',
    url: '/api/agents',
    headers,
    payload: {
      name: '自动派单',
      adapterType: 'custom',
      command: 'dsh',
      autoProcessMode: 'assigned',
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const agentId = (created.json() as { id: string }).id;

  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/agents/${agentId}`,
    headers,
    payload: { version: 1, autoProcessMode: 'off' },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal((patched.json() as { autoProcessMode: string }).autoProcessMode, 'off');

  // 另一个连接插 issue（app 用 DAEX_DB_PATH 打开同一库）。
  const handle = openDatabase(path);
  t.after(() => closeDatabase(handle));
  handle.db.insert(teams).values({ id: 'team-auto', name: 'Auto', key: 'AUTO' }).run();
  handle.db
    .insert(issues)
    .values({
      id: 'issue-auto',
      identifier: 'AUTO-1',
      title: '自动领取我',
      state: 'todo',
      priority: 'medium',
      creatorType: 'user',
      creatorId: 'u1',
      teamId: 'team-auto',
      assigneeType: 'agent',
      assigneeId: agentId,
    })
    .run();

  const executions: string[] = [];
  const runService = new RunService(handle, {
    executor: async (input) => {
      executions.push(input.runId);
      return { exitCode: 0, stdout: 'ok' };
    },
    defaultTimeoutMs: 5_000,
  });
  const dispatcher = new DispatcherService(handle, {
    runService,
    config: { tickMs: 5_000, leaseMs: 60_000, leaseExpireMs: 600_000 },
  });

  // off：即使 issue 指派给该 agent，也不领取。
  assert.equal(dispatcher.tick().claimed, 0, 'off 模式不应领取');

  // 页面把开关改为 all 后，dispatcher 必须真正领取（同一数据源 auto_process_mode）。
  const enabled = await app.inject({
    method: 'PATCH',
    url: `/api/agents/${agentId}`,
    headers,
    payload: { version: 2, autoProcessMode: 'all' },
  });
  assert.equal(enabled.statusCode, 200, enabled.body);
  assert.equal((enabled.json() as { autoProcessMode: string }).autoProcessMode, 'all');

  const result = dispatcher.tick();
  assert.equal(result.claimed, 1, 'all 模式应自动领取该 issue');
  assert.equal(executions.length, 1, 'dispatcher 应启动 run（而不是只改页面开关）');
  const job = dispatcher.recent(5)[0];
  assert.equal(job?.issueId, 'issue-auto');
  assert.equal(job?.agentId, agentId);
});

test('labeled 模式：表单填标签名（或 labelId）时 dispatcher 实际领取', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  t.after(async () => {
    await app.close();
  });

  const created = await app.inject({
    method: 'POST',
    url: '/api/agents',
    headers,
    payload: {
      name: '按标签派单',
      adapterType: 'custom',
      command: 'dsh',
      autoProcessMode: 'labeled',
      autoProcessLabels: ['backend'],
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const agentId = (created.json() as { id: string }).id;
  assert.deepEqual((created.json() as { autoProcessLabels: string[] }).autoProcessLabels, [
    'backend',
  ]);

  const handle = openDatabase(path);
  t.after(() => closeDatabase(handle));
  handle.db.insert(teams).values({ id: 'team-label', name: 'Label', key: 'LBL' }).run();
  handle.db
    .insert(labels)
    .values({ id: 'label-backend', name: 'backend', teamId: 'team-label' })
    .run();
  handle.db
    .insert(issues)
    .values({
      id: 'issue-labeled',
      identifier: 'LBL-1',
      title: '带 backend 标签的任务',
      state: 'todo',
      priority: 'medium',
      creatorType: 'user',
      creatorId: 'u1',
      teamId: 'team-label',
    })
    .run();
  handle.db
    .insert(issueLabels)
    .values({ issueId: 'issue-labeled', labelId: 'label-backend' })
    .run();

  const executions: string[] = [];
  const runService = new RunService(handle, {
    executor: async (input) => {
      executions.push(input.runId);
      return { exitCode: 0, stdout: 'ok' };
    },
    defaultTimeoutMs: 5_000,
  });
  const dispatcher = new DispatcherService(handle, {
    runService,
    config: { tickMs: 5_000, leaseMs: 60_000, leaseExpireMs: 600_000 },
  });

  // 标签名 `backend` 必须能匹配到 labelId（issue_labels 存的是 uuid）。
  const result = dispatcher.tick();
  assert.equal(result.claimed, 1, 'labeled + 标签名应领取');
  assert.equal(executions.length, 1);

  // 再插一条同标签 issue，改用 labelId 后仍应领取。
  handle.db
    .insert(issues)
    .values({
      id: 'issue-labeled-2',
      identifier: 'LBL-2',
      title: '第二条 backend 任务',
      state: 'todo',
      priority: 'medium',
      creatorType: 'user',
      creatorId: 'u1',
      teamId: 'team-label',
    })
    .run();
  handle.db
    .insert(issueLabels)
    .values({ issueId: 'issue-labeled-2', labelId: 'label-backend' })
    .run();

  // 同一 agent 改用 labelId 也应领取。
  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/agents/${agentId}`,
    headers,
    payload: { version: 1, autoProcessLabels: ['label-backend'] },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.deepEqual((patched.json() as { autoProcessLabels: string[] }).autoProcessLabels, [
    'label-backend',
  ]);

  const second = dispatcher.tick();
  assert.equal(second.claimed, 1, 'labeled + labelId 应领取');
  assert.equal(executions.length, 2);
});

test('TAN-9891：Agent 默认个人归属、凭据不下发明文；共享接口无 JWT 时 401', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  t.after(async () => app.close());
  const jsonHeaders = { ...headers, 'content-type': 'application/json' };

  const created = await app.inject({
    method: 'POST',
    url: '/api/agents',
    headers: jsonHeaders,
    payload: {
      name: 'shared-agent',
      adapterType: 'custom',
      command: 'node',
      env: { API_KEY: 'super-secret-value', REGION: 'cn' },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const agent = created.json() as {
    id: string;
    teamId: string | null;
    env: Record<string, string>;
    envKeys: string[];
  };
  assert.equal(agent.teamId, null, '默认是个人 Agent');
  assert.deepEqual(agent.envKeys.sort(), ['API_KEY', 'REGION']);
  assert.equal(agent.env['API_KEY'], '***', '凭据值不应下发');
  assert.equal(
    JSON.stringify(agent).includes('super-secret-value'),
    false,
    '响应里不能出现明文凭据',
  );

  // 共享接口必须带 JWT（身份与权限由新的 ACL 用例覆盖）
  const noAuth = await app.inject({
    method: 'PATCH',
    url: `/api/agents/${agent.id}/sharing`,
    headers: jsonHeaders,
    payload: { teamId: 'team-a' },
  });
  assert.equal(noAuth.statusCode, 401, noAuth.body);
});

test('TAN-9891 返工：团队 Agent 只对本团队成员可见；共享需要团队管理权限并留审计', async (t) => {
  const path = tempDb(t);
  const SECRET = 'agents-team-secret-0123456789-abcdefghij';
  const handle = openDatabase(path);
  const now = '2025-01-01T00:00:00.000Z';
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-a','Team A','TA')").run();
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-b','Team B','TB')").run();
  for (const [id, email] of [
    ['u-owner', 'owner@example.com'],
    ['u-viewer', 'viewer@example.com'],
    ['u-out', 'out@example.com'],
  ] as const) {
    handle.sqlite
      .prepare(
        "INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, ?)",
      )
      .run(id, email, id, now, now);
  }
  handle.sqlite
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES
         ('team-a','u-owner','owner',?,?), ('team-a','u-viewer','viewer',?,?)`,
    )
    .run(now, now, now, now);
  closeDatabase(handle);

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path, DAEX_AUTH_SECRET: SECRET },
  });
  t.after(async () => app.close());

  const token = (userId: string): string => {
    const db = openDatabase(path);
    const sessionId = `sess-${userId}-${Date.now()}`;
    db.sqlite
      .prepare(
        `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, '2030-01-01T00:00:00.000Z')`,
      )
      .run(sessionId, userId, 'h-' + sessionId, now, now);
    closeDatabase(db);
    return signToken({ userId, sessionId, type: 'access', ttlSeconds: 3600 }, SECRET);
  };

  const ownerAuth = {
    ...headers,
    authorization: `Bearer ${token('u-owner')}`,
    'x-daex-team': 'team-a',
    'content-type': 'application/json',
  };
  const viewerAuth = {
    ...headers,
    authorization: `Bearer ${token('u-viewer')}`,
    'x-daex-team': 'team-a',
  };
  const outAuth = {
    ...headers,
    authorization: `Bearer ${token('u-out')}`,
    'x-daex-team': 'team-b',
  };

  // 无 JWT：团队列表接口 401
  const anonymous = await app.inject({ method: 'GET', url: '/api/agents?teamId=team-a', headers });
  assert.equal(anonymous.statusCode, 401, anonymous.body);

  // 非成员：team-a 403
  const outsider = await app.inject({
    method: 'GET',
    url: '/api/agents?teamId=team-a',
    headers: outAuth,
  });
  assert.ok([403, 404].includes(outsider.statusCode), outsider.body);
  assert.match(outsider.body, /FORBIDDEN|NOT_FOUND|不是成员/);

  // 创建个人 Agent（owner）并共享到 team-a
  const created = await app.inject({
    method: 'POST',
    url: '/api/agents',
    headers: ownerAuth,
    payload: {
      name: 'team-agent',
      adapterType: 'custom',
      command: 'node',
      env: { API_KEY: 'secret' },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const agentId = (created.json() as { id: string }).id;

  // 未共享的个人智能体只有创建者可见。
  const viewerShare = await app.inject({
    method: 'PATCH',
    url: `/api/agents/${agentId}/sharing`,
    headers: { ...viewerAuth, 'content-type': 'application/json' },
    payload: { teamId: 'team-a' },
  });
  assert.equal(viewerShare.statusCode, 404, viewerShare.body);

  // owner 可以共享
  const shared = await app.inject({
    method: 'PATCH',
    url: `/api/agents/${agentId}/sharing`,
    headers: ownerAuth,
    payload: { teamId: 'team-a' },
  });
  assert.equal(shared.statusCode, 200, shared.body);
  assert.equal((shared.json() as { teamId: string }).teamId, 'team-a');

  // team-a 可见；team-b（非成员）不可见
  const debugDb = openDatabase(path);
  const rowAfter = debugDb.sqlite
    .prepare('SELECT id, team_id FROM agents WHERE id = ?')
    .get(agentId);
  console.log('DEBUG team_id:', JSON.stringify(rowAfter));
  closeDatabase(debugDb);
  const ownerList = await app.inject({
    method: 'GET',
    url: '/api/agents?teamId=team-a',
    headers: ownerAuth,
  });
  console.log('DEBUG owner list:', ownerList.statusCode, ownerList.body.slice(0, 200));
  const inA = await app.inject({
    method: 'GET',
    url: '/api/agents?teamId=team-a',
    headers: viewerAuth,
  });
  assert.equal(
    (inA.json() as { items: Array<{ id: string }> }).items.some((i) => i.id === agentId),
    true,
  );
  const inB = await app.inject({
    method: 'GET',
    url: '/api/agents?teamId=team-b',
    headers: outAuth,
  });
  assert.ok([403, 404].includes(inB.statusCode), inB.body);

  // 审计：activities 里有 agent.shared
  const db = openDatabase(path);
  const audit = db.sqlite
    .prepare(
      "SELECT metadata FROM activities WHERE kind = 'team.audit' AND json_extract(metadata, '$.action') = 'agent.shared'",
    )
    .all() as Array<{ metadata: string }>;
  closeDatabase(db);
  assert.equal(audit.length >= 1, true, '共享动作应写团队审计');
});

test('TAN-11024：八平台持久化、切换清字段、能力状态来自真实来源', async (t) => {
  const path = tempDb(t);
  const SECRET = 'agents-platform-secret-0123456789-abcdefghij';
  const now = new Date().toISOString();
  const seed = openDatabase(path);
  seed.sqlite
    .prepare(
      'INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run('team-a', '团队 A', 'TA', now, now, 1);
  seed.sqlite
    .prepare(
      "INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, ?)",
    )
    .run('u-owner', 'owner@example.com', 'u-owner', now, now);
  seed.sqlite
    .prepare(
      'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run('team-a', 'u-owner', 'owner', now, now);
  seed.sqlite
    .prepare(
      `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, '2030-01-01T00:00:00.000Z')`,
    )
    .run('sess-owner-platform', 'u-owner', 'h-sess-owner-platform', now, now);
  closeDatabase(seed);
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path, DAEX_AUTH_SECRET: SECRET },
  });
  const auth = {
    ...headers,
    authorization: `Bearer ${signToken({ userId: 'u-owner', sessionId: 'sess-owner-platform', type: 'access', ttlSeconds: 3600 }, SECRET)}`,
    'x-daex-team': 'team-a',
  };
  try {
    const codex = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: auth,
      payload: { name: 'Codex 八平台', platformId: 'codex', command: 'codex' },
    });
    assert.equal(codex.statusCode, 201, codex.body);
    assert.equal(codex.json().platformId, 'codex');
    assert.equal(codex.json().adapterType, 'codex');

    const doubao = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: auth,
      payload: { name: '豆包桥接', platformId: 'doubao', teamId: 'team-a' },
    });
    assert.equal(doubao.statusCode, 201, doubao.body);
    assert.equal(doubao.json().platformId, 'doubao');
    assert.equal(doubao.json().adapterType, 'external');
    assert.equal(doubao.json().command, null);
    assert.equal(doubao.json().connectionState, 'unverified');

    // TAN-11032：WorkBuddy 无公开 CLI，必须绑团队；命令可留空（纯 MCP 桥接）。
    const noTeam = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: auth,
      payload: { name: '无团队 WorkBuddy', platformId: 'workbuddy' },
    });
    assert.equal(noTeam.statusCode, 400, noTeam.body);
    const workbuddy = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: auth,
      payload: { name: 'WorkBuddy 桥接', platformId: 'workbuddy', teamId: 'team-a' },
    });
    assert.equal(workbuddy.statusCode, 201, workbuddy.body);
    assert.equal(workbuddy.json().platformId, 'workbuddy');
    assert.equal(workbuddy.json().adapterType, 'workbuddy');
    assert.equal(workbuddy.json().command, null, '官方无 CLI，不得编造默认命令');
    assert.equal(workbuddy.json().connectionState, 'unverified');

    const switched = await app.inject({
      method: 'PATCH',
      url: `/api/agents/${codex.json().id}`,
      headers: auth,
      payload: { version: 1, platformId: 'doubao', teamId: 'team-a' },
    });
    assert.equal(switched.statusCode, 200, switched.body);
    assert.equal(switched.json().platformId, 'doubao');
    assert.equal(switched.json().command, null, '切换平台后旧命令被清理');
    assert.deepEqual(switched.json().args, []);
    assert.deepEqual(switched.json().envKeys, []);

    const filtered = await app.inject({
      method: 'GET',
      url: '/api/agents?platformId=doubao',
      headers: auth,
    });
    assert.equal(filtered.statusCode, 200);
    assert.equal((filtered.json() as { items: unknown[] }).items.length, 2);

    const caps = await app.inject({
      method: 'GET',
      url: `/api/agents/${doubao.json().id}/capabilities`,
      headers: auth,
    });
    assert.equal(caps.statusCode, 200, caps.body);
    const body = caps.json() as {
      platformId: string;
      restriction: string;
      items: Array<{ key: string; state: string; detail: string }>;
    };
    assert.equal(body.platformId, 'doubao');
    assert.match(body.restriction, /豆包/);
    assert.deepEqual(
      body.items.map((item) => item.key),
      ['mcp', 'honcho', 'dispatcher', 'executor'],
    );
    const mcp = body.items.find((item) => item.key === 'mcp')!;
    assert.equal(mcp.state, 'unavailable');
    assert.match(mcp.detail, /密钥/);
    const executor = body.items.find((item) => item.key === 'executor')!;
    assert.equal(executor.state, 'unavailable');
    assert.match(executor.detail, /适配器/);

    // TAN-11034：豆包档案要区分消费端/方舟，并把阻塞原样返回。
    const profile = await app.inject({
      method: 'GET', url: `/api/agents/${doubao.json().id}/doubao-profile`, headers: auth,
    });
    assert.equal(profile.statusCode, 200, profile.body);
    const doubaoProfile = profile.json() as {
      supported: boolean;
      access: { recommended: string | null; options: Array<{ id: string; available: boolean; reason: string | null; connector?: { fields: Array<{ label: string; value: string }> } }> };
      capabilities: Array<{ key: string; status: string }>;
      evidence: { blockers: string[] };
      unsupported: string[];
    };
    assert.equal(doubaoProfile.supported, false);
    assert.equal(doubaoProfile.access.recommended, 'desktop-connector');
    const desktop = doubaoProfile.access.options.find((option) => option.id === 'desktop-connector')!;
    assert.equal(desktop.connector?.fields[1]?.value, 'HTTP');
    const ark = doubaoProfile.access.options.find((option) => option.id === 'ark-agent')!;
    assert.equal(ark.available, false);
    assert.match(ark.reason ?? '', /公网 HTTPS/);
    assert.ok(doubaoProfile.evidence.blockers.length >= 3);
    assert.ok(doubaoProfile.unsupported.some((item) => item.includes('本机 CLI')));
    assert.equal(JSON.stringify(doubaoProfile).includes('daxe_agent_'), false);

    const other = await app.inject({
      method: 'POST', url: '/api/agents', headers: auth,
      payload: { name: '非豆包桥接', platformId: 'openclaud', teamId: 'team-a' },
    });
    assert.equal(other.statusCode, 201, other.body);
    const wrongPlatform = await app.inject({
      method: 'GET', url: `/api/agents/${other.json().id}/doubao-profile`, headers: auth,
    });
    assert.equal(wrongPlatform.statusCode, 400, wrongPlatform.body);
  } finally {
    await app.close();
  }
});

test('TAN-11024 返修：创建接口保留显式 dsh.exe 路径，回读与实际探测一致', async (t) => {
  const path = tempDb(t);
  const exe = 'C://Program Files\\DeepSeek\\dsh.exe';
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers,
      payload: { name: '显式路径 DSH', platformId: 'deepseek-harness', command: exe },
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = (created.json() as { id: string }).id;
    const read = await app.inject({ method: 'GET', url: `/api/agents/${id}`, headers });
    assert.equal(read.statusCode, 200, read.body);
    assert.equal((read.json() as { command: string | null }).command, exe, '平台默认命令不能覆盖用户显式路径');
    assert.deepEqual((read.json() as { args: string[] }).args, ['--profile', 'headless', '--json', '-']);
  } finally {
    await app.close();
  }

  const handle = openDatabase(path);
  const calls: Array<{ command: string; args: string[] }> = [];
  const service = new AgentService(handle, {
    detect: async (command, args) => {
      calls.push({ command, args });
      return { status: 'connected', path: command, version: 'v1', detail: '可用', durationMs: 1 };
    },
  });
  try {
    const agent = service.create({
      name: '直接创建的 DSH',
      platformId: 'deepseek-harness',
      command: exe,
    });
    assert.equal(agent.command, exe);
    const probed = await service.probe(agent.id);
    assert.equal(probed.health, 'connected');
    assert.deepEqual(
      calls,
      [{ command: exe, args: ['--version'] }],
      '探测使用保存的绝对路径与 probe 参数',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11037：OpenClaud 可选配置仅该平台接受，档案只给真实能力状态', async (t) => {
  const path = tempDb(t);
  const SECRET = 'agents-openclaw-secret-0123456789-abcdefghij';
  const now = new Date().toISOString();
  const setup = openDatabase(path);
  setup.sqlite.prepare('INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run('team-openclaw', 'OpenClaw 验证团队', 'OCW', now, now);
  setup.sqlite.prepare(
    "INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, ?)",
  ).run('u-owner', 'owner@example.com', 'u-owner', now, now);
  setup.sqlite.prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('team-openclaw', 'u-owner', 'owner', now, now);
  setup.sqlite.prepare(
    `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, '2030-01-01T00:00:00.000Z')`,
  ).run('sess-owner-openclaw', 'u-owner', 'h-sess-owner-openclaw', now, now);
  closeDatabase(setup);

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path, DAEX_AUTH_SECRET: SECRET },
  });
  const auth = {
    ...headers,
    authorization: `Bearer ${signToken({ userId: 'u-owner', sessionId: 'sess-owner-openclaw', type: 'access', ttlSeconds: 3600 }, SECRET)}`,
    'x-daex-team': 'team-openclaw',
  };
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: auth,
      payload: {
        name: 'OpenClaud 验证实例',
        platformId: 'openclaud',
        teamId: 'team-openclaw',
        platformConfig: { mcpServerName: 'daxe', mcpMode: 'bridge' },
        autoProcessMode: 'assigned',
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const agent = created.json() as { id: string; platformId: string; platformConfig: { mcpServerName: string; mcpMode: string } };
    assert.equal(agent.platformId, 'openclaud');
    assert.deepEqual(agent.platformConfig, { mcpServerName: 'daxe', mcpMode: 'bridge' });

    const profile = await app.inject({
      method: 'GET',
      url: `/api/agents/${agent.id}/openclaw-profile?verifiedVersion=OpenClaw%202026.12.1`,
      headers: auth,
    });
    assert.equal(profile.statusCode, 200, profile.body);
    const body = profile.json() as {
      platformId: string;
      verifiedVersion: string;
      product: { officialName: string };
      mcp: { mode: string; client?: { serverName: string; command: string } };
      unsupported: string[];
    };
    assert.equal(body.platformId, 'openclaud');
    assert.equal(body.product.officialName, 'OpenClaw');
    assert.equal(body.verifiedVersion, 'OpenClaw 2026.12.1');
    assert.equal(body.mcp.client?.serverName, 'daxe');
    assert.match(body.mcp.client?.command ?? '', /^openclaw mcp set daxe /);
    assert.ok(body.unsupported.length > 0, '未验证项必须显式列出');

    const rejected = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: auth,
      payload: { name: '错误平台配置', platformId: 'codex', command: 'codex', platformConfig: { mcpServerName: 'daxe' } },
    });
    assert.equal(rejected.statusCode, 400, rejected.body);
  } finally {
    await app.close();
  }
});

test('TAN-11024 返修：仅有配置不显示已验证（Worker 密钥 / Honcho / 自动处理）', async (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  const now = new Date().toISOString();
  handle.sqlite
    .prepare(
      'INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)',
    )
    .run('team-cap', '能力团队', 'CAP', now, now);
  const service = new AgentService(handle);
  // TAN-11033：显式选扣子平台后 botId 为必填（配置不完整不再允许落库）。
  const agent = service.create({
    name: '配置未验证的桥接 Agent',
    platformId: 'coze',
    teamId: 'team-cap',
    autoProcessMode: 'all',
    adapterConfig: { botId: 'bot-cap' },
  });
  handle.sqlite
    .prepare('INSERT INTO agent_worker_keys (agent_id, token_hash) VALUES (?, ?)')
    .run(agent.id, 'hash-only-no-heartbeat');
  const previousKey = process.env['DAEX_HONCHO_API_KEY'];
  process.env['DAEX_HONCHO_API_KEY'] = 'test-honcho-key';
  try {
    const caps = service.capabilities(agent.id);
    const byKey = Object.fromEntries(caps.items.map((item) => [item.key, item])) as Record<
      string,
      { state: string; ready: boolean }
    >;
    assert.equal(byKey['mcp']?.state, 'configured');
    assert.equal(byKey['mcp']?.ready, false);
    assert.equal(byKey['honcho']?.state, 'configured');
    assert.equal(byKey['honcho']?.ready, false);
    assert.equal(byKey['dispatcher']?.state, 'configured');
    assert.equal(byKey['dispatcher']?.ready, false);
  } finally {
    if (previousKey === undefined) delete process.env['DAEX_HONCHO_API_KEY'];
    else process.env['DAEX_HONCHO_API_KEY'] = previousKey;
    closeDatabase(handle);
  }
});
