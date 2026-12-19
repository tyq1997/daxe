import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { closeDatabase, openDatabase, type DbHandle } from './client.ts';
import { migrateDatabase } from './migrate.ts';
import {
  restoreDatabaseSnapshot,
  rollbackLegacyDerived,
  verifyLegacyMigration,
} from './legacy-migration.ts';
import { backupDatabaseSync } from '../scripts/backup.ts';
import { ProviderSettingsStore } from '../modules/providers/settingsStore.ts';
import { SecretVault } from '../modules/secrets/vault.ts';
import { ChatGateway } from '../modules/gateway/service.ts';
import { ModelConnectionService } from '../modules/connections/service.ts';
import { registerGatewayRoutes } from '../routes/v1.ts';

const FULL_DIR = resolve(import.meta.dirname, '../../drizzle');
const OWNERS = ['personal:local-user', 'personal:user-a', 'team:team-a'];
const NOW = '2026-12-01T00:00:00.000Z';

interface Fixture {
  dir: string;
  partialDir: string;
  dbPath: string;
}

function legacyFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'daex-f02-'));
  const partialDir = join(dir, 'partial');
  mkdirSync(partialDir);
  for (const file of readdirSync(FULL_DIR)) {
    if (file.endsWith('.sql') && file <= '0044_registration_codes.sql') {
      copyFileSync(join(FULL_DIR, file), join(partialDir, file));
    }
  }
  const dbPath = join(dir, 'legacy.db');
  const before = openDatabase(dbPath);
  try {
    migrateDatabase(before, partialDir);
    before.sqlite
      .prepare('INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
      .run('team-a', 'A 团队', 'ALP', NOW, NOW);
    before.sqlite
      .prepare('INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('user-a', 'user-a@example.invalid', '用户 A', 'hash-placeholder', NOW, NOW);
    before.sqlite
      .prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('team-a', 'user-a', 'owner', NOW, NOW);
    before.sqlite
      .prepare(
        `INSERT INTO agents (id, name, adapter_type, team_id, created_at, updated_at, version)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
      )
      .run('agent-custom', '自建 Agent', 'custom', null, NOW, NOW);
    before.sqlite
      .prepare(
        `INSERT INTO agents (id, name, adapter_type, team_id, created_at, updated_at, version)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
      )
      .run('agent-codex', '团队 Codex', 'codex', 'team-a', NOW, NOW);
    before.sqlite
      .prepare(
        `INSERT INTO provider_settings (provider, base_url, model, is_default, status, updated_at)
         VALUES ('openai', 'https://legacy.example.invalid/v1', 'legacy-model', 1, 'ok', ?)`,
      )
      .run(NOW);
    const vault = new SecretVault(before, { masterKey: Buffer.alloc(32, 7) });
    vault.create({ provider: 'openai', label: 'legacy', secret: `sk-placeholder-${randomUUID()}` });
    before.sqlite
      .prepare(
        `INSERT INTO runs (id, agent_id, status, input_tokens, output_tokens, created_at, updated_at, version)
         VALUES ('run-1', 'agent-custom', 'succeeded', 10, 5, ?, ?, 1)`,
      )
      .run(NOW, NOW);
    before.sqlite
      .prepare('INSERT INTO run_events (id, run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('evt-1', 'run-1', 0, 'text', '{"text":"历史输出"}', NOW);
  } finally {
    closeDatabase(before);
  }
  return { dir, partialDir, dbPath };
}

function migratedHandle(t: TestContext): { handle: DbHandle; fixture: Fixture } {
  const fixture = legacyFixture();
  const handle = openDatabase(fixture.dbPath);
  // 顺序：先关库再删目录，避免 Windows 上 WAL 文件被占用导致 EBUSY。
  t.after(() => {
    closeDatabase(handle);
    rmSync(fixture.dir, { recursive: true, force: true });
  });
  migrateDatabase(handle, FULL_DIR);
  return { handle, fixture };
}

const MOCK_BODY = {
  id: 'cmpl-legacy',
  created: 1_700_000_000,
  model: 'legacy-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'legacy-ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
};

test('TAN-11081 旧库升级到 0051：旧数据保留、个人/团队连接与运行历史齐全且幂等', (t) => {
  const { handle } = migratedHandle(t);
  const report = verifyLegacyMigration(handle);
  assert.equal(report.applied, true);
  assert.deepEqual(report.issues, []);
  assert.equal(report.ok, true);
  assert.deepEqual(report.legacy, {
    providerSettings: 1,
    keys: 1,
    agents: 2,
    runs: 1,
    runEvents: 1,
  });

  const connections = handle.sqlite
    .prepare("SELECT owner_key AS ownerKey, scope, team_id AS teamId, credential_ref AS credentialRef FROM model_connections WHERE name = 'legacy-openai' ORDER BY owner_key")
    .all() as Array<{ ownerKey: string; scope: string; teamId: string | null; credentialRef: string }>;
  assert.deepEqual(connections.map((row) => row.ownerKey), [...OWNERS].sort());
  for (const row of connections) {
    assert.equal(row.scope, row.ownerKey.startsWith('team:') ? 'team' : 'personal');
    const key = handle.sqlite.prepare('SELECT provider FROM keys WHERE id = ?').get(row.credentialRef) as { provider: string };
    assert.equal(key.provider, 'openai', 'credential_ref 必须指向旧 vault key');
  }
  const team = connections.find((row) => row.ownerKey === 'team:team-a');
  assert.equal(team?.teamId, 'team-a');

  const agentConnections = handle.sqlite
    .prepare('SELECT id, agent_id AS agentId, platform_id AS platformId, session_key AS sessionKey FROM agent_connections ORDER BY id')
    .all() as Array<{ id: string; agentId: string; platformId: string; sessionKey: string }>;
  assert.deepEqual(agentConnections.map((row) => row.id), [
    'legacy-agent:agent-codex',
    'legacy-agent:agent-custom',
  ]);
  assert.equal(agentConnections[0]?.platformId, 'codex', '旧 adapter_type 应推导平台');
  assert.equal(agentConnections[1]?.platformId, '', '自建 custom Agent 不猜平台');

  const events = handle.sqlite
    .prepare("SELECT id, run_id AS runId FROM agent_connection_events WHERE id LIKE 'legacy-run%' ORDER BY id")
    .all() as Array<{ id: string; runId: string }>;
  assert.deepEqual(events.map((row) => row.id), ['legacy-run-event:evt-1', 'legacy-run:run-1']);
  assert.ok(events.every((row) => row.runId === 'run-1'));

  const beforeAgain = JSON.stringify(verifyLegacyMigration(handle));
  assert.deepEqual(migrateDatabase(handle, FULL_DIR), [], '重复迁移不产生新文件');
  assert.equal(JSON.stringify(verifyLegacyMigration(handle)), beforeAgain, '重复迁移不改变数据');
  assert.deepEqual(handle.sqlite.pragma('foreign_key_check'), []);
});

test('TAN-11081 回滚演练：快照恢复后旧客户端仍可读，且可重新升级', (t) => {
  const fixture = legacyFixture();
  const beforeHandle = openDatabase(fixture.dbPath);
  const cleanup = { restored: undefined as DbHandle | undefined };
  t.after(() => {
    if (beforeHandle.sqlite.open) closeDatabase(beforeHandle);
    if (cleanup.restored?.sqlite.open) closeDatabase(cleanup.restored);
    rmSync(fixture.dir, { recursive: true, force: true });
  });
  const snapshot = backupDatabaseSync(beforeHandle, join(fixture.dir, 'backups'));
  assert.ok(snapshot.endsWith('.db'));

  migrateDatabase(beforeHandle, FULL_DIR);
  assert.equal(verifyLegacyMigration(beforeHandle).applied, true);
  closeDatabase(beforeHandle);

  restoreDatabaseSnapshot(fixture.dbPath, snapshot);
  cleanup.restored = openDatabase(fixture.dbPath);
  const restored = cleanup.restored;
  assert.equal(
    restored.sqlite.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get('0051_legacy_history_migration.sql'),
    undefined,
    '恢复后 0051 未应用',
  );
  assert.equal(
    restored.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'model_connections'").get(),
    undefined,
    '快照回到 0044，没有新表',
  );
  // 旧客户端视角：直接读旧表。
  assert.equal((restored.sqlite.prepare('SELECT COUNT(*) AS n FROM agents').get() as { n: number }).n, 2);
  assert.equal((restored.sqlite.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n, 1);
  const run = restored.sqlite
    .prepare('SELECT agent_id AS agentId, status FROM runs WHERE id = ?')
    .get('run-1') as { agentId: string; status: string };
  assert.equal(run.agentId, 'agent-custom');
  assert.equal(run.status, 'succeeded');
  const event = restored.sqlite.prepare('SELECT payload FROM run_events WHERE id = ?').get('evt-1') as { payload: string };
  assert.equal(event.payload, '{"text":"历史输出"}');

  assert.ok(migrateDatabase(restored, FULL_DIR).includes('0051_legacy_history_migration.sql'));
  assert.equal(verifyLegacyMigration(restored).ok, true, '恢复后可再次升级');
});

test('TAN-11081 逻辑回滚：只删派生行，旧表与自建 Agent 保留', (t) => {
  const { handle } = migratedHandle(t);
  const result = rollbackLegacyDerived(handle);
  assert.equal(result.modelConnections, 3);
  assert.equal(result.agentConnections, 2);
  assert.equal(result.historyEvents, 2);
  assert.equal(result.platformReverted, 1);
  assert.equal((handle.sqlite.prepare('SELECT COUNT(*) AS n FROM agents').get() as { n: number }).n, 2);
  assert.equal((handle.sqlite.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n, 1);
  const codex = handle.sqlite.prepare('SELECT platform_id AS platformId FROM agents WHERE id = ?').get('agent-codex') as { platformId: string | null };
  assert.equal(codex.platformId, null, '推导出的平台值应还原');
  assert.ok(migrateDatabase(handle, FULL_DIR).includes('0051_legacy_history_migration.sql'), '可重新升级');
  assert.equal(verifyLegacyMigration(handle).ok, true);
});

test('TAN-11081 桌面升级路径：开启开关后迁移前自动生成快照', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-f02-backup-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  t.after(() => closeDatabase(handle));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const previous = process.env['DAEX_MIGRATION_BACKUP'];
  process.env['DAEX_MIGRATION_BACKUP'] = '1';
  try {
    assert.ok(migrateDatabase(handle).includes('0051_legacy_history_migration.sql'));
  } finally {
    if (previous === undefined) delete process.env['DAEX_MIGRATION_BACKUP'];
    else process.env['DAEX_MIGRATION_BACKUP'] = previous;
  }
  const snapshots = readdirSync(join(dir, 'backups')).filter((file) => file.endsWith('.db'));
  assert.equal(snapshots.length, 1, '桌面端升级前应恰好留下一份快照');
});

test('TAN-11081 个人/团队首次进入：迁移后的连接对两种作用域都可见', (t) => {
  const { handle } = migratedHandle(t);
  const service = new ModelConnectionService({
    db: () => handle,
    vault: () => new SecretVault(handle, { masterKey: Buffer.alloc(32, 7) }),
  });
  for (const owner of OWNERS) {
    const list = service.list([owner]);
    assert.equal(list.length, 1, `${owner} 首次进入应看到 1 条迁移连接`);
    assert.equal(list[0]?.name, 'legacy-openai');
    assert.equal(list[0]?.enabled, true);
  }
  const views = handle.sqlite
    .prepare('SELECT agent_id AS agentId FROM agent_connections WHERE id LIKE ?')
    .all('legacy-agent:%') as Array<{ agentId: string }>;
  assert.deepEqual(views.map((row) => row.agentId).sort(), ['agent-codex', 'agent-custom']);
});

test('TAN-11081 保留 POST /v1/chat/completions：旧 provider 与迁移连接两条路径可用', async (t) => {
  const { handle } = migratedHandle(t);
  const settings = new ProviderSettingsStore(handle);
  const vault = new SecretVault(handle, { masterKey: Buffer.alloc(32, 7) });
  const connections = new ModelConnectionService({ db: () => handle, vault: () => vault });
  const urls: string[] = [];
  const gateway = new ChatGateway({
    settings,
    vault: {
      list: (provider?: string) => vault.list(provider),
      resolve: (id: string) => vault.resolve(id),
    },
    connections: {
      list: (ownerKey: string) => connections.list([ownerKey]),
      resolve: (ownerKey: string, connection) => connections.resolveGatewayCredential(ownerKey, connection),
    },
    fetchImpl: (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify(MOCK_BODY), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch,
    sleep: async () => undefined,
  });

  const app = Fastify({ logger: false });
  registerGatewayRoutes(app, {
    gateway: () => gateway,
    scope: () => ({ teamId: 'team-a', ownerKey: 'team:team-a', deviceId: null }),
  });
  t.after(async () => app.close());

  const legacy = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: { model: 'legacy-model', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(legacy.statusCode, 200);
  assert.equal((legacy.json() as { object: string }).object, 'chat.completion');
  assert.equal((legacy.json() as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content, 'legacy-ok');
  assert.ok(urls[0]?.startsWith('https://legacy.example.invalid/v1'), '旧 provider baseUrl 保持生效');

  const migrated = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'x-daex-connection': 'legacy-openai' },
    payload: { model: 'legacy-model', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(migrated.statusCode, 200);
  assert.equal((migrated.json() as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content, 'legacy-ok');
  assert.equal(urls.length, 2);
});
