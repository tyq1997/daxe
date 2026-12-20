import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { signToken } from '../auth/tokens.ts';
import { RunService, type RunExecutor } from '../runs/service.ts';
import {
  AgentConnectionService,
  type AgentConnectionModelEvidenceInput,
  type CapabilityState,
} from './service.ts';

/**
 * TAN-11108 (B08) 返修：本地测试库 + Daxe 正常 HTTP 入口的只读模型目录契约测试。
 * 新证据一律经 AgentConnectionService.recordModelEvidence 正式写入；裸 SQL 只用于
 * 构造旧库普通文本 / 自由文本能力行和 run_events 真实回读契约。
 * 不连真实账号、不做付费探测、不改生产配置。
 */
const AUTH_SECRET = 'b08-test-secret-0123456789abcdef';
const STATIC_TOKEN = 'b08-static-token-placeholder';
const SECRETS = {
  account: 'vault-ref-native-DO-NOT-EXPOSE-11108',
  cwd: '/secret/workdir-DO-NOT-EXPOSE-11108',
  session: 'session-key-DO-NOT-EXPOSE-11108',
  detail: 'raw-probe-detail-DO-NOT-EXPOSE-11108',
  payload: 'session-body-DO-NOT-EXPOSE-11108',
};

type Body = Record<string, unknown>;
interface Entry {
  modelId: string;
  configuredAlias: string | null;
  observedModel: string | null;
  capabilityState: string;
  tiers: string[];
  billingSource: string;
  price: { inputPerMTok: number | null; outputPerMTok: number | null } | null;
  lastObservedAt: string | null;
  evidence: Array<{ kind: string; source: string; observedAt: string | null }>;
}
interface Catalog {
  connectionId: string;
  platform: string;
  connectionState: string;
  profile: string;
  models: Entry[];
  notes: string[];
}
interface ConnectionView {
  id: string;
  capabilities: { model: string; mcp: string; memory: string };
  [key: string]: unknown;
}
interface ConnectionListView {
  items: ConnectionView[];
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-b08-catalog-'));
  const dbPath = join(dir, 'b08.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = '2026-12-06T10:00:00.000Z';
  const later = '2026-12-06T11:30:00.000Z';
  const laterAlias = '2026-12-06T12:00:00.000Z';

  const service = (at = now) => new AgentConnectionService(handle, { now: () => new Date(at) });

  const seedUser = (id: string): string => {
    handle.sqlite
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at)
         VALUES (?, ?, ?, 'unused', 1, ?, ?)`,
      )
      .run(id, `${id}@example.test`, id, now, now);
    const sessionId = `sess-${id}`;
    handle.sqlite
      .prepare(
        `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, id, `refresh-${id}`, now, now, '2030-01-01T00:00:00.000Z');
    return signToken({ userId: id, sessionId, type: 'access', ttlSeconds: 3600 }, AUTH_SECRET);
  };
  const seedTeam = (id: string): void => {
    handle.sqlite
      .prepare(
        'INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)',
      )
      .run(id, id, id.toUpperCase(), now, now);
  };
  const joinTeam = (teamId: string, userId: string): void => {
    handle.sqlite
      .prepare(
        'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(teamId, userId, 'member', now, now);
  };
  const seedAgent = (
    id: string,
    teamId: string | null,
    platformId: string,
    adapterType: string,
    modelRef: string | null,
    availableModels: string,
    adapterConfig = '{}',
  ): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO agents (id, name, adapter_type, platform_id, team_id, model_ref, available_models,
           adapter_config, created_at, updated_at, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        id,
        id,
        adapterType,
        platformId,
        teamId,
        modelRef,
        availableModels,
        adapterConfig,
        now,
        now,
      );
  };
  const seedConnection = (
    id: string,
    agentId: string,
    platformId: string,
    state: string,
    modelState: string,
    accountRef: string,
    lastRunId: string | null = null,
  ): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO agent_connections (id, agent_id, platform_id, device_id, account_ref, cwd, session_key,
           state, model_state, last_run_id, probe_status, mcp_state, memory_state, created_at, updated_at, version)
         VALUES (?, ?, ?, 'device-a', ?, ?, ?, ?, ?, ?, 'unverified', 'unverified', 'unverified', ?, ?, 1)`,
      )
      .run(
        id,
        agentId,
        platformId,
        accountRef,
        SECRETS.cwd,
        SECRETS.session,
        state,
        modelState,
        lastRunId,
        now,
        now,
      );
  };
  /** 只用于旧库/自由文本回归：不是 TAN-11108 的正式证据格式。 */
  const seedLegacyEvent = (connectionId: string, detail: string): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO agent_connection_events (id, connection_id, run_id, kind, detail, created_at)
         VALUES (?, ?, NULL, 'model', ?, ?)`,
      )
      .run(
        `evt-legacy-${connectionId}-${Math.random().toString(36).slice(2)}`,
        connectionId,
        detail,
        now,
      );
  };
  const seedRun = (runId: string, agentId: string): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO runs (id, agent_id, status, created_at, updated_at, version)
         VALUES (?, ?, 'succeeded', ?, ?, 1)`,
      )
      .run(runId, agentId, now, now);
  };
  const seedRunEvent = (
    runId: string,
    seq: number,
    payload: Record<string, unknown>,
    createdAt = now,
  ): void => {
    handle.sqlite
      .prepare(
        'INSERT INTO run_events (id, run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(`re-${runId}-${seq}`, runId, seq, 'model', JSON.stringify(payload), createdAt);
  };
  const record = (
    connectionId: string,
    input: AgentConnectionModelEvidenceInput,
    at = now,
    state: CapabilityState = 'configured',
  ): void => {
    service(at).recordModelEvidence(connectionId, input, state);
  };
  /** 真实本地 RunService：由执行器经 emit 写入 model 事件，自动登记 last_run_id。 */
  const createRun = async (
    agentId: string,
    sessionKey: string,
    events: Array<Record<string, unknown>>,
  ): Promise<{
    connectionId: string;
    runId: string;
    state: string;
    errorCode: string | null;
    errorMessage: string | null;
  }> => {
    const issueId = `issue-${agentId}-${sessionKey}`;
    handle.sqlite
      .prepare(
        `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id,
           team_id, created_at, updated_at, version)
         VALUES (?, ?, ?, 'todo', 'medium', 'user', 'user-alice', 'team-a', ?, ?, 1)`,
      )
      .run(issueId, issueId.toUpperCase(), `run ${sessionKey}`, now, now);
    const executor: RunExecutor = async (input) => {
      for (const payload of events) input.emit('model', { ...payload, runId: input.runId });
      return { exitCode: 0, stdout: 'ok' };
    };
    const runs = new RunService(handle, {
      executor,
      runsDir: join(dir, 'runs', sessionKey),
      defaultTimeoutMs: 5_000,
    });
    const started = runs.start(issueId, {
      agentId,
      sessionKey,
      deviceId: 'device-run',
      sessionMode: 'new',
    });
    for (
      let i = 0;
      i < 100 && ['queued', 'running', 'awaiting_approval'].includes(runs.get(started.id).state);
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const row = handle.sqlite
      .prepare(
        'SELECT id FROM agent_connections WHERE agent_id = ? AND session_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      )
      .get(agentId, sessionKey) as { id: string } | undefined;
    assert.ok(row, `run ${sessionKey} 应登记 agent 连接`);
    const ended = runs.get(started.id);
    return {
      connectionId: row.id,
      runId: started.id,
      state: ended.state,
      errorCode: ended.errorCode,
      errorMessage: ended.errorMessage,
    };
  };
  const runStates = (runId: string): string[] =>
    (
      handle.sqlite
        .prepare(
          `SELECT json_extract(payload, '$.state') AS state
             FROM run_events WHERE run_id = ? AND type = 'model' ORDER BY seq ASC`,
        )
        .all(runId) as Array<{ state: string }>
    ).map((row) => row.state);

  const tokens = { alice: seedUser('user-alice'), charlie: seedUser('user-charlie') };
  seedTeam('team-a');
  seedTeam('team-b');
  joinTeam('team-a', 'user-alice');
  joinTeam('team-b', 'user-charlie');

  const APP_SERVER = '{"codex":{"transport":"app-server"}}';
  seedAgent(
    'agent-codex-native',
    'team-a',
    'codex',
    'codex',
    'hy4-flash',
    '["hy4-flash","gpt-5-codex"]',
    APP_SERVER,
  );
  // 自定义网关也运行在 app-server；profile 必须由证据决定，不能由 transport 推断。
  seedAgent(
    'agent-codex-gateway',
    'team-a',
    'codex',
    'codex',
    'gpt-5-codex',
    '["gpt-5-codex"]',
    APP_SERVER,
  );
  seedAgent(
    'agent-codex-transport-only',
    'team-a',
    'codex',
    'codex',
    'transport-only-model',
    '[]',
    APP_SERVER,
  );
  seedAgent('agent-ab', 'team-a', 'codex', 'codex', 'model-A', '[]');
  seedAgent('agent-same-model', 'team-a', 'codex', 'codex', 'same-model', '[]');
  seedAgent('agent-window', 'team-a', 'codex', 'codex', null, '[]');
  seedAgent(
    'agent-wb',
    'team-a',
    'workbuddy',
    'workbuddy',
    'cli-selector-DO-NOT-SHOW',
    '["platform-constant-DO-NOT-SHOW"]',
  );
  seedAgent('agent-dsh', 'team-a', 'deepseek-harness', 'dsh', 'deepseek-flash', '[]');
  // 真实 RunService 反例用：同一 run 冲突 / 另一独立已确认 run。
  seedAgent('agent-run-conflict', 'team-a', 'workbuddy', 'workbuddy', null, '[]');
  seedAgent('agent-run-independent', 'team-a', 'workbuddy', 'workbuddy', null, '[]');
  seedAgent('agent-wb-many', 'team-a', 'workbuddy', 'workbuddy', null, '[]');
  seedAgent('agent-wb-other', 'team-a', 'workbuddy', 'workbuddy', null, '[]');
  seedAgent('agent-bare', 'team-a', 'codex', 'codex', 'unverified-model', '[]');
  // 第四轮返修：profile 时间、原子写入、迁移反例各自用独立连接。
  seedAgent('agent-profile', 'team-a', 'codex', 'codex', null, '[]', APP_SERVER);
  seedAgent('agent-tx', 'team-a', 'codex', 'codex', null, '[]', APP_SERVER);
  seedAgent('agent-migrate', 'team-a', 'codex', 'codex', null, '[]', APP_SERVER);
  seedAgent('agent-empty', 'team-a', 'codex', 'codex', null, '[]', APP_SERVER);
  seedAgent('agent-probe', 'team-a', 'codex', 'codex', null, '[]', APP_SERVER);
  seedAgent('agent-history', 'team-a', 'codex', 'codex', null, '[]', APP_SERVER);
  seedAgent('agent-legacy', 'team-a', 'codex', 'codex', null, '[]');
  seedAgent('agent-rumor', 'team-a', 'codex', 'codex', null, '[]');
  // 第七轮返修：真实旧版服务写出的 WorkBuddy 双键旧库。
  seedAgent('agent-legacy-alias-a', 'team-a', 'workbuddy', 'workbuddy', null, '[]');
  seedAgent('agent-legacy-alias-b', 'team-a', 'workbuddy', 'workbuddy', null, '[]');
  seedAgent('agent-legacy-distinct', 'team-a', 'workbuddy', 'workbuddy', null, '[]');
  seedAgent('agent-team-b', 'team-b', 'codex', 'codex', 'team-b-model', '[]');

  const ids = {
    codexNative: 'conn-codex-native',
    codexGateway: 'conn-codex-gateway',
    transportOnly: 'conn-codex-transport-only',
    ab: 'conn-model-a-b',
    sameModel: 'conn-same-model',
    window: 'conn-window-51',
    workbuddy: 'conn-workbuddy',
    wbMany: 'conn-workbuddy-many',
    wbOther: 'conn-workbuddy-other',
    dsh: 'conn-dsh',
    bare: 'conn-bare',
    profile: 'conn-profile-time',
    tx: 'conn-tx-atomic',
    migrate: 'conn-migrate-observed',
    empty: 'conn-empty-db',
    probe: 'conn-probe',
    history: 'conn-many-history',
    legacy: 'conn-legacy',
    rumor: 'conn-rumor',
    legacyAliasA: 'conn-legacy-alias-a',
    legacyAliasB: 'conn-legacy-alias-b',
    legacyDistinct: 'conn-legacy-distinct',
    teamB: 'conn-team-b',
  };
  seedConnection(
    ids.codexNative,
    'agent-codex-native',
    'codex',
    'loaded',
    'ready',
    SECRETS.account,
  );
  seedConnection(
    ids.codexGateway,
    'agent-codex-gateway',
    'codex',
    'loaded',
    'unverified',
    'vault-ref-gateway',
    'run-codex-gateway',
  );
  seedConnection(
    ids.transportOnly,
    'agent-codex-transport-only',
    'codex',
    'loaded',
    'configured',
    'vault-ref-transport-only',
  );
  seedConnection(ids.ab, 'agent-ab', 'codex', 'loaded', 'ready', 'vault-ref-ab');
  seedConnection(ids.sameModel, 'agent-same-model', 'codex', 'loaded', 'ready', 'vault-ref-same');
  seedConnection(ids.window, 'agent-window', 'codex', 'loaded', 'unverified', 'vault-ref-window');
  seedConnection(
    ids.workbuddy,
    'agent-wb',
    'workbuddy',
    'loaded',
    'ready',
    'vault-ref-wb',
    'run-wb',
  );
  seedConnection(ids.wbMany, 'agent-wb-many', 'workbuddy', 'loaded', 'ready', 'vault-ref-wb-many');
  seedConnection(
    ids.wbOther,
    'agent-wb-other',
    'workbuddy',
    'loaded',
    'ready',
    'vault-ref-wb-other',
  );
  // 停用连接仍保留历史模型证据。
  seedConnection(
    ids.dsh,
    'agent-dsh',
    'deepseek-harness',
    'canceled',
    'ready',
    'vault-ref-dsh',
    'run-dsh-old',
  );
  seedConnection(ids.bare, 'agent-bare', 'codex', 'new', 'configured', 'vault-ref-bare');
  seedConnection(
    ids.profile,
    'agent-profile',
    'codex',
    'loaded',
    'unverified',
    'vault-ref-profile',
  );
  seedConnection(ids.tx, 'agent-tx', 'codex', 'loaded', 'unverified', 'vault-ref-tx');
  seedConnection(
    ids.migrate,
    'agent-migrate',
    'codex',
    'loaded',
    'unverified',
    'vault-ref-migrate',
  );
  seedConnection(ids.empty, 'agent-empty', 'codex', 'loaded', 'unverified', 'vault-ref-empty');
  seedConnection(ids.probe, 'agent-probe', 'codex', 'loaded', 'unverified', 'vault-ref-probe');
  seedConnection(ids.history, 'agent-history', 'codex', 'loaded', 'unverified', 'vault-ref-history');
  seedConnection(ids.legacy, 'agent-legacy', 'codex', 'new', 'unverified', 'vault-ref-legacy');
  seedConnection(ids.rumor, 'agent-rumor', 'codex', 'new', 'ready', 'vault-ref-rumor');
  seedConnection(
    ids.legacyAliasA,
    'agent-legacy-alias-a',
    'workbuddy',
    'loaded',
    'unverified',
    'vault-ref-legacy-alias-a',
  );
  seedConnection(
    ids.legacyAliasB,
    'agent-legacy-alias-b',
    'workbuddy',
    'loaded',
    'unverified',
    'vault-ref-legacy-alias-b',
  );
  seedConnection(
    ids.legacyDistinct,
    'agent-legacy-distinct',
    'workbuddy',
    'loaded',
    'unverified',
    'vault-ref-legacy-distinct',
  );
  seedConnection(ids.teamB, 'agent-team-b', 'codex', 'loaded', 'unverified', 'vault-ref-team-b');

  // 正式服务写入：每条记录只描述一个模型。
  record(ids.codexNative, {
    modelId: 'hy4-flash',
    profile: 'native',
    tiers: ['low', 'high'],
    billingSource: 'platform-subscription',
    verified: false,
  });
  record(ids.codexGateway, {
    modelId: 'gpt-5-codex',
    alias: 'gateway-fast',
    profile: 'custom-gateway',
    tiers: ['fast'],
    billingSource: 'gateway-byok',
    price: { inputPerMTok: 0.25, outputPerMTok: 2 },
    verified: false,
  });
  record(ids.dsh, {
    modelId: 'deepseek-flash',
    tiers: ['thinking', 'non-thinking'],
    billingSource: 'harness-profile',
    // 误带的独立 DeepSeek API 价目：B08 必须忽略，不能记成 0。
    price: { inputPerMTok: 0, outputPerMTok: 0 },
    verified: false,
  });
  // 复现审核问题 1：A 有 premium 档位和 7/19 价目，B 只有 ID。
  record(
    ids.ab,
    {
      modelId: 'model-A',
      tiers: ['premium'],
      billingSource: 'gateway-byok',
      price: { inputPerMTok: 7, outputPerMTok: 19 },
      verified: false,
    },
    '2026-12-06T10:10:00.000Z',
  );
  record(ids.ab, { modelId: 'model-B' }, '2026-12-06T10:11:00.000Z');
  // 同模型新旧证据：新记录的 tiers 优先，旧记录的计费/价格仍作补充，verified 保留。
  record(
    ids.sameModel,
    {
      modelId: 'same-model',
      tiers: ['old-tier'],
      billingSource: 'platform-subscription',
      price: { inputPerMTok: 1, outputPerMTok: 2 },
      verified: true,
      observedAt: '2026-12-06T09:00:00.000Z',
    },
    '2026-12-06T10:20:00.000Z',
  );
  record(
    ids.sameModel,
    { modelId: 'same-model', tiers: ['fast'], verified: false },
    '2026-12-06T10:21:00.000Z',
  );

  seedLegacyEvent(ids.legacy, `配置存在但未验证：${SECRETS.detail}`);
  seedLegacyEvent(
    ids.rumor,
    JSON.stringify({ state: 'ready', detail: 'gpt-9 已实测，价格 7/19，档位 premium' }),
  );

  seedRun('run-wb', 'agent-wb');
  seedRunEvent('run-wb', 1, {
    state: 'unverified',
    requested: 'cli-selector-DO-NOT-SHOW',
    actual: null,
    echo: 'cli-selector-DO-NOT-SHOW',
    prompt: SECRETS.payload,
  });
  seedRunEvent(
    'run-wb',
    2,
    {
      state: 'confirmed',
      requested: 'hy4flash',
      actual: 'hy4-flash',
      echo: 'hy4flash',
    },
    later,
  );
  seedRun('run-codex-gateway', 'agent-codex-gateway');
  seedRunEvent(
    'run-codex-gateway',
    1,
    {
      state: 'confirmed',
      requested: 'gateway-fast',
      actual: 'gpt-5-codex',
      echo: 'gpt-5-codex',
    },
    later,
  );
  seedRun('run-dsh-old', 'agent-dsh');
  seedRunEvent(
    'run-dsh-old',
    1,
    {
      state: 'confirmed',
      requested: 'hy4-flash',
      actual: 'deepseek-flash',
      echo: 'deepseek-flash',
    },
    later,
  );

  const buildEnv = {
    AUTH_TOKEN: STATIC_TOKEN,
    DAEX_AUTH_SECRET: AUTH_SECRET,
    DAEX_DB_PATH: dbPath,
    DAEX_MASTER_KEY_PATH: join(dir, 'master.key'),
    DAEX_RATE_LIMIT: 'off',
    LOG_LEVEL: 'silent',
  } as NodeJS.ProcessEnv;
  let app = buildApp({ env: buildEnv, dbHandle: handle });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 文件句柄延迟，忽略 */
    }
  });
  /** 用同一测试库重启服务，验证证据落盘后仍可读。 */
  const reopen = async (): Promise<void> => {
    const previous = app;
    app = buildApp({ env: buildEnv, dbHandle: handle });
    await previous.close();
  };

  const headers = (token: string, team?: string) => ({
    'x-daex-token': STATIC_TOKEN,
    authorization: `Bearer ${token}`,
    ...(team ? { 'x-daex-team': team } : {}),
  });
  const get = async (connectionId: string, team = 'team-a', token = tokens.alice) => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/agent-connections/${connectionId}/models`,
      headers: headers(token, team),
    });
    return { response, body: response.json() as Catalog };
  };
  const getConnection = async (
    connectionId: string,
    team = 'team-a',
    token = tokens.alice,
  ): Promise<{ response: { statusCode: number }; body: ConnectionView }> => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/agent-connections/${connectionId}`,
      headers: headers(token, team),
    });
    return { response, body: response.json() as ConnectionView };
  };
  const listConnections = async (
    team = 'team-a',
    token = tokens.alice,
  ): Promise<{ response: { statusCode: number }; body: ConnectionListView }> => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/agent-connections',
      headers: headers(token, team),
    });
    return { response, body: response.json() as ConnectionListView };
  };
  return {
    app,
    tokens,
    ids,
    headers,
    get,
    getConnection,
    listConnections,
    reopen,
    createRun,
    runStates,
    record,
    service,
    handle,
    seedRun,
    seedRunEvent,
    laterAlias,
  };
}

function entriesOf(body: Catalog): Map<string, Entry> {
  return new Map(body.models.map((item) => [item.modelId, item]));
}

function dump(name: string, body: Body | Catalog): void {
  const path = process.env['TAN11108_DUMP'];
  if (!path) return;
  const previous = (() => {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    } catch {
      return {} as Record<string, unknown>;
    }
  })();
  writeFileSync(path, JSON.stringify({ ...previous, [name]: body }, null, 2));
}

interface LegacyCatalogFields {
  tiers?: string[];
  billingSource?: string;
  price?: { inputPerMTok: number | null; outputPerMTok: number | null };
  verified?: boolean;
  observedAt?: string;
}
interface LegacyCatalogWrite {
  modelId: string;
  state: CapabilityState;
  at: string;
  fields?: LegacyCatalogFields;
}

/**
 * 旧版 433e49c8 的 recordModelEvidence 产物：按原始 modelId 分投影，审计事件带
 * daex.model-catalog.v2 schema，连接摘要按原始投影字典序计算。这里按真实写入
 * 顺序种下同样的旧行字段（不含临时源码、不读取任何 Git 对象），浅检出亦可运行。
 */
function seedLegacyCatalog(
  handle: ReturnType<typeof openDatabase>,
  connectionId: string,
  writes: readonly LegacyCatalogWrite[],
): void {
  writes.forEach((write, index) => {
    const fields = write.fields ?? {};
    const provided = [
      ...(fields.tiers !== undefined ? ['tiers'] : []),
      ...(fields.billingSource !== undefined ? ['billingSource'] : []),
      ...(fields.price !== undefined ? ['price'] : []),
      ...(fields.verified === true ? ['verification'] : []),
    ].sort();
    const verified = fields.verified === true && Boolean(fields.observedAt);
    handle.sqlite
      .prepare(
        `INSERT INTO agent_connection_model_catalog
          (connection_id, model_id, state, alias, profile, profile_at, profile_seq, tiers_json,
           billing_source, price_json, verified, observed_at, event_at)
         VALUES (?, ?, ?, NULL, NULL, NULL, 0, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (connection_id, model_id) DO UPDATE SET
           state = excluded.state,
           tiers_json = COALESCE(excluded.tiers_json, agent_connection_model_catalog.tiers_json),
           billing_source = COALESCE(
             excluded.billing_source, agent_connection_model_catalog.billing_source),
           price_json = COALESCE(excluded.price_json, agent_connection_model_catalog.price_json),
           verified = MAX(agent_connection_model_catalog.verified, excluded.verified),
           observed_at = COALESCE(excluded.observed_at, agent_connection_model_catalog.observed_at),
           event_at = excluded.event_at,
           updated_at = excluded.event_at`,
      )
      .run(
        connectionId,
        write.modelId,
        write.state,
        fields.tiers === undefined ? null : JSON.stringify(fields.tiers),
        fields.billingSource ?? null,
        fields.price === undefined ? null : JSON.stringify(fields.price),
        verified ? 1 : 0,
        verified ? (fields.observedAt ?? null) : null,
        write.at,
      );
    handle.sqlite
      .prepare(
        `INSERT INTO agent_connection_events
          (id, connection_id, run_id, kind, detail, created_at)
         VALUES (?, ?, NULL, 'model', ?, ?)`,
      )
      .run(
        `evt-legacy-${connectionId}-${index}`,
        connectionId,
        JSON.stringify({
          state: write.state,
          detail: '',
          modelCatalog: {
            schema: 'daex.model-catalog.v2',
            modelId: write.modelId,
            state: write.state,
            provided,
            cleared: [],
            alias: null,
            profile: null,
            profileAt: null,
            profileSeq: null,
            tiers: fields.tiers ?? [],
            billingSource: fields.billingSource ?? null,
            price: fields.price ?? null,
            verified,
            observedAt: verified ? (fields.observedAt ?? null) : null,
          },
        }),
        write.at,
      );
  });
  // 旧服务按原始投影字典序汇总连接状态（别名错误就固化在这里）。
  const states = (
    handle.sqlite
      .prepare('SELECT state FROM agent_connection_model_catalog WHERE connection_id = ?')
      .all(connectionId) as Array<{ state: string | null }>
  ).map((row) => row.state);
  const legacyState =
    (['error', 'unavailable', 'ready', 'configured'] as const).find((state) =>
      states.includes(state),
    ) ?? 'unverified';
  handle.sqlite
    .prepare('UPDATE agent_connections SET model_state = ? WHERE id = ?')
    .run(legacyState, connectionId);
}

/** 回执只保留状态与模型事实，不输出账号引用、工作目录或会话键。 */
function snapshotState(name: string, view: ConnectionView, catalog: Catalog): Body {
  return {
    name,
    detailModel: view.capabilities.model,
    catalogModels: catalog.models.map((model) => ({
      modelId: model.modelId,
      capabilityState: model.capabilityState,
      tiers: model.tiers,
      billingSource: model.billingSource,
      price: model.price,
      observedModel: model.observedModel,
      lastObservedAt: model.lastObservedAt,
    })),
  };
}

test('返修 1：不同模型各自聚合，A 的 premium/7-19 不串给只含 ID 的 B', async (t) => {
  const { ids, get } = fixture(t);
  const { response, body } = await get(ids.ab);
  assert.equal(response.statusCode, 200);
  const models = entriesOf(body);
  assert.deepEqual([...models.keys()].sort(), ['model-A', 'model-B']);
  const a = models.get('model-A');
  assert.ok(a);
  assert.deepEqual(a.tiers, ['premium']);
  assert.equal(a.billingSource, 'gateway-byok');
  assert.deepEqual(a.price, { inputPerMTok: 7, outputPerMTok: 19 });
  assert.equal(a.observedModel, null);
  assert.equal(a.capabilityState, 'configured');
  const b = models.get('model-B');
  assert.ok(b);
  assert.deepEqual(b.tiers, [], 'B 没有档位证据，不能借 A 的 premium');
  assert.equal(b.billingSource, 'unknown', 'B 没有计费证据');
  assert.equal(b.price, null, 'B 没有价目证据，不能记成 0 或借用 A 的价格');
  assert.equal(b.observedModel, null);
  assert.equal(b.lastObservedAt, null);
  assert.equal(b.configuredAlias, null);
  dump('model-separation', body);
});

test('返修 1：同模型新旧证据按记录合并，新值优先且不丢旧证据', async (t) => {
  const { ids, get } = fixture(t);
  const { response, body } = await get(ids.sameModel);
  assert.equal(response.statusCode, 200);
  assert.equal(body.models.length, 1);
  const model = body.models[0];
  assert.ok(model);
  assert.equal(model.modelId, 'same-model');
  assert.deepEqual(model.tiers, ['fast'], '新记录的档位优先');
  assert.equal(model.billingSource, 'platform-subscription', '旧记录的计费证据仍有效');
  assert.deepEqual(model.price, { inputPerMTok: 1, outputPerMTok: 2 });
  assert.equal(model.observedModel, 'same-model', 'verified 且带观测时间的证据仍是实测');
  assert.equal(model.lastObservedAt, '2026-12-06T09:00:00.000Z');
  assert.equal(
    model.evidence.filter((item) => item.kind === 'capability').length,
    2,
    '两条证据都保留',
  );
  dump('same-model-evidence', body);
});

test('返修 2：正式服务写入后从 GET 读回；自由文本与旧行保持未知', async (t) => {
  const { ids, get } = fixture(t);
  const codex = await get(ids.codexNative);
  assert.equal(codex.response.statusCode, 200);
  const hy4 = entriesOf(codex.body).get('hy4-flash');
  assert.ok(hy4, 'recordModelEvidence 写入的结构化证据必须能从 GET 读回');
  assert.deepEqual(hy4.tiers, ['high', 'low']);
  assert.equal(hy4.billingSource, 'platform-subscription');
  assert.equal(hy4.observedModel, null, 'verified=false 不算实测');
  assert.equal(hy4.capabilityState, 'configured');
  assert.ok(hy4.evidence.some((item) => item.source === 'agentConnection.modelEvent'));

  const legacy = await get(ids.legacy);
  assert.equal(legacy.response.statusCode, 200);
  assert.deepEqual(legacy.body.models, []);
  assert.ok(legacy.body.notes.includes('该连接没有可读取的模型证据'));
  dump('legacy-db', legacy.body);

  const rumor = await get(ids.rumor);
  assert.equal(rumor.response.statusCode, 200);
  assert.deepEqual(rumor.body.models, [], '{state,detail} 里的自由文字不是模型证据');
  assert.ok(rumor.response.body.includes(SECRETS.detail) === false);
  dump('free-text-capability', rumor.body);
});

test('第二轮返修 1：每模型状态独立——A ready 不被 B error 覆盖，只确认 A 也不改 B', async (t) => {
  const { ids, get, record } = fixture(t);
  record(
    ids.ab,
    {
      modelId: 'model-A',
      tiers: ['premium'],
      billingSource: 'gateway-byok',
      price: { inputPerMTok: 7, outputPerMTok: 19 },
      verified: true,
      observedAt: '2026-12-06T09:00:00.000Z',
    },
    '2026-12-06T10:12:00.000Z',
    'ready',
  );
  const afterA = entriesOf((await get(ids.ab)).body);
  assert.equal(afterA.get('model-A')?.capabilityState, 'ready');
  assert.equal(afterA.get('model-A')?.observedModel, 'model-A');

  record(ids.ab, { modelId: 'model-B' }, '2026-12-06T10:13:00.000Z', 'error');
  const afterB = await get(ids.ab);
  assert.equal(afterB.response.statusCode, 200);
  const withError = entriesOf(afterB.body);
  assert.equal(withError.get('model-A')?.capabilityState, 'ready', 'B 的 error 不能覆盖 A');
  assert.equal(withError.get('model-A')?.observedModel, 'model-A');
  assert.deepEqual(withError.get('model-A')?.price, { inputPerMTok: 7, outputPerMTok: 19 });
  assert.equal(withError.get('model-B')?.capabilityState, 'error');
  dump('model-state-after-b-error', afterB.body);

  // 只再确认 A：B 没有新证据，必须仍是 error。
  record(
    ids.ab,
    {
      modelId: 'model-A',
      verified: true,
      observedAt: '2026-12-06T09:00:00.000Z',
    },
    '2026-12-06T10:14:00.000Z',
    'ready',
  );
  const afterReconfirm = await get(ids.ab);
  assert.equal(afterReconfirm.response.statusCode, 200);
  const reconfirmed = entriesOf(afterReconfirm.body);
  assert.equal(reconfirmed.get('model-A')?.capabilityState, 'ready');
  assert.equal(
    reconfirmed.get('model-B')?.capabilityState,
    'error',
    '只写 A 不应把 B 改成 configured',
  );
  dump('model-state-after-reconfirm-a', afterReconfirm.body);
});

test('第二轮返修 2：A 的实测资料不被后续 51 条 B 挤出，重启后仍可读', async (t) => {
  const { ids, get, record, reopen } = fixture(t);
  record(
    ids.window,
    {
      modelId: 'window-A',
      tiers: ['premium'],
      billingSource: 'gateway-byok',
      price: { inputPerMTok: 7, outputPerMTok: 19 },
      verified: true,
      observedAt: '2026-12-06T09:00:00.000Z',
    },
    '2026-12-06T09:00:00.000Z',
    'ready',
  );
  const base = Date.parse('2026-12-06T11:00:00.000Z');
  for (let index = 0; index < 51; index += 1) {
    record(ids.window, { modelId: 'window-B' }, new Date(base + index * 1000).toISOString());
  }
  const before = await get(ids.window);
  assert.equal(before.response.statusCode, 200);
  const assertA = (body: Catalog): void => {
    const models = entriesOf(body);
    const a = models.get('window-A');
    assert.ok(a, '连续 51 条 B 之后 A 仍必须在目录中');
    assert.deepEqual(a.tiers, ['premium']);
    assert.equal(a.billingSource, 'gateway-byok');
    assert.deepEqual(a.price, { inputPerMTok: 7, outputPerMTok: 19 });
    assert.equal(a.observedModel, 'window-A');
    assert.equal(a.lastObservedAt, '2026-12-06T09:00:00.000Z');
    assert.equal(a.capabilityState, 'ready');
    const b = models.get('window-B');
    assert.ok(b);
    assert.deepEqual(b.tiers, []);
    assert.equal(b.price, null);
    assert.equal(b.observedModel, null);
  };
  assertA(before.body);
  dump('window-51-before-restart', before.body);

  await reopen();
  const after = await get(ids.window);
  assert.equal(after.response.statusCode, 200);
  assertA(after.body);
  dump('window-51-after-restart', after.body);
});

test('第二轮返修 3：真实 RunService 的同 run 冲突不冒充实测，独立 run 仍可用', async (t) => {
  const { get, createRun, runStates } = fixture(t);
  const conflict = await createRun('agent-run-conflict', 'conflict-run', [
    {
      state: 'confirmed',
      requested: 'hy4flash',
      actual: 'hy4-flash',
      echo: 'hy4flash',
      conflict: false,
      mode: 'new',
    },
    {
      state: 'conflict',
      requested: 'hy4flash',
      actual: 'other-model',
      echo: 'hy4flash',
      conflict: true,
      mode: 'new-terminal',
    },
  ]);
  assert.equal(
    conflict.state,
    'succeeded',
    `真实 RunService 应正常跑完：${conflict.errorCode} ${conflict.errorMessage ?? ''}`,
  );
  assert.deepEqual(runStates(conflict.runId), ['confirmed', 'conflict']);
  const conflictResult = await get(conflict.connectionId);
  assert.equal(conflictResult.response.statusCode, 200);
  assert.equal(
    conflictResult.body.models.some((item) => item.modelId === 'hy4-flash' && item.observedModel),
    false,
    '同 run 终态冲突不能把首帧 confirmed 报成已验证',
  );
  assert.deepEqual(conflictResult.body.models, []);
  dump('run-conflict-rejected', conflictResult.body);

  const independent = await createRun('agent-run-independent', 'independent-run', [
    {
      state: 'confirmed',
      requested: 'hy4flash',
      actual: 'hy4-flash',
      echo: 'hy4flash',
      conflict: false,
      mode: 'new-terminal',
    },
  ]);
  const independentResult = await get(independent.connectionId);
  assert.equal(independentResult.response.statusCode, 200);
  const model = independentResult.body.models.find((item) => item.modelId === 'hy4-flash');
  assert.ok(model, '另一独立已确认 run 仍应展示');
  assert.equal(model.observedModel, 'hy4-flash');
  assert.equal(model.capabilityState, 'ready');
  dump('independent-run-kept', independentResult.body);
});

test('返修 3：profile 只依据正式证据；网关/原生/仅 transport 三组分别回读', async (t) => {
  const { ids, get } = fixture(t);
  const native = await get(ids.codexNative);
  assert.equal(native.response.statusCode, 200);
  assert.equal(native.body.profile, 'native');

  const gateway = await get(ids.codexGateway);
  assert.equal(gateway.response.statusCode, 200);
  assert.equal(gateway.body.profile, 'custom-gateway', '同为 app-server，证据说网关就是网关');

  const transportOnly = await get(ids.transportOnly);
  assert.equal(transportOnly.response.statusCode, 200);
  assert.equal(transportOnly.body.profile, 'unknown', '只有 transport 不能推断 native');
  assert.ok(
    transportOnly.body.notes.includes('未取得可信的 Codex profile 证据（transport 本身不算）'),
  );
  dump('profile-transport-only', transportOnly.body);
});

test('B08 Codex：配置别名不算实测，不同连接同名模型不串证据', async (t) => {
  const { ids, get } = fixture(t);
  const native = await get(ids.codexNative);
  assert.equal(native.response.statusCode, 200);
  assert.equal(native.body.connectionId, ids.codexNative);
  assert.equal(native.body.platform, 'codex');
  const nativeModels = entriesOf(native.body);
  assert.deepEqual([...nativeModels.keys()].sort(), ['gpt-5-codex', 'hy4-flash']);
  const nativeHy4 = nativeModels.get('hy4-flash');
  assert.ok(nativeHy4);
  assert.equal(nativeHy4.configuredAlias, null, '配置的是模型 ID，不是别名，不伪造别名');
  assert.equal(nativeHy4.observedModel, null);
  assert.equal(nativeHy4.capabilityState, 'configured');
  assert.equal(nativeHy4.lastObservedAt, null);
  const nativeShared = nativeModels.get('gpt-5-codex');
  assert.ok(nativeShared);
  assert.deepEqual(nativeShared.tiers, []);
  assert.equal(nativeShared.billingSource, 'unknown');
  assert.equal(nativeShared.price, null);
  assert.equal(nativeShared.observedModel, null);
  dump('codex-native', native.body);

  const gateway = await get(ids.codexGateway);
  assert.equal(gateway.response.statusCode, 200);
  const gatewayModel = entriesOf(gateway.body).get('gpt-5-codex');
  assert.ok(gatewayModel);
  assert.equal(gatewayModel.configuredAlias, 'gateway-fast');
  assert.equal(gatewayModel.observedModel, 'gpt-5-codex');
  assert.equal(gatewayModel.capabilityState, 'ready');
  assert.deepEqual(gatewayModel.tiers, ['fast']);
  assert.equal(gatewayModel.billingSource, 'gateway-byok');
  assert.deepEqual(gatewayModel.price, { inputPerMTok: 0.25, outputPerMTok: 2 });
  assert.equal(gatewayModel.lastObservedAt, '2026-12-06T11:30:00.000Z');
  assert.deepEqual(nativeShared.tiers, [], '同名模型在另一连接没有档位证据');
  assert.equal(nativeShared.price, null, '同名模型在另一连接没有价格证据');
  assert.equal(nativeShared.lastObservedAt, null);
  dump('codex-gateway', gateway.body);
});

test('B08 WorkBuddy：只按该连接的有效回读展示执行模型，忽略 UI/平台常量', async (t) => {
  const { ids, get } = fixture(t);
  const { response, body } = await get(ids.workbuddy);
  assert.equal(response.statusCode, 200);
  assert.equal(body.platform, 'workbuddy');
  assert.equal(body.models.length, 1);
  const model = body.models[0];
  assert.ok(model);
  assert.equal(model.modelId, 'hy4-flash');
  assert.equal(model.configuredAlias, 'hy4flash');
  assert.equal(model.observedModel, 'hy4-flash');
  assert.equal(model.capabilityState, 'ready');
  assert.deepEqual(model.tiers, []);
  assert.equal(model.billingSource, 'unknown');
  assert.equal(model.price, null);
  assert.equal(model.lastObservedAt, '2026-12-06T11:30:00.000Z');
  assert.deepEqual(
    model.evidence.map((item) => item.source),
    ['run.model.confirmed'],
  );
  dump('workbuddy', body);
});

test('B08 DSH：Harness 价目不被独立 DeepSeek API 价目污染，停用后历史仍可核对', async (t) => {
  const { ids, get } = fixture(t);
  const { response, body } = await get(ids.dsh);
  assert.equal(response.statusCode, 200);
  assert.equal(body.connectionState, 'canceled');
  assert.equal(body.platform, 'deepseek-harness');
  assert.equal(body.models.length, 1);
  const model = body.models[0];
  assert.ok(model);
  assert.equal(model.modelId, 'deepseek-flash');
  assert.equal(model.observedModel, 'deepseek-flash');
  assert.deepEqual(model.tiers.sort(), ['non-thinking', 'thinking']);
  assert.equal(model.billingSource, 'harness-profile');
  assert.equal(model.price, null, '不可把 DSH 的缺价目记成 0');
  dump('dsh-disabled', body);
});

test('B08 缺证据：仅配置、档位/价格未知时明确返回空值/unknown', async (t) => {
  const { ids, get } = fixture(t);
  const bare = await get(ids.bare);
  assert.equal(bare.response.statusCode, 200);
  assert.equal(bare.body.models.length, 1);
  const bareModel = bare.body.models[0];
  assert.ok(bareModel);
  assert.equal(bareModel.modelId, 'unverified-model');
  assert.equal(bareModel.observedModel, null);
  assert.equal(bareModel.capabilityState, 'configured');
  assert.deepEqual(bareModel.tiers, []);
  assert.equal(bareModel.billingSource, 'unknown');
  assert.equal(bareModel.price, null);
  assert.equal(bareModel.lastObservedAt, null);
  assert.ok(bare.body.notes.includes('未取得可用推理档位证据'));
  dump('missing-evidence', bare.body);
});

test('B08 跨团队不可见：沿用现有路由错误语义', async (t) => {
  const { app, tokens, ids, headers } = fixture(t);
  const asTeamA = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.codexNative}/models`,
    headers: headers(tokens.alice, 'team-a'),
  });
  assert.equal(asTeamA.statusCode, 200);

  const wrongTeam = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.codexNative}/models`,
    headers: headers(tokens.alice, 'team-b'),
  });
  assert.equal(wrongTeam.statusCode, 403);
  assert.equal((wrongTeam.json() as { error: { code: string } }).error.code, 'FORBIDDEN');

  const otherUser = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.codexNative}/models`,
    headers: headers(tokens.charlie, 'team-b'),
  });
  assert.equal(otherUser.statusCode, 404);
  assert.equal((otherUser.json() as { error: { code: string } }).error.code, 'NOT_FOUND');

  const local = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.codexNative}/models`,
    headers: { 'x-daex-token': STATIC_TOKEN },
  });
  assert.equal(local.statusCode, 404);
});

test('B08 结果脱敏：无凭据、配置对象、原始命令、会话正文', async (t) => {
  const { ids, get } = fixture(t);
  for (const id of [ids.codexNative, ids.codexGateway, ids.workbuddy, ids.dsh]) {
    const { response } = await get(id);
    const raw = response.body;
    for (const marker of [
      SECRETS.account,
      SECRETS.cwd,
      SECRETS.session,
      SECRETS.detail,
      SECRETS.payload,
      'vault-ref-gateway',
      'vault-ref-wb',
      'vault-ref-dsh',
    ]) {
      assert.equal(raw.includes(marker), false, `${id} 响应不应出现 ${marker}`);
    }
    const body = response.json() as Catalog;
    assert.deepEqual(Object.keys(body).sort(), [
      'connectionId',
      'connectionState',
      'models',
      'notes',
      'platform',
      'profile',
    ]);
  }
});

test('B08 只读语义：GET 不写事件、不改变连接状态', async (t) => {
  const { app, ids, headers, tokens } = fixture(t);
  for (let index = 0; index < 2; index++) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/agent-connections/${ids.workbuddy}/models`,
      headers: headers(tokens.alice, 'team-a'),
    });
    assert.equal(response.statusCode, 200);
  }
  const history = await app.inject({
    method: 'GET',
    url: `/api/agent-connections/${ids.workbuddy}/history`,
    headers: headers(tokens.alice, 'team-a'),
  });
  const items = (history.json() as { items: Array<{ kind: string }> }).items;
  assert.equal(
    items.filter((item) => item.kind === 'history').length,
    1,
    '模型目录读取本身不写历史',
  );
});

test('第三轮返修 1：5+ 次仅含 ID 的部分刷新不丢字段；显式清除与状态变更独立', async (t) => {
  const { ids, get, record, reopen } = fixture(t);
  record(
    ids.window,
    {
      modelId: 'partial-A',
      tiers: ['high'],
      billingSource: 'gateway-byok',
      price: { inputPerMTok: 7, outputPerMTok: 19 },
      verified: true,
      observedAt: '2026-12-06T09:00:00.000Z',
    },
    '2026-12-06T10:00:00.000Z',
    'ready',
  );
  const first = await get(ids.window);
  assert.equal(first.response.statusCode, 200);
  const base = entriesOf(first.body).get('partial-A');
  assert.ok(base);
  assert.equal(base.capabilityState, 'ready');
  assert.deepEqual(base.tiers, ['high']);
  assert.equal(base.billingSource, 'gateway-byok');
  assert.deepEqual(base.price, { inputPerMTok: 7, outputPerMTok: 19 });
  assert.equal(base.observedModel, 'partial-A');
  assert.equal(base.lastObservedAt, '2026-12-06T09:00:00.000Z');
  dump('before-partial-refresh-v4', first.body);

  for (let index = 1; index <= 6; index += 1) {
    record(ids.window, { modelId: 'partial-A' }, `2026-12-06T10:0${index}:00.000Z`, 'configured');
  }
  const after = await get(ids.window);
  assert.equal(after.response.statusCode, 200);
  const assertRetained = (body: Catalog): void => {
    const model = entriesOf(body).get('partial-A');
    assert.ok(model, '部分刷新后模型仍在');
    assert.deepEqual(model.tiers, ['high'], '未提交的档位必须保留');
    assert.equal(model.billingSource, 'gateway-byok', '未提交的计费来源必须保留');
    assert.deepEqual(model.price, { inputPerMTok: 7, outputPerMTok: 19 }, '未提交的新价目必须保留');
    assert.equal(model.observedModel, 'partial-A', '未撤销的实测身份必须保留');
    assert.equal(model.lastObservedAt, '2026-12-06T09:00:00.000Z', '观测时间不能被刷新为今天');
    assert.equal(model.capabilityState, 'configured', '最新显式状态生效');
  };
  assertRetained(after.body);
  dump('after-partial-refresh-v4', after.body);

  await reopen();
  const restarted = await get(ids.window);
  assert.equal(restarted.response.statusCode, 200);
  assertRetained(restarted.body);
  dump('after-partial-refresh-restart-v4', restarted.body);

  record(ids.window, { modelId: 'partial-A' }, '2026-12-06T10:20:00.000Z', 'error');
  const errored = await get(ids.window);
  const errorModel = entriesOf(errored.body).get('partial-A');
  assert.ok(errorModel);
  assert.equal(errorModel.capabilityState, 'error');
  assert.deepEqual(errorModel.tiers, ['high']);
  assert.deepEqual(errorModel.price, { inputPerMTok: 7, outputPerMTok: 19 });
  dump('after-partial-error-v4', errored.body);

  record(ids.window, { modelId: 'partial-A' }, '2026-12-06T10:21:00.000Z', 'unavailable');
  const unavailable = await get(ids.window);
  assert.equal(entriesOf(unavailable.body).get('partial-A')?.capabilityState, 'unavailable');

  record(
    ids.window,
    {
      modelId: 'partial-A',
      clear: ['alias', 'profile', 'tiers', 'billingSource', 'price', 'verification'],
    },
    '2026-12-06T10:22:00.000Z',
    'configured',
  );
  const cleared = await get(ids.window);
  assert.equal(cleared.response.statusCode, 200);
  const clearedModel = entriesOf(cleared.body).get('partial-A');
  assert.ok(clearedModel);
  assert.deepEqual(clearedModel.tiers, []);
  assert.equal(clearedModel.billingSource, 'unknown');
  assert.equal(clearedModel.price, null);
  assert.equal(clearedModel.observedModel, null);
  assert.equal(clearedModel.lastObservedAt, null);
  assert.equal(clearedModel.capabilityState, 'configured');
  dump('after-explicit-clear-v4', cleared.body);
});

test('第三轮返修 2：满窗口 B/不可解析事件后 A 仍可读，51 条与运行冲突回归继续通过', async (t) => {
  const { ids, get, record, reopen, handle } = fixture(t);
  record(
    ids.window,
    {
      modelId: 'flood-A',
      tiers: ['premium'],
      billingSource: 'gateway-byok',
      price: { inputPerMTok: 7, outputPerMTok: 19 },
      verified: true,
      observedAt: '2026-12-06T09:00:00.000Z',
    },
    '2026-12-06T09:00:00.000Z',
    'ready',
  );
  const insert = handle.sqlite.prepare(
    `INSERT INTO agent_connection_events (id, connection_id, run_id, kind, detail, created_at)
     VALUES (?, ?, NULL, 'model', ?, ?)`,
  );
  const v1Detail = (modelId: string, withFields: boolean): string =>
    JSON.stringify({
      state: withFields ? 'ready' : 'configured',
      detail: '',
      modelCatalog: {
        schema: 'daex.model-catalog.v1',
        modelId,
        state: withFields ? 'ready' : 'configured',
        alias: null,
        profile: null,
        tiers: withFields ? ['premium'] : [],
        billingSource: withFields ? 'gateway-byok' : null,
        price: withFields ? { inputPerMTok: 7, outputPerMTok: 19 } : null,
        verified: withFields,
        observedAt: withFields ? '2026-12-06T09:00:00.000Z' : null,
      },
    });
  // 用旧版 v1 事件重建历史库，验证迁移回填不依赖投影也不受固定视窗影响。
  insert.run('flood-A-v1', ids.window, v1Detail('flood-A', true), '2026-12-06T09:00:00.000Z');
  const detail = v1Detail('flood-B', false);
  const base = Date.parse('2026-12-06T12:00:00.000Z');
  handle.sqlite.transaction(() => {
    for (let index = 0; index < 5100; index += 1) {
      insert.run(
        `flood-b-${index}`,
        ids.window,
        detail,
        new Date(base + index * 1000).toISOString(),
      );
    }
    for (let index = 0; index < 200; index += 1) {
      insert.run(
        `flood-noise-${index}`,
        ids.window,
        `不可解析的历史事件 ${index}`,
        new Date(base + 6000_000 + index * 1000).toISOString(),
      );
    }
  })();
  // 模拟旧库：清空投影后重跑迁移 SQL，只靠事件回填，A 不应被 5100 条 B 挤掉。
  handle.sqlite
    .prepare('DELETE FROM agent_connection_model_catalog WHERE connection_id = ?')
    .run(ids.window);
  handle.sqlite.exec(
    readFileSync(
      join(import.meta.dirname, '../../../drizzle/0057_agent_connection_model_catalog.sql'),
      'utf8',
    ),
  );

  const assertFlood = (body: Catalog): void => {
    const models = entriesOf(body);
    const a = models.get('flood-A');
    assert.ok(a, '满窗口 B 事件后 A 仍必须可读');
    assert.deepEqual(a.tiers, ['premium']);
    assert.equal(a.billingSource, 'gateway-byok');
    assert.deepEqual(a.price, { inputPerMTok: 7, outputPerMTok: 19 });
    assert.equal(a.observedModel, 'flood-A');
    assert.equal(a.lastObservedAt, '2026-12-06T09:00:00.000Z');
    assert.equal(a.capabilityState, 'ready');
    const b = models.get('flood-B');
    assert.ok(b, 'B 的事件不能被静默丢弃');
    assert.deepEqual(b.tiers, []);
    assert.equal(b.billingSource, 'unknown');
    assert.equal(b.price, null);
  };
  const before = await get(ids.window);
  assert.equal(before.response.statusCode, 200);
  assertFlood(before.body);
  dump('flood-window-before-restart-v4', before.body);

  await reopen();
  const after = await get(ids.window);
  assert.equal(after.response.statusCode, 200);
  assertFlood(after.body);
  dump('flood-window-after-restart-v4', after.body);
});

test('第四轮返修 1：profile 只随自身写入/清除变化，旧事件不能复活已清除值', async (t) => {
  const { ids, get, record, reopen } = fixture(t);
  record(
    ids.profile,
    { modelId: 'profile-A', profile: 'native', tiers: ['high'] },
    '2026-12-06T14:00:00.000Z',
  );
  const native = await get(ids.profile);
  assert.equal(native.response.statusCode, 200);
  assert.equal(native.body.profile, 'native');
  dump('profile-before-gateway-v5', native.body);

  record(
    ids.profile,
    { modelId: 'profile-B', profile: 'custom-gateway' },
    '2026-12-06T14:05:00.000Z',
  );
  const gateway = await get(ids.profile);
  assert.equal(gateway.response.statusCode, 200);
  assert.equal(gateway.body.profile, 'custom-gateway');
  dump('profile-after-gateway-v5', gateway.body);

  // 仅刷新 A 的 modelId：不能把 profile 时间带回 A 的 native。
  record(ids.profile, { modelId: 'profile-A' }, '2026-12-06T14:10:00.000Z');
  const refresh = await get(ids.profile);
  assert.equal(refresh.response.statusCode, 200);
  assert.equal(refresh.body.profile, 'custom-gateway', '无关字段刷新不能改变连接 profile');
  dump('profile-after-unrelated-refresh-v5', refresh.body);

  // 正式清除 A 的 profile：投影为 NULL 后，旧 native 事件也不能复活。
  record(ids.profile, { modelId: 'profile-A', clear: ['profile'] }, '2026-12-06T14:15:00.000Z');
  const cleared = await get(ids.profile);
  assert.equal(cleared.response.statusCode, 200);
  assert.equal(cleared.body.profile, 'unknown', '清除后必须 unknown，不能回到 native');
  assert.ok(cleared.body.notes.includes('未取得可信的 Codex profile 证据（transport 本身不算）'));
  dump('profile-after-clear-v5', cleared.body);

  await reopen();
  const restarted = await get(ids.profile);
  assert.equal(restarted.response.statusCode, 200);
  assert.equal(restarted.body.profile, 'unknown', '重启后仍不能复活已清除的 profile');
  dump('profile-after-clear-restart-v5', restarted.body);

  // 只有 native 证据的连接单独清除：投影已 NULL，也不能从旧事件复活。
  record(ids.codexNative, { modelId: 'hy4-flash', clear: ['profile'] }, '2026-12-06T14:20:00.000Z');
  const nativeCleared = await get(ids.codexNative);
  assert.equal(nativeCleared.response.statusCode, 200);
  assert.equal(nativeCleared.body.profile, 'unknown');
  dump('profile-native-cleared-only-v5', nativeCleared.body);
});

test('第四轮返修 2：投影/审计/摘要同一事务；审计失败后 GET 与重启均无残留', async (t) => {
  const { ids, get, record, reopen, handle } = fixture(t);
  handle.sqlite.exec(`
    CREATE TRIGGER b08_fail_model_audit
    BEFORE INSERT ON agent_connection_events
    WHEN NEW.kind = 'model' AND NEW.connection_id = '${ids.tx}'
    BEGIN
      SELECT RAISE(ABORT, 'injected audit failure');
    END;
  `);
  assert.throws(
    () =>
      record(
        ids.tx,
        {
          modelId: 'atomic-model',
          tiers: ['high'],
          billingSource: 'gateway-byok',
          price: { inputPerMTok: 7, outputPerMTok: 19 },
          verified: true,
          observedAt: '2026-12-06T15:00:00.000Z',
        },
        '2026-12-06T15:01:00.000Z',
        'ready',
      ),
    /injected audit failure/,
  );
  const events = handle.sqlite
    .prepare(
      "SELECT COUNT(*) AS count FROM agent_connection_events WHERE connection_id = ? AND kind = 'model'",
    )
    .get(ids.tx) as { count: number };
  const rows = handle.sqlite
    .prepare('SELECT COUNT(*) AS count FROM agent_connection_model_catalog WHERE connection_id = ?')
    .get(ids.tx) as { count: number };
  dump('atomic-db-counts-v5', { events: events.count, projections: rows.count } as unknown as Body);
  assert.equal(events.count, 0, '审计失败不能留下模型事件');
  assert.equal(rows.count, 0, '审计失败不能留下投影');
  const summary = handle.sqlite
    .prepare('SELECT model_state AS modelState FROM agent_connections WHERE id = ?')
    .get(ids.tx) as { modelState: string };
  assert.equal(summary.modelState, 'unverified', '审计失败不能改连接摘要');

  const failed = await get(ids.tx);
  assert.equal(failed.response.statusCode, 200);
  assert.deepEqual(failed.body.models, [], '失败后 GET 不得出现新模型');
  dump('atomic-after-audit-failure-v5', failed.body);

  await reopen();
  const restarted = await get(ids.tx);
  assert.equal(restarted.response.statusCode, 200);
  assert.deepEqual(restarted.body.models, [], '重启后仍无残留');
  dump('atomic-after-audit-failure-restart-v5', restarted.body);

  handle.sqlite.exec('DROP TRIGGER b08_fail_model_audit');
  record(
    ids.tx,
    {
      modelId: 'atomic-model',
      tiers: ['high'],
      verified: true,
      observedAt: '2026-12-06T15:00:00.000Z',
    },
    '2026-12-06T15:02:00.000Z',
    'ready',
  );
  const success = await get(ids.tx);
  assert.equal(success.response.statusCode, 200);
  const model = entriesOf(success.body).get('atomic-model');
  assert.ok(model);
  assert.equal(model.capabilityState, 'ready');
  assert.deepEqual(model.tiers, ['high']);
  assert.equal(model.observedModel, 'atomic-model');
  dump('atomic-after-success-v5', success.body);
});

test('第四轮返修 3：空库、原样旧库迁移与二次打开不改写真实观测时间', async (t) => {
  const { ids, get, reopen, handle } = fixture(t);
  const empty = await get(ids.empty);
  assert.equal(empty.response.statusCode, 200);
  assert.deepEqual(empty.body.models, []);
  assert.equal(empty.body.profile, 'unknown');
  dump('migration-empty-db-v5', empty.body);

  // 模拟尚未应用 0057/0058 的旧库：删掉投影并撤销这两条迁移记录，
  // 写入 14:01 的 verified=true 与 14:21 的 verified=false，再真实运行 migrateDatabase。
  handle.sqlite.exec('DROP TABLE agent_connection_model_catalog');
  handle.sqlite
    .prepare(
      "DELETE FROM schema_migrations WHERE name IN ('0057_agent_connection_model_catalog.sql', '0058_model_catalog_profile_time.sql', '0059_model_catalog_profile_order.sql')",
    )
    .run();
  const v1Event = (id: string, verified: boolean, observedAt: string, createdAt: string): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO agent_connection_events (id, connection_id, run_id, kind, detail, created_at)
         VALUES (?, ?, NULL, 'model', ?, ?)`,
      )
      .run(
        id,
        ids.migrate,
        JSON.stringify({
          state: verified ? 'ready' : 'configured',
          detail: '',
          modelCatalog: {
            schema: 'daex.model-catalog.v1',
            modelId: 'migrated-model',
            state: verified ? 'ready' : 'configured',
            alias: null,
            profile: 'native',
            tiers: ['high'],
            billingSource: 'gateway-byok',
            price: { inputPerMTok: 7, outputPerMTok: 19 },
            verified,
            observedAt,
          },
        }),
        createdAt,
      );
  };
  v1Event('migrate-true', true, '2026-12-06T14:01:00.000Z', '2026-12-06T14:01:00.000Z');
  v1Event('migrate-false', false, '2026-12-06T14:21:00.000Z', '2026-12-06T14:21:00.000Z');

  const applied = migrateDatabase(handle);
  dump('migration-applied-v5', { applied } as unknown as Body);
  assert.ok(
    applied.includes('0057_agent_connection_model_catalog.sql') &&
      applied.includes('0058_model_catalog_profile_time.sql'),
    '旧库应真实执行两条迁移',
  );
  const migrated = await get(ids.migrate);
  assert.equal(migrated.response.statusCode, 200);
  const model = entriesOf(migrated.body).get('migrated-model');
  assert.ok(model);
  assert.equal(model.lastObservedAt, '2026-12-06T14:01:00.000Z', '不能被后续 false 事件改写');
  assert.equal(model.observedModel, 'migrated-model');
  assert.deepEqual(model.tiers, ['high']);
  assert.equal(model.billingSource, 'gateway-byok');
  assert.deepEqual(model.price, { inputPerMTok: 7, outputPerMTok: 19 });
  assert.equal(migrated.body.profile, 'native');
  dump('migration-legacy-db-v5', migrated.body);

  await reopen();
  const reopened = await get(ids.migrate);
  assert.equal(reopened.response.statusCode, 200);
  const reopenedModel = entriesOf(reopened.body).get('migrated-model');
  assert.ok(reopenedModel);
  assert.equal(reopenedModel.lastObservedAt, '2026-12-06T14:01:00.000Z');
  assert.deepEqual(reopenedModel.price, { inputPerMTok: 7, outputPerMTok: 19 });
  assert.equal(reopened.body.profile, 'native');
  dump('migration-legacy-reopen-v5', reopened.body);
});

test('第五轮返修 1：同毫秒 profile 写入/清除按持久顺序，重启与连接隔离都确定', async (t) => {
  const { ids, get, record, reopen, handle } = fixture(t);
  const same = '2026-12-07T01:00:00.000Z';
  record(ids.profile, { modelId: 'same-ms-A', profile: 'native' }, same);
  assert.equal((await get(ids.profile)).body.profile, 'native');

  record(ids.profile, { modelId: 'same-ms-B', profile: 'custom-gateway' }, same);
  const gateway = await get(ids.profile);
  assert.equal(gateway.response.statusCode, 200);
  assert.equal(gateway.body.profile, 'custom-gateway', '同毫秒后写的 B 必须胜过 A');
  dump('profile-same-ms-gateway-v6', gateway.body);

  // 同毫秒只刷新 A 的其它字段，不能把时间相同的旧 native  rolled back。
  record(ids.profile, { modelId: 'same-ms-A' }, same);
  assert.equal((await get(ids.profile)).body.profile, 'custom-gateway');

  // 另一连接是独立作用域，不受本连接清除影响。
  record(ids.codexNative, { modelId: 'hy4-flash', profile: 'native' }, same);
  assert.equal((await get(ids.codexNative)).body.profile, 'native');

  record(ids.profile, { modelId: 'same-ms-B', clear: ['profile'] }, same);
  const cleared = await get(ids.profile);
  assert.equal(cleared.response.statusCode, 200);
  assert.equal(cleared.body.profile, 'unknown', '同毫秒后写的清除必须胜过网关值');
  await reopen();
  const restarted = await get(ids.profile);
  assert.equal(restarted.body.profile, 'unknown', '重启后同毫秒顺序仍应保留');
  assert.equal((await get(ids.codexNative)).body.profile, 'native', '连接之间不能串 profile');
  dump('profile-same-ms-cleared-restart-v6', restarted.body);

  const events = handle.sqlite
    .prepare(
      `SELECT detail FROM agent_connection_events
        WHERE connection_id = ? AND kind = 'model' ORDER BY rowid ASC`,
    )
    .all(ids.profile) as Array<{ detail: string }>;
  const touches = events
    .map((row) => {
      try {
        const parsed = JSON.parse(row.detail) as {
          modelCatalog?: {
            schema?: string;
            profile?: string | null;
            provided?: string[];
            cleared?: string[];
          };
        };
        const catalog = parsed.modelCatalog;
        if (!catalog || catalog.schema !== 'daex.model-catalog.v2') return undefined;
        if (
          !catalog.provided?.includes('profile') &&
          !catalog.cleared?.includes('profile')
        ) {
          return undefined;
        }
        return catalog.profile ?? null;
      } catch {
        return undefined;
      }
    })
    .filter((value): value is string | null => value !== undefined);
  assert.deepEqual(touches, ['native', 'custom-gateway', null], '审计真实顺序 A→B→清 B');

  const rows = handle.sqlite
    .prepare(
      `SELECT model_id AS modelId, profile_seq AS profileSeq
         FROM agent_connection_model_catalog WHERE connection_id = ?`,
    )
    .all(ids.profile) as Array<{ modelId: string; profileSeq: number }>;
  const seqA = rows.find((row) => row.modelId === 'same-ms-A')?.profileSeq ?? 0;
  const seqB = rows.find((row) => row.modelId === 'same-ms-B')?.profileSeq ?? 0;
  assert.ok(seqA > 0 && seqB > seqA, '写入顺序必须持久化，且无关刷新不推进序号');
});

test('第五轮返修 1：旧库 0059 从审计 rowid 回填同毫秒 profile 顺序，清除后重启仍确定', async (t) => {
  const { ids, get, record, reopen, handle } = fixture(t);
  const same = '2026-12-07T01:30:00.000Z';
  handle.sqlite.exec('DROP TABLE agent_connection_model_catalog');
  handle.sqlite
    .prepare(
      "DELETE FROM schema_migrations WHERE name IN ('0057_agent_connection_model_catalog.sql', '0058_model_catalog_profile_time.sql', '0059_model_catalog_profile_order.sql')",
    )
    .run();
  const v1Profile = (id: string, profile: string): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO agent_connection_events (id, connection_id, run_id, kind, detail, created_at)
         VALUES (?, ?, NULL, 'model', ?, ?)`,
      )
      .run(
        id,
        ids.migrate,
        JSON.stringify({
          state: 'configured',
          detail: '',
          modelCatalog: {
            schema: 'daex.model-catalog.v1',
            modelId: 'migrated-model',
            state: 'configured',
            profile,
            verified: false,
            observedAt: null,
          },
        }),
        same,
      );
  };
  v1Profile('migrate-profile-native', 'native');
  v1Profile('migrate-profile-gateway', 'custom-gateway');

  const applied = migrateDatabase(handle);
  assert.ok(
    applied.includes('0059_model_catalog_profile_order.sql'),
    '旧库应真实执行 0059 顺序回填',
  );
  const migrated = await get(ids.migrate);
  assert.equal(migrated.response.statusCode, 200);
  assert.equal(migrated.body.profile, 'custom-gateway', '旧库同毫秒也按审计顺序取 B');
  dump('profile-same-ms-migration-v6', migrated.body);

  const rows = handle.sqlite
    .prepare(
      `SELECT profile, profile_seq AS profileSeq, profile_at AS profileAt
         FROM agent_connection_model_catalog
        WHERE connection_id = ? AND model_id = ?`,
    )
    .get(ids.migrate, 'migrated-model') as {
    profile: string | null;
    profileSeq: number;
    profileAt: string;
  };
  assert.equal(rows.profile, 'custom-gateway');
  assert.equal(rows.profileAt, same);
  assert.ok(rows.profileSeq > 0, '0059 必须从审计 rowid 回填顺序');

  record(ids.migrate, { modelId: 'migrated-model', clear: ['profile'] }, same);
  assert.equal((await get(ids.migrate)).body.profile, 'unknown');
  await reopen();
  assert.equal((await get(ids.migrate)).body.profile, 'unknown', '重启后旧库清除仍生效');
});

test('第五轮返修 2：55 个不同 WorkBuddy run 全量回读，重复模型合并且其它连接不串入', async (t) => {
  const { ids, service, seedRun, seedRunEvent, handle, get, reopen } = fixture(t);
  const at = '2026-12-07T02:00:00.000Z';
  const duplicateAt = '2026-12-07T02:05:00.000Z';
  const svc = service(at);

  for (let index = 0; index < 55; index += 1) {
    const runId = `wb-many-${index}`;
    const modelId = `model-${index}`;
    svc.startRun(ids.wbMany, { runId, mode: 'new' });
    seedRun(runId, 'agent-wb-many');
    seedRunEvent(
      runId,
      1,
      { state: 'confirmed', requested: modelId, actual: modelId, echo: modelId, mode: 'new-terminal' },
      at,
    );
  }

  // 每个 run 都必须真实登记在该连接，且原 model 事件可逐个查到。
  for (let index = 0; index < 55; index += 1) {
    const runId = `wb-many-${index}`;
    const link = handle.sqlite
      .prepare(
        `SELECT COUNT(*) AS count FROM agent_connection_events
          WHERE connection_id = ? AND run_id = ? AND kind = 'new'`,
      )
      .get(ids.wbMany, runId) as { count: number };
    assert.equal(link.count, 1, `${runId} 应属于该连接`);
    const raw = handle.sqlite
      .prepare("SELECT payload FROM run_events WHERE run_id = ? AND type = 'model'")
      .get(runId) as { payload: string } | undefined;
    assert.ok(raw, `${runId} 原始 model 记录必须存在`);
    assert.equal(
      (JSON.parse(raw.payload) as { actual: string }).actual,
      `model-${index}`,
    );
  }

  // 同一模型跨多个 run 再次确认：仍只占一个模型，但证据都保留。
  for (const [runId, atTime] of [
    ['wb-many-duplicate-1', duplicateAt],
    ['wb-many-duplicate-2', '2026-12-07T02:06:00.000Z'],
  ] as const) {
    svc.startRun(ids.wbMany, { runId, mode: 'new' });
    seedRun(runId, 'agent-wb-many');
    seedRunEvent(
      runId,
      1,
      { state: 'confirmed', requested: 'model-0', actual: 'model-0', echo: 'model-0', mode: 'new-terminal' },
      atTime,
    );
  }

  svc.startRun(ids.wbOther, { runId: 'wb-other-1', mode: 'new' });
  seedRun('wb-other-1', 'agent-wb-other');
  seedRunEvent(
    'wb-other-1',
    1,
    {
      state: 'confirmed',
      requested: 'outsider-model',
      actual: 'outsider-model',
      echo: 'outsider-model',
      mode: 'new-terminal',
    },
    duplicateAt,
  );

  const assertFull = (body: Catalog): void => {
    assert.equal(body.models.length, 55, '55 个不同模型不能被 50 个 run 的窗口截断');
    const models = entriesOf(body);
    for (let index = 0; index < 55; index += 1) {
      const model = models.get(`model-${index}`);
      assert.ok(model, `model-${index} 必须出现在完整结果中`);
      assert.equal(model.observedModel, `model-${index}`);
      assert.equal(model.capabilityState, 'ready');
    }
    assert.equal(models.get('model-0')?.evidence.filter((item) => item.kind === 'runtime-readback').length, 3);
    assert.equal(models.has('outsider-model'), false, '其它连接的 run 不能串入');
  };
  const before = await get(ids.wbMany);
  assert.equal(before.response.statusCode, 200);
  assertFull(before.body);
  dump('run-55-full-v6', before.body);

  const other = await get(ids.wbOther);
  assert.equal(other.response.statusCode, 200);
  assert.deepEqual(other.body.models.map((item) => item.modelId), ['outsider-model']);

  await reopen();
  const after = await get(ids.wbMany);
  assert.equal(after.response.statusCode, 200);
  assertFull(after.body);
  dump('run-55-full-restart-v6', after.body);
});

test('第五轮返修 3：WorkBuddy 已确认别名合并，未知供应商 ID 原样保留', async (t) => {
  const { ids, service, handle, seedRun, seedRunEvent, get, reopen, laterAlias } = fixture(t);
  const aliasAt = laterAlias;
  // 原 run 只靠 last_run_id 可见；先用连接事件固定住，随后 startRun 才不会丢它。
  handle.sqlite
    .prepare(
      `INSERT INTO agent_connection_events (id, connection_id, run_id, kind, detail, created_at)
       VALUES (?, ?, ?, 'new', '{}', ?)`,
    )
    .run('evt-run-wb-original', ids.workbuddy, 'run-wb', aliasAt);

  const svc = service(aliasAt);
  const confirm = (runId: string, requested: string, actual: string, at: string): void => {
    svc.startRun(ids.workbuddy, { runId, mode: 'new' });
    seedRun(runId, 'agent-wb');
    seedRunEvent(
      runId,
      1,
      { state: 'confirmed', requested, actual, echo: requested, mode: 'new-terminal' },
      at,
    );
  };
  confirm('run-wb-alias', 'hy4-flash', 'hy4flash', aliasAt);
  confirm('run-wb-vendor-1', 'vendor-alpha-1', 'vendor-alpha-1', '2026-12-06T12:01:00.000Z');
  confirm('run-wb-vendor-2', 'vendor-alpha_1', 'vendor-alpha_1', '2026-12-06T12:02:00.000Z');

  const assertAliases = (body: Catalog): void => {
    assert.deepEqual(
      body.models.map((item) => item.modelId).sort(),
      ['hy4-flash', 'vendor-alpha-1', 'vendor-alpha_1'],
      'hy4-flash/hy4flash 合并；未知供应商 ID 保持原样',
    );
    const hy4 = entriesOf(body).get('hy4-flash');
    assert.ok(hy4);
    assert.equal(hy4.observedModel, 'hy4-flash', '保留平台显示名');
    assert.equal(hy4.configuredAlias, 'hy4flash', '保留别名证据');
    assert.equal(hy4.evidence.filter((item) => item.kind === 'runtime-readback').length, 2);
    assert.ok(hy4.evidence.some((item) => item.source === 'run.model.confirmed'));
  };
  const before = await get(ids.workbuddy);
  assert.equal(before.response.statusCode, 200);
  assertAliases(before.body);
  dump('workbuddy-alias-dedup-v6', before.body);

  await reopen();
  const after = await get(ids.workbuddy);
  assert.equal(after.response.statusCode, 200);
  assertAliases(after.body);
});

test('第六轮返修 1：WorkBuddy 别名写入统一，字段/实测/状态按真实顺序保留', async (t) => {
  const { ids, get, record, reopen, handle } = fixture(t);
  const observed = '2026-12-06T09:00:00.000Z';
  record(
    ids.wbOther,
    {
      modelId: 'hy4-flash',
      tiers: ['premium'],
      billingSource: 'gateway-byok',
      price: { inputPerMTok: 7, outputPerMTok: 19 },
      verified: true,
      observedAt: observed,
    },
    '2026-12-07T03:00:00.000Z',
    'ready',
  );
  // 另一种已确认别名只刷新 ID：不能把上一次的档位/价目/实测拆到另一条投影。
  record(ids.wbOther, { modelId: 'hy4flash' }, '2026-12-07T03:01:00.000Z');
  const before = await get(ids.wbOther);
  assert.equal(before.response.statusCode, 200);
  assert.equal(before.body.models.length, 1);
  const model = entriesOf(before.body).get('hy4-flash');
  assert.ok(model);
  assert.deepEqual(model.tiers, ['premium']);
  assert.equal(model.billingSource, 'gateway-byok');
  assert.deepEqual(model.price, { inputPerMTok: 7, outputPerMTok: 19 });
  assert.equal(model.observedModel, 'hy4-flash');
  assert.equal(model.lastObservedAt, observed);
  const keys = handle.sqlite
    .prepare(
      'SELECT model_id AS modelId FROM agent_connection_model_catalog WHERE connection_id = ?',
    )
    .all(ids.wbOther) as Array<{ modelId: string }>;
  assert.deepEqual(keys.map((row) => row.modelId), ['hy4-flash'], '写入端已归一，不再产生双键投影');
  dump('workbuddy-alias-write-v7', before.body);

  // 显式清除也走同一条投影，且不影响未提到的字段。
  record(
    ids.wbOther,
    { modelId: 'hy4flash', clear: ['price', 'verification'] },
    '2026-12-07T03:02:00.000Z',
    'configured',
  );
  const cleared = await get(ids.wbOther);
  const clearedModel = entriesOf(cleared.body).get('hy4-flash');
  assert.ok(clearedModel);
  assert.equal(clearedModel.price, null);
  assert.equal(clearedModel.observedModel, null);
  assert.equal(clearedModel.lastObservedAt, null);
  assert.deepEqual(clearedModel.tiers, ['premium'], '无关字段不随清除丢失');
  dump('workbuddy-alias-clear-v7', cleared.body);

  // 先用 hy4flash 写 error，再晚一分钟用 hy4-flash 恢复 ready，重启后仍是 ready。
  record(ids.wbOther, { modelId: 'hy4flash' }, '2026-12-07T03:03:00.000Z', 'error');
  record(
    ids.wbOther,
    {
      modelId: 'hy4-flash',
      verified: true,
      observedAt: '2026-12-06T09:05:00.000Z',
    },
    '2026-12-07T03:04:00.000Z',
    'ready',
  );
  await reopen();
  const recovered = await get(ids.wbOther);
  assert.equal(recovered.response.statusCode, 200);
  assert.equal(
    entriesOf(recovered.body).get('hy4-flash')?.capabilityState,
    'ready',
    '状态按真实写入顺序取最后的 ready',
  );
  dump('workbuddy-alias-recovered-restart-v7', recovered.body);
});

test('第六轮返修 1：双键旧库按审计真实写入顺序字段级合并，清除与重启都保持', async (t) => {
  const { ids, get, record, reopen, handle } = fixture(t);
  handle.sqlite.exec('DROP TABLE agent_connection_model_catalog');
  handle.sqlite
    .prepare(
      "DELETE FROM schema_migrations WHERE name IN ('0057_agent_connection_model_catalog.sql', '0058_model_catalog_profile_time.sql', '0059_model_catalog_profile_order.sql')",
    )
    .run();
  const seedV1 = (
    id: string,
    modelId: string,
    state: string,
    detail: Record<string, unknown>,
    at: string,
  ): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO agent_connection_events (id, connection_id, run_id, kind, detail, created_at)
         VALUES (?, ?, NULL, 'model', ?, ?)`,
      )
      .run(
        id,
        ids.wbOther,
        JSON.stringify({
          state,
          detail: '',
          modelCatalog: { schema: 'daex.model-catalog.v1', modelId, state, ...detail },
        }),
        at,
      );
  };
  seedV1(
    'legacy-alias-first',
    'hy4-flash',
    'ready',
    {
      tiers: ['premium'],
      billingSource: 'gateway-byok',
      price: { inputPerMTok: 7, outputPerMTok: 19 },
      verified: true,
      observedAt: '2026-12-06T09:00:00.000Z',
    },
    '2026-12-07T04:00:00.000Z',
  );
  seedV1('legacy-alias-id-only', 'hy4flash', 'configured', {}, '2026-12-07T04:01:00.000Z');
  seedV1('legacy-alias-error', 'hy4flash', 'error', {}, '2026-12-07T04:02:00.000Z');
  seedV1('legacy-alias-ready', 'hy4-flash', 'ready', {}, '2026-12-07T04:03:00.000Z');

  const applied = migrateDatabase(handle);
  assert.ok(applied.includes('0057_agent_connection_model_catalog.sql'));
  const legacyKeys = handle.sqlite
    .prepare(
      'SELECT model_id AS modelId FROM agent_connection_model_catalog WHERE connection_id = ? ORDER BY model_id',
    )
    .all(ids.wbOther) as Array<{ modelId: string }>;
  assert.deepEqual(
    legacyKeys.map((row) => row.modelId),
    ['hy4-flash', 'hy4flash'],
    '旧库确实同时存在两种键',
  );

  const assertMerged = (body: Catalog): void => {
    assert.equal(body.models.length, 1, '双键旧库仍只展示一个实际模型');
    const model = entriesOf(body).get('hy4-flash');
    assert.ok(model);
    assert.deepEqual(model.tiers, ['premium']);
    assert.equal(model.billingSource, 'gateway-byok');
    assert.deepEqual(model.price, { inputPerMTok: 7, outputPerMTok: 19 });
    assert.equal(model.observedModel, 'hy4-flash');
    assert.equal(model.lastObservedAt, '2026-12-06T09:00:00.000Z');
    assert.equal(model.capabilityState, 'ready', '不能按主键字典序取较早的 error');
  };
  const migrated = await get(ids.wbOther);
  assert.equal(migrated.response.statusCode, 200);
  assertMerged(migrated.body);
  dump('workbuddy-alias-legacy-merge-v7', migrated.body);

  await reopen();
  const restarted = await get(ids.wbOther);
  assert.equal(restarted.response.statusCode, 200);
  assertMerged(restarted.body);

  // 旧库双键场景下再显式清除：清除按写入顺序生效，重启后不复活。
  record(
    ids.wbOther,
    { modelId: 'hy4-flash', clear: ['price', 'verification'] },
    '2026-12-07T04:04:00.000Z',
    'ready',
  );
  const cleared = await get(ids.wbOther);
  const clearedModel = entriesOf(cleared.body).get('hy4-flash');
  assert.ok(clearedModel);
  assert.equal(clearedModel.price, null);
  assert.equal(clearedModel.observedModel, null);
  assert.deepEqual(clearedModel.tiers, ['premium']);
  await reopen();
  const afterClearRestart = await get(ids.wbOther);
  const afterClearModel = entriesOf(afterClearRestart.body).get('hy4-flash');
  assert.ok(afterClearModel);
  assert.equal(afterClearModel.price, null);
  assert.equal(afterClearModel.observedModel, null);
  dump('workbuddy-alias-legacy-clear-restart-v7', afterClearRestart.body);
});

test('第六轮返修 2：5 个独立进程并发写 profile，序号唯一且审计最后一条胜出', async (t) => {
  const { ids, get, record, reopen, handle } = fixture(t);
  const at = '2026-12-07T05:00:00.000Z';
  const startFile = join(dirname(handle.path), 'concurrent-start');
  const clientUrl = pathToFileURL(join(import.meta.dirname, '../../db/client.ts')).href;
  const serviceUrl = pathToFileURL(join(import.meta.dirname, 'service.ts')).href;
  // 子进程完全走正式服务与真实 SQLite 连接，不插桩、不直接写投影。
  const childScript = `
import { existsSync } from 'node:fs';
import { openDatabase } from ${JSON.stringify(clientUrl)};
import { AgentConnectionService } from ${JSON.stringify(serviceUrl)};
const [dbPath, connectionId, modelId, profile, now, startFile] = process.argv.slice(1);
while (!existsSync(startFile)) await new Promise((resolve) => setTimeout(resolve, 5));
const handle = openDatabase(dbPath);
new AgentConnectionService(handle, { now: () => new Date(now) }).recordModelEvidence(
  connectionId, { modelId, profile },
);
handle.sqlite.close();
process.stdout.write('ok');
`;
  const writers = [
    ['conc-E', 'native'],
    ['conc-B', 'native'],
    ['conc-C', 'custom-gateway'],
    ['conc-A', 'native'],
    ['conc-D', 'custom-gateway'],
  ] as const;
  const children = writers.map(([modelId, profile]) =>
    spawn(
      process.execPath,
      ['--input-type=module', '-e', childScript, handle.path, ids.profile, modelId, profile, at, startFile],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  );
  for (const child of children) child.stdout?.resume();
  writeFileSync(startFile, 'go');
  await Promise.all(
    children.map(
      (child, index) =>
        new Promise<void>((resolve, reject) => {
          let stderr = '';
          child.stderr?.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          child.on('error', reject);
          child.on('exit', (code) =>
            code === 0
              ? resolve()
              : reject(new Error(`并发写入进程 ${index} 失败（${code}）：${stderr}`)),
          );
        }),
    ),
  );

  const rows = handle.sqlite
    .prepare(
      `SELECT model_id AS modelId, profile AS profile, profile_seq AS profileSeq
         FROM agent_connection_model_catalog WHERE connection_id = ? ORDER BY profile_seq ASC`,
    )
    .all(ids.profile) as Array<{ modelId: string; profile: string | null; profileSeq: number }>;
  assert.equal(rows.length, 5);
  assert.deepEqual(
    rows.map((row) => row.profileSeq),
    [1, 2, 3, 4, 5],
    '并发写入必须拿到唯一且连续的持久序号',
  );

  const touches = (
    handle.sqlite
      .prepare(
        `SELECT detail FROM agent_connection_events
          WHERE connection_id = ? AND kind = 'model' ORDER BY rowid ASC`,
      )
      .all(ids.profile) as Array<{ detail: string }>
  )
    .map((row) => {
      try {
        const parsed = JSON.parse(row.detail) as {
          modelCatalog?: {
            schema?: string;
            modelId?: string;
            profile?: string | null;
            profileSeq?: number;
            provided?: string[];
            cleared?: string[];
          };
        };
        const catalog = parsed.modelCatalog;
        if (catalog?.schema !== 'daex.model-catalog.v2') return null;
        if (!catalog.provided?.includes('profile') && !catalog.cleared?.includes('profile')) {
          return null;
        }
        if (!catalog.modelId) return null;
        return {
          modelId: catalog.modelId,
          profile: catalog.profile ?? null,
          profileSeq: catalog.profileSeq ?? 0,
        };
      } catch {
        return null;
      }
    })
    .filter((value): value is { modelId: string; profile: string; profileSeq: number } =>
      Boolean(value),
    );
  assert.equal(touches.length, 5);
  assert.deepEqual(
    touches.map((touch) => touch.profileSeq),
    [1, 2, 3, 4, 5],
    '审计真实顺序上的序号必须严格递增',
  );
  const last = touches.at(-1);
  assert.ok(last);
  const concurrent = await get(ids.profile);
  assert.equal(concurrent.response.statusCode, 200);
  assert.equal(concurrent.body.profile, last.profile, 'GET 必须取审计最后一条 profile');
  assert.equal(concurrent.body.models.length, 5);
  dump('profile-concurrent-v7', concurrent.body);

  // 并发写入后清除仍确定；审计失败的写入不推进序号也不留投影。
  record(ids.profile, { modelId: last.modelId, clear: ['profile'] }, at);
  assert.equal((await get(ids.profile)).body.profile, 'unknown');

  handle.sqlite.exec(`
    CREATE TRIGGER b08_fail_concurrent_audit
    BEFORE INSERT ON agent_connection_events
    WHEN NEW.kind = 'model' AND NEW.connection_id = '${ids.profile}'
    BEGIN
      SELECT RAISE(ABORT, 'injected concurrent audit failure');
    END;
  `);
  assert.throws(
    () => record(ids.profile, { modelId: 'conc-failed', profile: 'native' }, at),
    /injected concurrent audit failure/,
  );
  const failedRows = handle.sqlite
    .prepare(
      'SELECT COUNT(*) AS count FROM agent_connection_model_catalog WHERE connection_id = ? AND model_id = ?',
    )
    .get(ids.profile, 'conc-failed') as { count: number };
  assert.equal(failedRows.count, 0, '失败回滚不能留下投影');
  handle.sqlite.exec('DROP TRIGGER b08_fail_concurrent_audit');
  await reopen();
  assert.equal((await get(ids.profile)).body.profile, 'unknown', '重启后清除仍然生效');
});

test('第七轮返修：真实旧版双键旧库升级后，列表/详情/目录对别名状态一致', async (t) => {
  const { ids, handle, service, get, getConnection, listConnections, reopen } = fixture(t);
  const oldReadyAt = '2026-12-06T09:00:00.000Z';
  const oldErrorAt = '2026-12-06T09:01:00.000Z';
  const newReadyAt = '2026-12-06T13:00:00.000Z';
  const newReadyAliasAt = '2026-12-06T13:01:00.000Z';
  const clearAt = '2026-12-06T13:05:00.000Z';
  const legacyFields = {
    tiers: ['premium'],
    billingSource: 'gateway-byok' as const,
    price: { inputPerMTok: 7, outputPerMTok: 19 },
    verified: true,
    observedAt: oldReadyAt,
  };

  // 旧版服务产物：A 先写规范键 ready（含 premium / 7-19 / 实测），再写旧别名 error。
  seedLegacyCatalog(handle, ids.legacyAliasA, [
    { modelId: 'hy4-flash', state: 'ready', at: oldReadyAt, fields: legacyFields },
    { modelId: 'hy4flash', state: 'error', at: oldErrorAt },
  ]);
  // 反向键序：B 先旧别名 error，后规范键 ready；同一实际模型应以最后的 ready 为准。
  seedLegacyCatalog(handle, ids.legacyAliasB, [
    { modelId: 'hy4flash', state: 'error', at: oldReadyAt },
    { modelId: 'hy4-flash', state: 'ready', at: oldErrorAt, fields: legacyFields },
  ]);
  // 不同真实模型：error 的汇总优先级必须仍高于 ready。
  seedLegacyCatalog(handle, ids.legacyDistinct, [
    { modelId: 'hy4-flash', state: 'ready', at: oldReadyAt, fields: legacyFields },
    { modelId: 'vendor-alpha-1', state: 'error', at: oldErrorAt },
  ]);

  const legacyKeys = (
    handle.sqlite
      .prepare(
        'SELECT model_id AS modelId FROM agent_connection_model_catalog WHERE connection_id = ? ORDER BY model_id',
      )
      .all(ids.legacyAliasA) as Array<{ modelId: string }>
  ).map((row) => row.modelId);
  assert.deepEqual(legacyKeys, ['hy4-flash', 'hy4flash'], '旧版确实写出两条别名投影');

  const consistency = async (connectionId: string): Promise<Catalog> => {
    const detail = await getConnection(connectionId);
    const catalog = await get(connectionId);
    const list = await listConnections();
    assert.equal(detail.response.statusCode, 200);
    assert.equal(catalog.response.statusCode, 200);
    assert.equal(list.response.statusCode, 200);
    const item = list.body.items.find((row) => row.id === connectionId);
    assert.ok(item, '列表应包含该连接');
    const states = catalog.body.models.map((model) => model.capabilityState);
    const expected = states.includes('error')
      ? 'error'
      : states.includes('unavailable')
        ? 'unavailable'
        : states.includes('ready')
          ? 'ready'
          : states.includes('configured')
            ? 'configured'
            : 'unverified';
    assert.equal(detail.body.capabilities.model, expected, '详情摘要必须等于目录结论');
    assert.equal(item.capabilities.model, expected, '列表摘要必须等于目录结论');
    return catalog.body;
  };

  const before = await consistency(ids.legacyAliasA);
  assert.equal(before.models.length, 1);
  assert.equal(before.models[0]?.capabilityState, 'error');
  dump('legacy-alias-before-v8', snapshotState('before', (await getConnection(ids.legacyAliasA)).body, before));
  const reverseDetailBefore = (await getConnection(ids.legacyAliasB)).body;
  const reverseCatalogBefore = (await get(ids.legacyAliasB)).body;
  dump('legacy-alias-before-reverse-v8', snapshotState('before-reverse', reverseDetailBefore, reverseCatalogBefore));
  const beforeReverse = await consistency(ids.legacyAliasB);
  assert.equal(beforeReverse.models[0]?.capabilityState, 'ready', '反向键序以最后 ready 为准');

  // 升级到当前代码，经正式服务用两种拼法写 ready；两个返回值都必须一致。
  const upgradedReady = service(newReadyAt).recordModelEvidence(
    ids.legacyAliasA,
    { modelId: 'hy4-flash', ...legacyFields },
    'ready',
  );
  const upgradedAliasOnly = service(newReadyAliasAt).recordModelEvidence(
    ids.legacyAliasA,
    { modelId: 'hy4flash' },
    'ready',
  );
  assert.equal(upgradedReady.capabilities.model, 'ready');
  assert.equal(upgradedAliasOnly.capabilities.model, 'ready');
  const reverseReady = service(newReadyAt).recordModelEvidence(
    ids.legacyAliasB,
    { modelId: 'hy4flash', ...legacyFields },
    'ready',
  );
  const reverseAliasOnly = service(newReadyAliasAt).recordModelEvidence(
    ids.legacyAliasB,
    { modelId: 'hy4-flash' },
    'ready',
  );
  assert.equal(reverseReady.capabilities.model, 'ready');
  assert.equal(reverseAliasOnly.capabilities.model, 'ready');

  // 修复前此处的详情/列表仍报 error，目录已报 ready；保留脱敏对照响应。
  const rawAfterDetail = (await getConnection(ids.legacyAliasA)).body;
  const rawAfterCatalog = (await get(ids.legacyAliasA)).body;
  const rawAfterList = (await listConnections()).body.items.find(
    (row) => row.id === ids.legacyAliasA,
  );
  dump('legacy-alias-after-upgrade-v8', {
    detailModel: rawAfterDetail.capabilities.model,
    listModel: rawAfterList?.capabilities.model ?? null,
    catalogModels: rawAfterCatalog.models.map((entry) => ({
      modelId: entry.modelId,
      capabilityState: entry.capabilityState,
      tiers: entry.tiers,
      billingSource: entry.billingSource,
      price: entry.price,
      observedModel: entry.observedModel,
      lastObservedAt: entry.lastObservedAt,
    })),
  });

  const after = await consistency(ids.legacyAliasA);
  assert.equal(after.models.length, 1, '旧双键升级后只显示一个已确认别名');
  const model = after.models[0];
  assert.ok(model);
  assert.equal(model.modelId, 'hy4-flash');
  assert.equal(model.capabilityState, 'ready');
  assert.deepEqual(model.tiers, ['premium'], '旧档位不能被别名刷新吞掉');
  assert.equal(model.billingSource, 'gateway-byok');
  assert.deepEqual(model.price, { inputPerMTok: 7, outputPerMTok: 19 }, '旧价目不能被别名刷新吞掉');
  assert.equal(model.observedModel, 'hy4-flash');
  assert.equal(model.lastObservedAt, oldReadyAt);
  dump('legacy-alias-after-v8', snapshotState('after', (await getConnection(ids.legacyAliasA)).body, after));

  // 字段级清除后仍不复活历史别名 error，三个接口保持同一结论。
  service(clearAt).recordModelEvidence(
    ids.legacyAliasA,
    { modelId: 'hy4flash', clear: ['tiers', 'billingSource', 'price'] },
    'ready',
  );
  const cleared = await consistency(ids.legacyAliasA);
  const clearedModel = cleared.models[0];
  assert.ok(clearedModel);
  assert.equal(clearedModel.capabilityState, 'ready');
  assert.deepEqual(clearedModel.tiers, []);
  assert.equal(clearedModel.billingSource, 'unknown');
  assert.equal(clearedModel.price, null);
  dump('legacy-alias-after-clear-v8', snapshotState('after-clear', (await getConnection(ids.legacyAliasA)).body, cleared));

  await reopen();
  const restarted = await consistency(ids.legacyAliasA);
  assert.equal(restarted.models[0]?.capabilityState, 'ready', '重启后不能复活旧别名 error');
  assert.deepEqual(restarted.models[0]?.tiers, []);
  assert.equal((await consistency(ids.legacyAliasB)).models[0]?.capabilityState, 'ready');

  const distinct = await consistency(ids.legacyDistinct);
  assert.equal(
    distinct.models.find((entry) => entry.modelId === 'vendor-alpha-1')?.capabilityState,
    'error',
    '不同真实模型的 error 仍应保持连接级 error',
  );
  assert.equal(distinct.models.length, 2, '未知供应商 ID 不能与 WorkBuddy 别名归并');
  dump('legacy-distinct-after-v8', snapshotState('distinct-after', (await getConnection(ids.legacyDistinct)).body, distinct));
});

test('第八轮返修 1：显式探针覆盖结构化摘要，较新结构化证据与重开恢复', async (t) => {
  const { ids, handle, tokens, get, getConnection, listConnections, reopen, service } = fixture(t);
  const readyAt = '2026-12-06T14:00:00.000Z';
  const probeAt = '2026-12-06T14:01:00.000Z';
  const recoverAt = '2026-12-06T14:02:00.000Z';
  const probeService = new AgentConnectionService(handle, {
    now: () => new Date(probeAt),
    probe: async () => ({ status: 'error', detail: SECRETS.detail, model: 'error' }),
  });

  const seeded = service(readyAt).recordModelEvidence(
    ids.probe,
    {
      modelId: 'probe-model',
      tiers: ['premium'],
      billingSource: 'gateway-byok',
      price: { inputPerMTok: 7, outputPerMTok: 19 },
      verified: true,
      observedAt: readyAt,
    },
    'ready',
  );
  assert.equal(seeded.capabilities.model, 'ready');

  const probed = await probeService.probe(ids.probe);
  const detailAfterProbe = await getConnection(ids.probe);
  const listAfterProbe = await listConnections();
  const itemAfterProbe = listAfterProbe.body.items.find((row) => row.id === ids.probe);
  const catalogAfterProbe = (await get(ids.probe)).body;
  dump('probe-error-v9', {
    ...snapshotState('probe-error', probed as unknown as ConnectionView, catalogAfterProbe),
    probeReceiptModel: probed.capabilities.model,
    detailModel: detailAfterProbe.body.capabilities.model,
    listModel: itemAfterProbe?.capabilities.model ?? null,
  });
  assert.equal(probed.capabilities.model, 'error', '探针回执必须反映其返回的 model');
  assert.equal(detailAfterProbe.body.capabilities.model, 'error');
  assert.equal(itemAfterProbe?.capabilities.model, 'error');
  assert.equal(
    catalogAfterProbe.models[0]?.capabilityState,
    'ready',
    '探针自由文本不能成为具体模型实测',
  );
  assert.deepEqual(catalogAfterProbe.models[0]?.tiers, ['premium']);
  assert.deepEqual(catalogAfterProbe.models[0]?.price, { inputPerMTok: 7, outputPerMTok: 19 });
  assert.equal(catalogAfterProbe.models[0]?.lastObservedAt, readyAt);
  assert.ok(
    !catalogAfterProbe.models[0]?.evidence.some((evidence) => evidence.observedAt === probeAt),
    '探针时间不能进入证据列表',
  );

  const recovered = service(recoverAt).recordModelEvidence(
    ids.probe,
    { modelId: 'probe-model' },
    'ready',
  );
  assert.equal(recovered.capabilities.model, 'ready', '较新的结构化证据应恢复正常');
  const detailAfterRecovery = (await getConnection(ids.probe)).body;
  const catalogAfterRecovery = (await get(ids.probe)).body;
  assert.equal(detailAfterRecovery.capabilities.model, 'ready');
  assert.equal(catalogAfterRecovery.models[0]?.capabilityState, 'ready');
  assert.deepEqual(catalogAfterRecovery.models[0]?.tiers, ['premium'], '旧字段不能被 ID 刷新吞掉');
  dump(
    'probe-recovered-v9',
    snapshotState('probe-recovered', detailAfterRecovery as ConnectionView, catalogAfterRecovery),
  );

  await reopen();
  const afterRestart = (await getConnection(ids.probe)).body;
  assert.equal(afterRestart.capabilities.model, 'ready', '重开后仍以最新结构化证据为准');
  assert.equal((await get(ids.probe)).body.models[0]?.lastObservedAt, readyAt);
  const forbidden = await getConnection(ids.probe, 'team-b', tokens.charlie);
  assert.equal(forbidden.response.statusCode, 404, '探针修复不能改变团队边界');
});

test('第八轮返修 3：普通摘要不加载全部历史，目录仍可读完整历史', async (t) => {
  const { ids, handle, tokens, service, get, getConnection, listConnections } = fixture(t);
  const at = '2026-12-06T15:00:00.000Z';
  service(at).recordModelEvidence(
    ids.history,
    { modelId: 'history-model', verified: true, observedAt: at },
    'ready',
  );
  // 同一已规范模型的大量成功历史，仅追加审计事件，不改投影。
  const detail = JSON.stringify({
    state: 'ready',
    detail: '',
    modelCatalog: {
      schema: 'daex.model-catalog.v2',
      modelId: 'history-model',
      state: 'ready',
      provided: ['verification'],
      cleared: [],
      verified: true,
      observedAt: at,
    },
  });
  const insertEvent = handle.sqlite.prepare(
    `INSERT INTO agent_connection_events (id, connection_id, run_id, kind, detail, created_at)
     VALUES (?, ?, NULL, 'model', ?, ?)`,
  );
  handle.sqlite.transaction(() => {
    for (let index = 0; index < 10_000; index += 1) {
      insertEvent.run(`evt-history-${index}`, ids.history, detail, at);
    }
  })();

  const sqlite = handle.sqlite as unknown as {
    prepare: (sql: string) => unknown;
  };
  const originalPrepare = sqlite.prepare.bind(sqlite);
  const seen: string[] = [];
  sqlite.prepare = ((sql: string) => {
    seen.push(sql);
    return originalPrepare(sql);
  }) as typeof sqlite.prepare;
  let view;
  try {
    view = service(at).get(ids.history);
  } finally {
    sqlite.prepare = originalPrepare;
  }
  assert.equal(view.capabilities.model, 'ready');
  assert.equal(
    seen.filter((sql) => sql.includes('agent_connection_events') && sql.includes('rowid > ?'))
      .length,
    0,
    '普通摘要不得分页扫描全部历史',
  );

  // 只有模型目录 GET 才加载完整历史；边界与非授权团队不受影响。
  seen.length = 0;
  sqlite.prepare = ((sql: string) => {
    seen.push(sql);
    return originalPrepare(sql);
  }) as typeof sqlite.prepare;
  try {
    const catalog = (await get(ids.history)).body;
    assert.equal(catalog.models.length, 1);
    assert.equal(catalog.models[0]?.capabilityState, 'ready');
    assert.ok(
      seen.some((sql) => sql.includes('agent_connection_events') && sql.includes('rowid > ?')),
      '模型目录仍可读完整历史',
    );
  } finally {
    sqlite.prepare = originalPrepare;
  }
  const forbiddenDetail = await getConnection(ids.history, 'team-b', tokens.charlie);
  assert.equal(forbiddenDetail.response.statusCode, 404);
  const otherTeamList = await listConnections('team-b', tokens.charlie);
  assert.ok(!otherTeamList.body.items.some((row) => row.id === ids.history));

  // 真实多个模型汇总仍按 error > ready 的原有优先级。
  service(at).recordModelEvidence(ids.empty, { modelId: 'ok-model' }, 'ready');
  service(at).recordModelEvidence(ids.empty, { modelId: 'bad-model' }, 'error');
  assert.equal(service(at).get(ids.empty).capabilities.model, 'error');
});
