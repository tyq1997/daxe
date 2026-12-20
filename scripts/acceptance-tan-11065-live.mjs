/**
 * TAN-11065 (C10) 真实 Gateway 验收脚本。
 *
 * 只连接本机隔离的 OpenClaw Gateway（ws://127.0.0.1:<port>），不访问生产。
 * DeepSeek Key 必须由 Gateway 进程从 C:\wb_auto\keys\deepseek.txt 读入环境；
 * 本脚本只读取 OPENCLAW_GATEWAY_TOKEN，不读取/记录模型 Key。
 *
 * 运行前提：
 *   OPENCLAW_GATEWAY_TOKEN=<隔离 Gateway 共享令牌>
 *   DAEX_OPENCLAW_GATEWAY_URL=ws://127.0.0.1:18889（可选，默认该地址）
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../apps/server/src/app.ts';
import { closeDatabase, openDatabase } from '../apps/server/src/db/client.ts';
import { migrateDatabase } from '../apps/server/src/db/migrate.ts';
import { signToken } from '../apps/server/src/modules/auth/tokens.ts';
import { SecretVault } from '../apps/server/src/modules/secrets/vault.ts';
import { createOpenClawWebSocketTransport } from '../packages/adapters/src/openclaw.ts';

const GATEWAY_URL = process.env['DAEX_OPENCLAW_GATEWAY_URL'] ?? 'ws://127.0.0.1:18889';
const GATEWAY_TOKEN = process.env['OPENCLAW_GATEWAY_TOKEN'] ?? '';
if (!GATEWAY_TOKEN) {
  throw new Error('OPENCLAW_GATEWAY_TOKEN 未设置；请在隔离 Gateway 进程中提供令牌');
}

const AUTH_SECRET = 'c10-live-secret-0123456789abcdef';
const STATIC_TOKEN = 'c10-live-static-token';
const USER = 'user-c10-live';
const TEAM = 'team-c10-live';
const AGENT = 'agent-c10-live';
const SESSION_KEY = 'agent:dev:c10-live-session';
const MARKER = 'TAN-11065-DEEPSEEK-OK';
const TIMEOUT_MS = 180_000;
const LOG_LEVEL = process.env['DAEX_LIVE_LOG_LEVEL'] ?? 'silent';
const DUMP_EVENTS = process.env['DAEX_LIVE_DUMP_EVENTS'] === '1';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function eventText(event) {
  if (!isRecord(event.payload)) return '';
  const p = event.payload;
  // 同一事件帧常同时携带 text/deltaText/data.text 的同一段内容；
  // 只取一个规范字段，避免把一段模型输出拼成两遍。
  const candidates = [p['text'], p['deltaText']];
  const data = p['data'];
  if (isRecord(data)) candidates.push(data['text'], data['delta']);
  const message = p['message'];
  if (isRecord(message)) candidates.push(message['content']);
  return candidates.find((value) => typeof value === 'string') ?? '';
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'daex-c10-live-'));
  const dbPath = join(dir, 'c10-live.db');
  const masterKeyPath = join(dir, 'master.key');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = new Date().toISOString();
  handle.sqlite
    .prepare(
      `INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at)
              VALUES (?, ?, ?, 'unused', 1, ?, ?)`,
    )
    .run(USER, `${USER}@example.test`, USER, now, now);
  const sessionId = `sess-${randomUUID()}`;
  handle.sqlite
    .prepare(
      `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
              VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sessionId,
      USER,
      `refresh-${randomUUID()}`,
      now,
      now,
      new Date(Date.now() + 3_600_000).toISOString(),
    );
  handle.sqlite
    .prepare(
      `INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)`,
    )
    .run(TEAM, TEAM, 'C10L', now, now);
  // 返修后 Gateway 撤销属于配置类写权限（settings.update），fixture 用 admin。
  handle.sqlite
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, 'admin', ?, ?)`,
    )
    .run(TEAM, USER, now, now);
  handle.sqlite
    .prepare(
      `INSERT INTO agents (id, name, adapter_type, platform_id, team_id, platform_config, created_at, updated_at, version)
              VALUES (?, ?, 'custom', 'openclaud', ?, ?, ?, ?, 1)`,
    )
    .run(
      AGENT,
      'agent-c10-live',
      TEAM,
      JSON.stringify({
        mcp_server_name: 'daxe-legacy',
        mcp_mode: 'native',
        Authorization: 'Bearer legacy-credential',
      }),
      now,
      now,
    );
  // 与 buildApp 的懒初始化 vault 共用同一主密钥文件，resolve 才能取到同一明文。
  const vault = new SecretVault(handle, { masterKeyPath });
  // 这是隔离 Gateway 的共享令牌，不是 DeepSeek Key；只存入内存临时库。
  const account = vault.create({
    provider: 'gateway',
    // owner 前缀必须与当前团队归属一致；否则按「未批准 Gateway 凭据」拒绝。
    label: `team:${TEAM}:gateway:c10-live`,
    secret: GATEWAY_TOKEN,
  });
  // 已批准给该 Agent 的连接（模拟连接向导保存结果），credentialRef 不能只查存在。
  handle.sqlite
    .prepare(
      `INSERT INTO agent_connections
        (id, agent_id, platform_id, device_id, account_ref, cwd, session_key, state, created_at, updated_at, version)
        VALUES (?, ?, 'openclaw', 'device-approved', ?, '', ?, 'new', ?, ?, 1)`,
    )
    .run(`conn-c10-live-${randomUUID()}`, AGENT, account.id, SESSION_KEY, now, now);
  closeDatabase(handle);

  const transports = [];
  const runIds = new Map();
  const app = buildApp({
    env: {
      AUTH_TOKEN: STATIC_TOKEN,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_DB_PATH: dbPath,
      DAEX_MASTER_KEY_PATH: masterKeyPath,
      DAEX_RATE_LIMIT: 'off',
      LOG_LEVEL,
    },
    ...(LOG_LEVEL === 'silent'
      ? {}
      : { loggerStream: { write: (message) => process.stderr.write(message) } }),
    openclawGateway: {
      transportFactory: (input) => {
        const real = createOpenClawWebSocketTransport({
          url: GATEWAY_URL,
          token: input.vault?.resolve(input.credentialRef) ?? '',
          agentId: 'dev',
          clientName: 'cli',
          requestTimeoutMs: TIMEOUT_MS,
          operatorScopes: ['operator.read', 'operator.write', 'operator.approvals'],
        });
        const wrapped = {
          connect: (...args) => real.connect(...args),
          subscribe: (...args) => real.subscribe(...args),
          close: (...args) => real.close(...args),
          async request(method, params, ms) {
            const result = await real.request(method, params, ms);
            if (
              method === 'messages_send' &&
              isRecord(result) &&
              typeof result['runId'] === 'string'
            ) {
              runIds.set(input.deviceId, result['runId']);
            }
            return result;
          },
        };
        transports.push({ deviceId: input.deviceId, transport: wrapped });
        return wrapped;
      },
    },
  });
  const token = signToken(
    { userId: USER, sessionId, type: 'access', ttlSeconds: 3600 },
    AUTH_SECRET,
  );
  return {
    app,
    dir,
    dbPath,
    transports,
    runIds,
    accountId: account.id,
    headers: (extra = {}) => ({
      'x-daex-token': STATIC_TOKEN,
      authorization: `Bearer ${token}`,
      'x-daex-team': TEAM,
      ...extra,
    }),
  };
}

async function inject(ctx, method, url, payload) {
  const response = await ctx.app.inject({
    method,
    url,
    headers: ctx.headers(),
    ...(payload === undefined ? {} : { payload }),
  });
  assert.ok(response.statusCode < 400, `${method} ${url}: ${response.statusCode} ${response.body}`);
  return response.json();
}

async function authorize(ctx, deviceId, scopes) {
  return inject(ctx, 'POST', '/api/openclaw/gateway/sessions', {
    agentId: AGENT,
    credentialRef: ctx.accountId,
    deviceId,
    sessionKey: SESSION_KEY,
    scopes,
  });
}

async function pollAll(ctx, sessionId, cursor = 0) {
  const result = await inject(
    ctx,
    'GET',
    `/api/openclaw/gateway/sessions/${sessionId}/events?cursor=${cursor}&limit=200`,
  );
  return result.events ?? [];
}

async function main() {
  const ctx = fixture();
  const evidence = {
    gatewayUrl: GATEWAY_URL,
    real: {},
    simulated: {},
    unverified: [],
  };
  try {
    const a = await authorize(ctx, 'device-a-live', ['read', 'write']);
    const b = await authorize(ctx, 'device-b-live', ['read']);
    evidence.real.authorize = {
      sessions: 2,
      scopeKeysDiffer: a.scopeKey !== b.scopeKey,
      connectionIdsDiffer: a.connectionId !== b.connectionId,
      states: [a.state, b.state],
      upstreamSessionsDiffer: a.upstreamSessionId !== b.upstreamSessionId,
    };
    assert.notEqual(a.scopeKey, b.scopeKey);
    assert.notEqual(a.upstreamSessionId, b.upstreamSessionId);

    const handle = openDatabase(ctx.dbPath);
    const agentRow = handle.sqlite
      .prepare(
        'SELECT platform_id AS platformId, platform_config AS config FROM agents WHERE id = ?',
      )
      .get(AGENT);
    closeDatabase(handle);
    const migratedConfig = JSON.parse(agentRow.config);
    evidence.real.legacyMigration = {
      platformId: agentRow.platformId,
      configKeys: Object.keys(migratedConfig).sort(),
      credentialDropped: !JSON.stringify(migratedConfig).includes('legacy-credential'),
    };
    assert.equal(agentRow.platformId, 'openclaw');
    assert.equal(migratedConfig['mcpServerName'], 'daxe-legacy');
    assert.equal(migratedConfig['mcpMode'], 'native');
    assert.equal(migratedConfig['Authorization'], undefined);

    await pollAll(ctx, a.id);
    await pollAll(ctx, b.id);
    await inject(ctx, 'POST', `/api/openclaw/gateway/sessions/${a.id}/send`, {
      text: `Reply exactly: ${MARKER}`,
    });

    // 回写要求 run 真实存在；runId 来自 Gateway chat.send 的真实 ACK。
    const runId = ctx.runIds.get('device-a-live');
    assert.ok(runId, 'Gateway 未返回 runId');
    const db = openDatabase(ctx.dbPath);
    const runNow = new Date().toISOString();
    db.sqlite
      .prepare(
        `INSERT OR IGNORE INTO runs (id, agent_id, issue_id, status, created_at, updated_at, version)
                VALUES (?, ?, NULL, 'queued', ?, ?, 1)`,
      )
      .run(runId, AGENT, runNow, runNow);
    closeDatabase(db);

    // 真实 Gateway 会并行发 agent/chat 两条增量流，内容重复；分开收集后
    // 只用模型输出流判定标记，session.message 只用来判定 provider/model（它含用户 prompt）。
    const streams = { agent: '', chat: '' };
    let assistantText = '';
    let assistantSource = null;
    let modelProvider = null;
    let modelName = null;
    let finalStatus = null;
    let cursor = 0;
    const started = Date.now();
    while (Date.now() - started < TIMEOUT_MS) {
      const events = await pollAll(ctx, a.id, cursor);
      if (DUMP_EVENTS && events.length > 0) {
        process.stderr.write(
          `${JSON.stringify(
            events.map((event) => ({
              event: event.event,
              seq: event.seq,
              text: eventText(event),
              status: event.payload?.status ?? null,
              provider: event.payload?.modelProvider ?? null,
            })),
          )}\n`,
        );
      }
      for (const event of events) {
        cursor = Math.max(cursor, event.seq ?? 0);
        if (event.event === 'agent') streams.agent += eventText(event);
        if (event.event === 'chat') {
          streams.chat += eventText(event);
          if (event.payload?.status) finalStatus = event.payload.status;
        }
        if (event.event === 'session.message' && event.payload?.modelProvider) {
          modelProvider = event.payload.modelProvider;
          modelName = event.payload.model ?? null;
        }
      }
      const source = ['agent', 'chat'].find((name) => streams[name].includes(MARKER));
      if (source) {
        assistantSource = source;
        assistantText = streams[source];
      }
      if (finalStatus === 'final' && assistantText.includes(MARKER)) break;
      await sleep(1000);
    }
    evidence.real.modelTurn = {
      markerFound: assistantText.includes(MARKER),
      source: assistantSource,
      agentStream: streams.agent.slice(-200),
      chatStream: streams.chat.slice(-200),
      provider: modelProvider,
      model: modelName,
      status: finalStatus,
      runId,
    };
    assert.ok(
      assistantText.includes(MARKER),
      `真实模型轮次未返回标记：agent=${streams.agent.slice(0, 200)} chat=${streams.chat.slice(0, 200)}`,
    );
    assert.equal(finalStatus, 'final');
    assert.equal(modelName, 'deepseek-chat');

    const eventsA = await pollAll(ctx, a.id, cursor);
    const eventsB = await pollAll(ctx, b.id);
    evidence.real.deviceIsolation = {
      deviceAEventsAfterCursor: eventsA.length,
      deviceBEvents: eventsB.length,
    };
    assert.equal(eventsB.length, 0, '另一设备收到了不属于自己的事件');

    const writebackDb = openDatabase(ctx.dbPath);
    const writebackRows = writebackDb.sqlite
      .prepare(
        `SELECT kind, run_id AS runId, detail FROM agent_connection_events
                WHERE connection_id = ? AND run_id = ?`,
      )
      .all(a.connectionId, runId);
    closeDatabase(writebackDb);
    evidence.real.writeback = {
      rows: writebackRows.length,
      runIdMatched: writebackRows.every((row) => row.runId === runId),
      gatewayTokenLeaked: JSON.stringify(writebackRows).includes(GATEWAY_TOKEN),
    };
    assert.ok(writebackRows.length > 0, '真实事件没有按 runId 回写');
    assert.equal(evidence.real.writeback.gatewayTokenLeaked, false);

    const toolsA = await inject(ctx, 'GET', `/api/openclaw/gateway/sessions/${a.id}/tools`);
    const toolsB = await inject(ctx, 'GET', `/api/openclaw/gateway/sessions/${b.id}/tools`);
    evidence.real.toolScope = {
      readWriteMemoryWrite: toolsA.mcp.includes('save_team_memory'),
      readOnlyMemoryRead: toolsB.mcp.includes('search_team_memory'),
      readOnlyMemoryWrite: toolsB.mcp.includes('save_team_memory'),
      memoryReadOnly: toolsB.memory,
    };
    assert.equal(toolsA.mcp.includes('save_team_memory'), true);
    assert.equal(toolsB.mcp.includes('search_team_memory'), true);
    assert.equal(toolsB.mcp.includes('save_team_memory'), false);
    assert.deepEqual(toolsB.memory, { read: true, write: false });

    const wait = await inject(ctx, 'POST', `/api/openclaw/gateway/sessions/${b.id}/wait`, {
      events: ['chat'],
      timeoutMs: 80,
    });
    evidence.real.timeout = { event: wait.event };
    assert.equal(wait.event, null);

    const revoked = await inject(ctx, 'POST', `/api/openclaw/gateway/sessions/${a.id}/revoke`, {});
    evidence.real.revoke = { state: revoked.state };
    assert.equal(revoked.state, 'revoked');
    const afterRevoke = await ctx.app.inject({
      method: 'GET',
      url: `/api/openclaw/gateway/sessions/${a.id}/events`,
      headers: ctx.headers(),
    });
    evidence.real.revoke.eventsStatus = afterRevoke.statusCode;
    assert.equal(afterRevoke.statusCode, 403);

    evidence.unverified = ['只验证工具 scope 投影，未进行实际记忆读写'];
    process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  } finally {
    // revoke 只关闭被撤销的会话；另一台设备的真实 WebSocket 也必须显式关闭，
    // 否则 Node 事件循环会被上游连接挂住，验收进程无法自然退出。
    for (const { transport } of ctx.transports) {
      try {
        await transport.close();
      } catch {
        // 关闭失败不改变已输出的验收证据。
      }
    }
    await ctx.app.close();
    try {
      rmSync(ctx.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 文件句柄延迟，不阻塞验收结果。
    }
  }
}

main().catch((error) => {
  process.stderr.write(`TAN-11065 live acceptance FAILED: ${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
});
