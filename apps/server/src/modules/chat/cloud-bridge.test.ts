/**
 * TAN-11182 验收：通用多适配器云桥。
 *
 * 覆盖：
 * - dsh / workbuddy / codex / antigravity / external 五种适配器的线程绑定、
 *   手机首发建线程、增量 delta、final 回传与 clientMessageId 重放去重；
 * - external 离线、CLI 未登录/额度不足的可读错误与 turn.failed；
 * - 手机取消转成原生 AbortSignal，取消后不写 final；
 * - 单回合失败隔离：一个适配器失败后其它适配器仍能接单；
 * - toSyncTurns 与事件流不含系统提示和工具原始输出；
 * - 旧 desktop agentKind 仍兼容，未知 kind 被拒绝。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';
import {
  CloudChatBridgeClient,
  runClaimedTurns,
  toSyncTurns,
  type CloudBridgeRunner,
} from './cloud-bridge-client.ts';
import {
  cloudBridgeAgentKind,
  cloudBridgeChildEnv,
  createCloudBridgeRunner,
  loadCloudBridgeAgent,
  readCloudBridgeConfig,
  startCloudBridge,
} from './cloud-bridge.ts';
import { ensureRemoteChatTables } from './remote-chat.ts';
import type { ChatProvider } from './native-sessions.ts';
import type { CloudBridgeAgentKind } from './cloud-agent-kinds.ts';

const AUTH = 'tan11182-token';
const SECRET = 't'.repeat(48);
const PASSWORD = 'password-123';
const NOW = Date.UTC(2026, 11, 22, 0, 0, 0);
const NOW_ISO = new Date(NOW).toISOString();
const PC_TOKEN = 'pc-a-device-token';
const SYSTEM_PROMPT = 'SECRET SYSTEM PROMPT 11182';
const TOOL_OUTPUT = 'RAW TOOL OUTPUT 11182';

interface Ctx {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  dir: string;
  base: string;
  phoneToken: string;
  userId: string;
}

const ADAPTERS: Array<{ kind: CloudBridgeAgentKind; agentId: string; label: string }> = [
  { kind: 'dsh', agentId: 'agent-dsh', label: 'DSH' },
  { kind: 'workbuddy', agentId: 'agent-wb', label: 'WorkBuddy' },
  { kind: 'codex', agentId: 'agent-codex', label: 'Codex' },
  { kind: 'antigravity', agentId: 'agent-ag', label: 'Antigravity' },
  { kind: 'external', agentId: 'agent-ext', label: '远程 DSH' },
];

async function setup(t: TestContext): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11182-'));
  const dbPath = join(dir, 'tan11182.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  ensureRemoteChatTables(handle);
  const sql = handle.sqlite;
  sql
    .prepare(
      "INSERT INTO teams (id,name,key,created_at,updated_at,version) VALUES ('team-a','A','TA',?,?,1)",
    )
    .run(NOW_ISO, NOW_ISO);

  const auth = new AuthService(handle, { secret: SECRET });
  const alice = await auth.register({
    email: 'alice@tan11182.example.com',
    password: PASSWORD,
    name: 'alice',
  });
  const userId = alice.user.id;
  sql.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(userId);
  sql
    .prepare(
      'INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)',
    )
    .run('team-a', userId, 'owner', NOW_ISO, NOW_ISO);
  const phone = await auth.login({
    email: 'alice@tan11182.example.com',
    password: PASSWORD,
    context: { deviceId: 'phone-install-1' },
  });

  sql
    .prepare(
      `INSERT INTO devices
         (id,name,public_key,fingerprint,token_hash,status,owner_id,team_id,paired_at,last_seen_at,created_at)
       VALUES ('pc-a','Alice 的 PC','public-key-a-0123456789abcdef','fp-a',?,'online',?,?,?,?,?)`,
    )
    .run(
      createHash('sha256').update(PC_TOKEN).digest('hex'),
      userId,
      'team-a',
      NOW_ISO,
      NOW_ISO,
      NOW_ISO,
    );
  sql
    .prepare(
      `INSERT INTO device_leases
         (device_id,connection_id,owner_id,team_id,state,connected_at,last_heartbeat_at,expires_at,created_at,updated_at)
       VALUES ('pc-a','conn-a',?,?, 'connected',?,?,?,?,?)`,
    )
    .run(
      userId,
      'team-a',
      NOW_ISO,
      NOW_ISO,
      new Date(NOW + 120_000).toISOString(),
      NOW_ISO,
      NOW_ISO,
    );

  const insertAgent = sql.prepare(
    `INSERT INTO agents
       (id,owner_user_id,name,adapter_type,device_id,team_id,connection_state,health,enabled,
        model_ref,available_models,created_at,updated_at,version)
     VALUES (?,?,?,?,?,?,?,?,1,?,'[]',?,?,1)`,
  );
  const insertCapability = sql.prepare(
    `INSERT INTO device_agent_capabilities
       (device_id,kind,agent_id,owner_id,team_id,installed,login,models_json,concurrency,
        status,connection_state,observed_at,last_heartbeat_at,created_at,updated_at)
     VALUES (?,?,?,?,?,1,'logged-in','["model-a"]',2,'ok','connected',?,?,?,?)`,
  );
  for (const adapter of [
    ...ADAPTERS,
    { kind: 'external', agentId: 'agent-ext-offline', label: '离线远程' },
  ]) {
    insertAgent.run(
      adapter.agentId,
      userId,
      `${adapter.label} ${adapter.kind}`,
      adapter.kind,
      'pc-a',
      'team-a',
      'connected',
      'connected',
      'model-a',
      NOW_ISO,
      NOW_ISO,
    );
    // capabilities 以 (device_id, kind) 唯一；同 kind 的离线夹具复用在线能力快照。
    if (adapter.agentId !== 'agent-ext-offline') {
      insertCapability.run(
        'pc-a',
        adapter.kind,
        adapter.agentId,
        userId,
        'team-a',
        NOW_ISO,
        NOW_ISO,
        NOW_ISO,
        NOW_ISO,
      );
    }
  }
  // 在线远程 DSH：假设桥接已连续轮询两次。
  const heartbeat = new Date().toISOString();
  sql
    .prepare(`INSERT INTO remote_chat_presence (agent_id,first_poll,last_poll) VALUES (?,?,?)`)
    .run('agent-ext', new Date(Date.now() - 1_000).toISOString(), heartbeat);

  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: process.env['TAN11182_LOG'] ?? 'silent',
      DAEX_DB_PATH: dbPath,
    },
    auth: { secret: SECRET },
    chatCloud: { now: () => NOW },
  });
  t.after(async () => {
    await app.close().catch(() => undefined);
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  return {
    app,
    handle,
    dir,
    base: `http://127.0.0.1:${address.port}`,
    phoneToken: phone.tokens.accessToken,
    userId,
  };
}

function phoneHeaders(ctx: Ctx): Record<string, string> {
  return {
    authorization: `Bearer ${ctx.phoneToken}`,
    'content-type': 'application/json',
    'x-daex-device-id': 'phone-install-1',
  };
}

function bridgeClient(ctx: Ctx, agentId: string, kind: CloudBridgeAgentKind, claimId: string) {
  return new CloudChatBridgeClient({
    baseUrl: ctx.base,
    deviceToken: PC_TOKEN,
    agentId,
    agentKind: kind,
    claimId,
  });
}

/** App 首次取 DeviceService 时会清理进程启动前的孤儿租约。 */
function activateLease(ctx: Ctx): void {
  ctx.handle.sqlite
    .prepare(
      `UPDATE device_leases
          SET state = 'connected', expires_at = ?, disconnected_at = NULL, close_reason = NULL
        WHERE device_id = 'pc-a'`,
    )
    .run(new Date(NOW + 120_000).toISOString());
  ctx.handle.sqlite.prepare("UPDATE devices SET status = 'online' WHERE id = 'pc-a'").run();
  // TAN-11181：孤儿租约回收会同步把能力快照降级；测试恢复在线时必须一并恢复。
  ctx.handle.sqlite
    .prepare(
      `UPDATE agents SET health = 'connected', connection_state = 'connected'
        WHERE device_id = 'pc-a'`,
    )
    .run();
  ctx.handle.sqlite
    .prepare(
      `UPDATE device_agent_capabilities SET status = 'ok', connection_state = 'connected'
        WHERE device_id = 'pc-a'`,
    )
    .run();
}

async function phoneThread(
  ctx: Ctx,
  input: { clientThreadId: string; agentId: string; title: string },
): Promise<string> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/chat/cloud/threads',
    headers: phoneHeaders(ctx),
    payload: { teamId: 'team-a', targetDeviceId: 'pc-a', ...input },
  });
  assert.equal(response.statusCode, 201, response.body);
  return (response.json() as { thread: { id: string } }).thread.id;
}

async function phoneSend(ctx: Ctx, threadId: string, clientMessageId: string, prompt: string) {
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/chat/cloud/threads/${threadId}/turns`,
    headers: phoneHeaders(ctx),
    payload: { clientMessageId, prompt, model: 'model-a' },
  });
  assert.equal(response.statusCode, 202, response.body);
  return (response.json() as { turn: { id: string; status: string }; duplicate: boolean }).turn;
}

async function phoneCancel(ctx: Ctx, turnId: string): Promise<void> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/chat/cloud/turns/${turnId}/cancel`,
    headers: phoneHeaders(ctx),
    payload: { reason: '测试取消' },
  });
  assert.equal(response.statusCode, 202, response.body);
}

async function readThread(ctx: Ctx, threadId: string) {
  const response = await ctx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${threadId}`,
    headers: phoneHeaders(ctx),
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as {
    messages: Array<{ role: string; content: string; turnId: string | null }>;
    turns: Array<{ id: string; status: string; error: { code: string; message: string } | null }>;
  };
}

type FakeMode = 'resume' | 'stream' | 'cancel' | 'quota' | 'not-logged-in';

interface FakeState {
  mode: FakeMode;
  prompts: string[];
  sessions: string[];
  prepares: number;
}

function fakeProvider(
  ctx: Ctx,
  kind: CloudBridgeAgentKind,
  state: FakeState,
  options: { canCreate?: boolean; agentId?: string } = {},
): ChatProvider {
  let counter = 0;
  const provider: ChatProvider = {
    mode: 'native',
    canCreate: options.canCreate ?? true,
    detail: `${kind} fixture`,
    list: async () => [],
    read: async (id) => ({
      session: { id, title: 'fixture', cwd: '/fixture', updatedAt: NOW_ISO },
      messages: [],
      busy: false,
    }),
    send: async (turn) => {
      state.prompts.push(turn.prompt);
      const id = turn.sessionId ?? `${kind}-native-auto-${++counter}`;
      state.sessions.push(id);
      turn.onSession({ id, title: 'fixture', cwd: '/fixture', updatedAt: NOW_ISO });
      if (state.mode === 'resume') throw new Error('当前账号无法恢复原 Codex 会话');
      if (state.mode === 'quota') throw new Error('Insufficient Balance');
      if (state.mode === 'not-logged-in') throw new Error('not logged in');
      if (state.mode === 'cancel') {
        turn.onDelta('开始');
        await new Promise<void>((_resolve, reject) => {
          const abort = () => reject(new Error('Aborted'));
          if (turn.signal.aborted) return abort();
          turn.signal.addEventListener('abort', abort, { once: true });
        });
        return;
      }
      if (kind === 'external') {
        ctx.handle.sqlite
          .prepare(
            `INSERT INTO remote_chat_outbox
               (id,agent_id,session_id,prompt,status,reply,created_at,updated_at)
             VALUES (?,?,?,?, 'done', ?,?,?)`,
          )
          .run(
            `out-${id}-${state.prompts.length}`,
            options.agentId ?? 'agent-ext',
            id,
            turn.prompt,
            `远程回复：${turn.prompt}`,
            NOW_ISO,
            NOW_ISO,
          );
        return;
      }
      turn.onDelta('第一段');
      turn.onDelta('第二段');
      turn.onFinalText?.('第一段第二段');
    },
  };
  if (kind !== 'antigravity') {
    provider.prepareNewSession = async () => {
      state.prepares += 1;
      return {
        session: {
          id: `${kind}-native-pre-${state.prepares}`,
          title: 'fixture',
          cwd: '/fixture',
          updatedAt: NOW_ISO,
        },
        settings: { models: [] },
      };
    };
  }
  return provider;
}

function runnerFor(
  ctx: Ctx,
  agentId: string,
  provider: ChatProvider | null,
  remoteReplyTimeoutMs = 2_000,
): CloudBridgeRunner {
  return createCloudBridgeRunner({
    db: ctx.handle,
    agent: loadCloudBridgeAgent(ctx.handle, agentId),
    teamId: 'team-a',
    env: {},
    provider,
    remoteReplyTimeoutMs,
  });
}

async function claimOne(bridge: CloudChatBridgeClient) {
  const claimed = await bridge.claim(10, 'team-a');
  assert.equal(claimed.items.length, 1, JSON.stringify(claimed));
  return claimed;
}

function deltaCount(ctx: Ctx, turnId: string): number {
  return (
    ctx.handle.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM chat_cloud_events WHERE turn_id = ? AND type = 'turn.delta'",
      )
      .get(turnId) as { n: number }
  ).n;
}

async function waitForTurnStatus(ctx: Ctx, turnId: string, status: string, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = ctx.handle.sqlite
      .prepare('SELECT status FROM chat_cloud_turns WHERE id = ?')
      .get(turnId) as { status: string } | undefined;
    if (row?.status === status) return row.status;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`回合 ${turnId} 未在时限内进入 ${status}`);
}

test('TAN-11182：五种适配器绑定线程、流式 delta、final 与重放去重', async (t) => {
  const ctx = await setup(t);
  for (const adapter of ADAPTERS) {
    const bridge = bridgeClient(ctx, adapter.agentId, adapter.kind, `claim-${adapter.kind}`);
    const state: FakeState = { mode: 'stream', prompts: [], sessions: [], prepares: 0 };
    const provider = fakeProvider(ctx, adapter.kind, state);
    const nativeThreadId = `native-${adapter.kind}-bound`;
    const bound = await bridge.bindThread({
      teamId: 'team-a',
      agentKind: adapter.kind,
      nativeThreadId,
      clientThreadId: `local-${adapter.kind}`,
      title: `${adapter.label} 原会话`,
    });
    activateLease(ctx);
    const turn = await phoneSend(
      ctx,
      bound.thread.id,
      `phone-${adapter.kind}-1`,
      `${adapter.label} 手机问题`,
    );
    activateLease(ctx);
    const claimed = await claimOne(bridge);
    assert.equal(claimed.items[0]!.agentKind, adapter.kind);
    assert.equal(claimed.items[0]!.nativeThreadId, nativeThreadId);
    const summary = await runClaimedTurns(
      bridge,
      claimed,
      runnerFor(ctx, adapter.agentId, provider),
      {
        cancelPollMs: 0,
      },
    );
    assert.deepEqual(summary, { executed: 1, resumed: 0, failed: 0 });
    assert.deepEqual(state.prompts, [`${adapter.label} 手机问题`]);
    const detail = await readThread(ctx, bound.thread.id);
    assert.deepEqual(
      detail.turns.map((row) => row.status),
      ['completed'],
    );
    const assistant = detail.messages.filter((message) => message.role === 'assistant');
    assert.equal(assistant.length, 1);
    assert.equal(
      assistant[0]!.content,
      adapter.kind === 'external' ? '远程回复：' + `${adapter.label} 手机问题` : '第一段第二段',
    );
    assert.equal(deltaCount(ctx, turn.id), adapter.kind === 'external' ? 1 : 2);

    // 同一 clientMessageId 重放：返回同一回合且不再执行。
    const replay = await ctx.app.inject({
      method: 'POST',
      url: `/api/chat/cloud/threads/${bound.thread.id}/turns`,
      headers: phoneHeaders(ctx),
      payload: {
        clientMessageId: `phone-${adapter.kind}-1`,
        prompt: `${adapter.label} 手机问题`,
      },
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal((replay.json() as { duplicate: boolean }).duplicate, true);
    assert.equal((await bridge.claim(10, 'team-a')).items.length, 0);
    assert.equal(state.prompts.length, 1);
  }
});

test('Codex 手机首发只有恢复错误且无助手回复时，显式重试可以重新绑定', async t => {
  const ctx = await setup(t);
  const bridge = bridgeClient(ctx, 'agent-codex', 'codex', 'retry-empty');
  const state: FakeState = { mode: 'resume', prompts: [], sessions: [], prepares: 0 };
  const runner = runnerFor(ctx, 'agent-codex', fakeProvider(ctx, 'codex', state));
  const threadId = await phoneThread(ctx, { clientThreadId: 'retry-empty', agentId: 'agent-codex', title: '重试' });
  activateLease(ctx);
  await phoneSend(ctx, threadId, 'fail-first', '第一次');
  assert.equal((await runClaimedTurns(bridge, await claimOne(bridge), runner, { cancelPollMs: 0 })).failed, 1);
  assert.ok(ctx.handle.sqlite.prepare('SELECT 1 FROM chat_cloud_native_threads WHERE thread_id=?').get(threadId));
  state.mode = 'stream';
  activateLease(ctx);
  await phoneSend(ctx, threadId, 'retry-next', '重新发送');
  const retry = await claimOne(bridge);
  assert.equal(retry.items[0]?.nativeThreadId, null);
  assert.equal((await runClaimedTurns(bridge, retry, runner, { cancelPollMs: 0 })).executed, 1);
  assert.equal(state.sessions.length, 2);
  assert.notEqual(state.sessions[0], state.sessions[1]);
});

test('TAN-11182：手机首发由桥预建或延迟绑定同一原线程', async (t) => {
  const ctx = await setup(t);
  for (const adapter of ADAPTERS) {
    const bridge = bridgeClient(ctx, adapter.agentId, adapter.kind, `first-${adapter.kind}`);
    const state: FakeState = { mode: 'stream', prompts: [], sessions: [], prepares: 0 };
    const provider = fakeProvider(ctx, adapter.kind, state);
    const threadId = await phoneThread(ctx, {
      clientThreadId: `phone-first-${adapter.kind}`,
      agentId: adapter.agentId,
      title: `${adapter.label} 手机首发`,
    });
    activateLease(ctx);
    await phoneSend(ctx, threadId, `first-${adapter.kind}-1`, `${adapter.label} 首发问题`);
    activateLease(ctx);
    const claimed = await claimOne(bridge);
    assert.equal(claimed.items[0]!.nativeThreadId, null);
    const summary = await runClaimedTurns(
      bridge,
      claimed,
      runnerFor(ctx, adapter.agentId, provider),
      {
        cancelPollMs: 0,
      },
    );
    assert.equal(summary.executed, 1);
    const expectedId =
      ['antigravity', 'codex'].includes(adapter.kind) ? `${adapter.kind}-native-auto-1` : `${adapter.kind}-native-pre-1`;
    const binding = ctx.handle.sqlite
      .prepare(
        `SELECT agent_kind AS agentKind, native_thread_id AS nativeThreadId
           FROM chat_cloud_native_threads WHERE thread_id = ?`,
      )
      .get(threadId) as { agentKind: string; nativeThreadId: string } | undefined;
    assert.deepEqual(binding, { agentKind: adapter.kind, nativeThreadId: expectedId });

    // 第二轮沿用同一原生线程，绝不重开。
    activateLease(ctx);
    await phoneSend(ctx, threadId, `first-${adapter.kind}-2`, `${adapter.label} 第二轮`);
    const second = await claimOne(bridge);
    assert.equal(second.items[0]!.nativeThreadId, expectedId);
    const secondSummary = await runClaimedTurns(
      bridge,
      second,
      runnerFor(ctx, adapter.agentId, provider),
      { cancelPollMs: 0 },
    );
    assert.equal(secondSummary.executed, 1);
    assert.equal(state.prepares, ['antigravity', 'codex'].includes(adapter.kind) ? 0 : 1);
    assert.equal(state.sessions[1], expectedId);
  }
});

test('TAN-11182：手机取消转成 AbortSignal，取消回合不写 final', async (t) => {
  const ctx = await setup(t);
  for (const adapter of ADAPTERS) {
    const bridge = bridgeClient(ctx, adapter.agentId, adapter.kind, `cancel-${adapter.kind}`);
    const bound = await bridge.bindThread({
      teamId: 'team-a',
      agentKind: adapter.kind,
      nativeThreadId: `native-${adapter.kind}-cancel`,
    });
    activateLease(ctx);
    const turn = await phoneSend(
      ctx,
      bound.thread.id,
      `cancel-${adapter.kind}-1`,
      `${adapter.label} 需要取消的问题`,
    );
    activateLease(ctx);
    const claimed = await claimOne(bridge);
    const state: FakeState = { mode: 'cancel', prompts: [], sessions: [], prepares: 0 };
    const running = runClaimedTurns(
      bridge,
      claimed,
      runnerFor(ctx, adapter.agentId, fakeProvider(ctx, adapter.kind, state)),
      { cancelPollMs: 20 },
    );
    // 等桥上报 running 后再取消，确保取消发生在执行中。
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const status = (
        ctx.handle.sqlite.prepare('SELECT status FROM chat_cloud_turns WHERE id = ?').get(turn.id) as
          | { status: string }
          | undefined
      )?.status;
      if (status === 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await phoneCancel(ctx, turn.id);
    const summary = await running;
    assert.equal(summary.executed, 0);
    assert.equal(summary.failed, 0);
    assert.equal(summary.cancelled, 1);
    const detail = await readThread(ctx, bound.thread.id);
    assert.equal(detail.turns[0]!.status, 'cancelled');
    assert.equal(detail.messages.filter((message) => message.role === 'assistant').length, 0);
    const final = ctx.handle.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM chat_cloud_events WHERE turn_id = ? AND type = 'turn.final'",
      )
      .get(turn.id) as { n: number };
    assert.equal(final.n, 0);
  }
});

test('TAN-11182：external 离线/额度不足回传可读错误，且不阻塞其它适配器', async (t) => {
  const ctx = await setup(t);
  // external 离线：没有 remote_chat_presence。
  const offlineBridge = bridgeClient(ctx, 'agent-ext-offline', 'external', 'offline-ext');
  const offlineBound = await offlineBridge.bindThread({
    teamId: 'team-a',
    agentKind: 'external',
    nativeThreadId: 'native-ext-offline',
  });
  activateLease(ctx);
  await phoneSend(ctx, offlineBound.thread.id, 'offline-1', '离线远程问题');
  activateLease(ctx);
  const offlineClaim = await claimOne(offlineBridge);
  const offlineState: FakeState = { mode: 'stream', prompts: [], sessions: [], prepares: 0 };
  const offlineSummary = await runClaimedTurns(
    offlineBridge,
    offlineClaim,
    runnerFor(ctx, 'agent-ext-offline', fakeProvider(ctx, 'external', offlineState)),
    { cancelPollMs: 0 },
  );
  assert.equal(offlineSummary.failed, 1);
  assert.deepEqual(offlineState.prompts, [], '离线时不能把 prompt 交给远程队列');
  const offlineDetail = await readThread(ctx, offlineBound.thread.id);
  assert.equal(offlineDetail.turns[0]!.status, 'failed');
  assert.equal(offlineDetail.turns[0]!.error?.code, 'REMOTE_WORKER_OFFLINE');
  assert.match(offlineDetail.turns[0]!.error?.message ?? '', /远程 DSH 未在线/);

  // 额度不足：Codex CLI 返回可读错误，turns 转 failed。
  const codexBridge = bridgeClient(ctx, 'agent-codex', 'codex', 'quota-codex');
  const quotaBound = await codexBridge.bindThread({
    teamId: 'team-a',
    agentKind: 'codex',
    nativeThreadId: 'native-codex-quota',
  });
  activateLease(ctx);
  await phoneSend(ctx, quotaBound.thread.id, 'quota-1', '额度问题');
  activateLease(ctx);
  const quotaClaim = await claimOne(codexBridge);
  const quotaState: FakeState = { mode: 'quota', prompts: [], sessions: [], prepares: 0 };
  const quotaSummary = await runClaimedTurns(
    codexBridge,
    quotaClaim,
    runnerFor(ctx, 'agent-codex', fakeProvider(ctx, 'codex', quotaState)),
    { cancelPollMs: 0 },
  );
  assert.equal(quotaSummary.failed, 1);
  const quotaDetail = await readThread(ctx, quotaBound.thread.id);
  assert.equal(quotaDetail.turns[0]!.status, 'failed');
  assert.equal(quotaDetail.turns[0]!.error?.code, 'AGENT_QUOTA_EXHAUSTED');
  assert.match(quotaDetail.turns[0]!.error?.message ?? '', /额度不足/);

  // CLI 未登录：WorkBuddy 回传 AGENT_NOT_LOGGED_IN。
  const wbBridge = bridgeClient(ctx, 'agent-wb', 'workbuddy', 'login-wb');
  const wbBound = await wbBridge.bindThread({
    teamId: 'team-a',
    agentKind: 'workbuddy',
    nativeThreadId: 'native-wb-login',
  });
  activateLease(ctx);
  await phoneSend(ctx, wbBound.thread.id, 'login-1', '未登录问题');
  activateLease(ctx);
  const loginClaim = await claimOne(wbBridge);
  const loginState: FakeState = {
    mode: 'not-logged-in',
    prompts: [],
    sessions: [],
    prepares: 0,
  };
  const loginSummary = await runClaimedTurns(
    wbBridge,
    loginClaim,
    runnerFor(ctx, 'agent-wb', fakeProvider(ctx, 'workbuddy', loginState)),
    { cancelPollMs: 0 },
  );
  assert.equal(loginSummary.failed, 1);
  const loginDetail = await readThread(ctx, wbBound.thread.id);
  assert.equal(loginDetail.turns[0]!.error?.code, 'AGENT_NOT_LOGGED_IN');
  assert.match(loginDetail.turns[0]!.error?.message ?? '', /未登录/);

  // 其它适配器仍可继续接单：DSH 回合成功执行。
  const dshBridge = bridgeClient(ctx, 'agent-dsh', 'dsh', 'after-failure');
  const dshBound = await dshBridge.bindThread({
    teamId: 'team-a',
    agentKind: 'dsh',
    nativeThreadId: 'native-dsh-after',
  });
  activateLease(ctx);
  await phoneSend(ctx, dshBound.thread.id, 'after-failure-1', '失败隔离后的新问题');
  activateLease(ctx);
  const dshClaim = await claimOne(dshBridge);
  const dshState: FakeState = { mode: 'stream', prompts: [], sessions: [], prepares: 0 };
  const dshSummary = await runClaimedTurns(
    dshBridge,
    dshClaim,
    runnerFor(ctx, 'agent-dsh', fakeProvider(ctx, 'dsh', dshState)),
    { cancelPollMs: 0 },
  );
  assert.equal(dshSummary.executed, 1);
  assert.equal(dshState.prompts.length, 1);
});

test('TAN-11182：事件流与 toSyncTurns 不含系统提示和工具原始输出', async (t) => {
  const ctx = await setup(t);
  const safe = toSyncTurns([
    { id: 'sys', role: 'system', content: SYSTEM_PROMPT },
    { id: 'tool', role: 'tool', content: TOOL_OUTPUT },
    { id: 'user', role: 'user', content: '用户可见问题' },
    { id: 'assistant', role: 'assistant', content: '用户可见回答' },
  ]);
  assert.deepEqual(safe, [
    {
      clientMessageId: 'user',
      prompt: '用户可见问题',
      reply: '用户可见回答',
      replyId: 'assistant',
    },
  ]);
  assert.doesNotMatch(JSON.stringify(safe), /SECRET SYSTEM PROMPT|RAW TOOL OUTPUT/);

  const adapter = ADAPTERS[0]!;
  const bridge = bridgeClient(ctx, adapter.agentId, adapter.kind, 'privacy-dsh');
  const bound = await bridge.bindThread({
    teamId: 'team-a',
    agentKind: 'dsh',
    nativeThreadId: 'native-dsh-privacy',
  });
  activateLease(ctx);
  const turn = await phoneSend(ctx, bound.thread.id, 'privacy-1', '只发送用户可见问题');
  activateLease(ctx);
  const claimed = await claimOne(bridge);
  const state: FakeState = { mode: 'stream', prompts: [], sessions: [], prepares: 0 };
  await runClaimedTurns(
    bridge,
    claimed,
    runnerFor(ctx, adapter.agentId, fakeProvider(ctx, adapter.kind, state)),
    { cancelPollMs: 0 },
  );
  assert.deepEqual(state.prompts, ['只发送用户可见问题']);
  const events = ctx.handle.sqlite
    .prepare('SELECT payload_json AS payload FROM chat_cloud_events WHERE turn_id = ?')
    .all(turn.id) as Array<{ payload: string }>;
  const messages = ctx.handle.sqlite
    .prepare('SELECT content FROM chat_cloud_messages WHERE turn_id = ?')
    .all(turn.id) as Array<{ content: string }>;
  const uplink = JSON.stringify([...events, ...messages]);
  assert.doesNotMatch(uplink, /SECRET SYSTEM PROMPT|RAW TOOL OUTPUT/);
  assert.match(uplink, /只发送用户可见问题/);
});

test('TAN-11182：agentKind 契约兼容 desktop 并拒绝未知类型', async (t) => {
  const ctx = await setup(t);
  const bridge = bridgeClient(ctx, 'agent-dsh', 'dsh', 'compat-dsh');
  const desktop = await bridge.bindThread({
    teamId: 'team-a',
    agentKind: 'desktop',
    nativeThreadId: 'native-desktop-compat',
  });
  assert.equal(desktop.native.agentKind, 'desktop');
  const unknown = await ctx.app.inject({
    method: 'POST',
    url: '/api/chat/cloud/bridge/threads',
    headers: { 'content-type': 'application/json', 'x-daex-device-token': PC_TOKEN },
    payload: {
      teamId: 'team-a',
      agentId: 'agent-dsh',
      agentKind: 'gemini',
      nativeThreadId: 'native-unknown',
    },
  });
  assert.equal(unknown.statusCode, 400, unknown.body);
  assert.throws(
    () =>
      cloudBridgeAgentKind({
        ...loadCloudBridgeAgent(ctx.handle, 'agent-dsh'),
        adapterType: 'desktop',
      }),
    /desktop/,
  );
  assert.throws(
    () =>
      cloudBridgeAgentKind({
        ...loadCloudBridgeAgent(ctx.handle, 'agent-dsh'),
        adapterType: 'gemini',
      }),
    /暂不支持/,
  );
});

test('TAN-11182：startCloudBridge 轮询领取并执行回合，停止后不再接单', async (t) => {
  const ctx = await setup(t);
  const adapter = ADAPTERS[0]!;
  const bridge = bridgeClient(ctx, adapter.agentId, adapter.kind, 'loop-bind');
  const bound = await bridge.bindThread({
    teamId: 'team-a',
    agentKind: 'dsh',
    nativeThreadId: 'native-dsh-loop',
  });
  activateLease(ctx);
  const state: FakeState = { mode: 'stream', prompts: [], sessions: [], prepares: 0 };
  const stop = startCloudBridge({
    db: ctx.handle,
    env: {
      DAEX_CHAT_CLOUD_URL: ctx.base,
      DAEX_CHAT_DEVICE_TOKEN: PC_TOKEN,
      DAEX_CHAT_TEAM_ID: 'team-a',
      DAEX_CHAT_AGENT_ID: adapter.agentId,
      DAEX_CHAT_CWD: process.cwd(),
    },
    warn: () => undefined,
    providerFactory: () => fakeProvider(ctx, 'dsh', state),
    pollIntervalMs: 50,
    cancelPollMs: 0,
    claimId: 'loop-claim',
  });
  try {
    // 首个 claim 会触发进程启动前的孤儿租约回收；恢复后再发手机消息。
    await new Promise((resolve) => setTimeout(resolve, 150));
    activateLease(ctx);
    const turn = await phoneSend(ctx, bound.thread.id, 'loop-1', '轮询执行问题');
    assert.equal(await waitForTurnStatus(ctx, turn.id, 'completed'), 'completed');
    assert.deepEqual(state.prompts, ['轮询执行问题']);
    const detail = await readThread(ctx, bound.thread.id);
    assert.equal(detail.messages.filter((message) => message.role === 'assistant')[0]?.content, '第一段第二段');
    assert.equal(deltaCount(ctx, turn.id), 2);
  } finally {
    stop();
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await bridge.claim(10, 'team-a')).items.length, 0);
  assert.equal(state.prompts.length, 1);
});

test('TAN-11182：云桥配置只接受本机绝对目录并剥离云端凭据', () => {
  const base = {
    DAEX_CHAT_CLOUD_URL: 'http://127.0.0.1:5181',
    DAEX_CHAT_DEVICE_TOKEN: 'device-token',
    DAEX_CHAT_TEAM_ID: 'team-a',
    DAEX_CHAT_AGENT_ID: 'agent-dsh',
    DAEX_CHAT_CWD: process.cwd(),
  };
  const config = readCloudBridgeConfig(base);
  assert.ok(config);
  assert.equal(config.cwd, process.cwd());
  assert.throws(
    () => readCloudBridgeConfig({ ...base, DAEX_CHAT_CLOUD_URL: 'http://example.com' }),
    /HTTPS/,
  );
  assert.throws(
    () => readCloudBridgeConfig({ ...base, DAEX_CHAT_CWD: 'relative/path' }),
    /绝对目录/,
  );
  assert.throws(() => readCloudBridgeConfig({ ...base, DAEX_CHAT_DEVICE_TOKEN: '' }), /配置不完整/);
  assert.equal(readCloudBridgeConfig({}), null);
  const child = cloudBridgeChildEnv({ ...base, ARK_API_KEY: 'keep-me' });
  assert.equal(child['DAEX_CHAT_DEVICE_TOKEN'], undefined);
  assert.equal(child['DAEX_CHAT_CLOUD_URL'], undefined);
  assert.equal(child['ARK_API_KEY'], 'keep-me');
});
