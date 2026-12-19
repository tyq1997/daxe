/**
 * TAN-11033：扣子平台可选配置、档案与真实验证的接口级测试。
 *
 * 这里覆盖三类事实：
 * 1. 添加 Agent 时的可选配置会被真实校验并落库（不是前端占位）；
 * 2. 档案里的每项能力都来自本库/配置的真实状态，缺前置就是 blocked；
 * 3. coze-verify 走真实适配器：无令牌不发请求，有令牌时把 Bot 配置与对话结果作为证据。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AgentService } from './service.ts';
import type { SecretVault } from '../secrets/vault.ts';

function tempDb(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-coze-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows 上 WAL 句柄可能短暂占用目录，清理失败不影响断言。
    }
  });
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  t.after(() => closeDatabase(handle));
  return handle;
}

function insertTeam(handle: ReturnType<typeof tempDb>, id = 'team-coze', key = 'CZE') {
  const now = new Date().toISOString();
  handle.sqlite
    .prepare(
      'INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)',
    )
    .run(id, `团队 ${id}`, key, now, now);
}

function insertCozeKey(handle: ReturnType<typeof tempDb>, id = 'key-coze', label = 'default') {
  handle.sqlite
    .prepare(
      `INSERT INTO keys (id, provider, label, ciphertext, iv, tag, masked, last4)
       VALUES (?, 'coze', ?, 'cipher', 'iv', 'tag', '***abcd', 'abcd')`,
    )
    .run(id, label);
}

function fakeVault(token: string | null): () => SecretVault {
  return () =>
    ({
      resolve: () => {
        if (!token) throw new Error('MASTER_KEY_INVALID');
        return token;
      },
      list: () => [],
    }) as unknown as SecretVault;
}

/** 只实现本用例用到的接口；URL 不在表里直接报错，避免悄悄发真请求。 */
function mockFetch(routes: Array<{ match: RegExp; reply: () => Response }>): {
  fetchImpl: typeof fetch;
  calls: string[];
} {
  const calls: string[] = [];
  const fetchImpl = (async (url: string, init?: { method?: string }) => {
    const target = String(url);
    calls.push(`${init?.method ?? 'GET'} ${target}`);
    const route = routes.find((item) => item.match.test(target));
    if (!route) throw new Error(`unexpected fetch: ${target}`);
    return route.reply();
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('显式选扣子平台：必须绑定团队 + 填 botId，非法 apiBase 直接拒绝', (t) => {
  const handle = tempDb(t);
  insertTeam(handle);
  const service = new AgentService(handle);

  assert.throws(
    () =>
      service.create({ name: 'Coze 无团队', platformId: 'coze', adapterConfig: { botId: 'b1' } }),
    /已存在的团队/,
  );
  assert.throws(
    () => service.create({ name: 'Coze 无 botId', platformId: 'coze', teamId: 'team-coze' }),
    /扣子配置不完整.*Bot ID/,
  );
  assert.throws(
    () =>
      service.create({
        name: 'Coze 坏地址',
        platformId: 'coze',
        teamId: 'team-coze',
        adapterConfig: { botId: 'b1', apiBase: 'ftp://api.coze.cn' },
      }),
    /API 地址/,
  );
});

test('可选配置落库并在重启后保持：botId/apiBase/mode/轮询/三项开关', (t) => {
  const handle = tempDb(t);
  insertTeam(handle);
  const service = new AgentService(handle);
  const agent = service.create({
    name: 'Coze 调度助手',
    platformId: 'coze',
    teamId: 'team-coze',
    adapterConfig: {
      botId: ' 738216760624714 ',
      apiBase: 'https://api.coze.com/',
      mode: 'async',
      pollIntervalMs: 2_000,
      enable: { mcp: true, honcho: true, scheduler: true },
    },
  });

  assert.equal(agent.adapterType, 'coze');
  assert.equal(agent.teamId, 'team-coze');
  assert.deepEqual(agent.adapterConfig, {
    botId: '738216760624714',
    apiBase: 'https://api.coze.com',
    mode: 'async',
    pollIntervalMs: 2_000,
    userId: 'daxe',
    enable: { mcp: true, honcho: true, scheduler: true },
  });

  const reopened = new AgentService(handle).get(agent.id);
  assert.deepEqual(
    reopened.adapterConfig,
    agent.adapterConfig,
    '配置应来自 agents.adapter_config 列',
  );
});

test('档案：缺令牌/密钥/Honcho/调度时逐项 blocked，并列出平台未支持项', (t) => {
  const handle = tempDb(t);
  insertTeam(handle);
  const service = new AgentService(handle);
  const agent = service.create({
    name: 'Coze 待配置',
    platformId: 'coze',
    teamId: 'team-coze',
    // 三项开关都打开：档案必须逐项说明缺什么，而不是笼统「不可用」。
    adapterConfig: { botId: 'bot-1', enable: { mcp: true, honcho: true, scheduler: true } },
  });

  const profile = service.cozeProfile(agent.id, 'http://127.0.0.1:5181');
  const byKey = Object.fromEntries(profile.capabilities.map((item) => [item.key, item]));

  assert.equal(profile.supported, true);
  assert.equal(profile.credentials.configured, false);
  assert.equal(byKey['remoteTools']?.state, 'blocked');
  assert.match(byKey['remoteTools']?.detail ?? '', /未配置扣子令牌/);
  assert.equal(byKey['asyncExecution']?.state, 'blocked');
  assert.equal(byKey['mcp']?.state, 'blocked');
  assert.match(byKey['mcp']?.next ?? '', /worker-key/);
  assert.equal(byKey['honcho']?.state, 'blocked');
  assert.equal(byKey['scheduler']?.state, 'blocked');
  assert.ok(profile.blocked.length >= 3, '阻塞项要能直接指导下一步');
  assert.ok(profile.unsupported.some((item) => item.includes('MCP 插件')));
  assert.ok(profile.facts.some((fact) => fact.id === 'chat-v3-async'));

  // MCP 两种通道都给出真实端点，且 MCP JSON 不含明文凭据。
  const plugin = profile.mcp.options.find((option) => option.mode === 'mcp-plugin');
  const rest = profile.mcp.options.find((option) => option.mode === 'rest-bridge');
  assert.equal(plugin?.endpoint, 'http://127.0.0.1:5181/api/agent-worker/mcp');
  assert.equal(JSON.stringify(plugin?.mcpJson).includes('pat_'), false);
  assert.equal(rest?.restPaths?.['claim'], '/api/agent-worker/claim');
  assert.equal(plugin?.available, false, '没有 Worker 密钥时 MCP 通道不可用');
});

test('档案：令牌/Worker 密钥/Honcho/调度配置齐备时转为 configured', (t) => {
  const handle = tempDb(t);
  insertTeam(handle);
  const now = new Date().toISOString();
  handle.sqlite
    .prepare(
      "INSERT INTO schedule_configs (id, scope, ref_id, agent_id, goal, frequency_seconds, paused, cursor, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, 0, '', ?, ?, 1)",
    )
    .run('sched-1', 'team', 'team-coze', 'agent-coze', '每日同步', 600, now, now);
  insertCozeKey(handle);
  const service = new AgentService(handle);
  const agent = service.create({
    id: 'agent-coze',
    name: 'Coze 调度助手',
    platformId: 'coze',
    teamId: 'team-coze',
    adapterConfig: {
      botId: 'bot-1',
      mode: 'async',
      enable: { mcp: true, honcho: true, scheduler: true },
    },
  });
  handle.sqlite
    .prepare('INSERT INTO agent_worker_keys (agent_id, token_hash) VALUES (?, ?)')
    .run(agent.id, 'hash');

  const previousKey = process.env['DAEX_HONCHO_API_KEY'];
  process.env['DAEX_HONCHO_API_KEY'] = 'test-honcho-key';
  try {
    const profile = service.cozeProfile(agent.id, 'https://daxe.example');
    const byKey = Object.fromEntries(profile.capabilities.map((item) => [item.key, item]));
    assert.equal(profile.credentials.configured, true);
    assert.deepEqual(profile.credentials.labels, ['default']);
    assert.equal(byKey['remoteTools']?.state, 'configured');
    assert.equal(byKey['asyncExecution']?.state, 'configured');
    assert.equal(byKey['mcp']?.state, 'configured');
    assert.equal(byKey['honcho']?.state, 'configured');
    assert.equal(byKey['scheduler']?.state, 'configured');
    assert.match(byKey['scheduler']?.detail ?? '', /每 600 秒/);
    assert.equal(profile.mcp.options[0]?.available, true);
    assert.deepEqual(profile.team.schedule?.frequencySeconds, 600);
  } finally {
    if (previousKey === undefined) delete process.env['DAEX_HONCHO_API_KEY'];
    else process.env['DAEX_HONCHO_API_KEY'] = previousKey;
  }
});

test('coze-verify：没有令牌时不发请求，并把 unauthenticated 写回 health', async (t) => {
  const handle = tempDb(t);
  insertTeam(handle);
  const { fetchImpl, calls } = mockFetch([]);
  const service = new AgentService(handle, { vault: fakeVault(null), cozeFetch: fetchImpl });
  const agent = service.create({
    name: 'Coze 无凭据',
    platformId: 'coze',
    teamId: 'team-coze',
    adapterConfig: { botId: 'bot-1' },
  });

  const result = await service.cozeVerify(agent.id);
  assert.equal(calls.length, 0, '无令牌不能发请求');
  assert.equal(result.probe.status, 'unauthenticated');
  assert.equal(result.credentials.configured, false);
  assert.match(result.evidence[0] ?? '', /unauthenticated/);
  assert.equal(service.get(agent.id).health, 'unauthenticated');
});

test('coze-verify：真实读取 Bot 配置，写回版本与健康度（远程工具证据）', async (t) => {
  const handle = tempDb(t);
  insertTeam(handle);
  insertCozeKey(handle);
  const { fetchImpl, calls } = mockFetch([
    {
      match: /\/v1\/bot\/get_online_info/,
      reply: () =>
        json({
          code: 0,
          data: {
            bot_id: 'bot-1',
            name: '协作助手',
            version: 'v9',
            plugin_info_list: [
              { plugin_id: 'p1', name: '扣子文档', api_info_list: [{ name: 'searchDoc' }] },
            ],
            workflow_info_list: [{ id: 'w1', name: '周报' }],
          },
          detail: { logid: 'log-coze-1' },
        }),
    },
  ]);
  const service = new AgentService(handle, {
    vault: fakeVault('pat_test_token'),
    cozeFetch: fetchImpl,
  });
  const agent = service.create({
    name: 'Coze 可验证',
    platformId: 'coze',
    teamId: 'team-coze',
    adapterConfig: { botId: 'bot-1' },
  });

  const result = await service.cozeVerify(agent.id);
  assert.equal(calls.length, 1);
  assert.match(calls[0] ?? '', /bot_id=bot-1/);
  assert.equal(result.probe.status, 'ok');
  assert.equal(result.probe.bot?.name, '协作助手');
  assert.equal(result.probe.toolCount, 1);
  assert.ok(result.evidence.some((line) => line.includes('coze logid: log-coze-1')));

  const stored = service.get(agent.id);
  assert.equal(stored.health, 'connected');
  assert.equal(stored.installedVersion, 'v9');
  assert.equal(stored.connectionState, 'connected');
});

test('coze-verify：smoke=1 走 async 非流式对话并记录状态流转', async (t) => {
  const handle = tempDb(t);
  insertTeam(handle);
  insertCozeKey(handle);
  const { fetchImpl, calls } = mockFetch([
    {
      match: /get_online_info/,
      reply: () => json({ code: 0, data: { bot_id: 'bot-1', name: '助手', version: 'v1' } }),
    },
    {
      match: /\/v3\/chat$/,
      reply: () =>
        json({ code: 0, data: { id: 'chat-1', conversation_id: 'conv-1', status: 'in_progress' } }),
    },
    {
      match: /\/v3\/chat\/retrieve/,
      reply: () =>
        json({ code: 0, data: { id: 'chat-1', conversation_id: 'conv-1', status: 'completed' } }),
    },
    {
      match: /\/v3\/chat\/message\/list/,
      reply: () => json({ code: 0, data: [{ type: 'answer', content: 'ok' }] }),
    },
  ]);
  const service = new AgentService(handle, {
    vault: fakeVault('pat_test_token'),
    cozeFetch: fetchImpl,
  });
  const agent = service.create({
    name: 'Coze 冒烟',
    platformId: 'coze',
    teamId: 'team-coze',
    adapterConfig: { botId: 'bot-1', mode: 'async', pollIntervalMs: 500 },
  });

  const result = await service.cozeVerify(agent.id, { smoke: true, prompt: 'ping' });
  assert.ok(calls.some((call) => /\/v3\/chat$/.test(call)));
  assert.ok(calls.some((call) => /retrieve/.test(call)));
  assert.ok(calls.some((call) => /message\/list/.test(call)));
  assert.equal(result.smoke?.status, 'succeeded');
  assert.equal(result.smoke?.text, 'ok');
  assert.equal(result.smoke?.chatId, 'chat-1');
  assert.ok(result.evidence.some((line) => line.includes('smoke(async): succeeded')));
});

test('coze-verify：非扣子 Agent 明确拒绝，不假装支持', async (t) => {
  const handle = tempDb(t);
  const service = new AgentService(handle, { vault: fakeVault('pat_test_token') });
  const agent = service.create({ name: '本机 Codex', platformId: 'codex', command: 'codex' });
  await assert.rejects(() => service.cozeVerify(agent.id), /不是扣子平台实例/);
});
