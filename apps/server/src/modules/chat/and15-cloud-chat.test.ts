/**
 * AND-15 验收：云端会话持久化与发送在线校验。
 *
 * 覆盖：
 * - PC 发起线程后，同一账号手机可列出并读取；
 * - 电脑租约离线 / 智能体未连接：发送 409，消息/回合/事件/回执均不落库；
 * - 相同 clientMessageId 重发只生成一个回合，游标与 receiptId 稳定；
 * - viewer 只读，跨团队成员看不到线程；
 * - 进程重启后线程与幂等记录仍可查询。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';

const AUTH = 'and15-token';
const SECRET = 'b'.repeat(48);
const PASSWORD = 'password-123';
const NOW = Date.UTC(2026, 11, 20, 0, 0, 0);
const NOW_ISO = new Date(NOW).toISOString();

interface Ctx {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  dir: string;
  dbPath: string;
  phoneToken: string;
  pcToken: string;
  bobToken: string;
  viewerToken: string;
  userId: string;
}

async function setup(t: TestContext): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-and15-'));
  const dbPath = join(dir, 'and15.db');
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
      email: `${name}@and15.example.com`,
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
  const phone = await login('alice@and15.example.com', 'phone-install-1');
  const pc = await login('alice@and15.example.com', 'pc-a');
  const bob = await login('bob@and15.example.com', 'phone-bob');
  const viewer = await login('viewer@and15.example.com', 'phone-viewer');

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
    'token-a',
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
    'token-b',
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
    .run(users['alice'], 'team-a', NOW_ISO, NOW_ISO, new Date(NOW + 60_000).toISOString(), NOW_ISO, NOW_ISO);

  const insertAgent = sql.prepare(
    `INSERT INTO agents
       (id,owner_user_id,name,adapter_type,device_id,team_id,connection_state,health,enabled,
        model_ref,available_models,created_at,updated_at,version)
     VALUES (?,?,?,?,?,?,?,?,1,?,'[]',?,?,1)`,
  );
  insertAgent.run(
    'agent-a',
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
  insertCapability.run(
    'pc-a',
    'dsh',
    'agent-a',
    users['alice'],
    'team-a',
    'ok',
    'connected',
    NOW_ISO,
    NOW_ISO,
    NOW_ISO,
    NOW_ISO,
  );
  insertCapability.run(
    'pc-b',
    'dsh',
    'agent-b',
    users['bob'],
    'team-b',
    'ok',
    'connected',
    NOW_ISO,
    NOW_ISO,
    NOW_ISO,
    NOW_ISO,
  );

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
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
  return {
    app,
    handle,
    dir,
    dbPath,
    phoneToken: phone.tokens.accessToken,
    pcToken: pc.tokens.accessToken,
    bobToken: bob.tokens.accessToken,
    viewerToken: viewer.tokens.accessToken,
    userId: users['alice']!,
  };
}

function headers(token: string, deviceId?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    ...(deviceId ? { 'x-daex-device-id': deviceId } : {}),
  };
}

async function createThread(ctx: Ctx, token = ctx.pcToken, deviceId = 'pc-a') {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/chat/cloud/threads',
    headers: headers(token, deviceId),
    payload: {
      clientThreadId: 'local-thread-1',
      teamId: 'team-a',
      targetDeviceId: 'pc-a',
      agentId: 'agent-a',
      title: 'PC 发起的会话',
    },
  });
}

async function sendTurn(
  ctx: Ctx,
  threadId: string,
  clientMessageId: string,
  token = ctx.phoneToken,
  deviceId = 'phone-install-1',
) {
  return ctx.app.inject({
    method: 'POST',
    url: `/api/chat/cloud/threads/${threadId}/turns`,
    headers: headers(token, deviceId),
    payload: { clientMessageId, prompt: `请处理 ${clientMessageId}`, model: 'deepseek-v4.1-flash' },
  });
}

function counts(handle: DbHandle): { messages: number; turns: number; events: number; receipts: number } {
  const sql = handle.sqlite;
  return {
    messages: (sql.prepare('SELECT COUNT(*) AS n FROM chat_cloud_messages').get() as { n: number }).n,
    turns: (sql.prepare('SELECT COUNT(*) AS n FROM chat_cloud_turns').get() as { n: number }).n,
    events: (sql.prepare('SELECT COUNT(*) AS n FROM chat_cloud_events').get() as { n: number }).n,
    receipts: (sql.prepare('SELECT COUNT(*) AS n FROM chat_cloud_receipts').get() as { n: number }).n,
  };
}

test('AND-15：PC 建线程手机可查；离线拒绝不排队；clientMessageId 只生成一个回合', async (t) => {
  const ctx = await setup(t);

  // 0. 同账号设备校验：不能把线程目标指向别人的电脑，也不能用别人的设备头伪造来源。
  const foreignTarget = await ctx.app.inject({
    method: 'POST',
    url: '/api/chat/cloud/threads',
    headers: headers(ctx.pcToken, 'pc-a'),
    payload: { teamId: 'team-a', targetDeviceId: 'pc-b', agentId: 'agent-b' },
  });
  assert.equal(foreignTarget.statusCode, 403, foreignTarget.body);
  const foreignOrigin = await ctx.app.inject({
    method: 'GET',
    url: '/api/chat/cloud/threads',
    headers: headers(ctx.pcToken, 'pc-b'),
  });
  assert.equal(foreignOrigin.statusCode, 403, foreignOrigin.body);

  // 1. PC 建线程，clientThreadId 幂等。
  const created = await createThread(ctx);
  assert.equal(created.statusCode, 201, created.body);
  const thread = (created.json() as { thread: { id: string; originDeviceId: string } }).thread;
  assert.equal(thread.originDeviceId, 'pc-a');
  const again = await createThread(ctx);
  assert.equal(again.statusCode, 200, again.body);
  assert.equal((again.json() as { thread: { id: string } }).thread.id, thread.id);

  // 2. 同一账号手机（另一登录会话）能列表和读取 PC 发起的线程。
  const list = await ctx.app.inject({
    method: 'GET',
    url: '/api/chat/cloud/threads?teamId=team-a',
    headers: headers(ctx.phoneToken, 'phone-install-1'),
  });
  assert.equal(list.statusCode, 200, list.body);
  const listed = list.json() as { items: Array<{ id: string }>; nextCursor: string | null };
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0]?.id, thread.id);
  assert.equal(listed.nextCursor, null);

  const detail = await ctx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${thread.id}`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
  });
  assert.equal(detail.statusCode, 200, detail.body);

  // 3. 在线发送：202，消息/回合/待投递事件/回执各一条。
  const sent = await sendTurn(ctx, thread.id, 'cm-1');
  assert.equal(sent.statusCode, 202, sent.body);
  const sentBody = sent.json() as {
    turn: { id: string; status: string; seq: number };
    duplicate: boolean;
    cursor: number;
    receiptId: string;
  };
  assert.equal(sentBody.turn.status, 'accepted');
  assert.equal(sentBody.duplicate, false);
  assert.ok(sentBody.receiptId.startsWith('rcpt_'));
  assert.deepEqual(counts(ctx.handle), { messages: 1, turns: 1, events: 1, receipts: 1 });
  const pending = ctx.handle.sqlite
    .prepare('SELECT type, delivery_state, target_device_id AS target FROM chat_cloud_events')
    .get() as { type: string; delivery_state: string; target: string };
  assert.deepEqual(pending, {
    type: 'turn.accepted',
    delivery_state: 'pending',
    target: 'pc-a',
  });

  // 4. 同一 clientMessageId 重发：200 duplicate，同一 turn/cursor/receipt，不新增行。
  const duplicate = await sendTurn(ctx, thread.id, 'cm-1');
  assert.equal(duplicate.statusCode, 200, duplicate.body);
  const duplicateBody = duplicate.json() as {
    turn: { id: string };
    duplicate: boolean;
    cursor: number;
    receiptId: string;
  };
  assert.equal(duplicateBody.duplicate, true);
  assert.equal(duplicateBody.turn.id, sentBody.turn.id);
  assert.equal(duplicateBody.cursor, sentBody.cursor);
  assert.equal(duplicateBody.receiptId, sentBody.receiptId);
  assert.deepEqual(counts(ctx.handle), { messages: 1, turns: 1, events: 1, receipts: 1 });

  // 5. 电脑租约离线：409 DEVICE_OFFLINE，不写消息、不排队。
  ctx.handle.sqlite
    .prepare("UPDATE device_leases SET state = 'disconnected', expires_at = ? WHERE device_id = 'pc-a'")
    .run(new Date(NOW - 1_000).toISOString());
  const offline = await sendTurn(ctx, thread.id, 'cm-offline');
  assert.equal(offline.statusCode, 409, offline.body);
  assert.equal((offline.json() as { error: { code: string } }).error.code, 'DEVICE_OFFLINE');
  assert.deepEqual(counts(ctx.handle), { messages: 1, turns: 1, events: 1, receipts: 1 });
  assert.equal(
    (ctx.handle.sqlite
      .prepare("SELECT COUNT(*) AS n FROM chat_cloud_turns WHERE client_message_id = 'cm-offline'")
      .get() as { n: number }).n,
    0,
  );

  // 6. 电脑恢复在线但智能体未连接：409 AGENT_OFFLINE，仍不排队。
  ctx.handle.sqlite
    .prepare("UPDATE device_leases SET state = 'connected', expires_at = ? WHERE device_id = 'pc-a'")
    .run(new Date(NOW + 60_000).toISOString());
  ctx.handle.sqlite
    .prepare("UPDATE device_agent_capabilities SET connection_state = 'offline', status = 'timeout' WHERE device_id = 'pc-a'")
    .run();
  ctx.handle.sqlite
    .prepare("UPDATE agents SET connection_state = 'disconnected', health = 'offline' WHERE id = 'agent-a'")
    .run();
  const agentOffline = await sendTurn(ctx, thread.id, 'cm-agent-offline');
  assert.equal(agentOffline.statusCode, 409, agentOffline.body);
  assert.equal((agentOffline.json() as { error: { code: string } }).error.code, 'AGENT_OFFLINE');
  assert.deepEqual(counts(ctx.handle), { messages: 1, turns: 1, events: 1, receipts: 1 });

  // 7. 恢复在线后，同一线程可继续；游标单调递增。
  ctx.handle.sqlite
    .prepare("UPDATE device_agent_capabilities SET connection_state = 'connected', status = 'ok' WHERE device_id = 'pc-a'")
    .run();
  ctx.handle.sqlite
    .prepare("UPDATE agents SET connection_state = 'connected', health = 'connected' WHERE id = 'agent-a'")
    .run();
  const next = await sendTurn(ctx, thread.id, 'cm-2');
  assert.equal(next.statusCode, 202, next.body);
  const nextBody = next.json() as { cursor: number; turn: { seq: number } };
  assert.ok(nextBody.cursor > sentBody.cursor);

  // 8. afterSeq 补齐：只返回游标之后的内容；越界游标 410。
  const paged = await ctx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${thread.id}?afterSeq=${sentBody.cursor}`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
  });
  assert.equal(paged.statusCode, 200, paged.body);
  const pagedBody = paged.json() as { messages: Array<{ clientMessageId?: string }>; turns: unknown[]; cursor: number };
  assert.equal(pagedBody.messages.length, 1);
  assert.equal(pagedBody.turns.length, 1);
  assert.equal(pagedBody.cursor, nextBody.cursor);
  const expired = await ctx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${thread.id}?afterSeq=999`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
  });
  assert.equal(expired.statusCode, 410, expired.body);
  assert.equal((expired.json() as { error: { code: string } }).error.code, 'CURSOR_EXPIRED');

  // 9. 跨团队成员：看不到线程（404），显式查询他队（403）。
  const bobGet = await ctx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${thread.id}`,
    headers: headers(ctx.bobToken, 'phone-bob'),
  });
  assert.equal(bobGet.statusCode, 404, bobGet.body);
  const bobList = await ctx.app.inject({
    method: 'GET',
    url: '/api/chat/cloud/threads?teamId=team-a',
    headers: headers(ctx.bobToken, 'phone-bob'),
  });
  assert.equal(bobList.statusCode, 403, bobList.body);

  // 10. 非参与者（viewer）不能读别人的会话，也不能创建；跨账号不泄露存在性。
  const viewerGet = await ctx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${thread.id}`,
    headers: headers(ctx.viewerToken, 'phone-viewer'),
  });
  assert.equal(viewerGet.statusCode, 404, viewerGet.body);
  const viewerSend = await sendTurn(ctx, thread.id, 'cm-viewer', ctx.viewerToken, 'phone-viewer');
  assert.equal(viewerSend.statusCode, 404, viewerSend.body);
  const viewerCreate = await createThread(ctx, ctx.viewerToken, 'phone-viewer');
  assert.equal(viewerCreate.statusCode, 403, viewerCreate.body);
});

test('AND-15：取消未终态回合写回执与待投递事件，重复取消 409', async (t) => {
  const ctx = await setup(t);
  const created = await createThread(ctx);
  const thread = (created.json() as { thread: { id: string } }).thread;
  const sent = await sendTurn(ctx, thread.id, 'cm-cancel');
  assert.equal(sent.statusCode, 202, sent.body);
  const turn = (sent.json() as { turn: { id: string } }).turn;

  const cancel = await ctx.app.inject({
    method: 'POST',
    url: `/api/chat/cloud/turns/${turn.id}/cancel`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
    payload: { reason: '用户停止' },
  });
  assert.equal(cancel.statusCode, 202, cancel.body);
  const cancelBody = cancel.json() as { status: string; receiptId: string };
  assert.equal(cancelBody.status, 'cancelled');
  assert.ok(cancelBody.receiptId.startsWith('rcpt_'));
  const event = ctx.handle.sqlite
    .prepare("SELECT type, delivery_state AS deliveryState FROM chat_cloud_events WHERE turn_id = ? ORDER BY seq DESC LIMIT 1")
    .get(turn.id) as { type: string; deliveryState: string };
  assert.deepEqual(event, { type: 'turn.cancelled', deliveryState: 'pending' });

  const detail = await ctx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${thread.id}`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
  });
  assert.equal(detail.statusCode, 200, detail.body);
  const turns = (detail.json() as { turns: Array<{ id: string; status: string }> }).turns;
  assert.equal(turns.find((item) => item.id === turn.id)?.status, 'cancelled');

  const repeat = await ctx.app.inject({
    method: 'POST',
    url: `/api/chat/cloud/turns/${turn.id}/cancel`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
    payload: {},
  });
  assert.equal(repeat.statusCode, 409, repeat.body);
  assert.equal((repeat.json() as { error: { code: string } }).error.code, 'CONFLICT');
});

test('AND-15：进程重启后线程、消息与 clientMessageId 幂等仍可查询', async (t) => {
  const ctx = await setup(t);
  const created = await createThread(ctx);
  const thread = (created.json() as { thread: { id: string } }).thread;
  const sent = await sendTurn(ctx, thread.id, 'cm-restart');
  assert.equal(sent.statusCode, 202, sent.body);
  const sentBody = sent.json() as { turn: { id: string }; cursor: number; receiptId: string };

  await ctx.app.close();
  const restarted = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: ctx.dbPath },
    auth: { secret: SECRET },
    chatCloud: { now: () => NOW },
  });
  t.after(async () => {
    await restarted.close();
  });

  const detail = await restarted.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${thread.id}`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
  });
  assert.equal(detail.statusCode, 200, detail.body);
  const body = detail.json() as { messages: unknown[]; turns: Array<{ id: string }>; cursor: number };
  assert.equal(body.messages.length, 1);
  assert.equal(body.turns[0]?.id, sentBody.turn.id);
  assert.equal(body.cursor, sentBody.cursor);

  const duplicate = await restarted.inject({
    method: 'POST',
    url: `/api/chat/cloud/threads/${thread.id}/turns`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
    payload: { clientMessageId: 'cm-restart', prompt: '重发' },
  });
  assert.equal(duplicate.statusCode, 200, duplicate.body);
  const duplicateBody = duplicate.json() as { duplicate: boolean; turn: { id: string }; receiptId: string };
  assert.equal(duplicateBody.duplicate, true);
  assert.equal(duplicateBody.turn.id, sentBody.turn.id);
  assert.equal(duplicateBody.receiptId, sentBody.receiptId);
});
