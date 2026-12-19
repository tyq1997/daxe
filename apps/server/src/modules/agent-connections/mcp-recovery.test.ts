import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  emptyMcpSnapshot,
  type McpConfigEvidence,
  type McpPatrolService,
  type McpPatrolSnapshot,
} from './mcp-patrol.ts';
import {
  McpRecoveryService,
  type McpCredentialRenewal,
  type McpRecoveryAgent,
  type McpRecoveryOptions,
} from './mcp-recovery.ts';

const NOW = new Date('2026-12-18T12:00:00.000Z');
const HOUR = 60 * 60_000;
const BASE = 'http://127.0.0.1:5181/api/mcp';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-mcp-recovery-'));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch { /* Windows 句柄延迟释放 */ }
  });
  return dir;
}

function snapshot(overrides: Partial<McpPatrolSnapshot> = {}): McpPatrolSnapshot {
  return {
    ...emptyMcpSnapshot('agent-1'),
    state: 'failed',
    reason: 'config_mismatch',
    summary: '配置地址不一致',
    checkedAt: NOW.toISOString(),
    ...overrides,
  };
}

interface PatrolFake {
  current: McpPatrolSnapshot;
  check: (agentId: string, trigger: string) => Promise<McpPatrolSnapshot>;
  markCalls: number;
  checkCalls: number;
}

function fakePatrol(initial: McpPatrolSnapshot, check?: (call: number) => Promise<McpPatrolSnapshot> | McpPatrolSnapshot): PatrolFake {
  const fake: PatrolFake = {
    current: initial,
    markCalls: 0,
    checkCalls: 0,
    async check() {
      fake.checkCalls += 1;
      const next = check ? await check(fake.checkCalls) : fake.current;
      fake.current = next;
      return next;
    },
  };
  return fake;
}

function patrolService(fake: PatrolFake): McpPatrolService {
  return {
    snapshot: () => fake.current,
    markRepairing: (_agentId: string, note: string | null) => {
      fake.markCalls += 1;
      fake.current = snapshot({
        ...fake.current,
        state: 'repairing',
        reason: 'repairing',
        detail: note,
      });
      return fake.current;
    },
    check: fake.check,
  } as unknown as McpPatrolService;
}

function configFor(file: string, endpoint: string, token: string | null): McpConfigEvidence {
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const present = raw.includes('# BEGIN Daxe MCP (managed)');
  const found = /url\s*[:=]\s*"([^"]+)"/.exec(raw)?.[1] ?? null;
  const bearer = /Bearer\s+([^\s"']+)/.exec(raw)?.[1] ?? null;
  return {
    supported: true,
    present,
    matchesEndpoint: present && found === endpoint,
    disabled: false,
    path: file,
    endpoint: found,
    hasToken: Boolean(bearer),
    token: token ?? bearer,
  };
}

const agent: McpRecoveryAgent = {
  id: 'agent-1',
  adapterType: 'dsh',
  deviceId: null,
  enabled: true,
  teamId: 'team-1',
  ownerUserId: 'user-1',
  scope: 'local',
  adapterConfig: '{}',
};

function options(input: {
  dir: string;
  file: string;
  patrol: PatrolFake;
  endpoint?: string;
  token?: string | null;
  repair?: McpRecoveryOptions['repairConfig'];
  credential?: McpRecoveryOptions['credential'];
  maxAttempts?: number;
}): McpRecoveryOptions {
  const endpoint = input.endpoint ?? BASE;
  return {
    now: () => NOW,
    env: { DSH_HOME: join(input.dir, 'dsh') },
    patrol: () => patrolService(input.patrol),
    loadAgent: () => agent,
    readConfig: () => configFor(input.file, endpoint, input.token ?? 'daxe_mcp_token_123456'),
    repairConfig: input.repair ?? (() => {
      const raw = existsSync(input.file) ? readFileSync(input.file, 'utf8') : '';
      const block = `# BEGIN Daxe MCP (managed)\nurl = "${endpoint}"\nhttp_headers = { Authorization = "Bearer daxe_mcp_token_123456" }\n# END Daxe MCP (managed)`;
      const next = /# BEGIN Daxe MCP \(managed\)[\s\S]*?# END Daxe MCP \(managed\)/.test(raw)
        ? raw.replace(/# BEGIN Daxe MCP \(managed\)[\s\S]*?# END Daxe MCP \(managed\)/, block)
        : `${raw.trimEnd()}\n${block}\n`;
      writeFileSync(input.file, next);
      return { ok: true, note: '已修复' };
    }),
    backupDir: join(input.dir, 'backups'),
    maxAttempts: input.maxAttempts ?? 3,
    retryBaseMs: 0,
    evidenceWaitMs: 5 * 60_000,
    ...(input.credential ? { credential: input.credential } : {}),
  };
}

test('TAN-11173：配置地址不一致时先备份再只改受管段，用户配置保留并等待新证据', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  mkdirSync(join(file, '..'), { recursive: true });
  const original = 'model = "user-model"\nplugins:\n  - user-plugin\n# BEGIN Daxe MCP (managed)\nurl = "http://127.0.0.1:1/api/mcp"\nhttp_headers = { Authorization = "Bearer daxe_mcp_token_123456" }\n# END Daxe MCP (managed)\n';
  writeFileSync(file, original);
  const fake = fakePatrol(snapshot(), (call) => call === 1
    ? snapshot({
        state: 'unverified',
        reason: 'no_client_evidence',
        summary: '服务端自测通过（53 个工具），等待客户端回报',
        evidenceSource: 'server_handshake',
        evidenceAt: new Date(NOW.getTime() + 1_000).toISOString(),
        toolCount: 53,
      })
    : snapshot({
        state: 'healthy',
        reason: 'ok',
        evidenceSource: 'client_report',
        evidenceAt: new Date(NOW.getTime() + 2_000).toISOString(),
        toolCount: 53,
        clientTools: ['mcp__daxe__get_workspace_info', 'mcp__daxe__search_issues', 'mcp__daxe__list_agents'],
      }));
  const recovery = new McpRecoveryService(options({ dir, file, patrol: fake }));

  const result = await recovery.recover('agent-1', 'manual');
  assert.equal(result.state.status, 'awaiting_evidence');
  assert.equal(result.snapshot?.evidenceSource, 'server_handshake');
  assert.ok(result.state.backupPath && existsSync(result.state.backupPath), '写入前必须留下备份');
  const after = readFileSync(file, 'utf8');
  assert.match(after, /model = "user-model"/, '用户配置必须保留');
  assert.match(after, /user-plugin/, '用户插件段必须保留');
  assert.match(after, /http:\/\/127\.0\.0\.1:5181\/api\/mcp/);
  assert.equal(fake.markCalls, 1);
  assert.equal(recovery.state('agent-1').attempts, 1);

  // 客户端重载后回报新证据，同一事项继续，不需要重新修复。
  const resumed = await recovery.recover('agent-1', 'manual');
  assert.equal(resumed.state.status, 'recovered');
  assert.equal(resumed.state.attempts, 0);
  assert.equal(fake.checkCalls, 2);
});

test('TAN-11173：配置写入失败时完整回滚，超过预算进入阻塞且不再重试', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  mkdirSync(join(file, '..'), { recursive: true });
  const original = 'model = "user-model"\n# BEGIN Daxe MCP (managed)\nurl = "http://127.0.0.1:1/api/mcp"\n# END Daxe MCP (managed)\n';
  writeFileSync(file, original);
  const fake = fakePatrol(snapshot());
  let writes = 0;
  const recovery = new McpRecoveryService(options({
    dir,
    file,
    patrol: fake,
    maxAttempts: 1,
    repair: () => {
      writes += 1;
      writeFileSync(file, 'broken-by-repair');
      throw new Error('模拟写入失败');
    },
  }));

  const result = await recovery.recover('agent-1', 'manual');
  assert.equal(result.state.status, 'blocked');
  assert.equal(result.state.reason, 'retry_exhausted');
  assert.equal(writes, 1);
  assert.equal(readFileSync(file, 'utf8'), original, '失败后必须恢复原始文件');
  const again = recovery.request('agent-1', 'dispatch');
  assert.equal(again.status, 'blocked');
  assert.equal(writes, 1, '阻塞后不能再自动写配置');
});

test('TAN-11173：并发重复触发只执行一次修复，不重复写配置', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '# BEGIN Daxe MCP (managed)\nurl = "http://127.0.0.1:1/api/mcp"\n# END Daxe MCP (managed)\n');
  let writes = 0;
  const fake = fakePatrol(snapshot(), async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return snapshot({ state: 'unverified', reason: 'no_client_evidence' });
  });
  const recovery = new McpRecoveryService(options({
    dir,
    file,
    patrol: fake,
    repair: () => {
      writes += 1;
      writeFileSync(file, `# BEGIN Daxe MCP (managed)\nurl = "${BASE}"\n# END Daxe MCP (managed)\n`);
      return { ok: true };
    },
  }));

  const first = recovery.recover('agent-1', 'dispatch');
  const second = recovery.recover('agent-1', 'dispatch');
  await Promise.all([first, second]);
  assert.equal(writes, 1, '恢复中重复触发不得重复写配置');
  assert.equal(fake.markCalls, 1, '恢复中重复触发不得重复登记修复');
  assert.equal(fake.checkCalls, 1, '恢复中重复触发不得重复复查');
});

test('TAN-11173：凭据已撤销或已过期时停止自动修复并提示重新授权', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '# BEGIN Daxe MCP (managed)\nurl = "http://127.0.0.1:1/api/mcp"\nhttp_headers = { Authorization = "Bearer daxe_mcp_token_123456" }\n# END Daxe MCP (managed)\n');
  let repairs = 0;
  let inspects = 0;
  const revoked: McpRecoveryOptions['credential'] = {
    inspect: () => {
      inspects += 1;
      return { expiresAt: new Date(NOW.getTime() + HOUR).toISOString(), revokedAt: NOW.toISOString() };
    },
    renew: () => { throw new Error('不应续期'); },
    restore: () => undefined,
  };
  const recovery = new McpRecoveryService(options({
    dir,
    file,
    patrol: fakePatrol(snapshot()),
    credential: revoked,
    repair: () => { repairs += 1; return { ok: true }; },
  }));

  const result = await recovery.recover('agent-1', 'manual');
  assert.equal(result.state.status, 'blocked');
  assert.equal(result.state.reason, 'credential_revoked');
  assert.match(result.state.nextStep, /重新授权/);
  assert.equal(repairs, 0, '撤销后不得改写配置');
  assert.equal(inspects, 1);
});

test('TAN-11173：临近到期自动续期；后续复查失败时回退原有效期', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `# BEGIN Daxe MCP (managed)\nurl = "${BASE}"\nhttp_headers = { Authorization = "Bearer daxe_mcp_token_123456" }\n# END Daxe MCP (managed)\n`);
  const previous = new Date(NOW.getTime() + 2 * HOUR).toISOString();
  let restored: { id: string; at: string } | null = null;
  const renewal: McpCredentialRenewal = {
    credentialId: 'cred-1',
    previousExpiresAt: previous,
    expiresAt: new Date(NOW.getTime() + 30 * 24 * HOUR).toISOString(),
  };
  const credential: McpRecoveryOptions['credential'] = {
    inspect: () => ({ expiresAt: previous, revokedAt: null }),
    renew: () => renewal,
    restore: (id, at) => { restored = { id, at }; },
  };
  const fake = fakePatrol(snapshot({ reason: 'timeout' }), () => {
    throw new Error('模拟复查失败');
  });
  const recovery = new McpRecoveryService(options({ dir, file, patrol: fake, credential }));

  const result = await recovery.recover('agent-1', 'manual');
  assert.equal(result.state.status, 'repairing');
  assert.deepEqual(restored, { id: 'cred-1', at: previous }, '复查失败必须回退凭据有效期');
  assert.equal(result.state.credentialRenewed, false);
});

test('TAN-11173：远程设备断线只提示，不在本机改写任何配置', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  mkdirSync(join(file, '..'), { recursive: true });
  const original = '# BEGIN Daxe MCP (managed)\nurl = "http://127.0.0.1:1/api/mcp"\n# END Daxe MCP (managed)\n';
  writeFileSync(file, original);
  let repairs = 0;
  const recovery = new McpRecoveryService({
    ...options({
      dir,
      file,
      patrol: fakePatrol(
        snapshot({ state: 'failed', reason: 'device_offline' }),
        () => snapshot({ state: 'failed', reason: 'device_offline' }),
      ),
    }),
    loadAgent: () => ({ ...agent, deviceId: 'device-1', scope: 'remote' }),
    repairConfig: () => { repairs += 1; return { ok: true }; },
  });

  const result = await recovery.recover('agent-1', 'manual');
  assert.equal(result.state.status, 'blocked');
  assert.equal(result.state.reason, 'device_offline');
  assert.equal(repairs, 0);
  assert.equal(readFileSync(file, 'utf8'), original);
});
