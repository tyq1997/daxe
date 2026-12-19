import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { GatewayResponse, GatewayTransport, HttpRequestInit, SseEvent } from '@daex/adapters';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { issues, teams } from '../../db/schema.ts';
import { AgentConnectionService } from '../agent-connections/service.ts';
import { RunService } from './service.ts';

const FULL_SESSION = 'sess_0123456789abcdef0123456789abcdef';
const OTHER_SESSION = 'sess_ffffffffffffffffffffffffffffffff';
const FULL_JOB = 'job_0123456789abcdef0123456789abcdef';
const OTHER_JOB = 'job_ffffffffffffffffffffffffffffffff';
const LIVE_JOB = '296f9841';

function replayUpdate(type: string, text: string, conversationRequestId: string, modelRequestId?: string) {
  return {
    sessionUpdate: type,
    messageId: `${conversationRequestId}-${type}`,
    content: { type: 'text', text },
    _meta: {
      'codebuddy.ai/conversationRequestId': conversationRequestId,
      ...(modelRequestId ? {
        'codebuddy.ai/modelRequestId': modelRequestId,
        'codebuddy.ai/requestModelId': 'hy4flash',
        'codebuddy.ai/responseModelId': 'hy4-flash',
      } : {}),
    },
  };
}

function requestIdOf(init: HttpRequestInit): string {
  return String((init.body as { id?: string })?.id ?? '');
}

function rpcResult(result: Record<string, unknown>, init?: HttpRequestInit, text = ''): GatewayResponse {
  const frames: string[] = [];
  if (text) {
    frames.push(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: FULL_SESSION,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      },
    }));
  }
  frames.push(JSON.stringify({
    jsonrpc: '2.0',
    id: init ? requestIdOf(init) : 'mock',
    result,
  }));
  return { status: 200, body: { message: frames.map((frame) => `data: ${frame}\n\n`).join('') } };
}

function rpcError(code: number, message: string, init?: HttpRequestInit): GatewayResponse {
  const frame = { jsonrpc: '2.0', id: init ? requestIdOf(init) : 'mock', error: { code, message } };
  return { status: 200, body: { message: `data: ${JSON.stringify(frame)}\n\n` } };
}

class GatewayMock implements GatewayTransport {
  readonly calls: Array<{ method: string; url: string; init: HttpRequestInit }> = [];
  readonly polls = new Map<string, number>();
  readonly stoppedJobs = new Set<string>();
  readonly acpPrompts: Array<{ sessionId: string; text: string }> = [];
  private readonly jobRuns = new Map<string, string>();
  private dispatchCount = 0;
  defaultJobId = FULL_JOB;
  terminalAfter = 2;
  block = false;
  stopError = '';
  acpLoadSessionId = FULL_SESSION;
  acpEchoSessionId = true;
  responderSessions: Array<{ id: string; cwd: string }> | null = null;
  sessionsCalls = 0;
  dropSessionAfter = Number.POSITIVE_INFINITY;
  acpLoadError: { code: number; message: string } | null = null;
  acpCapabilities: Record<string, unknown> = { loadSession: true };
  acpPromptStopReason = 'end_turn';
  acpPromptText = 'mock resume reply';
  acpPromptResponseOverride: ((init: HttpRequestInit) => GatewayResponse) | null = null;
  liveJob = false;
  liveCwd = '';
  liveReplyPolls = 0;
  liveReplySnapshots?: string[];
  liveReplyMode: 'answer' | 'disconnect' | 'wait' = 'answer';
  livePrompt: string | null = null;
  onLiveReply?: () => void;
  liveJobDetailOverride?: () => Record<string, unknown>;
  liveJobSessionAlias = false;

  async request(method: string, url: string, init: HttpRequestInit): Promise<GatewayResponse> {
    this.calls.push({ method, url, init });
    if (url.includes('/sessions')) {
      const cwd = new URL(url).searchParams.get('cwd') ?? '';
      this.sessionsCalls += 1;
      const sessions = this.sessionsCalls > this.dropSessionAfter ? [] : (this.responderSessions ?? [{ id: FULL_SESSION, cwd }]);
      return { status: 200, body: { data: { sessions } } };
    }
    if (url.endsWith('/api/v1/acp/connect')) {
      return { status: 200, body: { connectionId: 'acp-mock-1' } };
    }
    if (url.endsWith('/api/v1/acp') && method === 'DELETE') {
      return { status: 200, body: { data: {} } };
    }
    if (url.endsWith('/api/v1/acp') && method === 'POST') {
      const body = (init.body ?? {}) as { method?: string; params?: Record<string, unknown> };
      const params = body.params ?? {};
      if (body.method === 'initialize') return rpcResult({ agentCapabilities: this.acpCapabilities }, init);
      if (body.method === 'session/load') {
        if (this.acpLoadError) return rpcError(this.acpLoadError.code, this.acpLoadError.message, init);
        return rpcResult(this.acpEchoSessionId ? { sessionId: this.acpLoadSessionId } : {}, init);
      }
      if (body.method === 'session/prompt') {
        const prompt = Array.isArray(params['prompt']) ? params['prompt'] : [];
        const first = prompt[0] as { text?: string } | undefined;
        this.acpPrompts.push({
          sessionId: typeof params['sessionId'] === 'string' ? params['sessionId'] : '',
          text: typeof first?.['text'] === 'string' ? first['text'] : '',
        });
        if (this.acpPromptResponseOverride) return this.acpPromptResponseOverride(init);
        return rpcResult({ stopReason: this.acpPromptStopReason }, init, this.acpPromptText);
      }
      return rpcResult({}, init);
    }
    if (method === 'POST' && url.endsWith('/api/v1/jobs')) {
      const body = (init.body ?? {}) as { name?: string; cwd?: string };
      const runId = String(body.name ?? '').replace(/^daex:/, '');
      const jobId = this.dispatchCount === 0 ? this.defaultJobId : OTHER_JOB;
      this.dispatchCount += 1;
      this.jobRuns.set(jobId, runId);
      if (this.liveJob) this.liveCwd = body.cwd ?? '';
      return { status: 200, body: { data: {
        id: jobId, state: 'working', status: 'busy',
        ...(this.liveJobSessionAlias ? { sessionId: FULL_SESSION } : {}),
      } } };
    }
    if (method === 'POST' && url.endsWith('/reply')) {
      assert.ok(this.liveJob);
      assert.ok(url.endsWith(`/${LIVE_JOB}/reply`));
      const body = init.body as { text: string; bash: boolean };
      assert.equal(body.bash, false);
      assert.equal(this.livePrompt, null, '一条续接只能发送一次');
      this.livePrompt = body.text;
      this.onLiveReply?.();
      if (this.liveReplyMode === 'disconnect') throw new Error('fetch failed');
      return { status: 200, body: { data: {} } };
    }
    if (method === 'GET' && url.includes('/transcript')) {
      if (this.liveJob) {
        const updates = [
          replayUpdate('user_message_chunk', 'first', 'first-conversation'),
          replayUpdate('agent_message_chunk', 'first answer', 'first-conversation', 'first-model'),
        ];
        if (this.livePrompt !== null && ++this.liveReplyPolls >= (this.liveReplySnapshots ? 1 : 2)
          && this.liveReplyMode === 'answer') {
          const responses = this.liveReplySnapshots;
          const text = responses?.[Math.min(this.liveReplyPolls, responses.length) - 1] ?? 'new response to the same prompt';
          updates.push(replayUpdate('user_message_chunk', this.livePrompt, 'reply-conversation'),
            replayUpdate('agent_thought_chunk', 'private thought', 'reply-conversation'),
            replayUpdate('agent_message_chunk', text, 'reply-conversation', 'reply-model'));
        }
        return { status: 200, body: { data: { sessionId: FULL_SESSION, updates } } };
      }
      return {
        status: 200,
        body: {
          data: {
            sessionId: FULL_SESSION,
            updates: [{ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mock done' } } }],
          },
        },
      };
    }
    if (method === 'POST' && url.includes('/stop')) {
      const id = decodeURIComponent(url.split('/api/v1/jobs/')[1] ?? '').split('/')[0] ?? '';
      if (this.stopError) {
        return { status: 500, body: { error: { code: this.stopError, message: 'stop rejected by upstream' } } };
      }
      this.stoppedJobs.add(id);
      return { status: 200, body: { data: { stopped: true } } };
    }
    if (method === 'GET' && url.includes('/api/v1/jobs/')) {
      const id = decodeURIComponent(url.split('/api/v1/jobs/')[1] ?? '').split('/')[0] ?? '';
      const jobKey = this.liveJob && id === FULL_SESSION ? LIVE_JOB : id;
      const count = (this.polls.get(jobKey) ?? 0) + 1;
      this.polls.set(jobKey, count);
      const stopped = this.stoppedJobs.has(id);
      const settled = !this.block && !stopped && count >= this.terminalAfter;
      if (this.liveJob) {
        return { status: 200, body: { data: { job: {
          id: LIVE_JOB, shortId: LIVE_JOB, sessionId: FULL_SESSION, cwd: this.liveCwd, alive: true, settled,
          state: settled ? 'done' : 'working', status: settled ? 'idle' : 'busy',
          idleSince: this.liveReplyPolls >= (this.liveReplySnapshots ? 1 : 3) && this.liveReplyMode === 'answer' ? 200 : 100,
          ...this.liveJobDetailOverride?.(),
        } } } };
      }
      return {
        status: 200,
        body: {
          data: {
            id,
            name: `daex:${this.jobRuns.get(id) ?? 'run-1'}`,
            sessionId: FULL_SESSION,
            state: stopped ? 'stopped' : settled ? 'done' : 'working',
            status: stopped ? 'stopped' : settled ? 'idle' : 'busy',
            settled,
          },
        },
      };
    }
    return { status: 200, body: { data: { status: 'ok' } } };
  }

  async *stream(_url: string, _init: HttpRequestInit): AsyncIterable<SseEvent> {
    yield { id: '1', event: 'snapshot', data: '[]' };
  }

  callsFor(method: string, rpcMethod: string): Array<{ init: HttpRequestInit }> {
    return this.calls.filter((call) => call.method === method && call.url.endsWith('/api/v1/acp')
      && ((call.init.body as { method?: string } | undefined)?.method === rpcMethod));
  }

  posts(): Array<Record<string, unknown>> {
    return this.calls
      .filter((call) => call.method === 'POST' && call.url.endsWith('/api/v1/jobs'))
      .map((call) => call.init.body as Record<string, unknown>);
  }

  stops(): string[] {
    return this.calls
      .filter((call) => call.url.includes('/stop'))
      .map((call) => decodeURIComponent(call.url.split('/api/v1/jobs/')[1] ?? '').split('/')[0] ?? '');
  }
}

function setup(t: TestContext): {
  handle: ReturnType<typeof openDatabase>;
  service: RunService;
  transport: GatewayMock;
  dir: string;
  repoDir: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'daex-wb-gateway-'));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 20 }); } catch { /* Windows 句柄 */ }
  });
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir);
  execFileSync('git', ['init', '-q', repoDir], { stdio: 'ignore' });
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  handle.db.insert(teams).values({ id: 'team-wb', name: 'WorkBuddy', key: 'WB' }).run();
  handle.sqlite
    .prepare("insert into agents (id, name, adapter_type, platform_id, scope, created_at, updated_at, version) values ('agent-wb','WB','workbuddy','workbuddy','remote','2026-12-05T00:00:00.000Z','2026-12-05T00:00:00.000Z',1)")
    .run();
  handle.db.insert(issues).values({
    id: 'issue-wb', identifier: 'WB-1', title: 'gateway run', state: 'todo', priority: 'medium',
    creatorType: 'user', creatorId: 'u1', teamId: 'team-wb',
  }).run();
  handle.db.insert(issues).values({
    id: 'issue-wb-2', identifier: 'WB-2', title: 'bypass run', state: 'todo', priority: 'medium',
    creatorType: 'user', creatorId: 'u1', teamId: 'team-wb',
  }).run();
  const transport = new GatewayMock();
  const service = new RunService(handle, {
    runsDir: join(dir, 'runs'),
    workbuddyGateway: {
      baseUrl: 'http://127.0.0.1:18321',
      token: () => 'placeholder-token',
      transport,
      pollMs: 10,
      stopConfirmMs: 400,
      identity: (input) => ({
        deviceId: input.deviceId ?? '',
        accountRef: input.accountRef ?? '',
        cwd: input.workdir,
      }),
    },
  });
  t.after(() => closeDatabase(handle));
  return { handle, service, transport, dir, repoDir };
}

async function waitTerminal(service: RunService, runId: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const state = service.get(runId).state;
    if (state === 'succeeded' || state === 'failed' || state === 'canceled') return;
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
  }
  assert.fail(
    `run ${runId} 未在限定时间内终态: state=${service.get(runId).state}; ` +
    `events=${JSON.stringify(service.events(runId).map((event) => ({ type: event.type, payload: event.payload })))}`,
  );
}

async function waitEvent(
  service: RunService,
  runId: string,
  match: (type: string, payload: Record<string, unknown>) => boolean,
): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    if (service.events(runId).some((event) => match(event.type, (event.payload ?? {}) as Record<string, unknown>))) return;
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
  }
  assert.fail(`run ${runId} 未收到预期事件: ${JSON.stringify(service.events(runId).map((e) => [e.type, e.payload]))}`);
}

function jobEvents(service: RunService, runId: string): Record<string, unknown>[] {
  return service.events(runId)
    .filter((event) => event.type === 'job')
    .map((event) => (event.payload ?? {}) as Record<string, unknown>);
}

test('RunService 走网关派发 Jobs，终态/会话/jobId 回写连接绑定', async (t) => {
  const { handle, service, transport } = setup(t);
  const view = service.start('issue-wb', {
    agentId: 'agent-wb',
    sessionKey: 'WB-1',
    sessionMode: 'new',
    deviceId: 'dev-1',
    accountRef: 'vault-key-1',
    prompt: '只回复 OK',
    timeoutMs: 3_000,
  });
  await waitTerminal(service, view.id);
  assert.equal(service.get(view.id).state, 'succeeded');

  const post = transport.posts()[0];
  assert.ok(post);
  assert.equal(post['sourceSessionId'], undefined);
  assert.equal(post['permissionMode'], 'bypassPermissions');
  assert.equal(post['name'], `daex:${view.id}`);

  const events = service.events(view.id);
  const jobEvent = events.find((event) => event.type === 'job');
  assert.ok(jobEvent, '应写入 job 事件');
  const payload = jobEvent.payload as Record<string, unknown>;
  assert.equal(payload['jobId'], FULL_JOB);
  assert.equal(payload['sessionId'], FULL_SESSION);

  const connections = new AgentConnectionService(handle).list('agent-wb');
  assert.equal(connections.length, 1);
  assert.equal(connections[0]?.upstreamSessionId, FULL_SESSION);
  assert.equal(connections[0]?.lastJobId, FULL_JOB);
});

test('resume 走 ACP session/load 确认原会话后才发 prompt，不新建 Job', async (t) => {
  const { handle, service, transport, repoDir } = setup(t);
  const first = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'new',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'first', timeoutMs: 3_000,
  });
  await waitTerminal(service, first.id);
  const bound = new AgentConnectionService(handle).list('agent-wb')[0];
  assert.equal(bound?.upstreamSessionId, FULL_SESSION);
  assert.equal(bound?.lastJobId, FULL_JOB);

  const second = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 3_000,
  });
  await waitTerminal(service, second.id);
  assert.equal(service.get(second.id).state, 'succeeded');

  const loads = transport.callsFor('POST', 'session/load');
  assert.equal(loads.length, 1);
  assert.equal((loads[0]?.init.body as { params: Record<string, unknown> }).params['sessionId'], FULL_SESSION);
  const prompts = transport.callsFor('POST', 'session/prompt');
  assert.equal(prompts.length, 1);
  const promptParams = (prompts[0]?.init.body as { params: Record<string, unknown> }).params;
  assert.equal(promptParams['sessionId'], FULL_SESSION);
  assert.deepEqual(promptParams['prompt'], [{ type: 'text', text: 'second' }]);
  assert.equal(transport.callsFor('POST', 'session/new').length, 0);
  assert.equal(transport.posts().length, 1, '续接不应再派发 Jobs');

  const connections = new AgentConnectionService(handle).list('agent-wb');
  assert.equal(connections.length, 1, '续接不应新建连接绑定');
  assert.equal(connections[0]?.upstreamSessionId, FULL_SESSION);
});

test('ACP load 不回显 sessionId：按会话列表复核原会话后才发 prompt', async (t) => {
  const { handle, service, transport, repoDir } = setup(t);
  transport.acpEchoSessionId = false;
  const first = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'new',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'first', timeoutMs: 3_000,
  });
  await waitTerminal(service, first.id);
  const bound = new AgentConnectionService(handle).list('agent-wb')[0];
  const second = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 3_000,
  });
  await waitTerminal(service, second.id);
  assert.equal(service.get(second.id).state, 'succeeded');
  const status = service.events(second.id).find((event) => event.type === 'status'
    && (event.payload as Record<string, unknown>)['confirmation'] === 'session-list');
  assert.ok(status, '应记录会话列表复核证据');
  assert.equal(transport.callsFor('POST', 'session/prompt').length, 1);
  assert.equal(new AgentConnectionService(handle).list('agent-wb')[0]?.upstreamSessionId, bound?.upstreamSessionId);
});

test('ACP load 不回显且会话列表无目标：明确失败且不发 prompt', async (t) => {
  const { service, transport, repoDir } = setup(t);
  transport.acpEchoSessionId = false;
  const first = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'new',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'first', timeoutMs: 3_000,
  });
  await waitTerminal(service, first.id);
  // 预检时会话存在；load 后复核时目标消失，必须拒绝发 prompt。
  transport.dropSessionAfter = 1;
  const second = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 3_000,
  });
  await waitTerminal(service, second.id);
  assert.equal(service.get(second.id).state, 'failed');
  assert.match(service.get(second.id).errorMessage ?? '', /会话列表中找不到目标会话/);
  assert.equal(transport.callsFor('POST', 'session/prompt').length, 0);
  assert.equal(transport.callsFor('POST', 'session/new').length, 0);
});

test('ACP 返回错误会话：明确失败且不创建新会话', async (t) => {
  const { handle, service, transport, repoDir } = setup(t);
  transport.acpLoadSessionId = OTHER_SESSION;
  const first = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'new',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'first', timeoutMs: 3_000,
  });
  await waitTerminal(service, first.id);
  const bound = new AgentConnectionService(handle).list('agent-wb')[0];
  assert.equal(bound?.upstreamSessionId, FULL_SESSION);
  assert.equal(bound?.lastJobId, FULL_JOB);

  const second = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 3_000,
  });
  await waitTerminal(service, second.id);
  assert.equal(service.get(second.id).state, 'failed');
  assert.match(service.get(second.id).errorMessage ?? '', /不是绑定的原会话/);
  assert.equal(transport.callsFor('POST', 'session/prompt').length, 0);
  assert.equal(transport.callsFor('POST', 'session/new').length, 0);
  assert.equal(transport.posts().length, 1);

  const connection = new AgentConnectionService(handle).list('agent-wb')[0];
  assert.equal(connection?.upstreamSessionId, bound?.upstreamSessionId);
  assert.equal(connection?.lastJobId, bound?.lastJobId, '失败续接应保留原 jobId');
});

test('RunService 分别回写 ACP 加载超时和执行超时，绑定仍指向原会话', async (t) => {
  const { service, transport, repoDir, handle } = setup(t);
  const input = {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'timeout stages', timeoutMs: 3_000,
  };
  const first = service.start('issue-wb', { ...input, sessionMode: 'new' });
  await waitTerminal(service, first.id);

  transport.acpLoadError = { code: -32000, message: 'timeout' };
  const load = service.start('issue-wb', { ...input, sessionMode: 'resume' });
  await waitTerminal(service, load.id);
  assert.equal(service.get(load.id).errorCode, 'ACP_LOAD_TIMEOUT');
  assert.equal(transport.callsFor('POST', 'session/prompt').length, 0);

  transport.acpLoadError = null;
  transport.acpPromptResponseOverride = (init) => rpcError(-32000, 'timeout', init);
  const prompt = service.start('issue-wb', { ...input, sessionMode: 'resume' });
  await waitTerminal(service, prompt.id);
  assert.equal(service.get(prompt.id).errorCode, 'ACP_PROMPT_TIMEOUT');
  assert.equal(transport.callsFor('POST', 'session/prompt').length, 1);
  assert.equal(transport.posts().length, 1);
  assert.equal(transport.callsFor('POST', 'session/new').length, 0);
  assert.equal(new AgentConnectionService(handle).list('agent-wb')[0]?.upstreamSessionId, FULL_SESSION);
});

test('ACP 未登录：明确失败且不创建新会话', async (t) => {
  const { handle, service, transport, repoDir } = setup(t);
  transport.acpLoadError = { code: -32000, message: 'Authentication required' };
  const first = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'new',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'first', timeoutMs: 3_000,
  });
  await waitTerminal(service, first.id);
  const bound = new AgentConnectionService(handle).list('agent-wb')[0];
  assert.equal(bound?.upstreamSessionId, FULL_SESSION);
  assert.equal(bound?.lastJobId, FULL_JOB);

  const second = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 3_000,
  });
  await waitTerminal(service, second.id);
  assert.equal(service.get(second.id).state, 'failed');
  assert.match(service.get(second.id).errorMessage ?? '', /ACP 未登录|Authentication required/);
  assert.equal(transport.callsFor('POST', 'session/prompt').length, 0);
  assert.equal(transport.callsFor('POST', 'session/new').length, 0);
  assert.equal(transport.posts().length, 1);
  assert.equal(new AgentConnectionService(handle).list('agent-wb')[0]?.upstreamSessionId, bound?.upstreamSessionId);
});

test('ACP 不支持 loadSession：明确失败且不创建新会话', async (t) => {
  const { handle, service, transport, repoDir } = setup(t);
  transport.acpCapabilities = { loadSession: false };
  const first = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'new',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'first', timeoutMs: 3_000,
  });
  await waitTerminal(service, first.id);
  const bound = new AgentConnectionService(handle).list('agent-wb')[0];
  assert.equal(bound?.upstreamSessionId, FULL_SESSION);
  assert.equal(bound?.lastJobId, FULL_JOB);
  const second = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 3_000,
  });
  await waitTerminal(service, second.id);
  assert.equal(service.get(second.id).state, 'failed');
  assert.match(service.get(second.id).errorMessage ?? '', /不支持 session\/load/);
  assert.equal(transport.callsFor('POST', 'session/load').length, 0);
  assert.equal(transport.callsFor('POST', 'session/prompt').length, 0);
  assert.equal(transport.callsFor('POST', 'session/new').length, 0);
  assert.equal(transport.posts().length, 1);
});

test('取消：stop_requested 与远端 stopped 分别回执，旁路 job 仍在运行', async (t) => {
  const { service, transport, repoDir } = setup(t);
  transport.block = true;
  const target = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'new',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'long', timeoutMs: 4_000,
  });
  const bypass = service.start('issue-wb-2', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-2', sessionMode: 'new',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'bypass', timeoutMs: 4_000,
  });
  for (let i = 0; i < 300 && transport.posts().length < 2; i += 1) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
  }
  assert.equal(transport.posts().length, 2);
  service.cancel(target.id);
  await waitEvent(service, target.id, (type, payload) => type === 'job' && payload['state'] === 'stopped');
  await waitEvent(service, target.id, (type, payload) => type === 'done' && payload['status'] === 'failed');
  // 让 execute() 的日志/评论落盘完成后再关闭测试库。
  await new Promise<void>((resolve) => { setTimeout(resolve, 100); });

  const stops = transport.stops();
  assert.deepEqual(stops, [FULL_JOB]);
  assert.ok(!stops.includes(OTHER_JOB), '旁路 job 不应被停止');
  const events = jobEvents(service, target.id);
  const requested = events.find((event) => event['state'] === 'stop_requested');
  const stopped = events.find((event) => event['state'] === 'stopped');
  assert.ok(requested, '应记录本地取消请求');
  assert.equal(requested['confirmed'], false);
  assert.ok(stopped, '应记录远端已停止');
  assert.equal(stopped['confirmed'], true);
  const evidence = stopped['evidence'] as Record<string, unknown>;
  assert.equal(evidence['state'], 'stopped');
  assert.equal(transport.polls.get(FULL_JOB)! > 0, true, '停止确认必须回读目标 job');
  assert.equal(service.get(bypass.id).state, 'running');
  service.cancel(bypass.id);
  await waitEvent(service, bypass.id, (type, payload) => type === 'done' && payload['status'] === 'failed');
  await new Promise<void>((resolve) => { setTimeout(resolve, 100); });
});

test('stop 上游 INTERNAL_ERROR：保留明确错误，不写 stopped 回执，也不停旁路', async (t) => {
  const { service, transport, repoDir } = setup(t);
  transport.block = true;
  transport.stopError = 'INTERNAL_ERROR';
  const target = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'new',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'long', timeoutMs: 4_000,
  });
  const bypass = service.start('issue-wb-2', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-2', sessionMode: 'new',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'bypass', timeoutMs: 4_000,
  });
  for (let i = 0; i < 300 && transport.posts().length < 2; i += 1) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
  }
  service.cancel(target.id);
  await waitEvent(service, target.id, (type, payload) => type === 'job' && payload['state'] === 'stop_failed');
  await waitEvent(service, target.id, (type, payload) => type === 'done' && payload['status'] === 'failed');
  // 让 execute() 的日志/评论落盘完成后再关闭测试库。
  await new Promise<void>((resolve) => { setTimeout(resolve, 100); });

  assert.ok(!jobEvents(service, target.id).some((event) => event['state'] === 'stopped'));
  assert.ok(!jobEvents(service, target.id).some((event) => event['state'] === 'stop_requested'));
  const failed = jobEvents(service, target.id).find((event) => event['state'] === 'stop_failed');
  assert.equal(failed?.['errorCode'], 'INTERNAL_ERROR');
  assert.equal(failed?.['confirmed'], false);
  assert.equal(transport.stops().length, 1);
  assert.ok(!transport.stops().includes(OTHER_JOB));
  assert.equal(service.get(bypass.id).state, 'running');
  service.cancel(bypass.id);
  await waitEvent(service, bypass.id, (type, payload) => type === 'done' && payload['status'] === 'failed');
  await new Promise<void>((resolve) => { setTimeout(resolve, 100); });
});

async function seedBoundSession(t: TestContext, liveJob: boolean | 'session-alias' = false): Promise<{
  handle: ReturnType<typeof openDatabase>;
  service: RunService;
  transport: GatewayMock;
  repoDir: string;
  firstRunId: string;
}> {
  const seeded = setup(t);
  seeded.transport.liveJob = Boolean(liveJob);
  seeded.transport.liveJobSessionAlias = liveJob === 'session-alias';
  if (liveJob) seeded.transport.defaultJobId = LIVE_JOB;
  const first = seeded.service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: seeded.repoDir, sessionKey: 'WB-1', sessionMode: 'new',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'first', timeoutMs: 3_000, model: 'hy4flash',
  });
  await waitTerminal(seeded.service, first.id);
  assert.equal(seeded.service.get(first.id).state, 'succeeded');
  return { ...seeded, firstRunId: first.id };
}

test('RunService 使用短 Job 绑定查详情并向固定的原 Job reply，回写两轮独立模型和两条成功评论', async (t) => {
  const { handle, service, transport, repoDir, firstRunId } = await seedBoundSession(t, true);
  const resumed = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'first', timeoutMs: 3_000, model: 'hy4flash',
  });
  await waitTerminal(service, resumed.id);
  assert.equal(service.get(resumed.id).state, 'succeeded');
  assert.equal(transport.posts().length, 1);
  assert.equal(transport.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/reply')).length, 1);
  assert.equal(transport.acpPrompts.length, 0);
  assert.ok(transport.liveReplyPolls >= 3);
  const events = service.events(resumed.id);
  assert.deepEqual(events.filter(({ type }) => type === 'text').map(({ payload }) => payload), [{
    sessionId: FULL_SESSION, conversationRequestId: 'reply-conversation', source: 'job-reply',
    text: 'new response to the same prompt',
  }]);
  for (const [runId, modelRequestId] of [[firstRunId, 'first-model'], [resumed.id, 'reply-model']] as const) {
    const model = service.events(runId)
      .find(({ type, payload }) => type === 'model' && (payload as { actual?: string }).actual)?.payload;
    assert.equal((model as { runId?: string })?.runId, runId);
    assert.equal((model as { modelRequestId?: string })?.modelRequestId, modelRequestId);
    assert.equal((model as { actual?: string })?.actual, 'hy4-flash');
  }
  const bound = new AgentConnectionService(handle).list('agent-wb')[0];
  assert.equal(bound?.upstreamSessionId, FULL_SESSION);
  assert.equal(bound?.lastJobId, LIVE_JOB);
  const notes = handle.sqlite.prepare('select body from comments where issue_id = ?').all('issue-wb') as Array<{ body: string }>;
  for (const runId of [firstRunId, resumed.id]) {
    assert.ok(notes.some(({ body }) => body.startsWith(`Run ${runId} 执行成功`)));
  }
});

test('RunService 发现同会话下的 Job 被替换时失败，保留原绑定且不走 ACP', async (t) => {
  for (const phase of ['before-reply', 'after-reply'] as const) {
    const { handle, service, transport, repoDir } = await seedBoundSession(t, 'session-alias');
    const connections = new AgentConnectionService(handle);
    assert.equal(connections.list('agent-wb')[0]?.lastJobId, FULL_SESSION);
    let lookups = 0;
    transport.liveJobDetailOverride = () => {
      const replaced = phase === 'before-reply' ? ++lookups >= 2 : transport.livePrompt !== null;
      return replaced ? { id: '87231bac', shortId: '87231bac' } : {};
    };
    const resumed = service.start('issue-wb', {
      agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
      deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 3_000,
    });
    await waitTerminal(service, resumed.id);
    assert.equal(service.get(resumed.id).state, 'failed');
    assert.equal(service.get(resumed.id).errorCode, 'IDENTITY_MISMATCH');
    assert.equal(service.events(resumed.id).some(({ type }) => type === 'text'), false);
    assert.equal(transport.calls.filter(({ method, url }) => method === 'POST' && url.endsWith('/reply')).length,
      Number(phase === 'after-reply'));
    assert.equal(transport.calls.some(({ url }) => url.includes('/acp')), false);
    assert.equal(connections.list('agent-wb')[0]?.upstreamSessionId, FULL_SESSION);
    assert.equal(connections.list('agent-wb')[0]?.lastJobId, FULL_SESSION);
  }
});

test('RunService 原 Job 投递失联或超时不会切到 ACP，也不会再发一次', async (t) => {
  for (const mode of ['disconnect', 'wait'] as const) {
    const { service, transport, repoDir } = await seedBoundSession(t, true);
    transport.liveReplyMode = mode;
    const resumed = service.start('issue-wb', {
      agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
      deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 1_000,
    });
    await waitTerminal(service, resumed.id);
    assert.equal(service.get(resumed.id).state, 'failed');
    assert.equal(service.get(resumed.id).errorCode, mode === 'disconnect' ? 'JOB_REPLY_UNCERTAIN' : 'JOB_REPLY_TIMEOUT');
    assert.equal(transport.posts().length, 1);
    assert.equal(transport.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/reply')).length, 1);
    assert.equal(transport.acpPrompts.length, 0);
    assert.equal(service.events(resumed.id).some(({ type }) => type === 'text'), false);
  }
});

test('RunService 跨查询回放一直缩短时没有成功回写或第二次派发', async (t) => {
  const { handle, service, transport, repoDir } = await seedBoundSession(t, true);
  transport.liveReplySnapshots = ['part1part2', 'part1', 'part1', 'part1'];
  const resumed = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 1_200, model: 'hy4flash',
  });
  await waitTerminal(service, resumed.id);
  assert.equal(service.get(resumed.id).state, 'failed');
  assert.equal(service.get(resumed.id).errorCode, 'JOB_REPLY_TIMEOUT');
  assert.ok(transport.liveReplyPolls >= 4);
  assert.equal(transport.posts().length, 1);
  assert.equal(transport.calls.filter(({ method, url }) => method === 'POST' && url.endsWith('/reply')).length, 1);
  assert.equal(transport.acpPrompts.length, 0);
  const events = service.events(resumed.id);
  assert.equal(events.some(({ type }) => type === 'text' || type === 'model'), false);
  assert.equal(events.some(({ type, payload }) => type === 'done'
    && (payload as Record<string, unknown>)['status'] === 'succeeded'), false);
  const comments = handle.sqlite.prepare('select body from comments where issue_id = ?').all('issue-wb') as Array<{ body: string }>;
  assert.equal(comments.some(({ body }) => body.startsWith(`Run ${resumed.id} 执行成功`)), false);
});

test('RunService 取消已投递的原 Job 回复只停止本地等待', { timeout: 8_000 }, async (t) => {
  const { handle, service, transport, repoDir } = await seedBoundSession(t, true);
  transport.liveReplyMode = 'wait';
  const posted = new Promise<void>((resolve) => { transport.onLiveReply = resolve; });
  const resumed = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 3_000,
  });
  await posted;
  service.cancel(resumed.id);
  await waitEvent(service, resumed.id, (type, payload) => type === 'error'
    && payload['code'] === 'JOB_REPLY_CANCELED' && payload['attempted'] === true);
  assert.equal(service.get(resumed.id).state, 'canceled');
  assert.equal(transport.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/reply')).length, 1);
  assert.equal(transport.acpPrompts.length, 0);
  assert.deepEqual(transport.stops(), []);
  assert.equal(new AgentConnectionService(handle).list('agent-wb')[0]?.lastJobId, LIVE_JOB);
});

test('R3：Daxe 读到 ACP 正常续接输出与 end_turn 终态', async (t) => {
  const { handle, service, transport, repoDir } = await seedBoundSession(t);
  transport.acpPromptText = '真实续接输出';
  transport.acpPromptStopReason = 'end_turn';
  const resumed = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 3_000,
  });
  await waitTerminal(service, resumed.id);
  assert.equal(service.get(resumed.id).state, 'succeeded');
  assert.ok(service.events(resumed.id).some((event) => event.type === 'text'
    && String((event.payload as { text?: string })?.text ?? '').includes('真实续接输出')));
  const done = service.events(resumed.id).find((event) => event.type === 'done');
  assert.equal((done?.payload as { status?: string })?.status, 'succeeded');
  assert.equal((done?.payload as { stopReason?: string })?.stopReason, 'end_turn');
  assert.equal(new AgentConnectionService(handle).list('agent-wb')[0]?.upstreamSessionId, FULL_SESSION);
  assert.equal(transport.posts().length, 1, '续接不得新建 Job');
});

test('续接只有 end_turn 时 RunService 记录 ACP_OUTPUT_MISSING，保持原会话绑定', async (t) => {
  const { handle, service, transport, repoDir } = await seedBoundSession(t);
  transport.acpPromptText = '';
  const resumed = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 3_000,
  });
  await waitTerminal(service, resumed.id);
  const run = service.get(resumed.id);
  assert.equal(run.state, 'failed');
  assert.equal(run.exitCode, 1);
  assert.equal(run.errorCode, 'ACP_OUTPUT_MISSING');
  assert.match(run.errorMessage ?? '', /本轮的助手正文/);
  assert.equal(service.log(resumed.id), undefined);
  const events = service.events(resumed.id);
  assert.equal(events.some(({ type }) => type === 'text'), false);
  const error = events.find(({ type }) => type === 'error')?.payload;
  assert.deepEqual(error, {
    code: 'ACP_OUTPUT_MISSING', message: run.errorMessage,
    stage: 'prompt', targetSessionId: FULL_SESSION, stopReason: 'end_turn',
  });
  assert.equal(new AgentConnectionService(handle).list('agent-wb')[0]?.upstreamSessionId, FULL_SESSION);
  assert.equal(transport.posts().length, 1);
});

test('R3：ACP 取消时 Daxe 读到停止原因且不写 succeeded', async (t) => {
  const { handle, service, transport, repoDir } = await seedBoundSession(t);
  transport.acpPromptText = '取消前半句输出';
  transport.acpPromptStopReason = 'cancelled';
  const resumed = service.start('issue-wb', {
    agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
    deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 3_000,
  });
  await waitTerminal(service, resumed.id);
  assert.equal(service.get(resumed.id).state, 'canceled');
  assert.equal(service.get(resumed.id).errorCode, 'ACP_CANCELLED');
  assert.ok(service.events(resumed.id).some((event) => event.type === 'text'
    && String((event.payload as { text?: string })?.text ?? '').includes('取消前半句输出')));
  const done = service.events(resumed.id).find((event) => event.type === 'done');
  assert.equal((done?.payload as { status?: string })?.status, 'canceled');
  assert.equal((done?.payload as { stopReason?: string })?.stopReason, 'cancelled');
  assert.equal(new AgentConnectionService(handle).list('agent-wb')[0]?.upstreamSessionId, FULL_SESSION);
  assert.equal(transport.posts().length, 1, '取消续接不得新建 Job');
});

test('R3：空结果与错 ID 都明确失败且不写 succeeded', async (t) => {
  const cases: Array<{ name: string; reply: (init: HttpRequestInit) => GatewayResponse }> = [
    { name: '空结果', reply: (init) => rpcResult({}, init) },
    {
      name: '错 ID',
      reply: (init) => {
        const frame = { jsonrpc: '2.0', id: `wrong-${requestIdOf(init)}`, result: { stopReason: 'end_turn' } };
        return { status: 200, body: { message: `data: ${JSON.stringify(frame)}\n\n` } };
      },
    },
  ];
  for (const item of cases) {
    const { handle, service, transport, repoDir } = await seedBoundSession(t);
    transport.acpPromptResponseOverride = item.reply;
    const resumed = service.start('issue-wb', {
      agentId: 'agent-wb', repoPath: repoDir, sessionKey: 'WB-1', sessionMode: 'resume',
      deviceId: 'dev-1', accountRef: 'vault-key-1', prompt: 'second', timeoutMs: 3_000,
    });
    await waitTerminal(service, resumed.id);
    assert.equal(service.get(resumed.id).state, 'failed', item.name);
    assert.match(service.get(resumed.id).errorMessage ?? '', /ACP|JSON-RPC|stopReason/, item.name);
    assert.ok(!service.events(resumed.id).some((event) => event.type === 'done'
      && (event.payload as { status?: string })?.status === 'succeeded'), item.name);
    assert.equal(new AgentConnectionService(handle).list('agent-wb')[0]?.upstreamSessionId, FULL_SESSION);
    assert.equal(transport.posts().length, 1, `${item.name} 不得新建 Job`);
  }
});
