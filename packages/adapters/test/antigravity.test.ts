import type { NativeChatTurn } from '../src/codex-chat.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { RunEventInput } from '@daex/protocol';
import { AntigravityAdapter } from '../src/antigravity.ts';
import type { AgentRunInput } from '../src/types.ts';
import { payloadOf, typesOf } from './helpers.ts';

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  stdinText = '';
  readonly pid = 4242;
  killed = false;

  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      this.stdinText += chunk.toString();
    });
  }

  exit(code: number | null): void {
    this.stdout.end();
    this.stderr.end();
    queueMicrotask(() => this.emit('close', code, null));
  }
}

function collector(): { events: RunEventInput[]; input: (runId: string) => AgentRunInput } {
  const events: RunEventInput[] = [];
  const controller = new AbortController();
  return {
    events,
    input: (runId: string) => ({
      runId,
      prompt: '读取事项 TAN-1',
      signal: controller.signal,
      emit: (event) => events.push(event),
      heartbeat: () => undefined,
    }),
  };
}

test('buildSpec：stream-json 参数、无 prompt，支持 mode/effort/sandbox/timeout', () => {
  const adapter = new AntigravityAdapter({
    binary: 'C:/work/agy.exe',
    cwd: 'C:/work/repo',
    mode: 'accept-edits',
    effort: 'high',
    sandbox: true,
    timeoutSeconds: 30,
    addDirs: ['C:/work/extra'],
  });
  const spec = adapter.buildSpec();
  assert.equal(spec.command, 'C:/work/agy.exe');
  assert.equal(spec.cwd, 'C:/work/repo');
  assert.deepEqual(spec.args, [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--mode',
    'accept-edits',
    '--effort',
    'high',
    '--sandbox',
    '--print-timeout',
    '30s',
    '--add-dir',
    'C:/work/extra',
  ]);
  assert.equal(spec.args.includes('读取事项'), false, '任务正文不得进入 argv');
});

test('detect：版本探测走 agy --version，不触发模型调用', () => {
  const adapter = new AntigravityAdapter({
    detectImpl: () => ({ ok: true, version: '1.5.23' }),
  });
  assert.equal(adapter.detectDetailed().version, '1.5.23');
  assert.equal(adapter.detectDetailed().ok, true);
});

test('start：stdin 一条 user 消息，NDJSON 映射为 RunEvent，退出码 0', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new AntigravityAdapter({ spawnImpl: () => child as never });

  const run = adapter.start(input('run-1'));
  child.stdout.write('{"event":"init","conversation_id":"conv-1","init":{"tools":["claim_issue"]}}\n');
  child.stdout.write('{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"已领取"}}\n');
  child.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"完成"}}\n');
  child.exit(0);
  const result = await run;

  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(child.stdinText.trim()), {
    event: 'user',
    message: { content: '读取事项 TAN-1' },
  });
  assert.deepEqual(typesOf(events), ['status', 'text']);
  assert.equal(payloadOf(events[1], 'text').text, '已领取');
  assert.equal(adapter.conversationId('run-1'), 'conv-1');
});

test('result ERROR 且退出码 0：仍报 AUTH，不把失败当成功', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new AntigravityAdapter({ spawnImpl: () => child as never });

  const run = adapter.start(input('run-auth'));
  child.stdout.write(
    '{"event":"result","result":{"status":"ERROR","error":"authentication failed or timed out"}}\n',
  );
  child.exit(0);
  await run;

  assert.equal(events.some((event) => event.type === 'error'), true);
  const error = payloadOf(events.find((event) => event.type === 'error'), 'error');
  assert.equal(error.code, 'AUTH');
  assert.equal(error.retryable, false);
});

test('只有 result.response 时补一条文本，不重复输出', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new AntigravityAdapter({ spawnImpl: () => child as never });

  const run = adapter.start(input('run-fallback'));
  child.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"最终答复"}}\n');
  child.exit(0);
  await run;

  const texts = events.filter((event) => event.type === 'text');
  assert.equal(texts.length, 1);
  assert.equal(payloadOf(texts[0], 'text').text, '最终答复');
});

test('resume：无 conversation_id 直接拒绝，有则追加 --conversation', async () => {
  const { events, input } = collector();
  const adapter = new AntigravityAdapter();
  await assert.rejects(
    () => adapter.resume('missing', 0, input('missing')),
    /conversation_id/,
  );

  const first = new FakeChild();
  const second = new FakeChild();
  let launched = 0;
  const resuming = new AntigravityAdapter({
    spawnImpl: (spec) => {
      if (launched === 1) assert.deepEqual(spec.args?.slice(-2), ['--conversation', 'conv-known']);
      launched += 1;
      return launched === 1 ? (first as never) : (second as never);
    },
  });
  const firstRun = resuming.start(input('run-resume'));
  first.stdout.write('{"event":"init","init":{"conversation_id":"conv-known"}}\n');
  first.exit(0);
  await firstRun;
  assert.equal(resuming.conversationId('run-resume'), 'conv-known');

  // resume 必须能启动第二轮并复用已缓存的会话 ID。
  const eventsBeforeResume = events.length;
  const resumedRun = resuming.resume('run-resume', 0, input('run-resume'));
  second.stdout.write('{"event":"result","result":{"status":"SUCCESS"}}\n');
  second.exit(0);
  const resumed = await resumedRun;
  assert.equal(resumed.exitCode, 0);
  assert.equal(launched, 2, 'resume 必须新起一个进程');
  assert.equal(events.length, eventsBeforeResume);
});

test('新执行器使用 Daxe 已绑定的上游会话 ID', async () => {
  const child = new FakeChild();
  const { input } = collector();
  const adapter = new AntigravityAdapter({
    conversationId: 'bound-session',
    spawnImpl: (spec) => {
      assert.deepEqual(spec.args?.slice(-2), ['--conversation', 'bound-session']);
      return child as never;
    },
  });
  const run = adapter.resume('new-run', 0, input('new-run'));
  child.exit(0);
  assert.equal((await run).exitCode, 0);
});

test('支持 result.structured_output 文本回退与 step_update thinking 状态', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new AntigravityAdapter({ spawnImpl: () => child as never });

  const run = adapter.start(input('run-struct'));
  child.stdout.write('{"event":"step_update","step_update":{"step_type":"thinking","text_delta":"正在梳理模块"}}\n');
  child.stdout.write('{"event":"result","result":{"conversation_id":"conv-from-result","status":"SUCCESS","structured_output":{"size":"local","issues":[]}}}\n');
  child.exit(0);
  const res = await run;

  assert.equal(res.status, 'succeeded');
  assert.equal(adapter.conversationId('run-struct'), 'conv-from-result');
  const statusEv = events.find(e => e.type === 'status');
  assert.ok(statusEv && statusEv.type === 'status');
  assert.equal(statusEv.payload.detail, 'thinking:正在梳理模块');
  const textEv = events.find(e => e.type === 'text');
  assert.ok(textEv && textEv.type === 'text');
  assert.equal(textEv.payload.text, '{"size":"local","issues":[]}');
});

test('TAN-11214：Antigravity result ERROR 输出 faultCode/resetAt，403 立即熔断而非限流', async () => {
  const quotaChild = new FakeChild();
  const quotaCollector = collector();
  const quotaAdapter = new AntigravityAdapter({ spawnImpl: () => quotaChild as never });
  const quotaRun = quotaAdapter.start(quotaCollector.input('run-agy-quota'));
  quotaChild.stdout.write(
    '{"event":"result","result":{"status":"ERROR","error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h24m51s. {\\"reason\\":\\"QUOTA_EXHAUSTED\\",\\"quotaResetTimeStamp\\":\\"2026-12-20T08:00:00Z\\"}"}}\n',
  );
  quotaChild.exit(0);
  const quotaResult = await quotaRun;
  const quotaError = payloadOf(
    quotaCollector.events.find((event) => event.type === 'error'),
    'error',
  );
  assert.equal(quotaError.faultCode, 'quota-exhausted');
  assert.equal(quotaError.resetAt, '2026-12-20T08:00:00.000Z');
  assert.equal(quotaResult.status, 'failed');
  assert.equal(quotaResult.faultCode, 'quota-exhausted');
  assert.equal(quotaResult.resetAt, '2026-12-20T08:00:00.000Z');

  const forbiddenChild = new FakeChild();
  const forbiddenCollector = collector();
  const forbiddenAdapter = new AntigravityAdapter({ spawnImpl: () => forbiddenChild as never });
  const forbiddenRun = forbiddenAdapter.start(forbiddenCollector.input('run-agy-403'));
  forbiddenChild.stdout.write(
    '{"event":"result","result":{"status":"ERROR","error":"HTTP 403 Forbidden: risk verification required; rate limit encountered"}}\n',
  );
  forbiddenChild.exit(0);
  const forbiddenResult = await forbiddenRun;
  const forbiddenError = payloadOf(
    forbiddenCollector.events.find((event) => event.type === 'error'),
    'error',
  );
  assert.equal(forbiddenError.code, 'PERMISSION');
  assert.equal(forbiddenError.faultCode, 'permission-denied');
  assert.equal(forbiddenError.retryable, false);
  assert.equal(forbiddenError.resetAt, undefined);
  assert.equal(forbiddenResult.faultCode, 'permission-denied');
});

test('TAN-11214：不同 Antigravity Profile 的 HOME/GEMINI 环境隔离，不污染 process.env', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const before = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    GEMINI_HOME: process.env.GEMINI_HOME,
    ANTIGRAVITY_CONFIG_DIR: process.env.ANTIGRAVITY_CONFIG_DIR,
  };
  for (const id of ['a', 'b']) {
    const child = new FakeChild();
    const adapter = new AntigravityAdapter({
      env: {
        HOME: `/profiles/agy-${id}`,
        USERPROFILE: `/profiles/agy-${id}`,
        GEMINI_HOME: `/profiles/agy-${id}/.gemini`,
        ANTIGRAVITY_CONFIG_DIR: `/profiles/agy-${id}/.gemini`,
      },
      spawnImpl: (_spec, options) => {
        seen.push({ ...(options.env as Record<string, unknown>) });
        return child as never;
      },
    });
    const run = adapter.start(collector().input(`run-agy-${id}`));
    child.exit(0);
    await run;
  }
  assert.equal(seen[0]?.HOME, '/profiles/agy-a');
  assert.equal(seen[1]?.HOME, '/profiles/agy-b');
  assert.equal(seen[0]?.GEMINI_HOME, '/profiles/agy-a/.gemini');
  assert.equal(seen[1]?.GEMINI_HOME, '/profiles/agy-b/.gemini');
  assert.equal(process.env.HOME, before.HOME);
  assert.equal(process.env.USERPROFILE, before.USERPROFILE);
  assert.equal(process.env.GEMINI_HOME, before.GEMINI_HOME);
  assert.equal(process.env.ANTIGRAVITY_CONFIG_DIR, before.ANTIGRAVITY_CONFIG_DIR);
});

for (const deferred of [false, true]) test(deferred
  ? 'Antigravity ACP submits consecutive steers before end_turn without waiting for user_message_chunk'
  : 'Antigravity ACP steers running prompt with document text and image on the original connection', async t => {
  const { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { antigravityAcpTurn } = await import('../src/antigravity-acp.ts');
  const cwd = mkdtempSync(join(tmpdir(), 'daxe-agy-steer-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = join(cwd, 'agent.cjs');
  const binary = join(cwd, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  writeFileSync(script, `
const fs=require('node:fs');
const send=message=>console.log(JSON.stringify({jsonrpc:'2.0',...message}));
let first, second;
const update=(kind,content)=>send({method:'session/update',params:{sessionId:'same-session',update:{sessionUpdate:kind,content}}});
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line);
  if(m.method==='initialize')return send({id:m.id,result:{agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{}}}}});
  if(m.method==='session/resume')return send({id:m.id,result:{sessionId:'same-session'}});
  if(m.method==='session/prompt') {
    if (!first) { first=m.id; update('agent_message_chunk',{type:'text',text:'Working'}); return; }
    if (${deferred} && second !== undefined) {
      fs.writeFileSync('second.json',JSON.stringify(m.params));
      send({id:m.id,error:{code:-1,message:'not steerable'}});
      send({id:second,result:{stopReason:'end_turn'}});
      send({id:first,result:{stopReason:'end_turn'}});
      return;
    }
    fs.writeFileSync('steer.json',JSON.stringify(m.params));
    if (${deferred}) { second=m.id; return; }
    update('user_message_chunk',m.params.prompt[0]);
    send({id:m.id,result:{stopReason:'end_turn'}});
    send({id:first,result:{stopReason:'end_turn'}});
  }
});
`);
  writeFileSync(binary, process.platform === 'win32'
    ? '@echo off\r\n"' + process.execPath + '" agent.cjs %*\r\n'
    : '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n');
  if (process.platform !== 'win32') chmodSync(binary, 0o700);
  let steer: Parameters<NonNullable<NativeChatTurn['onSteerReady']>>[1] | undefined;
  let receipt: Promise<boolean> | undefined;
  let written!: () => void;
  const submitted = new Promise<void>(resolve => { written = resolve; });
  const running = antigravityAcpTurn({ cwd, binary }, {
    sessionId: 'same-session', prompt: 'starting', signal: AbortSignal.timeout(10_000),
    onSession() {}, onSteerReady: (_, handler) => { steer = handler; },
    onDelta() { receipt ??= steer!('document /tmp/report.pdf', {
      images: [{ id: 'img', name: 'img.png', mimeType: 'image/png', data: 'YWJjZA==' }],
    }, deferred ? written : undefined); },
  });
  if (deferred) {
    // The fake harness will only finish when it receives a second steer.
    await Promise.race([submitted, running.then(() => assert.fail('prompt ended before submission'))]);
    const late = await steer!('second steer', undefined, () => {});
    assert.equal(late, false);
    const second = JSON.parse(readFileSync(join(cwd, 'second.json'), 'utf8'));
    assert.equal(second.sessionId, 'same-session');
    assert.equal(second.prompt[0].text, 'second steer');
  }
  const result = await running;
  assert.equal(result, 'same-session');
  assert.equal(await steer!('expired'), false);
  assert.equal(await receipt, true);
  const payload = JSON.parse(readFileSync(join(cwd, 'steer.json'), 'utf8'));
  assert.equal(payload.sessionId, 'same-session');
  assert.deepEqual(payload.prompt, [
    { type: 'text', text: 'document /tmp/report.pdf' },
    { type: 'image', mimeType: 'image/png', data: 'YWJjZA==' },
  ]);
});
