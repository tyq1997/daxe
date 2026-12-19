import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { McpPatrolService } from '../agent-connections/mcp-patrol.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { DeviceService } from './service.ts';

const TEAM = 'team-1';
const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const PUBLIC_KEY = 'ed25519-public-key-0123456789abcdefghijklmnop';

function tempDb(t: TestContext): DbHandle {
  const dir = mkdtempSync(join(tmpdir(), 'daex-device-mcp-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES (?, 'Daex', 'DCL')").run(TEAM);
  t.after(() => {
    try {
      closeDatabase(handle);
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows WAL 句柄延迟
    }
  });
  return handle;
}

function dshTools(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) =>
      `mcp__daxe__${['get_workspace_info', 'search_issues', 'list_agents'][index] ?? `tool_${index}`}`,
  );
}

function evidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    state: 'ready',
    toolCount: 53,
    tools: dshTools(53),
    keyTools: ['get_workspace_info', 'search_issues', 'list_agents'],
    clientVersion: '0.3.0-rc.2',
    platform: 'dsh',
    checkedAt: new Date(NOW - 60_000).toISOString(),
    sequence: 1,
    ...overrides,
  };
}

function fixture(t: TestContext): {
  handle: DbHandle;
  service: DeviceService;
  deviceId: string;
  agentId: string;
  now: { value: number };
} {
  const handle = tempDb(t);
  const now = { value: NOW };
  const service = new DeviceService(handle, { now: () => now.value, leaseTtlMs: 60_000 });
  const { code } = service.createPairingCode();
  const paired = service.pair({ code, name: '研发笔记本', publicKey: PUBLIC_KEY });
  service.connect(paired.device.id, 'conn-1');
  service.recordLocalAgentReport(paired.device.id, [
    {
      localAgentId: 'local-dsh',
      name: '远程 DSH',
      adapterType: 'dsh',
      teamId: TEAM,
      status: 'ok',
      version: '0.3.0',
      mcp: evidence(),
    },
  ]);
  const agent = handle.sqlite
    .prepare('SELECT id FROM agents WHERE device_id = ?')
    .get(paired.device.id) as { id: string };
  return { handle, service, deviceId: paired.device.id, agentId: agent.id, now };
}

function patrolFor(handle: DbHandle, now: { value: number }): McpPatrolService {
  return new McpPatrolService({
    db: () => handle,
    now: () => new Date(now.value),
    intervalMs: 60_000,
    expectedEndpoint: () => 'http://127.0.0.1:5181/api/mcp',
    readConfig: () => ({
      supported: true,
      present: true,
      matchesEndpoint: true,
      disabled: false,
      path: null,
      endpoint: 'http://127.0.0.1:5181/api/mcp',
      hasToken: false,
    }),
    resolveCredential: () => ({ state: 'missing' }),
  });
}

test('TAN-11172：远程设备经隧道回报 53 个工具，巡检按设备通道证据判正常', async (t) => {
  const f = fixture(t);
  const patrol = patrolFor(f.handle, f.now);
  const snapshot = await patrol.check(f.agentId, 'report');
  assert.equal(snapshot.state, 'healthy');
  assert.equal(snapshot.evidenceSource, 'client_report');
  assert.equal(snapshot.evidenceChannel, 'remote');
  assert.equal(snapshot.clientPlatform, 'dsh');
  assert.equal(snapshot.clientVersion, '0.3.0-rc.2');
  assert.equal(snapshot.toolCount, 53);
  assert.equal(snapshot.keyToolsMissing.length, 0);
  patrol.stop();
});

test('TAN-11172：远程乱序/旧检查时间回报不能覆盖较新工具证据', async (t) => {
  const f = fixture(t);
  // 先写入较新的 0 工具证据，再补发旧的 53 工具回报；旧回报必须被忽略。
  f.service.recordLocalAgentReport(f.deviceId, [
    {
      localAgentId: 'local-dsh',
      adapterType: 'dsh',
      teamId: TEAM,
      status: 'ok',
      mcp: evidence({
        state: 'ready',
        toolCount: 0,
        tools: [],
        checkedAt: new Date(NOW).toISOString(),
        sequence: 9,
      }),
    },
  ]);
  f.service.recordLocalAgentReport(f.deviceId, [
    {
      localAgentId: 'local-dsh',
      adapterType: 'dsh',
      teamId: TEAM,
      status: 'ok',
      mcp: evidence({
        checkedAt: new Date(NOW - 10 * 60_000).toISOString(),
        sequence: 10,
      }),
    },
  ]);
  const row = f.handle.sqlite
    .prepare(
      'SELECT mcp_tool_count AS count, mcp_sequence AS sequence FROM device_agent_capabilities WHERE agent_id = ?',
    )
    .get(f.agentId) as { count: number; sequence: number };
  assert.equal(row.count, 0, '旧检查时间的 53 工具回报不能覆盖较新的 0');
  assert.equal(row.sequence, 9);

  const patrol = patrolFor(f.handle, f.now);
  const snapshot = await patrol.check(f.agentId, 'report');
  assert.equal(snapshot.state, 'awaiting_reload');
  assert.equal(snapshot.reason, 'tools_missing');
  assert.equal(snapshot.toolCount, 0);
  patrol.stop();
});

test('TAN-11172：设备断线后立即失效，不能沿用上次正常结论', async (t) => {
  const f = fixture(t);
  const patrol = patrolFor(f.handle, f.now);
  assert.equal((await patrol.check(f.agentId, 'report')).state, 'healthy');
  f.service.disconnect(f.deviceId, 'conn-1', 4000, 'link lost');
  const offline = await patrol.check(f.agentId, 'report');
  assert.equal(offline.state, 'failed');
  assert.equal(offline.reason, 'device_offline');
  assert.equal(offline.evidenceChannel, 'remote');
  patrol.stop();
});

test('TAN-11172：远端断线后重新上线、服务重启都能从落库证据恢复', async (t) => {
  const f = fixture(t);
  const first = patrolFor(f.handle, f.now);
  assert.equal((await first.check(f.agentId, 'report')).state, 'healthy');
  f.service.disconnect(f.deviceId, 'conn-1', 4000, 'link lost');
  assert.equal((await first.check(f.agentId, 'report')).reason, 'device_offline');
  first.stop();

  // 模拟服务重启：新巡检实例没有内存快照，只能读落库证据。
  f.service.connect(f.deviceId, 'conn-2');
  const restarted = patrolFor(f.handle, f.now);
  assert.equal(restarted.snapshot(f.agentId), undefined);
  const recovered = await restarted.check(f.agentId, 'startup');
  assert.equal(recovered.state, 'healthy');
  assert.equal(recovered.toolCount, 53);
  assert.equal(recovered.evidenceChannel, 'remote');
  restarted.stop();
});

test('TAN-11172：旧 schema、过期检查时间、平台不符都不产生可信工具证据', async (t) => {
  const f = fixture(t);
  f.service.recordLocalAgentReport(f.deviceId, [
    {
      localAgentId: 'local-dsh',
      adapterType: 'dsh',
      teamId: TEAM,
      status: 'ok',
      mcp: evidence({ schemaVersion: 0 }),
    },
  ]);
  let row = f.handle.sqlite
    .prepare(
      'SELECT mcp_schema_version AS version FROM device_agent_capabilities WHERE agent_id = ?',
    )
    .get(f.agentId) as { version: number | null };
  assert.equal(row.version, 1, '旧 schema 不能覆盖已有证据');

  f.service.recordLocalAgentReport(f.deviceId, [
    {
      localAgentId: 'local-dsh',
      adapterType: 'dsh',
      teamId: TEAM,
      status: 'ok',
      mcp: evidence({ platform: 'codex', sequence: 20 }),
    },
  ]);
  row = f.handle.sqlite
    .prepare(
      'SELECT mcp_schema_version AS version FROM device_agent_capabilities WHERE agent_id = ?',
    )
    .get(f.agentId) as { version: number | null };
  assert.equal(row.version, 1, '平台不符不能写入工具证据');

  // 远端设备重装后只有旧版上报：清掉原证据模拟首次上报缺字段。
  f.handle.sqlite
    .prepare(
      'UPDATE device_agent_capabilities SET mcp_schema_version = NULL, mcp_state = NULL WHERE agent_id = ?',
    )
    .run(f.agentId);
  const patrol = patrolFor(f.handle, f.now);
  const snapshot = await patrol.check(f.agentId, 'report');
  assert.equal(snapshot.state, 'unverified');
  assert.equal(snapshot.reason, 'no_client_evidence');
  patrol.stop();
});

test('TAN-11172：远程证据超过 24 小时有效期后回到尚未验证', async (t) => {
  const f = fixture(t);
  f.handle.sqlite
    .prepare('UPDATE device_agent_capabilities SET mcp_checked_at = ? WHERE agent_id = ?')
    .run(new Date(NOW - 25 * 60 * 60_000).toISOString(), f.agentId);
  const patrol = patrolFor(f.handle, f.now);
  const snapshot = await patrol.check(f.agentId, 'report');
  assert.equal(snapshot.state, 'unverified');
  assert.equal(snapshot.reason, 'stale_client_evidence');
  assert.equal(snapshot.evidenceSource, 'client_report');
  patrol.stop();
});
