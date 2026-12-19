/**
 * AND-16 验收：实时订阅、断线重放与回执。
 *
 * 覆盖：
 * - accepted → running → delta×N → final 线程内 seq 单调，双端 SSE 同时可见；
 * - 丢帧断开后按 Last-Event-ID / afterSeq 重放，最终只有一条完整 assistant 消息；
 * - 增量乱序/重复上报被拦截，重试幂等，终态只允许一个；
 * - 撤权后订阅收到 revoked 并关闭，重连返回 404；
 * - 游标过期 410、订阅超额/回放过大 429，失败回合不生成 assistant 消息。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AppError } from '../../http/errors.ts';
import { AuthService } from '../auth/service.ts';
import { ChatEventBus } from './cloud-events.ts';
import { CloudChatService } from './cloud-service.ts';
import type { CloudChatStreamOptions } from './cloud-stream.ts';

const AUTH = 'and16-token';
const SECRET = 'c'.repeat(48);
const PASSWORD = 'password-123';
const NOW = Date.UTC(2026, 11, 21, 0, 0, 0);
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
  bus: ChatEventBus;
  service: CloudChatService;
  base: string;
}

interface SetupOptions {
  stream?: CloudChatStreamOptions;
  eventRetention?: number;
}

async function setup(t: TestContext, options: SetupOptions = {}): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-and16-'));
  const dbPath = join(dir, 'and16.db');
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
      email: `${name}@and16.example.com`,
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
  const phone = await login('alice@and16.example.com', 'phone-install-1');
  const pc = await login('alice@and16.example.com', 'pc-a');
  const bob = await login('bob@and16.example.com', 'phone-bob');
  const viewer = await login('viewer@and16.example.com', 'phone-viewer');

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
    .run(
      users['alice'],
      'team-a',
      NOW_ISO,
      NOW_ISO,
      new Date(NOW + 60_000).toISOString(),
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
  for (const [device, agent, owner, team] of [
    ['pc-a', 'agent-a', users['alice'], 'team-a'],
    ['pc-b', 'agent-b', users['bob'], 'team-b'],
  ] as const) {
    insertCapability.run(
      device,
      'dsh',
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

  const bus = new ChatEventBus();
  const service = new CloudChatService(handle, {
    now: () => NOW,
    bus,
    ...(options.eventRetention ? { eventRetention: options.eventRetention } : {}),
  });
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
    auth: { secret: SECRET },
    chatCloud: {
      now: () => NOW,
      bus,
      ...(options.eventRetention ? { eventRetention: options.eventRetention } : {}),
      stream: {
        pollMs: 25,
        accessCheckMs: 50,
        heartbeatMs: 1_000,
        ...options.stream,
      },
    },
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
    dbPath,
    phoneToken: phone.tokens.accessToken,
    pcToken: pc.tokens.accessToken,
    bobToken: bob.tokens.accessToken,
    viewerToken: viewer.tokens.accessToken,
    userId: users['alice']!,
    bus,
    service,
    base: `http://127.0.0.1:${address.port}`,
  };
}

function headers(token: string, deviceId?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    ...(deviceId ? { 'x-daex-device-id': deviceId } : {}),
  };
}

async function createThread(ctx: Ctx): Promise<string> {
  const created = await ctx.app.inject({
    method: 'POST',
    url: '/api/chat/cloud/threads',
    headers: headers(ctx.pcToken, 'pc-a'),
    payload: {
      clientThreadId: 'local-thread-1',
      teamId: 'team-a',
      targetDeviceId: 'pc-a',
      agentId: 'agent-a',
      title: 'AND-16 实时会话',
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  return (created.json() as { thread: { id: string } }).thread.id;
}

async function sendTurn(
  ctx: Ctx,
  threadId: string,
  clientMessageId: string,
): Promise<{ id: string; seq: number }> {
  const sent = await ctx.app.inject({
    method: 'POST',
    url: `/api/chat/cloud/threads/${threadId}/turns`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
    payload: { clientMessageId, prompt: `请处理 ${clientMessageId}`, model: 'deepseek-v4.1-flash' },
  });
  assert.equal(sent.statusCode, 202, sent.body);
  return (sent.json() as { turn: { id: string; seq: number } }).turn;
}

interface SseFrame {
  id: number | null;
  event: string | null;
  data: Record<string, unknown> | null;
  receivedAt: number;
}

interface SseClient {
  events: SseFrame[];
  closed: boolean;
  response: Response;
  waitForSeq(seq: number, timeoutMs?: number): Promise<SseFrame>;
  waitForEvent(event: string, timeoutMs?: number): Promise<SseFrame>;
  waitForClosed(timeoutMs?: number): Promise<void>;
  close(): void;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseFrame(raw: string): SseFrame | null {
  let id: number | null = null;
  let event: string | null = null;
  const data: string[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('id:')) {
      const value = Number(line.slice(3).trim());
      id = Number.isInteger(value) ? value : null;
    } else if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      data.push(line.slice(5).trimStart());
    }
  }
  if (data.length === 0) return null;
  let parsed: Record<string, unknown> | null = null;
  try {
    const value = JSON.parse(data.join('\n')) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }
  return { id, event, data: parsed, receivedAt: Date.now() };
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await delay(10);
  }
}

async function openSse(
  ctx: Ctx,
  threadId: string,
  token: string,
  options: { afterSeq?: number; lastEventId?: number; deviceId?: string } = {},
): Promise<SseClient> {
  const controller = new AbortController();
  const query = options.afterSeq === undefined ? '' : `?afterSeq=${options.afterSeq}`;
  const response = await fetch(`${ctx.base}/api/chat/cloud/threads/${threadId}/events${query}`, {
    headers: {
      ...headers(token, options.deviceId),
      ...(options.lastEventId === undefined
        ? {}
        : { 'last-event-id': String(options.lastEventId) }),
    },
    signal: controller.signal,
  });
  if (response.status !== 200) {
    assert.fail(`SSE 建立失败：${response.status} ${await response.text()}`);
  }
  const client: SseClient = {
    events: [],
    closed: false,
    response,
    waitForSeq: (seq, timeoutMs) =>
      waitForFrame(client, (frame) => frame.id === seq, `seq ${seq}`, timeoutMs),
    waitForEvent: (event, timeoutMs) =>
      waitForFrame(client, (frame) => frame.event === event, event, timeoutMs),
    waitForClosed: async (timeoutMs = 5_000) => {
      await waitUntil(() => client.closed, 'SSE 连接关闭', timeoutMs);
    },
    close: () => controller.abort(),
  };

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  void (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let split = buffer.indexOf('\n\n');
        while (split >= 0) {
          const frame = parseFrame(buffer.slice(0, split));
          buffer = buffer.slice(split + 2);
          if (frame) client.events.push(frame);
          split = buffer.indexOf('\n\n');
        }
      }
    } catch {
      /* abort/连接中断 */
    } finally {
      client.closed = true;
    }
  })();
  return client;
}

async function waitForFrame(
  client: SseClient,
  predicate: (frame: SseFrame) => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<SseFrame> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = client.events.find(predicate);
    if (found) return found;
    await delay(10);
  }
  throw new Error(
    `等待 SSE ${label} 超时；已收到 ${JSON.stringify(
      client.events.map((frame) => ({ id: frame.id, event: frame.event })),
    )}`,
  );
}

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? Number.POSITIVE_INFINITY;
}

async function detail(ctx: Ctx, threadId: string) {
  const response = await ctx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${threadId}`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as {
    messages: Array<{ role: string; content: string; status: string; seq: number }>;
    turns: Array<{ id: string; status: string; error: unknown }>;
    cursor: number;
  };
}

test('AND-16：双端实时事件单调有序，P95 可见延迟 ≤2s，最终只有一条完整回复', async (t) => {
  const ctx = await setup(t);
  const threadId = await createThread(ctx);
  const phone = await openSse(ctx, threadId, ctx.phoneToken, { afterSeq: 0 });
  const pc = await openSse(ctx, threadId, ctx.pcToken, { afterSeq: 0 });
  t.after(() => {
    phone.close();
    pc.close();
  });

  const turn = await sendTurn(ctx, threadId, 'cm-live');
  const accepted = await phone.waitForSeq(turn.seq);
  await pc.waitForSeq(turn.seq);
  assert.equal(accepted.event, 'turn.accepted');
  assert.equal((accepted.data?.payload as Record<string, unknown>)['status'], 'accepted');

  const running = ctx.service.recordRunning(turn.id, { deviceId: 'pc-a' });
  await phone.waitForSeq(running.event.seq);
  await pc.waitForSeq(running.event.seq);
  assert.equal(running.turn.status, 'running');

  const latency: number[] = [];
  const deltas: string[] = [];
  for (let index = 0; index < 10; index += 1) {
    const delta = `第${index}段。`;
    deltas.push(delta);
    const startedAt = Date.now();
    const appended = ctx.service.appendDelta(turn.id, { deviceId: 'pc-a', delta });
    assert.equal(
      (appended.event.payload as Record<string, unknown>)['index'],
      index,
      'delta 必须按 index 递增',
    );
    const seenPhone = await phone.waitForSeq(appended.event.seq);
    const seenPc = await pc.waitForSeq(appended.event.seq);
    latency.push(seenPhone.receivedAt - startedAt, seenPc.receivedAt - startedAt);
  }

  const content = deltas.join('');
  const finalStartedAt = Date.now();
  const final = ctx.service.completeTurn(turn.id, {
    deviceId: 'pc-a',
    content,
    finishReason: 'stop',
  });
  const finalPhone = await phone.waitForSeq(final.event.seq);
  const finalPc = await pc.waitForSeq(final.event.seq);
  latency.push(finalPhone.receivedAt - finalStartedAt, finalPc.receivedAt - finalStartedAt);

  const frames = phone.events.filter((frame) => frame.id !== null);
  const seqs = frames.map((frame) => frame.id as number);
  assert.deepEqual(
    seqs,
    [...seqs].sort((a, b) => a - b),
    'SSE 必须按 seq 升序发送',
  );
  assert.equal(new Set(seqs).size, seqs.length, '单条连接内不得重复发送同一 seq');
  assert.equal(frames.filter((frame) => frame.event === 'turn.final').length, 1);
  assert.equal(
    (finalPhone.data?.payload as Record<string, unknown>)['content'],
    content,
    'final 必须等于所有 delta 按 index 拼接的文本',
  );
  const measuredP95 = p95(latency);
  t.diagnostic(
    `AND-16 双端 SSE 可见延迟 P95=${measuredP95}ms（${latency.length} 个样本，模型时间除外）`,
  );
  assert.ok(measuredP95 <= 2_000, `P95=${measuredP95}ms 超过 2s`);

  const body = await detail(ctx, threadId);
  assert.equal(body.messages.length, 2, '只允许一条用户消息和一条 assistant 完整回复');
  assert.equal(body.messages.filter((message) => message.role === 'assistant').length, 1);
  assert.equal(body.messages.at(-1)?.content, content);
  assert.equal(body.messages.at(-1)?.status, 'final');
  assert.equal(body.turns[0]?.status, 'completed');
  assert.equal(body.cursor, final.event.seq);
});

test('AND-16：丢帧后按 Last-Event-ID 重放，乱序/重复增量不落库，恢复后只有一条回复', async (t) => {
  const ctx = await setup(t);
  const threadId = await createThread(ctx);
  const turn = await sendTurn(ctx, threadId, 'cm-replay');

  const first = await openSse(ctx, threadId, ctx.phoneToken, { afterSeq: 0 });
  await first.waitForSeq(turn.seq);
  const running = ctx.service.recordRunning(turn.id, { deviceId: 'pc-a' });
  await first.waitForSeq(running.event.seq);
  const delta0 = ctx.service.appendDelta(turn.id, { deviceId: 'pc-a', delta: '第一段' });
  await first.waitForSeq(delta0.event.seq);
  const delta1 = ctx.service.appendDelta(turn.id, { deviceId: 'pc-a', delta: '第二段' });
  await first.waitForSeq(delta1.event.seq);
  const lastSeen = delta1.event.seq;

  // 乱序增量：缺少中间 index 时拒绝且不落库。
  const beforeOutOfOrder = ctx.handle.sqlite
    .prepare('SELECT COUNT(*) AS n FROM chat_cloud_events WHERE turn_id = ?')
    .get(turn.id) as { n: number };
  assert.throws(
    () => ctx.service.appendDelta(turn.id, { deviceId: 'pc-a', delta: '越级', index: 99 }),
    (error: unknown) => error instanceof AppError && error.code === 'CONFLICT',
  );
  const afterOutOfOrder = ctx.handle.sqlite
    .prepare('SELECT COUNT(*) AS n FROM chat_cloud_events WHERE turn_id = ?')
    .get(turn.id) as { n: number };
  assert.equal(afterOutOfOrder.n, beforeOutOfOrder.n, '乱序增量不得落库');

  first.close();
  await first.waitForClosed();

  // 客户端离线期间继续产生增量与终态；重连必须补齐这些帧。
  ctx.service.appendDelta(turn.id, { deviceId: 'pc-a', delta: '第三段' });
  ctx.service.appendDelta(turn.id, { deviceId: 'pc-a', delta: '第四段' });
  const final = ctx.service.completeTurn(turn.id, {
    deviceId: 'pc-a',
    content: '第一段第二段第三段第四段',
    finishReason: 'stop',
  });

  // afterSeq 与 Last-Event-ID 同时存在时，以较大的起点为准。
  const replay = await openSse(ctx, threadId, ctx.phoneToken, {
    afterSeq: 0,
    lastEventId: lastSeen,
  });
  t.after(() => replay.close());
  await replay.waitForSeq(final.event.seq);
  const replayed = replay.events.filter((frame) => frame.id !== null);
  assert.ok(replayed.length >= 3, '重连必须补发断线期间的 delta 与 final');
  assert.ok(
    replayed.every((frame) => (frame.id as number) > lastSeen),
    'Last-Event-ID 之前的帧不能重复发送',
  );
  assert.deepEqual(
    replayed.map((frame) => frame.id),
    [...replayed.map((frame) => frame.id)].sort((a, b) => (a as number) - (b as number)),
  );
  assert.equal(replayed.filter((frame) => frame.event === 'turn.final').length, 1);

  // 从 0 全量重放：eventId 去重后仍只有一条 final、一条 assistant 消息。
  const full = await openSse(ctx, threadId, ctx.phoneToken, { afterSeq: 0 });
  t.after(() => full.close());
  await full.waitForSeq(final.event.seq);
  const all = full.events.filter((frame) => frame.id !== null);
  const eventIds = all.map((frame) => (frame.data as Record<string, unknown>)['eventId'] as string);
  assert.equal(new Set(eventIds).size, eventIds.length, '重放不得出现重复 eventId');
  assert.equal(all.filter((frame) => frame.event === 'turn.final').length, 1);

  const body = await detail(ctx, threadId);
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages.filter((message) => message.role === 'assistant').length, 1);
  assert.equal(body.messages.at(-1)?.content, '第一段第二段第三段第四段');

  // 重复 final 幂等；不同内容的 final 被拒绝。
  const duplicate = ctx.service.completeTurn(turn.id, {
    deviceId: 'pc-a',
    content: '第一段第二段第三段第四段',
    finishReason: 'stop',
  });
  assert.equal(duplicate.duplicate, true, '重复 final 必须幂等');
  assert.equal(duplicate.event.eventId, final.event.eventId);
  assert.throws(
    () =>
      ctx.service.completeTurn(turn.id, {
        deviceId: 'pc-a',
        content: '不同内容',
        finishReason: 'stop',
      }),
    (error: unknown) => error instanceof AppError && error.code === 'CONFLICT',
  );
});

test('AND-16：撤权后订阅收到 revoked 并关闭，重连统一 404', async (t) => {
  const ctx = await setup(t);
  const threadId = await createThread(ctx);
  const phone = await openSse(ctx, threadId, ctx.phoneToken, { afterSeq: 0 });
  const turn = await sendTurn(ctx, threadId, 'cm-revoke');
  await phone.waitForSeq(turn.seq);

  for (const token of [ctx.bobToken, ctx.viewerToken]) {
    const denied = await fetch(`${ctx.base}/api/chat/cloud/threads/${threadId}/events?afterSeq=0`, {
      headers: headers(token),
    });
    assert.equal(denied.status, 404, '非参与者不得订阅线程事件');
  }

  ctx.handle.sqlite
    .prepare("DELETE FROM memberships WHERE team_id = 'team-a' AND user_id = ?")
    .run(ctx.userId);
  const revoked = await phone.waitForEvent('revoked', 3_000);
  assert.equal((revoked.data as Record<string, unknown>)['code'], 'NOT_FOUND');
  await phone.waitForClosed(3_000);

  const reconnect = await fetch(
    `${ctx.base}/api/chat/cloud/threads/${threadId}/events?afterSeq=0`,
    { headers: headers(ctx.phoneToken, 'phone-install-1') },
  );
  assert.equal(reconnect.status, 404);
  const reconnectBody = (await reconnect.json()) as { error: { code: string } };
  assert.equal(reconnectBody.error.code, 'NOT_FOUND');

  const expired = await ctx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${threadId}/events?afterSeq=999`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
  });
  assert.equal(expired.statusCode, 404, '撤权后先拒绝访问，不泄露游标信息');
});

test('AND-16：游标超出上限 410，回放过大/订阅超额 429，保留窗口外 410', async (t) => {
  const ctx = await setup(t, {
    stream: { maxConcurrentPerUser: 1, maxReplayEvents: 2 },
  });
  const threadId = await createThread(ctx);
  const turn = await sendTurn(ctx, threadId, 'cm-limits');
  ctx.service.recordRunning(turn.id, { deviceId: 'pc-a' });
  ctx.service.appendDelta(turn.id, { deviceId: 'pc-a', delta: 'a' });
  ctx.service.appendDelta(turn.id, { deviceId: 'pc-a', delta: 'b' });

  const future = await ctx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${threadId}/events?afterSeq=999`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
  });
  assert.equal(future.statusCode, 410, future.body);
  assert.equal((future.json() as { error: { code: string } }).error.code, 'CURSOR_EXPIRED');

  const tooMuchReplay = await ctx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${threadId}/events?afterSeq=0`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
  });
  assert.equal(tooMuchReplay.statusCode, 429, tooMuchReplay.body);
  const replayError = tooMuchReplay.json() as {
    error: { code: string; details: { reason: string } };
  };
  assert.equal(replayError.error.code, 'RATE_LIMITED');
  assert.equal(replayError.error.details.reason, 'replay_too_large');
  assert.equal(tooMuchReplay.headers['retry-after'], '1');

  const first = await openSse(ctx, threadId, ctx.pcToken, { afterSeq: 4 });
  await delay(100);
  assert.equal(first.closed, false, '第一条订阅应保持在线以占用账号并发额度');
  const second = await fetch(`${ctx.base}/api/chat/cloud/threads/${threadId}/events?afterSeq=4`, {
    headers: headers(ctx.phoneToken, 'phone-install-1'),
  });
  assert.equal(second.status, 429);
  const secondBody = (await second.json()) as {
    error: { code: string; details: { reason: string } };
  };
  assert.equal(secondBody.error.code, 'RATE_LIMITED');
  assert.equal(secondBody.error.details.reason, 'concurrent');
  first.close();
  await first.waitForClosed();
});

test('AND-16：事件保留窗口外重连返回 410，并给出可重放起点', async (t) => {
  const retentionCtx = await setup(t, { eventRetention: 2 });
  const retentionThread = await createThread(retentionCtx);
  const retentionTurn = await sendTurn(retentionCtx, retentionThread, 'cm-retention');
  retentionCtx.service.recordRunning(retentionTurn.id, { deviceId: 'pc-a' });
  retentionCtx.service.appendDelta(retentionTurn.id, { deviceId: 'pc-a', delta: 'x' });
  retentionCtx.service.completeTurn(retentionTurn.id, {
    deviceId: 'pc-a',
    content: 'x',
    finishReason: 'stop',
  });
  const retentionExpired = await retentionCtx.app.inject({
    method: 'GET',
    url: `/api/chat/cloud/threads/${retentionThread}/events?afterSeq=0`,
    headers: headers(retentionCtx.phoneToken, 'phone-install-1'),
  });
  assert.equal(retentionExpired.statusCode, 410, retentionExpired.body);
  const details = (
    retentionExpired.json() as {
      error: { details: { earliestCursor: number; latestCursor: number } };
    }
  ).error.details;
  assert.ok(details.earliestCursor > 0);
  assert.ok(details.latestCursor > details.earliestCursor);
});

test('AND-16：其他进程写入（无本地广播）由订阅轮询补齐', async (t) => {
  const ctx = await setup(t);
  const threadId = await createThread(ctx);
  const stream = await openSse(ctx, threadId, ctx.phoneToken, { afterSeq: 0 });
  t.after(() => stream.close());
  const turn = await sendTurn(ctx, threadId, 'cm-poll');
  await stream.waitForSeq(turn.seq);

  // 模拟另一个服务进程：同一个库但没有当前进程的 ChatEventBus。
  const external = new CloudChatService(ctx.handle, { now: () => NOW });
  const running = external.recordRunning(turn.id, { deviceId: 'pc-a' });
  const runningFrame = await stream.waitForSeq(running.event.seq, 3_000);
  assert.equal(runningFrame.event, 'turn.running');
  const delta = external.appendDelta(turn.id, { deviceId: 'pc-a', delta: '跨进程增量' });
  const deltaFrame = await stream.waitForSeq(delta.event.seq, 3_000);
  assert.deepEqual((deltaFrame.data?.payload as Record<string, unknown>)['delta'], '跨进程增量');
});

test('AND-16：保留窗口在订阅期间裁掉中间事件时，流内明确提示并关闭而不是静默跳帧', async (t) => {
  // 长轮询窗口让事件在订阅者下次 drain 前就被裁剪，模拟慢连接遇到保留窗口。
  const ctx = await setup(t, {
    eventRetention: 2,
    stream: { pollMs: 1_000 },
  });
  const threadId = await createThread(ctx);
  const stream = await openSse(ctx, threadId, ctx.phoneToken, { afterSeq: 0 });
  t.after(() => stream.close());

  // 没有本地广播的“另一进程”连续写事件，订阅者只能靠下一次轮询发现。
  const external = new CloudChatService(ctx.handle, { now: () => NOW, eventRetention: 2 });
  const identity = {
    userId: ctx.userId,
    sessionId: 'external-process',
    teamIds: ['team-a'],
    originDeviceId: 'phone-install-1',
  };
  const turn = external.sendTurn(identity, threadId, {
    clientMessageId: 'cm-gap',
    prompt: '触发保留窗口',
  });
  external.recordRunning(turn.turn.id, { deviceId: 'pc-a' });
  external.appendDelta(turn.turn.id, { deviceId: 'pc-a', delta: '一' });
  external.appendDelta(turn.turn.id, { deviceId: 'pc-a', delta: '二' });
  external.completeTurn(turn.turn.id, {
    deviceId: 'pc-a',
    content: '一二',
    finishReason: 'stop',
  });

  const expired = await stream.waitForEvent('cursor_expired', 4_000);
  const data = expired.data as Record<string, unknown>;
  assert.equal(data['requestedCursor'], 0);
  assert.ok((data['earliestCursor'] as number) > 0);
  await stream.waitForClosed(2_000);
});

test('AND-16：执行状态机与回执——仅目标电脑可上报，终态唯一，失败不生成 assistant 消息', async (t) => {
  const ctx = await setup(t);
  const threadId = await createThread(ctx);
  const turn = await sendTurn(ctx, threadId, 'cm-state');

  assert.throws(
    () => ctx.service.recordRunning(turn.id, { deviceId: 'pc-b' }),
    (error: unknown) => error instanceof AppError && error.code === 'FORBIDDEN',
  );
  assert.throws(
    () => ctx.service.appendDelta(turn.id, { deviceId: 'pc-a', delta: '提前' }),
    (error: unknown) => error instanceof AppError && error.code === 'CONFLICT',
  );

  const running = ctx.service.recordRunning(turn.id, { deviceId: 'pc-a' });
  assert.equal(running.duplicate, false);
  const runningAgain = ctx.service.recordRunning(turn.id, { deviceId: 'pc-a' });
  assert.equal(runningAgain.duplicate, true);
  assert.equal(runningAgain.event.eventId, running.event.eventId);

  assert.throws(
    () => ctx.service.appendDelta(turn.id, { deviceId: 'pc-a', delta: '跳跃', index: 2 }),
    (error: unknown) => error instanceof AppError && error.code === 'CONFLICT',
  );
  const delta0 = ctx.service.appendDelta(turn.id, { deviceId: 'pc-a', delta: '一' });
  const delta1 = ctx.service.appendDelta(turn.id, { deviceId: 'pc-a', delta: '二' });
  const duplicateDelta = ctx.service.appendDelta(turn.id, {
    deviceId: 'pc-a',
    delta: '二',
    index: 1,
  });
  assert.equal(duplicateDelta.duplicate, true);
  assert.equal(duplicateDelta.event.eventId, delta1.event.eventId);
  assert.ok(delta1.event.seq > delta0.event.seq);

  const failed = ctx.service.failTurn(turn.id, {
    deviceId: 'pc-a',
    code: 'MODEL_ERROR',
    message: '模型不可用',
    retryable: true,
  });
  assert.equal(failed.turn.status, 'failed');
  assert.deepEqual(failed.turn.error, {
    code: 'MODEL_ERROR',
    message: '模型不可用',
    retryable: true,
  });
  assert.equal(
    (
      ctx.handle.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM chat_cloud_messages WHERE turn_id = ? AND role = 'assistant'",
        )
        .get(turn.id) as { n: number }
    ).n,
    0,
    '失败回合不得生成 assistant 消息',
  );
  assert.throws(
    () =>
      ctx.service.completeTurn(turn.id, {
        deviceId: 'pc-a',
        content: '迟到结果',
        finishReason: 'stop',
      }),
    (error: unknown) => error instanceof AppError && error.code === 'CONFLICT',
  );

  const cancelTurn = await sendTurn(ctx, threadId, 'cm-cancel');
  const cancelled = await ctx.app.inject({
    method: 'POST',
    url: `/api/chat/cloud/turns/${cancelTurn.id}/cancel`,
    headers: headers(ctx.phoneToken, 'phone-install-1'),
    payload: { reason: '用户停止' },
  });
  assert.equal(cancelled.statusCode, 202, cancelled.body);
  assert.throws(
    () =>
      ctx.service.completeTurn(cancelTurn.id, {
        deviceId: 'pc-a',
        content: '取消后结果',
        finishReason: 'stop',
      }),
    (error: unknown) => error instanceof AppError && error.code === 'CONFLICT',
  );

  const receipts = ctx.handle.sqlite
    .prepare(
      `SELECT kind, status FROM chat_cloud_receipts
        WHERE turn_id = ? ORDER BY kind`,
    )
    .all(turn.id) as Array<{ kind: string; status: string }>;
  assert.deepEqual(
    receipts,
    [
      { kind: 'accepted', status: 'accepted' },
      { kind: 'execution', status: 'running' },
      { kind: 'failed', status: 'failed' },
    ],
    '失败回执必须幂等落在同一回合',
  );
});
