import assert from 'node:assert/strict';
import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { RunEventInput } from '@daex/protocol';
import {
  DshAdapter,
  isShellScript,
  needsShell,
  parseDshEvent,
  parseDshUsage,
  resolveDshBin,
} from '../src/dsh.ts';

type FakeChild = EventEmitter & {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
};

function makeChild(): FakeChild {
  const child = new EventEmitter() as unknown as FakeChild;
  child.pid = 0;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

/** 假子进程：受限沙箱禁止真实管道 spawn（EPERM），用它验证参数/解析/取消/超时逻辑。 */
function fakeSpawn(
  lines: string[],
  delayMs = 5,
  capture?: { args?: string[]; prompt?: string; stderr?: string[] },
) {
  return ((command: string, args: string[]) => {
    const child = makeChild();
    if (capture) capture.args = [command, ...args];
    child.stdin.on('data', (chunk: Buffer) => {
      if (capture) capture.prompt = (capture.prompt ?? '') + chunk.toString('utf8');
    });
    if (capture) capture.stderr = [];
    setTimeout(() => {
      for (const line of lines) child.stdout.write(`${line}\n`);
      child.stdout.end();
      setTimeout(() => child.emit('close', 0, null), 5);
    }, delayMs);
    return child;
  }) as unknown as typeof spawn;
}

function collect(): { events: RunEventInput[]; emit: (event: RunEventInput) => void } {
  const events: RunEventInput[] = [];
  return { events, emit: (event) => events.push(event) };
}

function input(runId: string, prompt: string, signal = new AbortController().signal) {
  const { events, emit } = collect();
  return { runId, prompt, signal, emit, heartbeat: () => {}, events };
}

test('解析器：真实 0.2.2-rc.5 事件形态', () => {
  assert.deepEqual(parseDshEvent('{"type":"text","text":"你好"}'), {
    type: 'text',
    payload: { text: '你好' },
  });

  const call = parseDshEvent(
    '{"type":"tool_call","callId":"c1","tool":"mcp__daxe__claim_issue","input":{"x":1}}',
  );
  assert.deepEqual(call?.payload, {
    callId: 'c1',
    name: 'mcp__daxe__claim_issue',
    arguments: { x: 1 },
  });

  const result = parseDshEvent(
    '{"type":"tool_result","callId":"c1","status":"completed","result":"done"}',
  );
  assert.deepEqual(result?.payload, {
    callId: 'c1',
    ok: true,
    status: 'completed',
    result: 'done',
  });
  assert.equal(
    (
      parseDshEvent('{"type":"tool_result","callId":"c1","status":"error","error":"boom"}')
        ?.payload as { ok: boolean }
    ).ok,
    false,
  );

  assert.deepEqual(parseDshEvent('{"type":"error","message":"session does not exist"}')?.payload, {
    code: 'DSH_ERROR',
    message: 'session does not exist',
  });
  assert.deepEqual(
    parseDshEvent('{"type":"final","sessionId":"sess-1","reason":null,"text":"完成"}')?.payload,
    { status: 'succeeded', text: '完成', sessionId: 'sess-1' },
  );
  assert.deepEqual(
    (
      parseDshEvent('{"type":"final","sessionId":"sess-1","reason":{"kind":"error"},"text":""}')
        ?.payload as { status?: string } | undefined
    )?.status,
    'failed',
  );
  // 真实 durable turn reason 不只有 error：aborted/max-tokens 等不能当作成功。
  assert.equal(
    (
      parseDshEvent('{"type":"final","reason":{"kind":"aborted"},"text":""}')?.payload as {
        status?: string;
      }
    )?.status,
    'canceled',
  );
  assert.equal(
    (
      parseDshEvent('{"type":"final","reason":{"kind":"max-tokens"},"text":""}')?.payload as {
        status?: string;
      }
    )?.status,
    'failed',
  );
  // 未知 session 是明确失败，且不是可重试错误。
  assert.deepEqual(
    parseDshEvent(
      '{"type":"error","message":"session \\"sess-missing\\" does not exist; omit --session-id to start a new Session"}',
    )?.payload,
    {
      code: 'DSH_SESSION_NOT_FOUND',
      message: 'session "sess-missing" does not exist; omit --session-id to start a new Session',
    },
  );
  // turn_end 只是事件边界，终态由 final.reason + 退出码决定。
  assert.equal(
    parseDshEvent('{"type":"status","phase":"turn_end","reason":{"kind":"error"}}'),
    null,
  );
  assert.deepEqual(
    parseDshEvent('{"type":"status","phase":"step_start","turn":1,"step":1}')?.payload,
    {
      status: 'running',
      detail: 'step_start',
    },
  );

  assert.equal(parseDshEvent('{"type":"thinking","text":"推理"}'), null);
  assert.equal(parseDshEvent('not json'), null);
  assert.equal(parseDshEvent('{"type":"unknown"}'), null);
});

test('解析器：兼容历史简化写法', () => {
  assert.deepEqual(
    parseDshEvent('{"type":"content_block_delta","delta":{"type":"text_delta","text":"增量"}}'),
    { type: 'text', payload: { text: '增量' } },
  );
  assert.deepEqual(
    parseDshEvent('{"type":"tool_call","callId":"c1","name":"read","arguments":{"p":1}}')?.payload,
    { callId: 'c1', name: 'read', arguments: { p: 1 } },
  );
  assert.deepEqual(
    parseDshEvent('{"type":"usage","usage":{"input_tokens":12,"output_tokens":34}}')?.payload,
    { inputTokens: 12, outputTokens: 34 },
  );
  assert.deepEqual(parseDshEvent('{"type":"status","status":"running"}')?.payload, {
    status: 'running',
  });
  assert.deepEqual(parseDshEvent('{"type":"done","status":"failed","exitCode":2}')?.payload, {
    status: 'failed',
    exitCode: 2,
  });
});

test('解析器：真实 step_end 内嵌 usage（不是独立 usage 事件）', () => {
  assert.deepEqual(
    parseDshUsage(
      '{"type":"status","phase":"step_end","turn":1,"step":1,"usage":{"inputTokens":12,"outputTokens":34}}',
    )?.payload,
    { inputTokens: 12, outputTokens: 34 },
  );
  assert.deepEqual(
    parseDshUsage(
      '{"type":"status","phase":"step_end","usage":{"input_tokens":5,"output_tokens":7}}',
    )?.payload,
    { inputTokens: 5, outputTokens: 7 },
  );
  assert.equal(parseDshUsage('{"type":"status","phase":"turn_start"}'), null);
  assert.equal(parseDshUsage('{"type":"usage","usage":{"input_tokens":1}}'), null);
});

test('needsShell：Windows 批处理走 shell，.exe 与裸命令不走', () => {
  assert.equal(isShellScript('C:\\node\\dsh.cmd'), true);
  assert.equal(isShellScript('C:/node/dsh.cmd'), true);
  assert.equal(isShellScript('run.bat'), true);
  assert.equal(isShellScript('D:\\tools\\x.BAT'), true);
  assert.equal(isShellScript('dsh.exe'), false);
  assert.equal(isShellScript('dsh'), false);

  if (process.platform === 'win32') {
    assert.equal(needsShell('C:\\node\\dsh.cmd'), true);
    assert.equal(needsShell('dsh.exe'), false);
    assert.equal(needsShell('dsh'), false);
  } else {
    assert.equal(needsShell('C:\\node\\dsh.cmd'), false);
  }
});

test('DAEX_DSH_BIN 可覆盖可执行路径', () => {
  const previous = process.env['DAEX_DSH_BIN'];
  process.env['DAEX_DSH_BIN'] = '/tmp/fake-dsh';
  try {
    assert.equal(resolveDshBin(), '/tmp/fake-dsh');
    assert.equal(resolveDshBin({ bin: '/opt/dsh' }), '/opt/dsh');
  } finally {
    if (previous === undefined) delete process.env['DAEX_DSH_BIN'];
    else process.env['DAEX_DSH_BIN'] = previous;
  }
});

test('mock CLI：真实启动参数、stdin prompt 与 JSONL 事件', async () => {
  const capture: { args?: string[]; prompt?: string } = {};
  const adapter = new DshAdapter({
    bin: 'dsh-mock',
    cwd: '/tmp/repo',
    patchFiles: ['C:/tmp/mcp.yml'],
    permissionMode: 'read-only',
    spawnImpl: fakeSpawn(
      [
        JSON.stringify({ type: 'session', sessionId: 'sess-42', cwd: '/tmp/repo' }),
        JSON.stringify({ type: 'status', phase: 'turn_start', turn: 1 }),
        JSON.stringify({ type: 'text', text: '你好' }),
        JSON.stringify({
          type: 'tool_call',
          callId: 'c1',
          tool: 'mcp__daxe__claim_issue',
          input: { p: 1 },
        }),
        JSON.stringify({ type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok' }),
        JSON.stringify({ type: 'final', sessionId: 'sess-42', reason: null, text: '你好' }),
      ],
      5,
      capture,
    ),
  });

  const run = input('run-1', '打个招呼');
  const result = await adapter.start(run);

  assert.equal(result.exitCode, 0);
  assert.deepEqual(capture.args, [
    'dsh-mock',
    '--patch',
    'C:/tmp/mcp.yml',
    '--profile',
    'headless',
    '--json',
    '--permission-mode',
    'read-only',
    '-',
  ]);
  assert.equal(capture.prompt, '打个招呼\n');
  assert.equal(adapter.sessionIdOf('run-1'), 'sess-42');
  assert.deepEqual(
    run.events.map((event) => event.type),
    ['status', 'text', 'tool_call', 'tool_result', 'done'],
  );
});

test('mock CLI：resume 缺少会话明确失败，不伪造新会话', async () => {
  const resumeCapture: { args?: string[] } = {};
  const missing = input('run-resume-2', '第二轮');
  const resumeAdapter = new DshAdapter({
    bin: 'dsh-mock',
    spawnImpl: fakeSpawn(
      [JSON.stringify({ type: 'final', reason: null, text: '' })],
      5,
      resumeCapture,
    ),
  });
  const result = await resumeAdapter.resume('run-resume', 0, missing);
  assert.equal(result.exitCode, 1, '没有会话 ID 时不能静默新建');
  assert.equal(resumeCapture.args, undefined, '不应 spawn 任何新会话');
  assert.deepEqual(missing.events, [
    {
      type: 'error',
      payload: {
        code: 'DSH_SESSION_MISSING',
        message: '没有可用的上游 Session ID，不能续接；请重新绑定原会话',
      },
    },
  ]);
});

test('mock CLI：resume 使用 --session-id，支持跨进程显式注入', async () => {
  const knownCapture: { args?: string[] } = {};
  const knownAdapter = new DshAdapter({
    bin: 'dsh-mock',
    spawnImpl: fakeSpawn(
      [
        JSON.stringify({ type: 'session', sessionId: 'sess-9' }),
        JSON.stringify({ type: 'final', reason: null, text: '' }),
      ],
      5,
      knownCapture,
    ),
  });
  await knownAdapter.start(input('run-known', '第一轮'));
  await knownAdapter.resume('run-known', 0, input('run-known-2', '第二轮'));
  assert.ok(knownCapture.args?.includes('--session-id'));
  assert.ok(knownCapture.args?.includes('sess-9'));

  // 服务端进程重启后 adapter 实例是新的：只能靠 options.sessionId 恢复。
  const crossCapture: { args?: string[] } = {};
  const crossAdapter = new DshAdapter({
    bin: 'dsh-mock',
    sessionId: 'session-from-agent-connections',
    spawnImpl: fakeSpawn(
      [JSON.stringify({ type: 'final', reason: null, text: '' })],
      5,
      crossCapture,
    ),
  });
  await crossAdapter.resume('run-after-restart', 0, input('run-after-restart-2', '第二轮'));
  assert.ok(crossCapture.args?.includes('--session-id'));
  assert.ok(crossCapture.args?.includes('session-from-agent-connections'));
});

test('mock CLI：重复 tool_result（同一 callId）只上报一次', async () => {
  const adapter = new DshAdapter({
    bin: 'dsh-mock',
    spawnImpl: fakeSpawn(
      [
        JSON.stringify({ type: 'tool_call', callId: 'c-dup', tool: 'read', input: {} }),
        JSON.stringify({ type: 'tool_result', callId: 'c-dup', status: 'completed', result: 'a' }),
        JSON.stringify({ type: 'tool_result', callId: 'c-dup', status: 'completed', result: 'a' }),
        JSON.stringify({
          type: 'status',
          phase: 'step_end',
          usage: { inputTokens: 3, outputTokens: 4 },
        }),
        JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'ok' }),
      ],
      5,
    ),
  });
  const run = input('run-dedup', '读取');
  await adapter.start(run);
  assert.deepEqual(
    run.events.map((event) => event.type),
    ['tool_call', 'tool_result', 'status', 'usage', 'done'],
  );
  assert.equal(run.events.filter((event) => event.type === 'tool_result').length, 1);
});

test('mock CLI：cancel 后不再收事件', async () => {
  const adapter = new DshAdapter({
    bin: 'dsh-mock',
    // 假子进程不会自然 close，用短超时让 pending start 结束后进程可退出。
    timeoutMs: 500,
    spawnImpl: (() => {
      const child = makeChild();
      setTimeout(
        () => child.stdout.write(JSON.stringify({ type: 'text', text: 'started' }) + '\n'),
        5,
      );
      return child;
    }) as unknown as typeof spawn,
  });

  const run = input('run-2', '长任务');
  const pending = adapter.start(run);
  await new Promise((resolve) => setTimeout(resolve, 40));

  await adapter.cancel('run-2');
  const firstCount = run.events.length;
  assert.equal(run.events[0]?.type, 'text');

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(run.events.length, firstCount, '取消后不应继续产出事件');
  void pending;
});

test('mock CLI：超时产生 DSH_TIMEOUT error 事件', async () => {
  const adapter = new DshAdapter({
    bin: 'dsh-mock',
    timeoutMs: 20,
    spawnImpl: (() => makeChild()) as unknown as typeof spawn,
  });
  const run = input('run-3', '超时');
  await adapter.start(run);

  const error = run.events.find((event) => event.type === 'error');
  assert.equal((error?.payload as { code?: string }).code, 'DSH_TIMEOUT');
});
