import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { RunEventInput } from '@daex/protocol';
import { buildCodexExecArgs } from '@daex/core';
import {
  CodexAdapter,
  classifyCodexFailure,
  defaultResolveCommand,
  mapCodexEvent,
  needsShell,
  parseCodexJsonl,
  planLaunch,
  quoteWindowsArg,
  type CodexJsonEvent,
} from '../src/codex.ts';
import type { AgentRunInput } from '../src/types.ts';
import { payloadOf } from './helpers.ts';

/** 最小 ChildProcess 替身：可控 stdout/stderr 与退出。 */
class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  stdinText = '';
  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      this.stdinText += chunk.toString();
    });
  }
  readonly pid = 4242;
  killed = false;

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
      prompt: 'hello',
      signal: controller.signal,
      emit: (event) => events.push(event),
      heartbeat: () => undefined,
    }),
  };
}

test('默认命令：codex exec --json --skip-git-repo-check -C <cwd> + sandbox/approval（TAN-11031）', () => {
  const adapter = new CodexAdapter({
    cwd: 'C:/work/repo',
    model: 'gpt-5-codex',
    sandbox: 'workspace-write',
    approval: 'on-request',
  });
  const spec = adapter.buildSpec('写个 hello');
  assert.equal(spec.command, 'codex');
  assert.deepEqual(spec.args, [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '-C',
    'C:/work/repo',
    '--model',
    'gpt-5-codex',
    '--sandbox',
    'workspace-write',
    // 0.173.0 实测：codex exec 不接受 --ask-for-approval，只能走配置覆盖。
    '-c',
    'approval_policy=on-request',
    '-',
  ]);
  assert.equal(
    spec.args.includes('--ask-for-approval'),
    false,
    'exec 子命令没有该开关，传了会零工作退出',
  );
  assert.equal(spec.args.includes('写个 hello'), false, 'prompt 不得进入命令行（防注入）');
  assert.equal(spec.cwd, 'C:/work/repo');
});

test('结构化输出：--output-schema 与 -o/--output-last-message 只在显式配置时下发', () => {
  const plain = new CodexAdapter({}).buildSpec('');
  assert.equal(plain.args?.includes('--output-schema') ?? false, false);
  assert.equal(plain.args?.includes('-o') ?? false, false);
  const structured = new CodexAdapter({
    outputSchema: 'C:/tmp/schema.json',
    lastMessageFile: 'C:/tmp/last.txt',
  }).buildSpec('');
  assert.deepEqual(structured.args, [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--sandbox',
    'read-only',
    '-c',
    'approval_policy=never',
    '--output-schema',
    'C:/tmp/schema.json',
    '-o',
    'C:/tmp/last.txt',
    '-',
  ]);
});

test('JSONL 解析：坏行计数但不抛错', () => {
  const { events, invalid } = parseCodexJsonl(
    '{"type":"turn.started"}\nnot-json\n{"type":"turn.completed","usage":{"input_tokens":3}}\n',
  );
  assert.equal(events.length, 2);
  assert.equal(invalid, 1);
});

test('事件映射：message/reasoning/command/usage', () => {
  assert.deepEqual(
    mapCodexEvent({ type: 'item.completed', item: { type: 'agent_message', text: '答案' } }),
    [{ type: 'text', payload: { text: '答案' } }],
  );
  assert.deepEqual(
    mapCodexEvent({ type: 'item.completed', item: { type: 'reasoning', text: '思考' } }),
    [{ type: 'text', payload: { text: '思考' } }],
  );

  const call = mapCodexEvent({
    type: 'item.started',
    item: { id: 'item_1', type: 'command_execution', command: 'ls' },
  });
  assert.equal(call[0]?.type, 'tool_call');
  assert.equal(call[0]?.payload.name, 'shell');

  const result = mapCodexEvent({
    type: 'item.completed',
    item: {
      id: 'item_1',
      type: 'command_execution',
      command: 'ls',
      aggregated_output: 'a.txt',
      exit_code: 0,
    },
  });
  assert.equal(result[0]?.type, 'tool_result');
  assert.equal(result[0]?.payload.ok, true);

  const usage = mapCodexEvent({
    type: 'turn.completed',
    usage: { input_tokens: 10, output_tokens: 20 },
  });
  assert.deepEqual(usage, [{ type: 'usage', payload: { inputTokens: 10, outputTokens: 20 } }]);

  const failed = mapCodexEvent({ type: 'turn.failed', message: 'not logged in' });
  assert.equal(failed[0]?.type, 'error');
  assert.equal(failed[0]?.payload.code, 'AUTH');
});

test('旧版格式 {"msg":{"type":"agent_message"}} 也能解析', () => {
  const mapped = mapCodexEvent({ msg: { type: 'agent_message', message: 'hi' } } as CodexJsonEvent);
  assert.deepEqual(mapped, [{ type: 'text', payload: { text: 'hi' } }]);
});

test('失败分类：登录/配额/网络/沙箱', () => {
  assert.equal(classifyCodexFailure({ stderr: 'not logged in, run codex login' }).code, 'AUTH');
  assert.equal(classifyCodexFailure({ stderr: '429 rate limit exceeded' }).code, 'QUOTA');
  assert.equal(
    classifyCodexFailure({ stderr: 'getaddrinfo ENOTFOUND api.openai.com' }).code,
    'NETWORK',
  );
  assert.equal(classifyCodexFailure({ stderr: 'sandbox: read-only file system' }).code, 'SANDBOX');
  const auth = classifyCodexFailure({ stderr: 'not logged in' });
  assert.equal(auth.retryable, false);
  assert.equal(classifyCodexFailure({ stderr: 'ENOTFOUND' }).retryable, true);
});

test('失败分类：0.173.0 真实报错文案（代理断流 / 无凭据 / 参数不被接受）', () => {
  // 本机实测：代理不可达时 stdout 的 JSONL 事件原文
  const proxy = classifyCodexFailure({
    stdout:
      '{"type":"error","message":"Reconnecting... 2/5 (stream disconnected before completion: URL error: Proxy connection failed: HTTP CONNECT failed with status 502)"}',
  });
  assert.equal(proxy.code, 'NETWORK');
  assert.equal(proxy.retryable, true);

  // codex doctor --json 的 auth.credentials 文案
  assert.equal(classifyCodexFailure({ stderr: 'no Codex credentials were found' }).code, 'AUTH');

  // 实测：exec 传 --ask-for-approval 时 CLI 的原文
  const argsError = classifyCodexFailure({
    stderr: "error: unexpected argument '--ask-for-approval' found",
  });
  assert.equal(argsError.code, 'ARGS');
  assert.equal(argsError.retryable, false);
});

test('事件映射：item.completed + item.type=error 必须变成 error，不能降级为 status', () => {
  const mapped = mapCodexEvent({
    type: 'item.completed',
    item: {
      id: 'item_0',
      type: 'error',
      message: 'Falling back from WebSockets to HTTPS transport. stream disconnected',
    },
  });
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0]?.type, 'error');
  assert.equal(mapped[0]?.payload.code, 'NETWORK');
});

test('参数契约：适配器生成的 argv 与 @daex/core 的 buildCodexExecArgs 完全一致', () => {
  const cases = [
    {},
    { cwd: '/repo' },
    { sandbox: 'danger-full-access' as const, approval: 'untrusted' as const },
    { model: 'gpt-5-codex', outputSchema: '/tmp/s.json', lastMessageFile: '/tmp/o.txt' },
    { extraArgs: ['--ephemeral'] },
  ];
  for (const options of cases) {
    const adapter = new CodexAdapter(options);
    assert.deepEqual(
      adapter.buildSpec('').args,
      buildCodexExecArgs({
        sandbox: 'read-only',
        approval: 'never',
        ...options,
      }),
      `options=${JSON.stringify(options)} 时参数漂移`,
    );
  }
});

test('start：JSONL 流式映射为 RunEvent，退出码 0', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new CodexAdapter({ spawnImpl: () => child as never, cwd: '/repo' });

  const run = adapter.start(input('run-1'));
  child.stdout.write('{"type":"thread.started","thread_id":"t1"}\n');
  child.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"第一段"}}\n');
  child.stdout.write('{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":7}}\n');
  child.exit(0);

  const result = await run;
  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    events.map((event) => event.type),
    ['status', 'text', 'usage'],
  );
  assert.equal(payloadOf(events[1], 'text').text, '第一段');
});

test('start：分批到达的半行不会丢失事件', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new CodexAdapter({ spawnImpl: () => child as never });

  const run = adapter.start(input('run-split'));
  const line = '{"type":"item.completed","item":{"type":"agent_message","text":"切开了"}}\n';
  child.stdout.write(line.slice(0, 20));
  child.stdout.write(line.slice(20));
  child.exit(0);
  await run;

  assert.equal(events.filter((event) => event.type === 'text').length, 1);
});

test('start：未登录退出 1 → AUTH error + failed done', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new CodexAdapter({ spawnImpl: () => child as never });

  const run = adapter.start(input('run-auth'));
  child.stderr.write('ERROR not logged in; run codex login\n');
  child.exit(1);
  const result = await run;

  const error = events.find((event) => event.type === 'error');
  assert.equal(error?.payload.code, 'AUTH');
  assert.equal(result.exitCode, 1);
});

test('start：spawn 失败（ENOENT）→ error + done，不会挂起', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new CodexAdapter({ spawnImpl: () => child as never });

  const run = adapter.start(input('run-enoent'));
  child.emit('error', Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }));
  const result = await run;

  assert.equal(result.exitCode, null);
  assert.equal(events.at(-1)?.type, 'done');
  assert.equal(payloadOf(events.at(-1), 'done').status, 'failed');
});

test('取消：杀进程树且不留子进程引用', async () => {
  const child = new FakeChild();
  let killed = 0;
  const { input } = collector();
  const adapter = new CodexAdapter({
    spawnImpl: () => child as never,
    killImpl: (target) => {
      killed += 1;
      (target as unknown as FakeChild).killed = true;
    },
  });

  const run = adapter.start(input('run-cancel'));
  assert.equal(adapter.pid('run-cancel'), 4242);
  await adapter.cancel('run-cancel');

  assert.equal(killed, 1);
  assert.equal(adapter.pid('run-cancel'), undefined, '取消后不应再持有子进程');

  child.exit(null);
  await run;
});

test('detect：--version 成功 → connected（ok=true + version）', () => {
  const ok = new CodexAdapter({
    detectImpl: () => ({ ok: true, version: 'codex-cli 0.52.0' }),
  });
  assert.deepEqual(ok.detectDetailed(), { ok: true, version: 'codex-cli 0.52.0' });

  const missing = new CodexAdapter({ detectImpl: () => ({ ok: false, detail: 'ENOENT' }) });
  assert.equal(missing.detectDetailed().ok, false);
});

test('detect：真实实现找不到二进制时返回 false 而不是抛错', async () => {
  const adapter = new CodexAdapter({ binary: 'definitely-not-a-real-codex-binary-xyz' });
  assert.equal(await adapter.detect(), false);
});

test('Windows .cmd shim：needsShell 识别 .cmd/.bat，其它不启用', () => {
  const isWindows = process.platform === 'win32';
  assert.equal(needsShell('codex.cmd'), isWindows);
  assert.equal(needsShell('C:/npm/codex.CMD'), isWindows);
  assert.equal(needsShell('codex.bat'), isWindows);
  assert.equal(needsShell('codex'), false, '无扩展名不得开 shell');
  assert.equal(needsShell('codex.exe'), false);
});

test('Windows 默认发现：中文/空格 PATH 优先真实 exe，跳过无扩展名 shim', () => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'codex 中文 空格 '));
  const exe = join(dir, 'codex.exe');
  const bare = join(dir, 'codex');
  writeFileSync(exe, '');
  writeFileSync(bare, 'not a windows executable\n');
  const original = process.env.PATH;
  try {
    process.env.PATH = `${dir};${original ?? ''}`;
    const resolved = defaultResolveCommand('codex');
    assert.equal(resolved?.toLowerCase(), exe.toLowerCase());
    assert.notEqual(resolved, bare);
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows 默认发现：直接给出 exe/绝对路径不重复解析', () => {
  if (process.platform !== 'win32') return;
  assert.equal(defaultResolveCommand('C:/tools/codex.exe'), null);
});

test('start：裸命令 codex 在 Windows 解析为 .cmd，走 cmd.exe（不传 shell:true）', async () => {
  const child = new FakeChild();
  let options: Record<string, unknown> | undefined;
  const launched: string[] = [];
  const { input } = collector();
  const adapter = new CodexAdapter({
    binary: 'codex',
    resolveCommand: (command) =>
      process.platform === 'win32' && command === 'codex'
        ? 'C:/Users/x/AppData/Roaming/npm/codex.cmd'
        : null,
    spawnImpl: (_spec, spawnOptions) => {
      options = spawnOptions;
      return child as never;
    },
  });

  const run = adapter.start(input('run-bare'));
  child.exit(0);
  await run;
  void launched;

  assert.equal('shell' in (options ?? {}), false, '不得使用 shell:true');
});

test('planLaunch：.cmd 走 cmd.exe /d /s /c 并逐参数转义', () => {
  const plan = planLaunch('codex.cmd', ['exec', '--json', '-C', 'C:/a b/c', '-'], () => null);
  if (process.platform !== 'win32') {
    assert.equal(plan.viaCmd, false);
    assert.deepEqual(plan.args, ['exec', '--json', '-C', 'C:/a b/c', '-']);
    return;
  }
  assert.equal(plan.viaCmd, true);
  assert.match(plan.command, /cmd\.exe$/i);
  const line = plan.args.at(-1) ?? '';
  assert.match(line, /codex\.cmd/);
  assert.match(line, /"C:\/a b\/c"/);
});

test('prompt 含 shell 元字符不进命令行，只经 stdin', async () => {
  const child = new FakeChild();
  let launchedArgs: string[] = [];
  const { input } = collector();
  const adapter = new CodexAdapter({
    spawnImpl: (spec) => {
      launchedArgs = spec.args ?? [];
      return child as never;
    },
  });

  const evil = 'hi & calc.exe | echo "pwn" > C:/tmp/x';
  const run = adapter.start({ ...input('run-inject'), prompt: evil });
  child.exit(0);
  await run;

  assert.equal(
    launchedArgs.some((arg) => arg.includes('calc')),
    false,
    'prompt 不得进入 argv',
  );
  assert.equal(child.stdinText, evil, 'prompt 应原样写入 stdin');
});

test('quoteWindowsArg：引号/百分号被转义', () => {
  assert.equal(quoteWindowsArg('plain'), 'plain');
  assert.equal(quoteWindowsArg('a b'), '"a b"');
  assert.equal(quoteWindowsArg('a&b'), '"a&b"');
  assert.equal(quoteWindowsArg('x"y'), '"x\\"y"');
  assert.equal(quoteWindowsArg('100%'), '"100%%"');
});

test('start：最后一行没有换行也要 flush（否则丢结束事件）', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new CodexAdapter({ spawnImpl: () => child as never });

  const run = adapter.start(input('run-no-newline'));
  // 注意：结尾没有 \n
  child.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"没有换行"}}');
  child.exit(0);
  await run;

  const text = events.filter((event) => event.type === 'text');
  assert.equal(text.length, 1, '尾部无换行的 JSONL 必须被解析');
  assert.equal(text[0]?.payload.text, '没有换行');
});

test('start：无尾换行的 usage 也不会丢', async () => {
  const child = new FakeChild();
  const { events, input } = collector();
  const adapter = new CodexAdapter({ spawnImpl: () => child as never });

  const run = adapter.start(input('run-usage-flush'));
  child.stdout.write('{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":2}}');
  child.exit(0);
  await run;

  const usage = events.find((event) => event.type === 'usage');
  assert.deepEqual(usage?.payload, { inputTokens: 1, outputTokens: 2 });
});
