import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import {
  DEFAULT_REQUIRED_MCP_TOOLS,
  McpPatrolService,
  deriveMcpHealth,
  emptyMcpSnapshot,
  getActiveMcpPatrol,
  handshakeMcpEndpoint,
  publicMcpHealth,
  redactMcpDetail,
  readManagedMcpConfig,
  setActiveMcpPatrol,
  type DeriveMcpHealthInput,
  type McpConfigEvidence,
  type McpCredentialEvidence,
  type McpHandshakeEvidence,
} from './mcp-patrol.ts';

const NOW = new Date('2026-12-18T12:00:00.000Z');
const HOUR = 60 * 60_000;

function tempDb(t: TestContext): { path: string; handle: DbHandle } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-mcp-patrol-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      /* Windows WAL 句柄未释放时忽略 */
    }
  });
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  t.after(() => closeDatabase(handle));
  return { path, handle };
}

function seedAgent(
  handle: DbHandle,
  input: {
    id: string;
    adapterType?: string;
    enabled?: boolean;
    deviceId?: string | null;
    teamId?: string | null;
    ownerUserId?: string;
    scope?: string;
    adapterConfig?: string;
  },
): void {
  handle.sqlite
    .prepare(
      `INSERT INTO agents (id, name, status, adapter_type, enabled, device_id, team_id, owner_user_id, scope, adapter_config)
       VALUES (?, ?, 'offline', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.id,
      input.adapterType ?? 'dsh',
      input.enabled === false ? 0 : 1,
      input.deviceId ?? null,
      input.teamId ?? null,
      input.ownerUserId ?? 'local-user',
      input.scope ?? 'local',
      input.adapterConfig ?? '{}',
    );
}

function seedClientEvidence(handle: DbHandle, agentId: string, state: string, at: string, toolCount?: number): void {
  handle.sqlite
    .prepare(
      `INSERT OR REPLACE INTO agent_connections (id, agent_id, session_key, state, probe_status, probed_at, mcp_state)
       VALUES (?, ?, 'key', 'loaded', 'ready', ?, ?)`,
    )
    .run(`conn-${agentId}`, agentId, at, state);
  handle.sqlite
    .prepare(`INSERT INTO agent_connection_events (id, connection_id, kind, detail, created_at) VALUES (?, ?, 'mcp', ?, ?)`)
    .run(
      `event-${agentId}-${at}`,
      `conn-${agentId}`,
      JSON.stringify({ state, detail: 'fixture', ...(toolCount === undefined ? {} : { toolCount }) }),
      at,
    );
}

const baseConfig: McpConfigEvidence = {
  supported: true,
  present: true,
  matchesEndpoint: true,
  disabled: false,
  path: 'C:\\fixture\\config.toml',
  endpoint: 'http://127.0.0.1:5181/api/mcp',
  hasToken: true,
  token: 'daxe_mcp_secret-token-value',
};
const okCredential: McpCredentialEvidence = { state: 'ok' };

function derive(extra: Partial<DeriveMcpHealthInput> = {}) {
  return deriveMcpHealth({
    agentId: 'agent-1',
    trigger: 'manual',
    now: NOW,
    ttlMs: 24 * HOUR,
    maxAttempts: 3,
    retryBaseMs: 30_000,
    repairTtlMs: 5 * 60_000,
    attempts: 0,
    enabled: true,
    exists: true,
    supportedAdapter: true,
    config: baseConfig,
    credential: okCredential,
    channel: 'local',
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// 分层判定
// ---------------------------------------------------------------------------

test('同一有效凭据实际调用成功且握手通过时自动验证，保留客户端错误，不虚报工具数量', () => {
  const at = NOW.toISOString();
  const credential = { ...okCredential, lastToolCallAt: at };
  const handshake = { ok: true, tools: DEFAULT_REQUIRED_MCP_TOOLS, at };
  const result = derive({ credential, handshake });
  assert.equal(result.state, 'healthy');
  assert.equal(result.evidenceSource, 'tool_call');
  assert.equal(result.toolCount, null);
  assert.equal(derive({ credential, handshake, client: { state: 'error', at } }).state, 'failed');
  assert.equal(derive({ credential, handshake: { ...handshake, ok: false, failure: 'auth' } }).state, 'failed');
  assert.equal(derive({ credential: { ...credential, state: 'revoked' }, handshake }).state, 'failed');
  assert.equal(derive({ credential: { ...credential, lastToolCallAt: new Date(+NOW - 25 * HOUR).toISOString() },
    handshake }).state, 'unverified');
});

test('TAN-11171：无客户端证据时，服务端自测通过也只能是“尚未验证”', () => {
  const snapshot = derive({
    handshake: { ok: true, tools: ['get_workspace_info', 'search_issues', 'list_agents'], at: NOW.toISOString() },
  });
  assert.equal(snapshot.state, 'unverified');
  assert.equal(snapshot.reason, 'no_client_evidence');
  assert.equal(snapshot.evidenceSource, 'server_handshake');
  assert.equal(snapshot.toolCount, 3);
  assert.equal(snapshot.suggestedAction, 'reload_client');
  assert.ok(snapshot.nextRetryAt, '尚未验证必须给出下次复查时间');
});

test('TAN-11171：客户端新鲜 ready 才算正常，工具数取客户端回报', () => {
  const snapshot = derive({
    client: { state: 'ready', at: new Date(NOW.getTime() - HOUR).toISOString(), toolCount: 12 },
  });
  assert.equal(snapshot.state, 'healthy');
  assert.equal(snapshot.reason, 'ok');
  assert.equal(snapshot.evidenceSource, 'client_report');
  assert.equal(snapshot.toolCount, 12);
  assert.equal(snapshot.nextRetryAt, null);
});

test('TAN-11171：客户端证据过期或仅 configured 都不算正常', () => {
  const stale = derive({
    client: { state: 'ready', at: new Date(NOW.getTime() - 30 * HOUR).toISOString() },
  });
  assert.equal(stale.state, 'unverified');
  assert.equal(stale.reason, 'stale_client_evidence');

  const configured = derive({
    client: { state: 'configured', at: new Date(NOW.getTime() - HOUR).toISOString() },
  });
  assert.equal(configured.state, 'awaiting_reload');
  assert.equal(configured.reason, 'client_configured');
});

test('TAN-11171：客户端说 ready 但工具数为 0 仍是“等待重新加载”', () => {
  const empty = derive({
    client: {
      state: 'ready',
      at: new Date(NOW.getTime() - HOUR).toISOString(),
      toolCount: 0,
      detail: '客户端已连接',
    },
  });
  assert.equal(empty.state, 'awaiting_reload');
  assert.equal(empty.reason, 'tools_missing');
  assert.equal(empty.suggestedAction, 'reload_client');
  assert.equal(empty.toolCount, 0, '0 是可信观测到的空工具集，不是未知');
  assert.ok(empty.nextRetryAt);
});

test('TAN-11171：凭据撤销、过期与团队范围分别判定且不自动重试', () => {
  const revoked = derive({ credential: { state: 'revoked' } });
  assert.equal(revoked.state, 'failed');
  assert.equal(revoked.reason, 'credential_revoked');
  assert.equal(revoked.suggestedAction, 'reauthorize');
  assert.equal(revoked.nextRetryAt, null);

  const expired = derive({ credential: { state: 'expired' } });
  assert.equal(expired.reason, 'credential_expired');

  const scope = derive({ credential: { state: 'scope_denied' } });
  assert.equal(scope.reason, 'scope_denied');
  assert.equal(scope.suggestedAction, 'reauthorize');
});

test('TAN-11171：配置缺失或地址不符是失败，端口可达不能掩盖', () => {
  const missing = derive({ config: { ...baseConfig, present: false, hasToken: false, token: null } });
  assert.equal(missing.state, 'failed');
  assert.equal(missing.reason, 'config_missing');

  const mismatch = derive({ config: { ...baseConfig, matchesEndpoint: false } });
  assert.equal(mismatch.state, 'failed');
  assert.equal(mismatch.reason, 'config_mismatch');
  assert.equal(mismatch.suggestedAction, 'repair_config');
});

test('TAN-11171：握手失败区分超时、鉴权、协议错误与工具缺失', () => {
  const cases = [
    ['timeout', 'timeout', 'retry'],
    ['auth', 'auth_failed', 'reauthorize'],
    ['protocol', 'protocol_error', 'retry'],
    ['tools_missing', 'tools_missing', 'retry'],
  ] as const;
  for (const [failure, reason, action] of cases) {
    const snapshot = derive({ handshake: { ok: false, tools: [], failure, at: NOW.toISOString() } });
    assert.equal(snapshot.state, 'failed', failure);
    assert.equal(snapshot.reason, reason, failure);
    assert.equal(snapshot.suggestedAction, action, failure);
  }
  const empty = derive({ handshake: { ok: false, tools: [], failure: 'tools_missing', at: NOW.toISOString() } });
  assert.equal(empty.toolCount, 0, '可信观测到的空工具集应输出 0，而不是未知');
});

test('TAN-11171：重试次数达到上限后不再给下次重试时间', () => {
  const snapshot = derive({
    attempts: 3,
    handshake: { ok: false, tools: [], failure: 'timeout', at: NOW.toISOString() },
  });
  assert.equal(snapshot.state, 'failed');
  assert.equal(snapshot.nextRetryAt, null);
  assert.match(snapshot.summary, /重试上限/);
});

test('TAN-11171：自动修复中独立成态并给出进度时间', () => {
  const snapshot = derive({ repair: { at: new Date(NOW.getTime() - 60_000).toISOString(), note: '重载客户端' } });
  assert.equal(snapshot.state, 'repairing');
  assert.equal(snapshot.reason, 'repairing');
  assert.equal(snapshot.suggestedAction, 'wait');
  assert.equal(snapshot.detail, '重载客户端');
  assert.ok(snapshot.nextRetryAt);
});

test('TAN-11171：停用、删除与设备托管都不由本机发起检查', () => {
  assert.equal(derive({ enabled: false }).reason, 'disabled');
  assert.equal(derive({ exists: false }).reason, 'agent_missing');
  const device = derive({ deviceManaged: true, handshake: null });
  assert.equal(device.state, 'unverified');
  assert.equal(device.reason, 'device_managed');
  assert.equal(device.suggestedAction, 'reload_client');
});

// ---------------------------------------------------------------------------
// 解析与对外投影
// ---------------------------------------------------------------------------

test('TAN-11171：受管配置解析只读，且能识别地址不符与停用', () => {
  const view = readManagedMcpConfig('unsupported-platform', {
    env: {},
    expectedEndpoint: 'http://127.0.0.1:5181/api/mcp',
  });
  assert.equal(view.supported, false);
  assert.equal(view.present, false);

  // 指向不存在的 HOME 时不创建任何文件，只报告缺失。
  const missing = readManagedMcpConfig('codex', {
    env: { CODEX_HOME: join(tmpdir(), 'daex-mcp-patrol-missing-home') },
    expectedEndpoint: 'http://127.0.0.1:5181/api/mcp',
  });
  assert.equal(missing.supported, true);
  assert.equal(missing.present, false);
  assert.equal(missing.hasToken, false);
});

test('TAN-11171：对外投影与空快照不含令牌/请求头/会话正文', () => {
  const view = publicMcpHealth(derive({
    client: { state: 'ready', at: new Date(NOW.getTime() - HOUR).toISOString(), toolCount: 4 },
  }));
  const text = JSON.stringify(view);
  assert.ok(!text.includes('secret-token'));
  assert.ok(!/authorization|bearer|cookie/i.test(text));
  assert.deepEqual(Object.keys(view).sort(), [
    'checkedAt', 'clientPlatform', 'clientTools', 'clientVersion', 'detail', 'evidenceAt',
    'evidenceChannel', 'evidenceSource', 'keyToolsMissing', 'nextRetryAt', 'reason', 'state',
    'suggestedAction', 'summary', 'toolCount',
  ]);

  const empty = emptyMcpSnapshot('agent-9');
  assert.equal(empty.state, 'unverified');
  assert.equal(empty.evidenceSource, 'none');
  assert.equal(empty.toolCount, null);
});

test('TAN-11171：客户端回报正文里的凭据/请求头在对外投影前脱敏', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJsb2NhbC11c2VyIn0.c2lnbmF0dXJlLXZhbHVl';
  const raw = `Authorization: Bearer super-secret-value token=daxe_mcp_abcdef123456 jwt=${jwt}`;
  const view = publicMcpHealth(derive({
    client: {
      state: 'ready',
      at: new Date(NOW.getTime() - HOUR).toISOString(),
      toolCount: 4,
      detail: raw,
    },
  }));
  const text = JSON.stringify(view);
  assert.ok(!text.includes('super-secret-value'));
  assert.ok(!text.includes('daxe_mcp_abcdef123456'));
  assert.ok(!text.includes(jwt));
  assert.ok(!text.includes('$1'), '请求头脱敏不能把捕获组占位符泄漏到正文');
  assert.match(view.detail ?? '', /\[redacted\]/);
  assert.equal(redactMcpDetail('  '), null);
  assert.equal(redactMcpDetail('x'.repeat(500))?.length, 300);
});

// ---------------------------------------------------------------------------
// 巡检服务：去重、限流、慢客户端、隔离、启停
// ---------------------------------------------------------------------------

function service(
  handle: DbHandle,
  overrides: Partial<ConstructorParameters<typeof McpPatrolService>[0]> = {},
): McpPatrolService {
  return new McpPatrolService({
    db: () => handle,
    now: () => NOW,
    intervalMs: HOUR,
    ttlMs: 24 * HOUR,
    retryBaseMs: 30_000,
    expectedEndpoint: () => baseConfig.endpoint,
    readConfig: () => ({ ...baseConfig }),
    resolveCredential: () => okCredential,
    ...overrides,
  });
}

const okHandshake = (at = NOW.toISOString()): McpHandshakeEvidence => ({
  ok: true,
  tools: [...DEFAULT_REQUIRED_MCP_TOOLS],
  at,
});

test('TAN-11171：同一智能体的并发检查合并为一次握手', async (t) => {
  const { handle } = tempDb(t);
  seedAgent(handle, { id: 'agent-1' });
  let probes = 0;
  const patrol = service(handle, {
    probe: async () => {
      probes += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return okHandshake();
    },
  });
  const results = await Promise.all(Array.from({ length: 6 }, () => patrol.check('agent-1', 'manual')));
  assert.equal(probes, 1, '同智能体并发检查必须合并');
  assert.equal(results.length, 6);
  assert.ok(results.every((item) => item.agentId === 'agent-1'));
  assert.equal(patrol.snapshot('agent-1')?.evidenceSource, 'server_handshake');
  patrol.stop();
});

test('TAN-11173：巡检发现可恢复配置故障时只登记一次自动恢复，不阻塞巡检结果', async (t) => {
  const { handle } = tempDb(t);
  seedAgent(handle, { id: 'agent-1' });
  const recovered: string[] = [];
  const patrol = new McpPatrolService({
    db: () => handle,
    now: () => NOW,
    intervalMs: HOUR,
    ttlMs: 24 * HOUR,
    retryBaseMs: 30_000,
    expectedEndpoint: () => baseConfig.endpoint,
    readConfig: () => ({ ...baseConfig, present: false, matchesEndpoint: false }),
    resolveCredential: () => ({ state: 'missing' }),
    autoRecover: (snapshot) => recovered.push(`${snapshot.reason}:${snapshot.state}`),
  });
  const first = await patrol.check('agent-1', 'startup');
  assert.equal(first.state, 'failed');
  assert.equal(first.reason, 'config_missing');
  assert.deepEqual(recovered, ['config_missing:failed']);
  // 巡检本身不被恢复动作阻塞，快照仍按分层结果落库。
  assert.equal(patrol.snapshot('agent-1')?.reason, 'config_missing');
  patrol.stop();
});

test('TAN-11173：有效凭据在巡检时走提前续期，且不改变授权范围', async (t) => {
  const { handle } = tempDb(t);
  seedAgent(handle, { id: 'agent-1' });
  const renewals: Array<{ agentId: string; expiresAt: string | null }> = [];
  const patrol = service(handle, {
    probe: async () => okHandshake(),
    renewCredential: ({ agent, expiresAt }) => {
      renewals.push({ agentId: agent.id, expiresAt });
      return { renewed: true, expiresAt: new Date(NOW.getTime() + 30 * 24 * HOUR).toISOString() };
    },
  });
  const snapshot = await patrol.check('agent-1', 'interval');
  assert.equal(snapshot.state, 'unverified', '续期不能把没有客户端回报的连接判成正常');
  assert.deepEqual(renewals, [{ agentId: 'agent-1', expiresAt: null }]);
  patrol.stop();
});

test('TAN-11171：并发受限，慢客户端超时不影响其他智能体', async (t) => {
  const { handle } = tempDb(t);
  for (const id of ['a', 'b', 'c', 'd', 'e', 'slow']) seedAgent(handle, { id });
  let active = 0;
  let peak = 0;
  const probes: string[] = [];
  const patrol = service(handle, {
    maxConcurrency: 2,
    probe: async (request) => {
      active += 1;
      peak = Math.max(peak, active);
      probes.push(request.agentId);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      if (request.agentId === 'slow') {
        return { ok: false, tools: [], failure: 'timeout', detail: 'fixture timeout', at: NOW.toISOString() };
      }
      return okHandshake();
    },
  });
  const started = Date.now();
  const snapshots = await patrol.checkMany(['a', 'b', 'c', 'd', 'e', 'slow', 'a', 'b'], 'manual');
  assert.equal(peak <= 2, true, `并发峰值 ${peak} 超过 2`);
  assert.equal(probes.length, 6, '重复 id 只检查一次');
  assert.ok(Date.now() - started < 5_000, '慢客户端不应阻塞整轮');
  const slow = snapshots.find((item) => item.agentId === 'slow');
  assert.equal(slow?.state, 'failed');
  assert.equal(slow?.reason, 'timeout');
  const fast = snapshots.find((item) => item.agentId === 'a');
  assert.equal(fast?.state, 'unverified');
  assert.equal(fast?.reason, 'no_client_evidence');
  patrol.stop();
});

test('TAN-11171：空列表安全，停用智能体不发起握手', async (t) => {
  const { handle } = tempDb(t);
  let probes = 0;
  const patrol = service(handle, { probe: async () => { probes += 1; return okHandshake(); } });
  await patrol.tick('startup');
  assert.equal(probes, 0);
  assert.deepEqual(patrol.list(), []);

  seedAgent(handle, { id: 'agent-off', enabled: false });
  await patrol.tick('interval');
  assert.equal(probes, 0, '停用后停止检查');
  const manual = await patrol.check('agent-off', 'manual');
  assert.equal(manual.reason, 'disabled');
  assert.equal(probes, 0);

  // 先正常检查，再停用：旧结论必须被清掉，不能残留“上次正常”。
  seedAgent(handle, { id: 'agent-on' });
  await patrol.check('agent-on', 'manual');
  assert.ok(patrol.snapshot('agent-on'));
  handle.sqlite.prepare('UPDATE agents SET enabled = 0 WHERE id = ?').run('agent-on');
  await patrol.tick('interval');
  assert.equal(patrol.snapshot('agent-on'), undefined, '停用后不得残留旧快照');
  assert.equal(probes, 1);
  patrol.stop();
});

test('TAN-11171：删除后清空快照，不再出现在巡检结果', async (t) => {
  const { handle } = tempDb(t);
  seedAgent(handle, { id: 'agent-1' });
  let probes = 0;
  const patrol = service(handle, { probe: async () => { probes += 1; return okHandshake(); } });
  const first = await patrol.check('agent-1', 'manual');
  assert.equal(first.state, 'unverified');
  handle.sqlite.prepare('DELETE FROM agents WHERE id = ?').run('agent-1');
  const second = await patrol.check('agent-1', 'manual');
  assert.equal(second.reason, 'agent_missing');
  assert.equal(patrol.snapshot('agent-1'), undefined, '删除后不得残留快照');
  assert.equal(probes, 1);
  patrol.stop();
});

test('TAN-11171：按账号/团队/设备隔离，设备托管不在本机握手', async (t) => {
  const { handle } = tempDb(t);
  seedAgent(handle, { id: 'agent-a', teamId: 'team-1', ownerUserId: 'user-1' });
  seedAgent(handle, { id: 'agent-b', teamId: 'team-2', ownerUserId: 'user-2' });
  seedAgent(handle, { id: 'agent-device', deviceId: 'device-1', teamId: 'team-1' });
  seedAgent(handle, { id: 'agent-no-mcp', adapterConfig: JSON.stringify({ runtime: { mcpChannel: 'none' } }) });
  const seen: string[] = [];
  const patrol = service(handle, {
    probe: async (request) => {
      seen.push(request.agentId);
      return { ...okHandshake(), tools: [...DEFAULT_REQUIRED_MCP_TOOLS, `tool-${request.agentId}`] };
    },
  });
  await patrol.checkMany(['agent-a', 'agent-b', 'agent-device', 'agent-no-mcp'], 'manual');
  assert.deepEqual(seen.sort(), ['agent-a', 'agent-b']);
  assert.equal(patrol.snapshot('agent-a')?.toolCount, DEFAULT_REQUIRED_MCP_TOOLS.length + 1);
  assert.equal(patrol.snapshot('agent-b')?.toolCount, DEFAULT_REQUIRED_MCP_TOOLS.length + 1);
  assert.equal(patrol.snapshot('agent-device')?.reason, 'device_managed');
  assert.equal(patrol.snapshot('agent-no-mcp')?.reason, 'unsupported_adapter', '显式关闭 MCP 的智能体不巡检');
  // 各自快照独立，不会串到别的账号/团队。
  assert.equal(patrol.snapshot('agent-a')?.agentId, 'agent-a');
  assert.equal(patrol.snapshot('agent-b')?.agentId, 'agent-b');
  patrol.stop();
});

test('TAN-11171：其他设备的客户端证据不能替本机智能体作证', async (t) => {
  const { handle } = tempDb(t);
  seedAgent(handle, { id: 'agent-1' });
  const at = new Date(NOW.getTime() - 60_000).toISOString();
  // 同一智能体在另一台设备上的连接回报 ready，不能覆盖本机设备（device_id=''）的证据。
  handle.sqlite.prepare(
    `INSERT INTO agent_connections (id, agent_id, device_id, session_key, state, probe_status, probed_at, mcp_state)
     VALUES ('conn-remote', 'agent-1', 'device-remote', 'key', 'loaded', 'ready', ?, 'ready')`,
  ).run(at);
  handle.sqlite.prepare(
    `INSERT INTO agent_connection_events (id, connection_id, kind, detail, created_at)
     VALUES ('event-remote', 'conn-remote', 'mcp', ?, ?)`,
  ).run(JSON.stringify({ state: 'ready', detail: 'remote fixture', toolCount: 9 }), at);

  const patrol = service(handle, { probe: async () => okHandshake() });
  const snapshot = await patrol.check('agent-1', 'manual');
  assert.equal(snapshot.state, 'unverified', '远端设备的 ready 不能让他设备的本机智能体变成正常');
  assert.equal(snapshot.reason, 'no_client_evidence');
  assert.equal(snapshot.evidenceSource, 'server_handshake');
  patrol.stop();
});

test('TAN-11171：应用重启后不沿用内存结论，重新以落库证据判定', async (t) => {
  const { handle } = tempDb(t);
  seedAgent(handle, { id: 'agent-1' });
  seedClientEvidence(handle, 'agent-1', 'ready', new Date(NOW.getTime() - HOUR).toISOString(), 7);
  const first = service(handle);
  const before = await first.check('agent-1', 'startup');
  assert.equal(before.state, 'healthy');
  assert.equal(before.toolCount, 7);
  first.stop();

  // 模拟进程重启：新的服务实例没有内存快照。
  const second = service(handle);
  assert.equal(second.snapshot('agent-1'), undefined);
  const after = await second.check('agent-1', 'startup');
  assert.equal(after.state, 'healthy', '落库的客户端证据在重启后仍可复用');
  assert.equal(after.evidenceSource, 'client_report');
  second.stop();
});

test('TAN-11171：M03 预留的修复状态在客户端新回报后结束', async (t) => {
  const { handle } = tempDb(t);
  seedAgent(handle, { id: 'agent-1' });
  seedClientEvidence(handle, 'agent-1', 'ready', new Date(NOW.getTime() - HOUR).toISOString(), 9);
  const patrol = service(handle);
  assert.equal((await patrol.check('agent-1', 'manual')).state, 'healthy');
  const repairing = patrol.markRepairing('agent-1', '重载客户端');
  assert.equal(repairing?.state, 'repairing');
  assert.equal(repairing?.detail, '重载客户端');
  const afterReport = await patrol.check('agent-1', 'report');
  assert.equal(afterReport.state, 'healthy', '客户端新回报应结束修复中');
  patrol.stop();
});

test('TAN-11171：退出清理停止定时器、拒绝排队任务并中止握手', async (t) => {
  const { path, handle } = tempDb(t);
  for (const id of ['a', 'b', 'c']) seedAgent(handle, { id });
  let probes = 0;
  let aborted = 0;
  const patrol = service(handle, {
    maxConcurrency: 1,
    probe: async (request) => {
      probes += 1;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10);
        request.signal?.addEventListener('abort', () => {
          aborted += 1;
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      return okHandshake();
    },
  });
  setActiveMcpPatrol(patrol, path);
  assert.equal(getActiveMcpPatrol(path), patrol);
  assert.equal(getActiveMcpPatrol('other.db'), undefined, '按库路径隔离共享实例');

  const running = patrol.checkMany(['a', 'b', 'c'], 'manual');
  patrol.stop();
  await running.catch(() => undefined);
  assert.equal(patrol.isStopped, true);
  assert.ok(aborted >= 1, '未开始的握手应被中止');
  const queuedAfterStop = patrol.check('a', 'manual');
  await assert.rejects(queuedAfterStop, /已停止/);
  patrol.start(); // stop 之后 start 不应复活
  await patrol.tick('interval');
  assert.equal(patrol.isStopped, true);
  assert.ok(probes <= 3);
  setActiveMcpPatrol(undefined, undefined);
});

test('TAN-11171：巡检日志与快照都不记录令牌', async (t) => {
  const { handle } = tempDb(t);
  seedAgent(handle, { id: 'agent-1' });
  const logs: string[] = [];
  const patrol = service(handle, {
    probe: async () => okHandshake(),
    log: {
      debug: (message, detail) => logs.push(`${message} ${JSON.stringify(detail ?? {})}`),
      warn: (message, detail) => logs.push(`${message} ${JSON.stringify(detail ?? {})}`),
    },
  });
  await patrol.check('agent-1', 'manual');
  const snapshot = patrol.snapshot('agent-1');
  assert.ok(snapshot);
  assert.ok(!logs.join('\n').includes(baseConfig.token ?? 'secret-token'));
  assert.ok(!JSON.stringify(snapshot).includes(baseConfig.token ?? 'secret-token'));
  patrol.stop();
});

// ---------------------------------------------------------------------------
// 真实握手（本机 MCP 入口，只发无副作用请求）
// ---------------------------------------------------------------------------

test('TAN-11171：真实握手按 initialize → initialized → tools/list 分类失败', async (t) => {
  const requests: string[] = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
    requests.push(body.method ?? '');
    if (body.method === 'initialize') {
      return Response.json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: {} } });
    }
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return Response.json({
      jsonrpc: '2.0',
      id: 2,
      result: { tools: DEFAULT_REQUIRED_MCP_TOOLS.map((name) => ({ name })) },
    });
  }) as typeof fetch;

  const ok = await handshakeMcpEndpoint({
    agentId: 'agent-1',
    endpoint: baseConfig.endpoint ?? '',
    token: 'daxe_mcp_secret-token-value',
    timeoutMs: 2_000,
    expectedTools: DEFAULT_REQUIRED_MCP_TOOLS,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(requests, ['initialize', 'notifications/initialized', 'tools/list']);
  assert.deepEqual(ok.tools, [...DEFAULT_REQUIRED_MCP_TOOLS]);

  globalThis.fetch = (async () => Response.json({ error: { message: 'nope' } }, { status: 401 })) as typeof fetch;
  const denied = await handshakeMcpEndpoint({
    agentId: 'agent-1',
    endpoint: baseConfig.endpoint ?? '',
    token: 'x',
    timeoutMs: 2_000,
    expectedTools: DEFAULT_REQUIRED_MCP_TOOLS,
  });
  assert.equal(denied.failure, 'auth');

  globalThis.fetch = (async () => {
    const error = new Error('aborted');
    error.name = 'TimeoutError';
    throw error;
  }) as typeof fetch;
  const timedOut = await handshakeMcpEndpoint({
    agentId: 'agent-1',
    endpoint: baseConfig.endpoint ?? '',
    token: 'x',
    timeoutMs: 10,
    expectedTools: DEFAULT_REQUIRED_MCP_TOOLS,
  });
  assert.equal(timedOut.failure, 'timeout');
});

// ---------------------------------------------------------------------------
// TAN-11172（M02）：平台工具可见性、53→0 故障样本与远程证据
// ---------------------------------------------------------------------------

const dshToolNames = (count: number): string[] => {
  const keys = [...DEFAULT_REQUIRED_MCP_TOOLS];
  const rest = Array.from(
    { length: Math.max(0, count - keys.length) },
    (_, index) => `fixture_tool_${index}`,
  );
  return [...keys, ...rest].slice(0, count).map((name) => `mcp__daxe__${name}`);
};

test('TAN-11172：复现同一 DSH 会话从 53 个 Daxe 工具到 0 个，只按最新证据判待重载', () => {
  const before = derive({
    client: {
      state: 'ready',
      at: new Date(NOW.getTime() - 60_000).toISOString(),
      toolCount: 53,
      tools: dshToolNames(53),
      platform: 'dsh',
      clientVersion: '0.3.0-rc.2',
    },
  });
  assert.equal(before.state, 'healthy');
  assert.equal(before.toolCount, 53);
  assert.equal(before.clientPlatform, 'dsh');
  assert.equal(before.keyToolsMissing.length, 0);
  assert.equal(before.evidenceChannel, 'local');

  // 53 只是故障样本，不是通过阈值；后续 0 个工具必须覆盖为待重载。
  const after = derive({
    client: {
      state: 'ready',
      at: NOW.toISOString(),
      toolCount: 0,
      tools: [],
      platform: 'dsh',
      clientVersion: '0.3.0-rc.2',
    },
  });
  assert.equal(after.state, 'awaiting_reload');
  assert.equal(after.reason, 'tools_missing');
  assert.equal(after.toolCount, 0);
  assert.equal(after.suggestedAction, 'reload_client');
});

test('TAN-11172：工具数不是固定阈值，5 个工具含关键工具仍可判正常', () => {
  const snapshot = derive({
    client: {
      state: 'ready',
      at: new Date(NOW.getTime() - 60_000).toISOString(),
      toolCount: 5,
      tools: dshToolNames(5),
      platform: 'dsh',
      clientVersion: '0.3.0-rc.2',
    },
  });
  assert.equal(snapshot.state, 'healthy');
  assert.equal(snapshot.toolCount, 5);
});

test('TAN-11172：前缀或关键工具不匹配 Daxe 时不能判正常', () => {
  const wrongServer = derive({
    client: {
      state: 'ready',
      at: new Date(NOW.getTime() - 60_000).toISOString(),
      toolCount: 53,
      tools: Array.from({ length: 53 }, (_, index) => `mcp__other__tool_${index}`),
      platform: 'dsh',
      clientVersion: '0.3.0-rc.2',
    },
  });
  assert.equal(wrongServer.state, 'unverified');
  assert.equal(wrongServer.reason, 'tool_scope_mismatch');

  const missingKey = derive({
    client: {
      state: 'ready',
      at: new Date(NOW.getTime() - 60_000).toISOString(),
      toolCount: 2,
      tools: ['mcp__daxe__get_workspace_info', 'mcp__daxe__search_issues'],
      platform: 'dsh',
      clientVersion: '0.3.0-rc.2',
    },
  });
  assert.equal(missingKey.state, 'awaiting_reload');
  assert.equal(missingKey.reason, 'key_tools_missing');
  assert.deepEqual(missingKey.keyToolsMissing, ['list_agents']);
});

test('TAN-11172：远程设备断线、旧版上报与新鲜回报分别判定', () => {
  const freshClient = {
    state: 'ready' as const,
    at: new Date(NOW.getTime() - 60_000).toISOString(),
    toolCount: 53,
    tools: dshToolNames(53),
    platform: 'dsh',
    clientVersion: '0.3.0-rc.2',
    channel: 'remote' as const,
  };

  const offline = derive({ deviceManaged: true, deviceOnline: false, client: freshClient });
  assert.equal(offline.state, 'failed');
  assert.equal(offline.reason, 'device_offline');
  assert.equal(offline.evidenceChannel, 'remote');

  const oldVersion = derive({
    deviceManaged: true,
    deviceOnline: true,
    client: { ...freshClient, clientVersion: null },
  });
  assert.equal(oldVersion.state, 'unverified');
  assert.equal(oldVersion.reason, 'client_version_unsupported');

  const online = derive({ deviceManaged: true, deviceOnline: true, client: freshClient });
  assert.equal(online.state, 'healthy');
  assert.equal(online.evidenceChannel, 'remote');
  assert.equal(online.clientVersion, '0.3.0-rc.2');
  assert.equal(online.toolCount, 53);
});

test('TAN-11172：DSH 先开、Daxe 后开时重试耗尽，服务恢复后新回报才转正常', () => {
  // DSH 启动时 Daxe 还没起来：客户端回报 unavailable，重试预算耗尽。
  const waiting = derive({
    attempts: 3,
    client: {
      state: 'unavailable',
      at: new Date(NOW.getTime() - 2 * 60_000).toISOString(),
      detail: 'connect ECONNREFUSED 127.0.0.1:5181',
      platform: 'dsh',
      clientVersion: '0.3.0-rc.2',
    },
  });
  assert.equal(waiting.state, 'failed');
  assert.equal(waiting.reason, 'client_unavailable');
  assert.equal(waiting.nextRetryAt, null, '重试耗尽后不再假装会自动恢复');

  // Daxe 后启动并写入新的 ready 证据：同一智能体恢复，不需要启动模型回合。
  const recovered = derive({
    attempts: 0,
    client: {
      state: 'ready',
      at: new Date(NOW.getTime() - 30_000).toISOString(),
      toolCount: 53,
      tools: dshToolNames(53),
      platform: 'dsh',
      clientVersion: '0.3.0-rc.2',
    },
  });
  assert.equal(recovered.state, 'healthy');
  assert.equal(recovered.reason, 'ok');
});

test('TAN-11172：客户端升级后旧版证据不能让位给旧结论，新版带工具才恢复', () => {
  const oldClient = derive({
    client: {
      state: 'ready',
      at: new Date(NOW.getTime() - 2 * 60_000).toISOString(),
      toolCount: 53,
      tools: dshToolNames(53),
      platform: 'dsh',
      clientVersion: '0.2.0',
    },
  });
  assert.equal(oldClient.state, 'healthy');
  // 升级后先上报“工具加载中”（0 个），不能沿用旧版 53 个的结论。
  const upgrading = derive({
    client: {
      state: 'ready',
      at: new Date(NOW.getTime() - 60_000).toISOString(),
      toolCount: 0,
      tools: [],
      platform: 'dsh',
      clientVersion: '0.3.0-rc.2',
    },
  });
  assert.equal(upgrading.state, 'awaiting_reload');
  assert.equal(upgrading.toolCount, 0);
  const upgraded = derive({
    client: {
      state: 'ready',
      at: NOW.toISOString(),
      toolCount: 53,
      tools: dshToolNames(53),
      platform: 'dsh',
      clientVersion: '0.3.0-rc.2',
    },
  });
  assert.equal(upgraded.state, 'healthy');
  assert.equal(upgraded.clientVersion, '0.3.0-rc.2');
});
