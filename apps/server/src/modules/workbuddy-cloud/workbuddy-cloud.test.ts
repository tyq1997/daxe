import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { WorkBuddyGatewayError } from '@daex/adapters';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AgentConnectionService } from '../agent-connections/service.ts';
import { SecretVault } from '../secrets/vault.ts';
import {
  type CloudCredentialStore,
  type CloudOAuthStateStore,
  type WorkBuddyCloudConfig,
  redactCloudText,
  WORKBUDDY_CLOUD_MODES,
} from './contracts.ts';
import {
  createFakeUpstream,
  type FakeUpstream,
  type FakeUpstreamMode,
} from './fake-upstream.ts';
import { MemoryOAuthStateStore, VaultCloudCredentialStore } from './store.ts';
import { FetchCloudTransport } from './transport.ts';
import { WorkBuddyCloudService } from './service.ts';

const CLIENT_SECRET = 'sk-fake-client-secret-0123456789';
const ALL_SCOPES = [
  'user.task.readable',
  'user.task.invokable',
  'user.localassistant.readable',
  'user.localassistant.invokable',
].join(' ');

interface Fixture {
  fake: FakeUpstream;
  transport: FetchCloudTransport;
  service: WorkBuddyCloudService;
  credentials: CloudCredentialStore;
  stateStore: CloudOAuthStateStore;
  connections: AgentConnectionService;
  vault: SecretVault;
  handle: DbHandle;
  clock: { value: number };
  config: WorkBuddyCloudConfig;
}

async function fixture(
  t: TestContext,
  options: {
    mode?: FakeUpstreamMode;
    expiresIn?: number;
    scope?: string;
    enabled?: boolean;
    taskStatuses?: string[];
    stopReason?: string;
    omitExpireAt?: boolean;
    omitTaskToken?: boolean;
    firstTicketExpireAt?: number;
    acpUnauthorizedOnce?: boolean;
    replayHistory?: boolean;
  } = {},
): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-wb-cloud-'));
  const fake = await createFakeUpstream({
    mode: options.mode,
    expiresIn: options.expiresIn,
    scope: options.scope,
    taskStatuses: options.taskStatuses,
    stopReason: options.stopReason,
    omitExpireAt: options.omitExpireAt,
    omitTaskToken: options.omitTaskToken,
    firstTicketExpireAt: options.firstTicketExpireAt,
    acpUnauthorizedOnce: options.acpUnauthorizedOnce,
    replayHistory: options.replayHistory,
  });
  const handle = openDatabase(join(dir, 'cloud.db'));
  migrateDatabase(handle);
  handle.sqlite
    .prepare(
      `INSERT INTO agents (id, name, adapter_type, platform_id, cwd, created_at, updated_at, version)
       VALUES (?, ?, 'codex', 'codex', '', ?, ?, 1)`,
    )
    .run('agent-cloud', 'cloud agent', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
  const vault = new SecretVault(handle, { masterKey: Buffer.alloc(32, 7) });
  const clientSecretRef = vault.create({
    provider: 'workbuddy-cloud-test',
    label: 'client-secret',
    secret: CLIENT_SECRET,
  }).id;
  const config: WorkBuddyCloudConfig = {
    enabled: options.enabled ?? true,
    baseUrl: fake.url,
    clientId: 'app-fake-11085',
    clientSecretRef,
    redirectUri: 'http://127.0.0.1:5180/oauth/workbuddy/callback',
    scopes: ALL_SCOPES.split(' '),
    poll: { maxAttempts: 3, intervalMs: 0 },
  };
  const clock = { value: new Date('2026-12-05T10:00:00.000Z').getTime() };
  const credentials = new VaultCloudCredentialStore(vault);
  const stateStore = new MemoryOAuthStateStore(() => clock.value);
  const connections = new AgentConnectionService(handle);
  const transport = new FetchCloudTransport();
  const service = new WorkBuddyCloudService({
    config,
    transport,
    credentials,
    stateStore,
    secretResolver: vault,
    connections,
    now: () => clock.value,
    sleep: async () => undefined,
  });
  t.after(async () => {
    await fake.close().catch(() => undefined);
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { fake, transport, service, credentials, stateStore, connections, vault, handle, clock, config };
}

async function authorize(service: WorkBuddyCloudService, label: string): Promise<string> {
  const account = service.createAccount({ agentId: 'agent-cloud', label });
  const auth = service.createAuthorizationUrl(account.accountRef);
  await service.completeAuthorization({ state: auth.state, code: `fake-code-${label}` });
  return account.accountRef;
}

async function rejectsCode(
  action: Promise<unknown> | (() => unknown),
  code: string,
): Promise<WorkBuddyGatewayError> {
  try {
    await (typeof action === 'function' ? action() : action);
  } catch (error) {
    assert.ok(error instanceof WorkBuddyGatewayError, `expected WorkBuddyGatewayError, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected rejection ${code}`);
}

test('TAN-11085 正常路径：OAuth state 绑定、云任务创建/按 task_id 继续/终态、PC 助理分开显示', async (t) => {
  const { fake, service, clock } = await fixture(t, { taskStatuses: ['working', 'completed'] });
  const account = service.createAccount({ agentId: 'agent-cloud', label: 'account-a' });
  const auth = service.createAuthorizationUrl(account.accountRef);
  const url = new URL(auth.url);
  assert.equal(url.pathname, '/openapi/v2/authorize');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('state'), auth.state);
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:5180/oauth/workbuddy/callback');
  assert.ok(url.searchParams.get('scope')?.includes('user.task.invokable'));
  assert.equal(service.viewAccount(account.accountRef).status, 'pending');

  const granted = await service.completeAuthorization({ state: auth.state, code: 'fake-code-a' });
  assert.equal(granted.status, 'authorized');
  assert.equal(fake.calls.codeExchange, 1);

  const task = await service.createTask({
    accountRef: account.accountRef,
    prompt: 'generate a cloud task',
    agentId: 'agent-cloud',
  });
  assert.equal(task.taskId, 'fake-task-1');
  assert.equal(task.status, 'working');
  assert.ok(task.link?.includes('/acp/fake-task-1'));
  assert.equal('token' in task, false, '公开视图不得返回 ACP token');
  assert.ok(typeof task.tokenExpiresAt === 'number');
  assert.equal(JSON.stringify(task).includes('sk-fake-ticket'), false);
  assert.ok(service.viewAccount(account.accountRef).connectionId, '云任务应绑定 AgentConnectionService 记录');

  const continued = await service.continueTask({
    accountRef: account.accountRef,
    taskId: task.taskId,
    prompt: 'continue the same task',
  });
  assert.equal(continued.taskId, 'fake-task-1');
  assert.equal(continued.status, 'succeeded');
  assert.equal(continued.stopReason, 'end_turn');
  assert.equal(continued.output, 'fake-answer');

  const terminal = await service.waitForTerminalStatus(account.accountRef, task.taskId, { maxAttempts: 2 });
  assert.equal(terminal.status, 'completed');

  const assistant = await service.getLocalAssistant(account.accountRef);
  assert.equal(assistant.online, true);
  assert.match(assistant.note, /不能指定历史会话/);
  const message = await service.sendLocalAssistantMessage(account.accountRef, { content: 'hello' });
  assert.equal(message.messageId, 'msg-fake-001');

  const modes = service.capabilities();
  assert.deepEqual(modes.map((item) => item.label), ['云端任务', 'PC 助理']);
  assert.equal(WORKBUDDY_CLOUD_MODES[1]?.id, 'pc-assistant');
  assert.equal(clock.value > 0, true);
});

test('ACP 按 session/load 响应划分历史，只返回同一任务的新轮助手正文', async (t) => {
  const outputs: string[] = [];
  for (const replayHistory of [false, true]) {
    const { fake, service, transport } = await fixture(t, { replayHistory });
    const stream = t.mock.method(transport, 'stream');
    const accountRef = await authorize(service, 'history-replay');
    const task = await service.createTask({ accountRef, prompt: 'old question' });
    const result = await service.continueTask({ accountRef, taskId: task.taskId, prompt: 'new question' });
    assert.equal(result.taskId, task.taskId);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(fake.calls.acpPost, 3);
    assert.equal(stream.mock.calls[0]?.arguments[1].signal?.aborted, true);
    outputs.push(result.output);
  }
  assert.deepEqual(outputs, ['fake-answer', 'fake-answer']);
});

test('真实 SSE 缺少 Acp-Connection-Id 时关闭连接且不发送 ACP POST', { timeout: 5_000 }, async (t) => {
  const { fake, service, transport } = await fixture(t, { mode: 'missing-connection-id' });
  const accountRef = await authorize(service, 'missing-connection-id');
  const task = await service.createTask({ accountRef, prompt: 'task with a missing ACP header' });
  const stream = t.mock.method(transport, 'stream');
  const closed = new Promise<void>((resolve) => {
    fake.server.on('request', (req, res) => {
      if (req.method === 'GET' && req.url === `/acp/${task.taskId}`) res.once('close', resolve);
    });
  });

  await rejectsCode(
    service.continueTask({ accountRef, taskId: task.taskId, prompt: 'again' }),
    'CLOUD_ACP_CONNECTION_MISSING',
  );
  assert.equal(fake.calls.acpStream, 1);
  assert.equal(fake.calls.acpPost, 0);
  assert.equal(stream.mock.calls[0]?.arguments[1].signal?.aborted, true);
  await closed;
});

test('ACP stopReason 终态：只有 end_turn 成功，取消/拒绝/达限/未知均不默认成功', async (t) => {
  const cases: Array<{ reason: string; status?: 'succeeded' | 'canceled'; code?: string }> = [
    { reason: 'end_turn', status: 'succeeded' },
    { reason: 'cancelled', status: 'canceled' },
    { reason: 'canceled', status: 'canceled' },
    { reason: 'refusal', code: 'CLOUD_ACP_REFUSED' },
    { reason: 'max_tokens', code: 'CLOUD_ACP_LIMIT_REACHED' },
    { reason: 'max_turn_requests', code: 'CLOUD_ACP_LIMIT_REACHED' },
    { reason: 'future_reason', code: 'CLOUD_ACP_STOP_REASON_UNKNOWN' },
  ];
  for (const item of cases) {
    await t.test(`stopReason=${item.reason}`, async (sub) => {
      const { service } = await fixture(sub, { stopReason: item.reason });
      const accountRef = await authorize(service, `stop-${item.reason}`);
      const task = await service.createTask({ accountRef, prompt: 'stop reason test' });
      const continueInput = { accountRef, taskId: task.taskId, prompt: 'again' };
      if (item.status) {
        const result = await service.continueTask(continueInput);
        assert.equal(result.status, item.status);
        assert.equal(result.stopReason, item.reason);
        assert.equal(result.output, 'fake-answer');
      } else {
        const error = await rejectsCode(service.continueTask(continueInput), item.code ?? '');
        assert.equal(error.details['stopReason'], item.reason, '错误详情必须保留 stopReason');
        assert.equal(error.details['output'], 'fake-answer', '错误详情必须保留已收部分输出');
      }
    });
  }
});

test('取消同意：不换 token、不保存凭据', async (t) => {
  const { fake, service } = await fixture(t);
  const account = service.createAccount({ agentId: 'agent-cloud', label: 'canceled' });
  const auth = service.createAuthorizationUrl(account.accountRef);
  const error = await rejectsCode(
    service.completeAuthorization({ state: auth.state, error: 'access_denied' }),
    'CLOUD_CONSENT_CANCELED',
  );
  assert.match(error.message, /取消了/);
  assert.equal(fake.calls.codeExchange, 0);
  assert.equal(service.viewAccount(account.accountRef).status, 'pending');
});

test('OAuth state 不匹配或重复使用都拒绝', async (t) => {
  const { service } = await fixture(t);
  const account = service.createAccount({ agentId: 'agent-cloud', label: 'state-test' });
  const auth = service.createAuthorizationUrl(account.accountRef);
  await service.completeAuthorization({ state: auth.state, code: 'fake-code' });
  await rejectsCode(
    service.completeAuthorization({ state: auth.state, code: 'fake-code-again' }),
    'CLOUD_STATE_MISMATCH',
  );
  await rejectsCode(service.completeAuthorization({ state: 'wrong-state', code: 'x' }), 'CLOUD_STATE_MISMATCH');
});

test('无权限：403 insufficient_scope 映射到明确错误且不重试', async (t) => {
  const { fake, service } = await fixture(t, { mode: 'no-permission' });
  const accountRef = await authorize(service, 'no-permission');
  const error = await rejectsCode(
    service.createTask({ accountRef, prompt: 'should fail' }),
    'CLOUD_SCOPE_INSUFFICIENT',
  );
  assert.match(error.message, /scope/);
  assert.equal(fake.calls.createTask, 1);
});

test('过期 token 并发刷新：同一账号只刷新一次', async (t) => {
  const { fake, service, clock } = await fixture(t);
  const accountRef = await authorize(service, 'refresh-once');
  clock.value += 3_600_000;
  const results = await Promise.all(
    Array.from({ length: 5 }, () => service.getTask(accountRef, 'fake-task-41')),
  );
  assert.equal(fake.calls.refresh, 1, '同账号并发刷新必须合并为一次');
  assert.equal(new Set(results.map((item) => item.taskId)).size, 1);
});

test('过期 refresh token：明确失败并清除本地凭据', async (t) => {
  const { service, clock, credentials } = await fixture(t, { mode: 'refresh-expired' });
  const accountRef = await authorize(service, 'refresh-expired');
  clock.value += 3_600_000;
  const error = await rejectsCode(service.getTask(accountRef, 'fake-task-9'), 'CLOUD_REFRESH_EXPIRED');
  assert.match(error.message, /重新/);
  assert.equal(credentials.read(accountRef), null);
  await rejectsCode(service.getTask(accountRef, 'fake-task-9'), 'CLOUD_REVOKED');
});

test('撤销：本地凭据删除、连接标记 canceled，且不声称远端 token 失效', async (t) => {
  const { service, connections } = await fixture(t);
  const accountRef = await authorize(service, 'revoke');
  const task = await service.createTask({
    accountRef,
    prompt: 'revoke test',
    agentId: 'agent-cloud',
  });
  assert.ok(service.viewAccount(accountRef).connectionId);
  const result = service.revoke(accountRef);
  assert.equal(result.localRevoked, true);
  assert.equal(result.upstreamRevocation, 'not-documented');
  const connectionId = connections.list('agent-cloud')[0]?.id ?? '';
  assert.equal(connections.get(connectionId).state, 'canceled');
  assert.equal(task.taskId, 'fake-task-1');
  assert.throws(() => service.viewAccount(accountRef));
});

test('两账号隔离：state、任务与并发刷新互不影响', async (t) => {
  const { fake, service, clock } = await fixture(t);
  const accountA = await authorize(service, 'account-a');
  const accountB = await authorize(service, 'account-b');
  const authA = service.createAuthorizationUrl(accountA);
  const authB = service.createAuthorizationUrl(accountB);
  assert.notEqual(authA.state, authB.state);
  const parsedA = new URL(authA.url);
  const parsedB = new URL(authB.url);
  assert.notEqual(parsedA.searchParams.get('state'), parsedB.searchParams.get('state'));

  const taskA = await service.createTask({ accountRef: accountA, prompt: 'A task' });
  const taskB = await service.createTask({ accountRef: accountB, prompt: 'B task' });
  assert.notEqual(taskA.taskId, taskB.taskId);
  const continuedA = await service.continueTask({ accountRef: accountA, taskId: taskA.taskId, prompt: 'A again' });
  assert.equal(continuedA.taskId, taskA.taskId);

  clock.value += 3_600_000;
  await Promise.all([
    service.getTask(accountA, taskA.taskId),
    service.getTask(accountA, taskA.taskId),
    service.getTask(accountB, taskB.taskId),
    service.getTask(accountB, taskB.taskId),
  ]);
  assert.equal(fake.calls.refresh, 2, '两账号应各自刷新一次');
});

test('ACP 流中断：不把未确认结果写成成功', async (t) => {
  const { service, transport } = await fixture(t, { mode: 'stream-break' });
  const stream = t.mock.method(transport, 'stream');
  const accountRef = await authorize(service, 'stream-break');
  const task = await service.createTask({ accountRef, prompt: 'stream break' });
  const error = await rejectsCode(
    service.continueTask({ accountRef, taskId: task.taskId, prompt: 'again' }),
    'CLOUD_STREAM_INTERRUPTED',
  );
  assert.match(error.message, /未确认/);
  assert.equal(stream.mock.calls[0]?.arguments[1].signal?.aborted, true);
});

test('缺失 ACP 票据：提示按 task_id 重新查询', async (t) => {
  const { service } = await fixture(t, { mode: 'missing-ticket' });
  const accountRef = await authorize(service, 'missing-ticket');
  const task = await service.createTask({ accountRef, prompt: 'ticket missing' });
  const error = await rejectsCode(
    service.continueTask({ accountRef, taskId: task.taskId, prompt: 'again' }),
    'CLOUD_ACP_TICKET_MISSING',
  );
  assert.match(error.message, /task_id/);
});

test('ACP 票据兼容官方非必填 expire_at：缺失可建连，缺 token/过期/401 各自换票', async (t) => {
  const expiredAt = Math.floor(Date.parse('2026-12-05T10:00:00Z') / 1000) - 10;

  await t.test('有效 link+token 且无 expire_at：同一响应直接建连', async (sub) => {
    const { fake, service } = await fixture(sub, { omitExpireAt: true });
    const accountRef = await authorize(service, 'no-expire');
    const task = await service.createTask({ accountRef, prompt: 'p' });
    const result = await service.continueTask({ accountRef, taskId: task.taskId, prompt: 'again' });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.output, 'fake-answer');
    assert.equal(fake.calls.getTask, 1, 'link/token 必须来自同一次按 task_id 校验的响应');
    assert.equal(fake.calls.acpStream, 1);
  });

  await t.test('确实缺 token：明确失败且不进入 ACP', async (sub) => {
    const { fake, service } = await fixture(sub, { omitTaskToken: true });
    const accountRef = await authorize(service, 'missing-token');
    const task = await service.createTask({ accountRef, prompt: 'p' });
    await rejectsCode(
      service.continueTask({ accountRef, taskId: task.taskId, prompt: 'again' }),
      'CLOUD_ACP_TICKET_MISSING',
    );
    assert.equal(fake.calls.getTask, 1);
    assert.equal(fake.calls.acpStream, 0, '没有 token 就不应尝试 ACP 通道');
  });

  await t.test('明确过期：按 task_id 重新获取票据后建连', async (sub) => {
    const { fake, service } = await fixture(sub, { firstTicketExpireAt: expiredAt });
    const accountRef = await authorize(service, 'expired-ticket');
    const task = await service.createTask({ accountRef, prompt: 'p' });
    const result = await service.continueTask({ accountRef, taskId: task.taskId, prompt: 'again' });
    assert.equal(result.status, 'succeeded');
    assert.equal(fake.calls.getTask, 2, '过期票据应重新查询一次');
    assert.equal(fake.calls.acpStream, 1);
  });

  await t.test('ACP 401：按 task_id 换新票据并对同一任务重试', async (sub) => {
    const { fake, service, transport } = await fixture(sub, { acpUnauthorizedOnce: true });
    const stream = sub.mock.method(transport, 'stream');
    const accountRef = await authorize(service, 'acp-401');
    const task = await service.createTask({ accountRef, prompt: 'p' });
    const result = await service.continueTask({ accountRef, taskId: task.taskId, prompt: 'again' });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.taskId, task.taskId);
    assert.equal(result.output, 'fake-answer');
    assert.equal(fake.calls.getTask, 2, '401 后应重新获取票据');
    assert.equal(fake.calls.acpStream, 2, '同一任务的 ACP 通道应重试一次');
    assert.deepEqual(stream.mock.calls.map((call) => call.arguments[1].signal?.aborted), [true, true]);
  });
});

test('日志脱敏：token/code/secret 不进入错误详情与文本', async (t) => {
  const { service } = await fixture(t, { mode: 'no-permission' });
  const accountRef = await authorize(service, 'redaction');
  const error = await rejectsCode(
    service.createTask({ accountRef, prompt: 'redaction' }),
    'CLOUD_SCOPE_INSUFFICIENT',
  );
  const text = `${error.message} ${JSON.stringify(error.details)}`;
  assert.equal(text.includes(CLIENT_SECRET), false);
  assert.equal(text.includes('sk-fake-access'), false);
  const redacted = redactCloudText('Authorization: Bearer sk-fake-access-abcdefgh');
  assert.equal(redacted.includes('sk-fake-access-abcdefgh'), false);
  assert.match(redacted, /\*\*\*/);
});

test('禁用或缺少配置：给出清晰处理方式', async (t) => {
  const disabled = await fixture(t, { enabled: false });
  const error = await rejectsCode(
    () => disabled.service.createAccount({ agentId: 'agent-cloud', label: 'x' }),
    'CLOUD_DISABLED',
  );
  assert.match(error.message, /DAEX_WORKBUDDY_CLOUD_ENABLED=1/);
  assert.match(error.message, /扫码登录不能替代授权|桌面扫码登录不算第三方应用授权/);

  const { config, vault, transport, stateStore, credentials, connections, clock } = await fixture(t);
  const invalid = new WorkBuddyCloudService({
    config: { ...config, redirectUri: '' },
    transport,
    credentials,
    stateStore,
    secretResolver: vault,
    connections,
    now: () => clock.value,
  });
  const configError = await rejectsCode(
    () => invalid.createAccount({ agentId: 'agent-cloud', label: 'x' }),
    'CLOUD_CONFIG_INVALID',
  );
  assert.match(configError.message, /redirectUri/);
});

test('创建中途绑定失败：删除刚创建的凭据，不留孤儿账号或连接', async (t) => {
  const { config, transport, credentials, stateStore, vault, handle, clock } = await fixture(t);
  const failing = new WorkBuddyCloudService({
    config,
    transport,
    credentials,
    stateStore,
    secretResolver: vault,
    connections: {
      bind: () => {
        throw new Error('simulated-bind-failure');
      },
      setGatewayState: () => {
        throw new Error('unused');
      },
      remove: () => undefined,
    } as unknown as Pick<AgentConnectionService, 'bind' | 'setGatewayState' | 'remove'>,
    now: () => clock.value,
  });
  assert.throws(
    () => failing.createAccount({ agentId: 'agent-cloud', label: 'fail-on-bind' }),
    /simulated-bind-failure/,
  );
  assert.equal(vault.list('workbuddy-cloud-oauth').length, 0, '凭据应随绑定失败一起回滚');
  const count = handle.sqlite.prepare('SELECT COUNT(*) AS count FROM agent_connections').get() as {
    count: number;
  };
  assert.equal(count.count, 0);
});

test('绑定后 write 失败：两表同时回滚，重试成功且只有一条绑定', async (t) => {
  const { config, transport, credentials, stateStore, vault, connections, clock, handle } = await fixture(t);
  let failWrite = true;
  const flakyCredentials: CloudCredentialStore = {
    create: (label) => credentials.create(label),
    read: (accountRef) => credentials.read(accountRef),
    write: (accountRef, record) => {
      if (failWrite) throw new Error('simulated-write-after-bind-failure');
      credentials.write(accountRef, record);
    },
    delete: (accountRef) => credentials.delete(accountRef),
  };
  const flaky = new WorkBuddyCloudService({
    config,
    transport,
    credentials: flakyCredentials,
    stateStore,
    secretResolver: vault,
    connections,
    now: () => clock.value,
  });
  assert.throws(
    () => flaky.createAccount({ agentId: 'agent-cloud', label: 'retry-after-write' }),
    /simulated-write-after-bind-failure/,
  );
  assert.equal(vault.list('workbuddy-cloud-oauth').length, 0, '失败后凭据引用必须回滚');
  assert.equal(
    (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM agent_connections').get() as { count: number }).count,
    0,
    '失败后不能留下无凭据的连接',
  );

  failWrite = false;
  const retried = flaky.createAccount({ agentId: 'agent-cloud', label: 'retry-after-write' });
  assert.ok(retried.connectionId);
  assert.equal(retried.label, 'retry-after-write');
  assert.equal(vault.list('workbuddy-cloud-oauth').length, 1);
  assert.equal(
    (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM agent_connections').get() as { count: number }).count,
    1,
  );
});

test('绑定后 read 失败：同样回滚并可重试', async (t) => {
  const { config, transport, credentials, stateStore, vault, connections, clock, handle } = await fixture(t);
  let failRead = true;
  const flakyCredentials: CloudCredentialStore = {
    create: (label) => credentials.create(label),
    read: (accountRef) => {
      if (failRead) throw new Error('simulated-read-after-bind-failure');
      return credentials.read(accountRef);
    },
    write: (accountRef, record) => credentials.write(accountRef, record),
    delete: (accountRef) => credentials.delete(accountRef),
  };
  const flaky = new WorkBuddyCloudService({
    config,
    transport,
    credentials: flakyCredentials,
    stateStore,
    secretResolver: vault,
    connections,
    now: () => clock.value,
  });
  assert.throws(
    () => flaky.createAccount({ agentId: 'agent-cloud', label: 'retry-after-read' }),
    /simulated-read-after-bind-failure/,
  );
  assert.equal(vault.list('workbuddy-cloud-oauth').length, 0);
  assert.equal(
    (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM agent_connections').get() as { count: number }).count,
    0,
  );

  failRead = false;
  const retried = flaky.createAccount({ agentId: 'agent-cloud', label: 'retry-after-read' });
  assert.ok(retried.connectionId);
  assert.equal(vault.list('workbuddy-cloud-oauth').length, 1);
  assert.equal(
    (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM agent_connections').get() as { count: number }).count,
    1,
  );
});
