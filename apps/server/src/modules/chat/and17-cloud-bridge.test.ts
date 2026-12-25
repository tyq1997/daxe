/**
 * AND-17 验收：PC 原会话桥接、双向三轮与执行回环防护。
 *
 * 覆盖：
 * - DSH 与 WorkBuddy 两种智能体分别把本机原生线程映射到独立云端会话；
 * - PC 本地发送上行三轮、手机发送三轮，均在同一会话内完成；
 * - 仅目标电脑可领取/上报；增量、最终结果与游标一致；
 * - 断线重放命中同一线程/同一回合，running 回合只 resume，不重新执行；
 * - 手机发起的回合回显（cloudTurnId/同 clientMessageId）被跳过，不形成回环；
 * - 系统提示、工具原始输出等额外字段被严格拒绝，消息表只存 user/assistant。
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
  type CloudBridgeClaimItem,
  type CloudBridgeRunner,
} from './cloud-bridge-client.ts';

const AUTH = 'and17-token';
const SECRET = 'd'.repeat(48);
const PASSWORD = 'password-123';
const NOW = Date.UTC(2026, 11, 22, 0, 0, 0);
const NOW_ISO = new Date(NOW).toISOString();
const PC_TOKEN = 'pc-a-device-token';
const PC_B_TOKEN = 'pc-b-device-token';

interface Ctx {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  dir: string;
  base: string;
  phoneToken: string;
  userId: string;
}

async function setup(t: TestContext): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-and17-'));
  const dbPath = join(dir, 'and17.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const sql = handle.sqlite;
  sql
    .prepare(
      "INSERT INTO teams (id,name,key,created_at,updated_at,version) VALUES ('team-a','A','TA',?,?,1),('team-b','B','TB',?,?,1)",
    )
    .run(NOW_ISO, NOW_ISO, NOW_ISO, NOW_ISO);

  const auth = new AuthService(handle, { secret: SECRET });
  const users: Record<string, string> = {};
  for (const [name, team, role] of [
    ['alice', 'team-a', 'owner'],
    ['bob', 'team-b', 'owner'],
    ['viewer', 'team-a', 'viewer'],
  ] as const) {
    const registered = await auth.register({
      email: `${name}@and17.example.com`,
      password: PASSWORD,
      name,
    });
    users[name] = registered.user.id;
    sql.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(registered.user.id);
    sql
      .prepare(
        'INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)',
      )
      .run(team, registered.user.id, role, NOW_ISO, NOW_ISO);
  }

  const login = (email: string, deviceId: string) =>
    auth.login({ email, password: PASSWORD, context: { deviceId } });
  const phone = await login('alice@and17.example.com', 'phone-install-1');

  const insertDevice = sql.prepare(
    `INSERT INTO devices
       (id,name,public_key,fingerprint,token_hash,status,owner_id,team_id,paired_at,last_seen_at,created_at)
     VALUES (?,?,?,?,?,'online',?,?,?,?,?)`,
  );
  insertDevice.run(
    'pc-a',
    'Alice 的 PC',
    'public-key-a-0123456789abcdef',
    'fp-a',
    createHash('sha256').update(PC_TOKEN).digest('hex'),
    users['alice'],
    'team-a',
    NOW_ISO,
    NOW_ISO,
    NOW_ISO,
  );
  insertDevice.run(
    'pc-b',
    'Bob 的 PC',
    'public-key-b-0123456789abcdef',
    'fp-b',
    createHash('sha256').update(PC_B_TOKEN).digest('hex'),
    users['bob'],
    'team-b',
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
      users['alice'],
      'team-a',
      NOW_ISO,
      NOW_ISO,
      new Date(NOW + 120_000).toISOString(),
      NOW_ISO,
      NOW_ISO,
    );
  sql
    .prepare(
      `INSERT INTO device_leases
         (device_id,connection_id,owner_id,team_id,state,connected_at,last_heartbeat_at,expires_at,created_at,updated_at)
       VALUES ('pc-b','conn-b',?,?, 'connected',?,?,?,?,?)`,
    )
    .run(
      users['bob'],
      'team-b',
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
  insertAgent.run(
    'agent-dsh',
    users['alice'],
    'DSH Desktop',
    'dsh',
    'pc-a',
    'team-a',
    'connected',
    'connected',
    'deepseek-v4.1-flash',
    NOW_ISO,
    NOW_ISO,
  );
  insertAgent.run(
    'agent-wb',
    users['alice'],
    'WorkBuddy',
    'workbuddy',
    'pc-a',
    'team-a',
    'connected',
    'connected',
    'hy4-flash',
    NOW_ISO,
    NOW_ISO,
  );
  insertAgent.run(
    'agent-b',
    users['bob'],
    'Bob DSH',
    'dsh',
    'pc-b',
    'team-b',
    'connected',
    'connected',
    'deepseek-v4.1-flash',
    NOW_ISO,
    NOW_ISO,
  );

  const insertCapability = sql.prepare(
    `INSERT INTO device_agent_capabilities
       (device_id,kind,agent_id,owner_id,team_id,installed,login,models_json,concurrency,
        status,connection_state,observed_at,last_heartbeat_at,created_at,updated_at)
     VALUES (?,?,?,?,?,1,'logged-in','["deepseek-v4.1-flash"]',2,?,?,?,?,?,?)`,
  );
  for (const [device, kind, agent, owner, team] of [
    ['pc-a', 'dsh', 'agent-dsh', users['alice'], 'team-a'],
    ['pc-a', 'workbuddy', 'agent-wb', users['alice'], 'team-a'],
    ['pc-b', 'dsh', 'agent-b', users['bob'], 'team-b'],
  ] as const) {
    insertCapability.run(
      device,
      kind,
      agent,
      owner,
      team,
      'ok',
      'connected',
      NOW_ISO,
      NOW_ISO,
      NOW_ISO,
      NOW_ISO,
    );
  }

  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: process.env['AND17_LOG'] ?? 'silent',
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
    userId: users['alice']!,
  };
}

function bridgeHeaders(token = PC_TOKEN): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-daex-device-token': token,
  };
}

function phoneHeaders(ctx: Ctx): Record<string, string> {
  return {
    authorization: `Bearer ${ctx.phoneToken}`,
    'content-type': 'application/json',
    'x-daex-device-id': 'phone-install-1',
  };
}

async function bridgePost(
  ctx: Ctx,
  url: string,
  payload: Record<string, unknown>,
  token = PC_TOKEN,
) {
  return ctx.app.inject({
    method: 'POST',
    url,
    headers: bridgeHeaders(token),
    payload,
  });
}

async function bind(
  ctx: Ctx,
  input: {
    agentId: string;
    agentKind: 'dsh' | 'workbuddy';
    nativeThreadId: string;
    threadId?: string;
    clientThreadId?: string;
    title?: string;
  },
): Promise<{ thread: { id: string }; native: { nativeThreadId: string; threadId: string } }> {
  const response = await bridgePost(ctx, '/api/chat/cloud/bridge/threads', {
    teamId: 'team-a',
    ...input,
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json() as {
    thread: { id: string };
    native: { nativeThreadId: string; threadId: string };
  };
}

async function phoneThread(
  ctx: Ctx,
  input: { clientThreadId: string; targetDeviceId: string; agentId: string; title: string },
): Promise<string> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/chat/cloud/threads',
    headers: phoneHeaders(ctx),
    payload: { teamId: 'team-a', ...input },
  });
  assert.equal(response.statusCode, 201, response.body);
  return (response.json() as { thread: { id: string } }).thread.id;
}

async function phoneSend(ctx: Ctx, threadId: string, clientMessageId: string, prompt: string) {
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/chat/cloud/threads/${threadId}/turns`,
    headers: phoneHeaders(ctx),
    payload: { clientMessageId, prompt, model: 'deepseek-v4.1-flash' },
  });
  assert.equal(response.statusCode, 202, response.body);
  return (response.json() as { turn: { id: string; seq: number } }).turn;
}

async function readThread(ctx: Ctx, threadId: string) {
  const response = await ctx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${threadId}`,
    headers: phoneHeaders(ctx),
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as {
    thread: { id: string; lastSeq: number };
    messages: Array<{ role: string; content: string; turnId: string | null }>;
    turns: Array<{ id: string; status: string; clientMessageId: string }>;
    cursor: number;
  };
}

function client(ctx: Ctx, agentId: string, agentKind: 'dsh' | 'workbuddy', claimId: string) {
  return new CloudChatBridgeClient({
    baseUrl: ctx.base,
    deviceToken: PC_TOKEN,
    agentId,
    agentKind,
    claimId,
  });
}

/** App 首次取 DeviceService 时会清理进程启动前的孤儿租约；测试在桥接首次访问后恢复在线租约。 */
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

interface RunnerState {
  executions: string[];
  resumes: string[];
}

function runnerFor(state: RunnerState, prefix: string): CloudBridgeRunner {
  return {
    async run({ item, onDelta }) {
      state.executions.push(item.turn.id);
      await onDelta(`${prefix} 增量一`);
      await onDelta(`${prefix} 增量二`);
      return { content: `${prefix} 对 ${item.prompt} 的最终回复` };
    },
    async resume({ item }) {
      state.resumes.push(item.turn.id);
      return { content: `${prefix} 续接 ${item.prompt}` };
    },
  };
}

async function claimWithClient(
  bridge: CloudChatBridgeClient,
): Promise<{ item: CloudBridgeClaimItem; items: CloudBridgeClaimItem[] }> {
  const result = await bridge.claim(10);
  assert.equal(result.items.length, 1, JSON.stringify(result));
  const item = result.items[0]!;
  assert.equal(item.nativeThreadId !== null, true, '领取前必须先绑定本机原线程');
  return { item, items: result.items };
}

test('AND-17：DSH/WorkBuddy 映射幂等，PC 本地三轮上行且重放不重开线程', async (t) => {
  const ctx = await setup(t);

  const dsh = await bind(ctx, {
    agentId: 'agent-dsh',
    agentKind: 'dsh',
    nativeThreadId: 'native-dsh-thread-1',
    clientThreadId: 'local-dsh-thread-1',
    title: 'DSH 原会话',
  });
  const dshAgain = await bridgePost(ctx, '/api/chat/cloud/bridge/threads', {
    teamId: 'team-a',
    agentId: 'agent-dsh',
    agentKind: 'dsh',
    nativeThreadId: 'native-dsh-thread-1',
    clientThreadId: 'local-dsh-thread-1',
    title: 'DSH 原会话',
  });
  assert.equal(dshAgain.statusCode, 200, dshAgain.body);
  assert.equal(
    (dshAgain.json() as { thread: { id: string }; created: boolean }).thread.id,
    dsh.thread.id,
  );
  assert.equal((dshAgain.json() as { created: boolean }).created, false);

  const wb = await bind(ctx, {
    agentId: 'agent-wb',
    agentKind: 'workbuddy',
    nativeThreadId: 'native-wb-thread-1',
    clientThreadId: 'local-wb-thread-1',
    title: 'WorkBuddy 原会话',
  });
  activateLease(ctx);
  assert.notEqual(wb.thread.id, dsh.thread.id);

  // 两种智能体各自三轮 PC 本地发送（user + assistant 成对上行）。
  for (const [round, bridge, thread, prefix] of [
    [1, client(ctx, 'agent-dsh', 'dsh', 'bind-dsh'), dsh, 'DSH'],
    [2, client(ctx, 'agent-dsh', 'dsh', 'bind-dsh'), dsh, 'DSH'],
    [3, client(ctx, 'agent-dsh', 'dsh', 'bind-dsh'), dsh, 'DSH'],
  ] as const) {
    const result = await bridge.sync(thread.thread.id, 'native-dsh-thread-1', [
      {
        clientMessageId: `dsh-local-${round}`,
        prompt: `${prefix} 本地问题 ${round}`,
        reply: `${prefix} 本地回答 ${round}`,
      },
    ]);
    assert.equal(result.accepted, 1);
  }
  {
    const bridge = client(ctx, 'agent-wb', 'workbuddy', 'bind-wb');
    for (const round of [1, 2, 3]) {
      const result = await bridge.sync(wb.thread.id, 'native-wb-thread-1', [
        {
          clientMessageId: `wb-local-${round}`,
          prompt: `WorkBuddy 本地问题 ${round}`,
          reply: `WorkBuddy 本地回答 ${round}`,
        },
      ]);
      assert.equal(result.accepted, 1);
    }
  }

  // 重复同步同一批本地消息：duplicate，不新增回合/消息/线程。
  const replay = await client(ctx, 'agent-dsh', 'dsh', 'bind-dsh').sync(
    dsh.thread.id,
    'native-dsh-thread-1',
    [1, 2, 3].map((round) => ({
      clientMessageId: `dsh-local-${round}`,
      prompt: `DSH 本地问题 ${round}`,
      reply: `DSH 本地回答 ${round}`,
    })),
  );
  assert.equal(replay.accepted, 0);
  assert.equal(replay.duplicates, 3);
  assert.equal(replay.skipped, 0);

  const dshDetail = await readThread(ctx, dsh.thread.id);
  assert.equal(dshDetail.messages.length, 6);
  assert.equal(dshDetail.turns.length, 3);
  assert.ok(dshDetail.turns.every((turn) => turn.status === 'completed'));
  assert.equal(dshDetail.messages.filter((message) => message.role === 'assistant').length, 3);
  const roles = ctx.handle.sqlite
    .prepare('SELECT DISTINCT role FROM chat_cloud_messages ORDER BY role')
    .all() as Array<{ role: string }>;
  assert.deepEqual(
    roles.map((row) => row.role),
    ['assistant', 'user'],
  );
  assert.equal(
    (
      ctx.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM chat_cloud_threads').get() as {
        n: number;
      }
    ).n,
    2,
  );
  assert.equal(
    (
      ctx.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM chat_cloud_native_threads').get() as {
        n: number;
      }
    ).n,
    2,
  );

  // PC 本地进行中的回合属于本机来源，不能被桥接 claim 当成待执行任务，否则会回环重跑。
  const pendingLocal = await client(ctx, 'agent-dsh', 'dsh', 'bind-dsh').sync(
    dsh.thread.id,
    'native-dsh-thread-1',
    [{ clientMessageId: 'dsh-local-pending', prompt: '本地进行中的问题' }],
  );
  assert.equal(pendingLocal.accepted, 1);
  const claimedLocal = await client(ctx, 'agent-dsh', 'dsh', 'bind-dsh').claim(10);
  assert.equal(claimedLocal.items.length, 0);
});

test('AND-17：手机三轮只在目标电脑执行，回传增量与结果，断线 resume 不重复执行', async (t) => {
  const ctx = await setup(t);
  const dsh = await bind(ctx, {
    agentId: 'agent-dsh',
    agentKind: 'dsh',
    nativeThreadId: 'native-dsh-thread-1',
    clientThreadId: 'local-dsh-thread-1',
    title: 'DSH 原会话',
  });
  const wb = await bind(ctx, {
    agentId: 'agent-wb',
    agentKind: 'workbuddy',
    nativeThreadId: 'native-wb-thread-1',
    clientThreadId: 'local-wb-thread-1',
    title: 'WorkBuddy 原会话',
  });
  activateLease(ctx);

  const dshState: RunnerState = { executions: [], resumes: [] };
  const wbState: RunnerState = { executions: [], resumes: [] };
  for (const [bridge, thread, agent, state, prefix] of [
    [client(ctx, 'agent-dsh', 'dsh', 'claim-dsh'), dsh, 'agent-dsh', dshState, 'DSH'],
    [client(ctx, 'agent-wb', 'workbuddy', 'claim-wb'), wb, 'agent-wb', wbState, 'WB'],
  ] as const) {
    for (const round of [1, 2, 3]) {
      await phoneSend(
        ctx,
        thread.thread.id,
        `${agent}-phone-${round}`,
        `${prefix} 手机问题 ${round}`,
      );
      const { items } = await claimWithClient(bridge);
      assert.equal(items[0]!.agentId, agent);
      assert.equal(items[0]!.threadId, thread.thread.id);
      assert.equal(items[0]!.resume, false);
      const summary = await runClaimedTurns(
        bridge,
        { items, claimExpiresAt: '', nextPollMs: 0 },
        runnerFor(state, prefix),
      );
      assert.deepEqual(summary, { executed: 1, resumed: 0, failed: 0 });
      const after = await bridge.claim(10);
      assert.equal(after.items.length, 0, '终态回合不能再次被领取');
    }
  }
  assert.equal(dshState.executions.length, 3);
  assert.equal(wbState.executions.length, 3);

  const dshDetail = await readThread(ctx, dsh.thread.id);
  assert.equal(dshDetail.turns.length, 3);
  assert.ok(dshDetail.turns.every((turn) => turn.status === 'completed'));
  assert.equal(dshDetail.messages.filter((message) => message.role === 'assistant').length, 3);
  const deltaCount = (
    ctx.handle.sqlite
      .prepare("SELECT COUNT(*) AS n FROM chat_cloud_events WHERE type = 'turn.delta'")
      .get() as { n: number }
  ).n;
  assert.equal(deltaCount, 12);

  // 匿名化 ID 对照：只暴露本机原生线程、云端会话与回合，不含账号/设备 token。
  const idMap = ctx.handle.sqlite
    .prepare(
      `SELECT n.agent_kind AS agentKind, n.native_thread_id AS nativeThreadId,
              n.thread_id AS threadId, t.id AS turnId, t.client_message_id AS clientMessageId
         FROM chat_cloud_native_threads n
         JOIN chat_cloud_turns t ON t.thread_id = n.thread_id
        ORDER BY n.agent_kind, t.created_at`,
    )
    .all() as Array<Record<string, string>>;
  t.diagnostic(`AND-17 匿名 ID 对照 ${JSON.stringify(idMap)}`);

  // 另一个账号的设备不能领取/冒充上报 Alice 的回合。
  const intruder = await bridgePost(
    ctx,
    '/api/chat/cloud/bridge/claim',
    { agentId: 'agent-b', claimId: 'intruder' },
    PC_B_TOKEN,
  );
  assert.equal(intruder.statusCode, 200, intruder.body);
  assert.equal((intruder.json() as { items: unknown[] }).items.length, 0);

  // 断线场景：手机新发一轮，PC 只上报 running + 第一段增量后断开。
  const breakTurn = await phoneSend(ctx, dsh.thread.id, 'dsh-phone-break', 'DSH 断线问题');
  const bridge = client(ctx, 'agent-dsh', 'dsh', 'claim-break');
  const claimed = await claimWithClient(bridge);
  assert.equal(claimed.item.turn.id, breakTurn.id);
  await bridge.running(breakTurn.id, 'native-dsh-thread-1');
  await bridge.delta(breakTurn.id, 'native-dsh-thread-1', '断线前的增量', 0);

  // 另一个 claim 实例在租约内领不到同一回合。
  const other = client(ctx, 'agent-dsh', 'dsh', 'claim-other');
  const otherClaim = await other.claim(10);
  assert.equal(otherClaim.items.length, 0, '同一回合只能有一个领取租约');

  // 同一个 claimId 重连：只返回 resume，不重新触发 run。
  const resumed = await bridge.claim(10);
  assert.equal(resumed.items.length, 1);
  assert.equal(resumed.items[0]!.resume, true);
  const summary = await runClaimedTurns(bridge, resumed, runnerFor(dshState, 'DSH'));
  assert.equal(summary.executed, 0);
  assert.equal(summary.resumed, 1);
  assert.equal(dshState.executions.length, 3, '断线重放不能重复执行原生模型');
  assert.equal(dshState.resumes.length, 1);

  const afterBreak = await bridge.claim(10);
  assert.equal(afterBreak.items.length, 0);
  const finalDetail = await readThread(ctx, dsh.thread.id);
  const breakFinal = finalDetail.messages.filter(
    (message) => message.role === 'assistant' && message.content.includes('续接'),
  );
  assert.equal(breakFinal.length, 1);

  // 再次绑定同一原生线程仍回同一云端会话，线程数不变。
  const rebind = await bridgePost(ctx, '/api/chat/cloud/bridge/threads', {
    teamId: 'team-a',
    agentId: 'agent-dsh',
    agentKind: 'dsh',
    nativeThreadId: 'native-dsh-thread-1',
  });
  assert.equal(rebind.statusCode, 200, rebind.body);
  assert.equal((rebind.json() as { thread: { id: string } }).thread.id, dsh.thread.id);
  assert.equal(
    (
      ctx.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM chat_cloud_threads').get() as {
        n: number;
      }
    ).n,
    2,
  );
});

test('AND-25：手机首发自动绑定，后续回合沿用同一个原线程', async (t) => {
  const ctx = await setup(t);
  const threadId = await phoneThread(ctx, {
    clientThreadId: 'mobile-first', targetDeviceId: 'pc-a', agentId: 'agent-dsh', title: '手机首发',
  });
  const bridge = client(ctx, 'agent-dsh', 'dsh', 'mobile-worker');
  let created = 0;
  const runner: CloudBridgeRunner = {
    async createThread() {
      created++;
      return { teamId: 'team-a', nativeThreadId: 'dsh-mobile-thread' };
    },
    async run({ nativeThreadId, item }) {
      assert.equal(nativeThreadId, 'dsh-mobile-thread');
      return { content: '收到 ' + item.prompt };
    },
  };
  for (const id of ['first', 'next']) {
    await phoneSend(ctx, threadId, 'mobile-' + id, id);
    await assert.rejects(bridge.claim(1, 'not-a-member'), /团队/);
    const claimed = await bridge.claim(1, 'team-a');
    activateLease(ctx);
    const result = await runClaimedTurns(bridge, claimed, runner);
    assert.equal(result.executed, 1);
  }
  assert.equal(created, 1);
  assert.deepEqual((await readThread(ctx, threadId)).turns.map(x => x.status), ['completed', 'completed']);
});

test('AND-17：手机先发起时挂接原线程；未绑定拒绝执行，换原生线程被拒绝', async (t) => {
  const ctx = await setup(t);
  const threadId = await phoneThread(ctx, {
    clientThreadId: 'phone-first-thread',
    targetDeviceId: 'pc-a',
    agentId: 'agent-dsh',
    title: '手机先发起',
  });
  const turn = await phoneSend(ctx, threadId, 'phone-first-1', '手机发起的问题');
  const bridge = client(ctx, 'agent-dsh', 'dsh', 'claim-phone-first');

  // 尚未绑定：可以领取到待执行回合，但上报 running 被明确拒绝。
  const unbound = await bridge.claim(10);
  assert.equal(unbound.items.length, 1);
  assert.equal(unbound.items[0]!.nativeThreadId, null);
  const rejected = await bridgePost(ctx, `/api/chat/cloud/bridge/turns/${turn.id}/running`, {
    agentId: 'agent-dsh',
    nativeThreadId: 'native-dsh-thread-1',
  });
  assert.equal(rejected.statusCode, 409, rejected.body);
  assert.equal(
    (rejected.json() as { error: { details?: { code?: string } } }).error.details?.code,
    'NATIVE_THREAD_NOT_BOUND',
  );

  // 挂接到手机已创建的同一云端会话，而不是新建线程。
  const attached = await bridgePost(ctx, '/api/chat/cloud/bridge/threads', {
    teamId: 'team-a',
    agentId: 'agent-dsh',
    agentKind: 'dsh',
    nativeThreadId: 'native-dsh-thread-1',
    threadId,
  });
  assert.equal(attached.statusCode, 200, attached.body);
  assert.equal((attached.json() as { thread: { id: string } }).thread.id, threadId);
  assert.equal((attached.json() as { created: boolean }).created, false);

  const rebound = await bridge.claim(10);
  assert.equal(rebound.items[0]!.nativeThreadId, 'native-dsh-thread-1');
  const summary = await runClaimedTurns(
    bridge,
    rebound,
    runnerFor({ executions: [], resumes: [] }, 'DSH'),
  );
  assert.equal(summary.executed, 1);
  const detail = await readThread(ctx, threadId);
  assert.equal(detail.turns[0]!.status, 'completed');

  // 同一会话换一条原生线程会被拒绝，防止重开线程。
  const switchThread = await bridgePost(ctx, '/api/chat/cloud/bridge/threads', {
    teamId: 'team-a',
    agentId: 'agent-dsh',
    agentKind: 'dsh',
    nativeThreadId: 'native-dsh-thread-2',
    threadId,
  });
  assert.equal(switchThread.statusCode, 409, switchThread.body);
  assert.equal(
    (switchThread.json() as { error: { details?: { code?: string } } }).error.details?.code,
    'NATIVE_THREAD_ALREADY_BOUND',
  );
});

test('AND-17：回环与隐私边界，设备鉴权拒绝手机/他人电脑冒充', async (t) => {
  const ctx = await setup(t);
  const threadId = await phoneThread(ctx, {
    clientThreadId: 'privacy-thread',
    targetDeviceId: 'pc-a',
    agentId: 'agent-dsh',
    title: '隐私边界',
  });
  const bridge = client(ctx, 'agent-dsh', 'dsh', 'claim-privacy');
  const before = {
    turns: (
      ctx.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM chat_cloud_turns').get() as { n: number }
    ).n,
    messages: (
      ctx.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM chat_cloud_messages').get() as {
        n: number;
      }
    ).n,
  };

  const bindThread = await bridge.bindThread({
    teamId: 'team-a',
    agentKind: 'dsh',
    nativeThreadId: 'native-privacy-thread',
    threadId,
  });
  assert.equal(bindThread.thread.id, threadId);
  activateLease(ctx);

  // PC 客户端边界：system/tool 历史不会进入 sync 请求。
  const safeTurns = toSyncTurns([
    { id: 'sys-1', role: 'system', content: 'SECRET SYSTEM PROMPT' },
    { id: 'tool-1', role: 'tool', content: 'RAW TOOL OUTPUT' },
    { id: 'user-1', role: 'user', content: '可见问题' },
    { id: 'assistant-1', role: 'assistant', content: '可见回答' },
  ]);
  assert.deepEqual(safeTurns, [
    {
      clientMessageId: 'user-1',
      prompt: '可见问题',
      reply: '可见回答',
      replyId: 'assistant-1',
    },
  ]);
  const wrongAgentSync = await bridgePost(ctx, '/api/chat/cloud/bridge/sync', {
    agentId: 'agent-wb',
    threadId,
    nativeThreadId: 'native-privacy-thread',
    turns: [{ clientMessageId: 'wrong-agent', prompt: '不应写入' }],
  });
  assert.equal(wrongAgentSync.statusCode, 403, wrongAgentSync.body);

  // 严格拒绝系统提示、工具原始输出等额外字段。
  for (const extra of [
    { systemPrompt: 'SECRET SYSTEM PROMPT' },
    { toolOutput: 'RAW TOOL OUTPUT' },
    { role: 'system' },
  ]) {
    const response = await bridgePost(ctx, '/api/chat/cloud/bridge/sync', {
      agentId: 'agent-dsh',
      threadId,
      nativeThreadId: 'native-privacy-thread',
      turns: [
        {
          clientMessageId: `privacy-${Object.keys(extra)[0]}`,
          prompt: '正常问题',
          ...extra,
        },
      ],
    });
    assert.equal(response.statusCode, 400, response.body);
  }
  assert.equal(
    (
      ctx.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM chat_cloud_messages').get() as {
        n: number;
      }
    ).n,
    before.messages,
  );

  // 云端回合回显：带 cloudTurnId 只跳过，不创建新回合。
  const cloudTurn = await phoneSend(ctx, threadId, 'privacy-cloud-1', '手机发的原始问题');
  const echo = await bridgePost(ctx, '/api/chat/cloud/bridge/sync', {
    agentId: 'agent-dsh',
    threadId,
    nativeThreadId: 'native-privacy-thread',
    turns: [
      {
        clientMessageId: 'local-echo-1',
        prompt: '手机发的原始问题',
        cloudTurnId: cloudTurn.id,
      },
    ],
  });
  assert.equal(echo.statusCode, 200, echo.body);
  assert.equal((echo.json() as { skipped: number }).skipped, 1);
  assert.equal(
    (
      ctx.handle.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM chat_cloud_turns WHERE client_message_id = 'local-echo-1'",
        )
        .get() as { n: number }
    ).n,
    0,
  );

  // 同一 clientMessageId 已存在且来源是手机：本机回显被跳过。
  const sameId = await bridgePost(ctx, '/api/chat/cloud/bridge/sync', {
    agentId: 'agent-dsh',
    threadId,
    nativeThreadId: 'native-privacy-thread',
    turns: [{ clientMessageId: 'privacy-cloud-1', prompt: '手机发的原始问题' }],
  });
  assert.equal(sameId.statusCode, 200, sameId.body);
  assert.equal((sameId.json() as { skipped: number }).skipped, 1);
  assert.equal(
    (
      ctx.handle.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM chat_cloud_turns WHERE client_message_id = 'privacy-cloud-1'",
        )
        .get() as { n: number }
    ).n,
    1,
  );

  // 缺设备凭据 / 他人电脑 / 错误智能体都被拒绝。
  const noToken = await ctx.app.inject({
    method: 'POST',
    url: '/api/chat/cloud/bridge/threads',
    headers: { 'content-type': 'application/json' },
    payload: {
      teamId: 'team-a',
      agentId: 'agent-dsh',
      agentKind: 'dsh',
      nativeThreadId: 'native-x',
    },
  });
  assert.equal(noToken.statusCode, 401, noToken.body);

  const wrongDevice = await bridgePost(
    ctx,
    '/api/chat/cloud/bridge/threads',
    {
      teamId: 'team-a',
      agentId: 'agent-dsh',
      agentKind: 'dsh',
      nativeThreadId: 'native-x',
    },
    PC_B_TOKEN,
  );
  assert.equal(wrongDevice.statusCode, 403, wrongDevice.body);

  const wrongAgent = await bridgePost(ctx, '/api/chat/cloud/bridge/threads', {
    teamId: 'team-a',
    agentId: 'agent-b',
    agentKind: 'dsh',
    nativeThreadId: 'native-x',
  });
  assert.equal(wrongAgent.statusCode, 403, wrongAgent.body);
});

test('关联设备只上传人工会话，分页按时间合并，手机回声与每天重扫均不会重复', async t => {
  const ctx = await setup(t);
  const { ManualDirectory } = await import('./manual-directory.ts');
  const bridge = client(ctx, 'agent-dsh', 'dsh', 'directory');
  const session = { id: 'manual', title: '手工会话', cwd: '/fixture', updatedAt: NOW_ISO };
  let damaged = true;
  const provider: import('./native-sessions.ts').ChatProvider = {
    mode: 'native', canCreate: true, detail: 'test',
    async list() { return [session, { ...session, id: 'automatic', title: 'Daxe 事项 TAN-123' }]; },
    async read(id, cursor) {
      assert.equal(id, 'manual');
      // A long answer can straddle two pages, including the user/assistant boundary.
      const message = (id: string, role: 'assistant' | 'user', content: string) =>
        ({ id, role, content, status: 'done' as const, createdAt: NOW_ISO });
      return { session, busy: false, ...(damaged && cursor ? { historyWarning: '压缩块校验失败' } : {}), ...(!cursor ? { historyCursor: 'older' } : {}), messages: cursor ? [
        message('u-pc', 'user', '电脑端问题'),
      ] : [
        message('a-pc', 'assistant', '电脑端回答'),
        message('u-phone', 'user', '手机端问题'),
        message('a-phone', 'assistant', '手机端回答'),
      ] };
    },
    async send() { assert.fail('同步不能发起新回合'); },
  };
  const mirror = new ManualDirectory(ctx.handle, 'agent-dsh', 'team-a', provider, bridge, new AbortController().signal);
  mirror.rememberPhone('manual', 'turn-phone', '手机端问题');
  const bind = bridge.bindThread.bind(bridge);
  const sync = bridge.sync.bind(bridge);
  let uploads = 0;
  bridge.sync = (...args) => { uploads++; return sync(...args); };
  let attempts = 0;
  bridge.bindThread = async input => {
    if (++attempts === 1) throw { status: 429, retryAfterMs: 25_000 };
    return bind(input);
  };
  const now = Date.now();
  await mirror.tick(now - 10_000);
  assert.equal(attempts, 0, '跨页存在损坏记录时不拼接上传');
  assert.equal(ctx.handle.sqlite.prepare('SELECT * FROM desktop_chat_stage').get(), undefined);
  damaged = false;
  session.title = '已恢复的手工会话';
  await mirror.tick(now);
  await mirror.tick(now + 10_000);
  assert.equal(attempts, 1);
  await mirror.tick(now + 25_000);
  assert.equal(attempts, 2);
  await mirror.tick(now + 86_400_000);
  assert.equal(uploads, 1, '重扫时不再传输已确认的历史正文');
  assert.equal(ctx.handle.sqlite.prepare('SELECT * FROM desktop_chat_stage').get(), undefined);
  const rows = ctx.handle.sqlite.prepare('SELECT id FROM chat_cloud_threads').all() as { id: string }[];
  assert.equal(rows.length, 1);
  const stamp = ctx.handle.sqlite.prepare('SELECT updated_at AS value FROM chat_cloud_threads').get() as {value: string};
  assert.equal(stamp.value, new Date(NOW_ISO).toISOString());
  const history = await readThread(ctx, rows[0]!.id);
  assert.deepEqual(history.messages.map(m => m.content), ['电脑端问题', '电脑端回答']);
  const list = async () => (await ctx.app.inject({ method: 'GET', url: '/api/chat/cloud/threads?teamId=team-a',
    headers: phoneHeaders(ctx) })).json().directorySize;
  assert.equal(await list(), 1);
  ctx.handle.sqlite.prepare(`INSERT INTO native_chat_preferences(agent_id,session_id,archived_at,updated_at)
    VALUES('agent-dsh','manual',?,?)`).run(NOW_ISO, NOW_ISO);
  await mirror.tick(Date.now() + 86_410_000);
  assert.equal(await list(), 0);
  ctx.handle.sqlite.prepare("UPDATE native_chat_preferences SET archived_at=NULL WHERE agent_id='agent-dsh'").run();
  await mirror.tick(Date.now() + 86_420_000);
  assert.equal(await list(), 1);
});

test('电脑轮巡摘要按设备和团队隔离，归档切换与撤销不创建执行配置', async t => {
  const ctx = await setup(t);
  const upload = (teamId: string) => ctx.app.inject({ method: 'POST', url: '/api/automation/patrol-desktop',
    headers: bridgeHeaders(), payload: { teamId, items: [
      { id: 'p1', name: '电脑轮巡', enabled: true, archived: false },
      { id: 'p2', name: '旧轮巡', enabled: false, archived: true },
    ] } });
  const list = async (archived: boolean) => {
    const response = await ctx.app.inject({ method: 'GET', url: '/api/automation/patrol?archived=' + archived,
      headers: { ...phoneHeaders(ctx), 'x-daex-team': 'team-a' } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().items as {name: string; desktopOnly: boolean}[];
  };
  assert.equal((await ctx.app.inject({ method: 'POST', url: '/api/automation/patrol-desktop',
    payload: { teamId: 'team-a', items: [] } })).statusCode, 401);
  assert.equal((await upload('team-b')).statusCode, 403);
  const ok = await upload('team-a');
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual((await list(false)).map(row => [row.name, row.desktopOnly]), [['电脑轮巡', true]]);
  assert.deepEqual((await list(true)).map(row => row.name), ['旧轮巡']);
  assert.equal(ctx.handle.sqlite.prepare('SELECT id FROM automation_patrol_configs').all().length, 0);
  ctx.handle.sqlite.prepare("UPDATE devices SET status='revoked' WHERE id='pc-a'").run();
  assert.deepEqual(await list(false), []);
});

test('桌面提问立即可见，增量断线重传不重复，最终回合与历史导入对齐', async t => {
  const ctx = await setup(t);
  const { ManualDirectory } = await import('./manual-directory.ts');
  const { startDesktopStream } = await import('./desktop-stream.ts');
  const bridge = client(ctx, 'agent-dsh', 'dsh', 'desktop-live');
  const session = { id: 'manual', title: '手工会话', cwd: '/fixture', updatedAt: NOW_ISO };
  const mirror = new ManualDirectory(ctx.handle, 'agent-dsh', 'team-a', {
    mode: 'native', canCreate: true, detail: 'test',
    async list() { return [session]; },
    async read() {
      return { session, busy: false, messages: [
        { id: 'native-user', role: 'user', content: '新问题', status: 'done', createdAt: NOW_ISO },
        { id: 'native-result', role: 'assistant', content: '第一段第二段', status: 'done', createdAt: NOW_ISO },
      ] };
    },
    async send() { assert.fail('不应重复执行'); },
  }, bridge, new AbortController().signal);
  const live = startDesktopStream(ctx.handle, 'agent-dsh', undefined, '新问题', NOW_ISO)!;
  const hidden = startDesktopStream(ctx.handle, 'agent-dsh', 'patrol', 'Daxe 事项 TAN-123', NOW_ISO)!;
  hidden.finish('completed');
  await mirror.flushLive();
  assert.equal(ctx.handle.sqlite.prepare('SELECT * FROM chat_cloud_threads').get(), undefined);
  live.session(session.id, session.title);
  await mirror.flushLive();
  const row = ctx.handle.sqlite.prepare('SELECT id FROM chat_cloud_threads').get() as { id: string };
  const initial = await readThread(ctx, row.id);
  assert.deepEqual(initial.messages.map(m => m.content), ['新问题']);
  assert.equal(initial.turns[0]?.status, 'running');
  assert.equal((await bridge.claim(5, 'team-a')).items.length, 0);
  const send = bridge.delta.bind(bridge);
  bridge.delta = async (...args) => {
    await send(...args);
    bridge.delta = send;
    throw new Error('ack lost');
  };
  live.update('第一段');
  await mirror.flushLive();
  live.update('第一段第二段');
  await mirror.flushLive(Date.now() + 3000);
  await mirror.flushLive(Date.now() + 4000);
  const deltas = ctx.handle.sqlite.prepare("SELECT payload_json AS p FROM chat_cloud_events WHERE type='turn.delta' ORDER BY seq").all() as {p: string}[];
  assert.deepEqual(deltas.map(d => JSON.parse(d.p).delta), ['第一段', '第二段']);
  live.finish('completed');
  await mirror.flushLive(Date.now() + 5000);
  await mirror.tick();
  const final = await readThread(ctx, row.id);
  assert.deepEqual(final.messages.map(m => m.content), ['新问题', '第一段第二段']);
  assert.equal(final.turns.length, 1);
  assert.equal(final.turns[0]?.status, 'completed');
  await bridge.sync(row.id, session.id, [{ clientMessageId: 'pc-next', prompt: '第二轮', reply: '完成' }]);
  const page = await ctx.app.inject({ method: 'GET', url: '/api/chat/cloud/threads/' + row.id + '?limit=2',
    headers: phoneHeaders(ctx) });
  assert.equal(page.json().cursor, final.cursor);
  assert.equal(page.json().turns.length, 1);
});
