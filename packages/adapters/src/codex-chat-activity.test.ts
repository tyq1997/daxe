import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hasActiveCodexTurn } from './codex-chat-activity.ts';
import { CodexChat, codexSnapshot, type NativeChatTraceStep } from './codex-chat.ts';
import { mergeTraceStep } from './trace-steps.ts';
import { jsonlReadStats, resetJsonlReadStats, JSONL_TAIL_CHUNK_BYTES } from './session-tail.ts';

const event = (type: string) => JSON.stringify({ type: 'event_msg', payload: { type, turn_id: 'turn-1' } }) + '\n';

test('Codex 列表与历史复用同一只读进程，按作用域隔离，退出后重新建立', async () => {
  const close: Array<() => void> = [];
  let reads = 0;
  function client(readerScope: string) {
    const chat = new CodexChat({ binary: 'stub', cwd: '/', env: {}, readerScope, acceptCwd: () => true });
    Object.defineProperty(chat, 'withChannel', { value: async (run: (channel: unknown) => Promise<void>, _: unknown, closed: () => void) => {
      close.push(closed);
      await run({ request: async (method: string) => {
        if (method === 'thread/read') {
          reads++;
          return { result: { thread: { id: 'abc', cwd: '/', updatedAt: 1 } } };
        }
        return { result: { data: [] } };
      } });
    } });
    return chat;
  }
  try {
    await Promise.all([client('a').list(), client('a').read('abc')]);
    await client('a').read('abc');
    assert.equal(close.length, 1);
    assert.equal(reads, 2, '复用进程仍需重新读取当前内容');
    await client('b').list();
    assert.equal(close.length, 2);
    close[0]!();
    await client('a').list();
    assert.equal(close.length, 3);
  } finally {
    close.forEach(stop => stop());
  }
});

test('Codex 运行记录只在活动回合显示思考状态，完成、取消与陈旧记录会清除', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daxe-codex-presence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = join(root, 'sessions');
  await mkdir(sessions);
  const file = join(sessions, 'rollout-test.jsonl');
  await writeFile(file, event('task_started'));
  assert.equal(await hasActiveCodexTurn(file, sessions), true);
  await appendFile(file, event('task_complete'));
  let activity = 0;
  assert.equal(await hasActiveCodexTurn(file, sessions, at => { activity = at; }), false);
  assert.ok(activity > 0, '外部写入完成后仍能判断最近活动时间');
  await appendFile(file, event('task_started') + event('turn_aborted'));
  assert.equal(await hasActiveCodexTurn(file, sessions), false);
  await appendFile(file, event('task_started'));
  await utimes(file, new Date(0), new Date(0));
  assert.equal(await hasActiveCodexTurn(file, sessions), false);

  const outside = join(root, 'rollout-external.jsonl');
  await writeFile(outside, event('task_started'));
  activity = 0;
  assert.equal(await hasActiveCodexTurn(outside, sessions, at => { activity = at; }), false);
  assert.equal(activity, 0);
});

test('Codex 外部会话状态领先于历史页时补齐最新一轮，原生记录追上后不重复', async t => {
  const home = await mkdtemp(join(tmpdir(), 'codex-lag-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'sessions'));
  const path = join(home, 'sessions', 'rollout-date-thread.jsonl');
  const now = Math.floor(Date.now() / 1000);
  const chat = new CodexChat({ binary: 'stub', cwd: home, env: { CODEX_HOME: home }, acceptCwd: cwd => cwd === home });
  const old = { id: 'old', startedAt: now - 60, status: 'completed', items: [
    { id: 'm1', type: 'agentMessage', text: '早先的答复' },
  ] };
  const latest = { id: 'latest', startedAt: now, status: 'inProgress', items: [
    { id: 'm2', type: 'userMessage', content: [{ text: '更新官网' }] },
  ] as Record<string, unknown>[] };
  const data = [old] as unknown[];
  let legacy = false;
  let file = path;
  Object.defineProperty(chat, 'withChannel', { value: async (run: (channel: unknown) => Promise<unknown>) => run({
    request: async (method: string) => {
      if (method === 'thread/read') return { result: { thread: { id: 'thread', cwd: home, path: file,
        updatedAt: now, turns: data.slice().reverse() } } };
      if (method === 'thread/turns/list' && legacy) throw Error('method not found');
      return { result: { data, nextCursor: 'older' } };
    },
  }) });
  const line = (type: string, fields: Record<string, unknown>) =>
    JSON.stringify({ type: 'event_msg', payload: { type, ...fields } }) + '\n';
  const start = line('task_started', { turn_id: 'latest', started_at: now }) +
    line('user_message', { message: '更新官网' }) + line('agent_reasoning', { message: '不可见' }) +
    line('agent_message', { message: '正在核对' });
  await writeFile(path, start);
  const read = () => chat.read('thread', undefined, 8);
  const live = await read();
  assert.equal(live.busy, true);
  assert.equal(live.historyCursor, 'older');
  assert.deepEqual(live.messages.map(m => m.content), ['早先的答复', '更新官网', '正在核对']);
  assert.deepEqual((await chat.read('thread', 'older')).messages.map(m => m.id), ['m1']);
  await appendFile(path, line('task_complete', { turn_id: 'latest', last_agent_message: '发布完毕' }));
  const complete = await read();
  assert.equal(complete.busy, false);
  assert.deepEqual(complete.messages.map(m => m.content), ['早先的答复', '更新官网', '正在核对', '发布完毕']);
  legacy = true;
  assert.deepEqual((await read()).messages, complete.messages);
  legacy = false;
  data.unshift(latest);
  assert.deepEqual((await read()).messages.map(m => m.content), complete.messages.map(m => m.content));
  latest.status = 'completed';
  assert.deepEqual((await read()).messages.map(m => m.content), complete.messages.map(m => m.content));
  latest.items.push({ id: 'm3', type: 'agentMessage', text: '正在核对' }, { id: 'm4', type: 'agentMessage', text: '发布完毕' });
  assert.deepEqual((await read()).messages.map(m => m.id), ['m1', 'm2', 'm3', 'm4']);
  data.shift();
  await appendFile(path, line('thread_rolled_back', { num_turns: 1 }));
  assert.equal((await read()).messages.length, 1);
  await writeFile(path, start + line('turn_aborted', { turn_id: 'latest' }));
  const interrupted = await read();
  assert.equal(interrupted.busy, false);
  assert.equal(interrupted.interrupted, true);
  assert.deepEqual(interrupted.messages.slice(1).map(m => m.content), ['更新官网', '正在核对']);
  await appendFile(path, line('task_started', { turn_id: 'next', started_at: now }) +
    line('user_message', { message: '再加一项' }) + line('turn_aborted', { turn_id: 'next' }) +
    line('task_started', { turn_id: 'last', started_at: now }) + line('user_message', { message: '最后一项' }));
  assert.deepEqual((await read()).messages.slice(1).map(m => m.content), ['更新官网', '正在核对', '再加一项', '最后一项']);
  file = join(home, 'sessions', 'rollout-date-different.jsonl');
  await writeFile(file, start);
  assert.equal((await read()).messages.length, 1);
  file = join(home, 'rollout-date-thread.jsonl');
  await writeFile(file, start);
  assert.equal((await read()).messages.length, 1);
});

test('Codex Desktop item_completed：补回多轮、进行中的提问与公开输出，翻页和追平不重复', async t => {
  const home = await mkdtemp(join(tmpdir(), 'codex-live-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'sessions'));
  const path = join(home, 'sessions', 'rollout-time-thread.jsonl');
  const now = Math.floor(Date.now() / 1000);
  const chat = new CodexChat({ binary: 'stub', cwd: home, env: { CODEX_HOME: home }, acceptCwd: cwd => cwd === home });
  const data: Record<string, unknown>[] = [
    { id: 'old', startedAt: now - 300, status: 'completed', items: [{ type: 'agentMessage', id: 'old-message', text: '旧答复' }] },
  ];
  Object.defineProperty(chat, 'withChannel', { value: async (run: (channel: unknown) => Promise<unknown>) => run({
    request: async (method: string) => method === 'thread/read'
      ? { result: { thread: { id: 'thread', cwd: home, path, updatedAt: now } } }
      : { result: { data: method === 'thread/turns/list' ? data : [], nextCursor: 'more' } },
  }) });
  const row = (type: string, turn_id: string, rest: object = {}) =>
    JSON.stringify({ type: 'event_msg', payload: { type, turn_id, thread_id: 'thread', ...rest } }) + '\n';
  const item = (turn: string, id: string, type: string, text: string, phase?: string) =>
    row('item_completed', turn, { item: { type, id, phase, content: [{ type: type === 'UserMessage' ? 'text' : 'Text', text }] } });
  const read = () => chat.read('thread', undefined, 8);
  const prior = row('task_started', 'previous', { started_at: now - 100 }) +
    item('previous', 'u1', 'UserMessage', '上轮要求') +
    item('previous', 'a1', 'AgentMessage', '上轮交付', 'final_answer') +
    row('task_complete', 'previous', { last_agent_message: '上轮交付' });
  const start = row('task_started', 'live', { started_at: now }) +
    item('live', 'u2', 'UserMessage', '本轮提问') + row('user_message', 'live', { message: '本轮提问' }) +
    item('live', 'r', 'Reasoning', '私有记录') + item('live', 'm', 'McpToolCall', '工具结果') +
    item('live', 'x', 'AgentMessage', '非公开消息', 'analysis') +
    item('other', 'y', 'AgentMessage', '别的回合', 'commentary') +
    JSON.stringify({ type: 'response_item', payload: { role: 'developer', content: '内部指令' } }) + '\n';
  const noise = JSON.stringify({ type: 'response_item', payload: { type: 'tool_output', text: 'x'.repeat(300_000) } });
  // A single interrupted turn can exceed the former 8 MiB tail window.
  await writeFile(path, prior + start + (noise + '\n').repeat(30));
  const first = await read();
  assert.equal(first.busy, true);
  assert.deepEqual(first.messages.map(m => m.content), ['旧答复', '上轮要求', '上轮交付', '本轮提问']);
  assert.deepEqual((await chat.read('thread', 'more')).messages.map(m => m.id), ['old-message']);
  resetJsonlReadStats();
  assert.deepEqual((await read()).messages, first.messages);
  assert.equal(jsonlReadStats.bytes, 0);
  const progress = item('live', 'a2', 'AgentMessage', '正在检查', 'commentary');
  await appendFile(path, progress.slice(0, -4));
  assert.deepEqual((await read()).messages, first.messages);
  await appendFile(path, progress.slice(-4) + progress + item('live', 'u3', 'UserMessage', '再补充一点'));
  const delta = (text: string) => row('agent_message_content_delta', 'live', { item_id: 'a3', delta: text });
  await appendFile(path, delta('收到'));
  assert.equal((await read()).messages.at(-1)?.status, 'streaming');
  resetJsonlReadStats();
  await appendFile(path, delta('补充'));
  const live = await read();
  assert.ok(jsonlReadStats.bytes <= JSONL_TAIL_CHUNK_BYTES, '增量刷新无需重读首屏的工具输出');
  assert.equal(live.messages.at(-1)?.content, '收到补充');
  assert.deepEqual(live.messages.map(m => m.id), ['old-message', 'u1', 'a1', 'u2', 'a2', 'u3', 'a3']);
  await appendFile(path, item('live', 'a3', 'AgentMessage', '收到补充。', 'final_answer') +
    row('task_complete', 'live', { last_agent_message: '收到补充。' }));
  const finished = await read();
  assert.equal(finished.busy, false);
  assert.equal(finished.messages.at(-1)?.status, 'done');
  assert.equal(finished.messages.at(-1)?.content, '收到补充。');
  data.unshift({ id: 'previous', startedAt: now - 100, status: 'completed', items: [
    { type: 'userMessage', id: 'u1', content: [{ text: '上轮要求' }] }, { type: 'agentMessage', id: 'a1', text: '上轮交付' },
  ] });
  assert.deepEqual((await read()).messages.map(m => m.id), finished.messages.map(m => m.id));
  // A reader that already sees a prefix of the same item must not mask the live suffix.
  data.unshift({ id: 'live', startedAt: now, status: 'inProgress', items: [
    { type: 'userMessage', id: 'u2', content: [{ text: '本轮提问' }] },
    { type: 'agentMessage', id: 'a2', text: '正在' },
  ] });
  await writeFile(path, prior + start + progress);
  const extended = await read();
  assert.equal(extended.messages.at(-1)?.content, '正在检查');
  assert.equal(extended.messages.filter(m => m.id === 'a2').length, 1);
  // API catches up on the newest turn while omitting an earlier interrupted one.
  const middle = data.splice(1, 1)[0]!;
  await writeFile(path, prior.replace('task_complete', 'turn_aborted') + start + progress);
  assert.deepEqual((await read()).messages.map(m => m.id), ['old-message', 'u1', 'a1', 'u2', 'a2']);
  data.splice(1, 0, middle);
  data.shift();
  await appendFile(path, row('thread_rolled_back', 'live', { num_turns: 1 }));
  assert.deepEqual((await read()).messages.map(m => m.id), ['old-message', 'u1', 'a1']);
});

test('切换账号后原线程不可见时拒绝发送，不创建空白线程', async () => {
  const chat = new CodexChat({ binary: 'stub', cwd: '/', env: {}, acceptCwd: () => true });
  const calls: string[] = [];
  Object.assign(chat, { withChannel: async (run: (channel: unknown) => Promise<void>) =>
    run({ request: async (method: string) => {
      calls.push(method);
      throw new Error('no rollout found');
    } }) });
  await assert.rejects(chat.send({
    sessionId: 'original', prompt: '继续', signal: new AbortController().signal,
    onSession: () => assert.fail('不能切换会话'), onDelta: () => {},
  } as Parameters<CodexChat['send']>[0]), /无法恢复原 Codex 会话/);
  assert.ok(calls.includes('thread/read'));
  assert.ok(!calls.includes('thread/start'));
});

test('切号时拒绝越界、占用或返回错误 ID 的历史，绝不创建线程或提交提示词', async t => {
  const home = await mkdtemp(join(tmpdir(), 'codex-resume-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(join(home, 'sessions'));
  const file = join(home, 'sessions', 'rollout-test-source.jsonl');
  const outside = join(home, 'rollout-test-source.jsonl');
  await writeFile(file, event('task_complete'));
  await writeFile(outside, event('task_complete'));
  const thread = { id: 'source', cwd: home, path: outside, status: { type: 'idle' } };
  const chat = new CodexChat({ binary: 'stub', cwd: home, env: {}, acceptCwd: cwd => cwd === home });
  const calls: string[] = [];
  t.mock.method(CodexChat.prototype as unknown as { withReader: (run: (reader: unknown) => Promise<unknown>) => Promise<unknown> }, 'withReader',
    async (run: (reader: unknown) => Promise<unknown>) =>
      run({ request: async () => ({ result: { thread } }) }));
  Object.assign(chat, { withChannel: async (run: (channel: unknown) => Promise<void>) =>
    run({ request: async (method: string) => {
      calls.push(method);
      return { result: { thread: { ...thread, id: 'wrong' } } };
    } }) });
  const send = () => chat.send({
    sessionId: thread.id, prompt: '继续', signal: new AbortController().signal,
    onSession: () => assert.fail('不应切换会话'), onDelta: () => {},
    codexHistory: { home, fallbackOnly: false, onResumed: () => assert.fail('不应更改绑定') },
  });
  await assert.rejects(send(), /无法读取原账号/);
  thread.path = file;
  thread.status.type = 'active';
  await assert.rejects(send(), { code: 'CODEX_TURN_ACTIVE' });
  thread.status.type = 'idle';
  assert.deepEqual(calls, []);
  await assert.rejects(send(), /恢复结果与原会话不一致/);
  assert.deepEqual(calls, ['thread/resume']);
});

test('Codex 跨账号原生恢复被拒时先读历史，再建会话，导入原有问答且只发送本次请求一次', async () => {
  const calls: string[] = [];
  const chat = new CodexChat({ binary: 'stub', cwd: '/', env: {}, acceptCwd: () => true });
  const origin = { id: 'old', cwd: '/', title: '旧会话', updatedAt: new Date().toISOString() };
  const mock = Object.assign(new CodexChat({ binary: 'stub', cwd: '/', env: {}, acceptCwd: () => true }), {
    read: async (_id: string, cursor: string | undefined) => {
    calls.push('history');
    return { busy: false, historyCursor: cursor ? undefined : 'older', messages: cursor
      ? [{ role: 'user', content: '先前问题\n<project-memory>hidden</project-memory>' }]
      : [{ role: 'assistant', content: '先前回答' }] };
  } });
  Object.assign(chat, {
    originalRollout: async () => ({ session: origin, path: 'fixture', owner: mock }),
    withChannel: async (run: (channel: unknown) => Promise<void>, notify: (event: unknown) => void) => run({
      request: async (method: string, params: { threadId?: string; items: Array<{ role: string; content: Array<{ text: string }> }>; input: Array<{ text?: string; path?: string }> }) => {
        calls.push(method);
        if (method === 'thread/resume') throw Error('cannot load original history');
        if (method === 'thread/start') return { result: { thread: { id: 'new', cwd: '/' } } };
        assert.equal(params.threadId, 'new');
        if (method === 'thread/inject_items') {
          assert.deepEqual(params.items.map(item => [item.role, item.content[0]?.text]),
            [['user', '先前问题'], ['assistant', '先前回答']]);
          return { result: {} };
        }
        assert.equal(method, 'turn/start');
        assert.equal(params.input[0]?.text, '继续');
        assert.equal(params.input[1]?.path, '/new.png');
        setImmediate(() => notify({ method: 'turn/completed', params: { threadId: 'new', turn: { id: 't', status: 'completed' } } }));
        return { result: { turn: { id: 't' } } };
      },
    }),
  });
  await chat.send({ sessionId: 'old', prompt: '继续', imagePaths: ['/new.png'], signal: new AbortController().signal,
    codexHistory: { home: '/old', fallbackOnly: false, onResumed: () => assert.fail('新会话不能沿用旧账号绑定') },
    onSession: session => assert.equal(session.id, 'new'), onDelta() {} });
  assert.deepEqual(calls, ['thread/resume', 'history', 'history', 'thread/start', 'thread/inject_items', 'turn/start']);
});

test('Codex 第一条消息由创建线程的同一个通道发送，拒收时不向页面绑定空线程', async () => {
  const chat = new CodexChat({ binary: 'stub', cwd: '/', env: {}, acceptCwd: () => true });
  const calls: string[] = [];
  let fail = true;
  Object.assign(chat, {
    withChannel: async (run: (channel: unknown) => Promise<void>, notify: (event: unknown) => void) => {
      calls.push('open');
      return run({ request: async (method: string, params: { threadId?: string }) => {
        calls.push(method);
        if (method === 'thread/start') return { result: { thread: { id: 'current', cwd: '/' } } };
        assert.equal(method, 'turn/start');
        assert.equal(params.threadId, 'current');
        if (fail) throw Error('rejected');
        setImmediate(() => notify({ method: 'turn/completed', params: { threadId: 'current', turn: { id: 't', status: 'completed' } } }));
        return { result: { turn: { id: 't' } } };
      } });
    },
  });
  const send = () => chat.send({ prompt: '首发', signal: new AbortController().signal,
    onSession: session => calls.push('bound:' + session.id), onDelta() {} });
  await assert.rejects(send(), /rejected/);
  assert.deepEqual(calls, ['open', 'thread/start', 'turn/start']);
  fail = false;
  calls.length = 0;
  await send();
  assert.deepEqual(calls, ['open', 'thread/start', 'turn/start', 'bound:current']);
});

test('Codex 流式输出按消息项分段，同一项分片连续，完整消息无分片时仍展示', async () => {
  const chat = new CodexChat({ binary: 'stub', cwd: '/', env: {}, acceptCwd: () => true });
  Object.assign(chat, { withChannel: async (run: (channel: unknown) => Promise<void>, notify: (event: unknown) => void) => run({
    request: async (method: string) => {
      if (method === 'thread/start') return { result: { thread: { id: 'new', cwd: '/' } } };
      assert.equal(method, 'turn/start');
      setImmediate(() => {
        const delta = (id: string, text: string) => notify({ method: 'item/agentMessage/delta', params: { threadId: 'new', turnId: 't', itemId: id, delta: text } });
        const done = (id: string, text: string) => notify({ method: 'item/completed', params: { threadId: 'new', turnId: 't', item: { id, type: 'agentMessage', text } } });
        delta('one', '开始'); delta('one', '检查。'); done('one', '开始检查。');
        delta('two', '完成\n'); delta('three', '\n结果');
        done('four', '只有完成事件');
        notify({ method: 'turn/completed', params: { threadId: 'new', turn: { id: 't', status: 'completed' } } });
      });
      return { result: { turn: { id: 't' } } };
    },
  }) });
  const parts: string[] = [];
  await chat.send({ prompt: '测试', signal: AbortSignal.timeout(5000), onSession() {}, onDelta: text => parts.push(text) });
  assert.equal(parts.join(''), '开始检查。\n\n完成\n\n结果\n\n只有完成事件');
});

test('Codex 请求详细摘要，分段合并并保留仅流式返回的摘要，不生成空思考行', async () => {
  const chat = new CodexChat({ binary: 'stub', cwd: '/', env: {}, acceptCwd: () => true });
  const traceEvents: NativeChatTraceStep[] = [];
  let trace: NativeChatTraceStep[] = [];
  Object.assign(chat, { withChannel: async (run: (channel: unknown) => Promise<void>, notify: (event: unknown) => void) => run({
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === 'thread/start') return { result: { thread: { id: 'new', cwd: '/' } } };
      assert.equal(method, 'turn/start');
      assert.equal(params.summary, 'detailed');
      const emit = (method: string, fields: Record<string, unknown>) =>
        notify({ method, params: { threadId: 'new', turnId: 't', ...fields } });
      const empty = { type: 'reasoning', id: 'empty', summary: [] };
      emit('item/started', { item: empty });
      emit('item/completed', { item: empty });
      emit('item/started', { item: { ...empty, id: 'r' } });
      emit('item/reasoning/textDelta', { itemId: 'r', delta: '非摘要' });
      emit('item/reasoning/summaryTextDelta', { turnId: 'other', itemId: 'r', delta: '其他轮次' });
      for (const [summaryIndex, delta] of [[0, '检查'], [0, '接口'], [1, '运行测试']]) {
        emit('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex, delta });
      }
      emit('item/completed', { item: { ...empty, id: 'r' } });
      emit('item/completed', { item: { ...empty, id: 'final', summary: ['完成验证'] } });
      emit('turn/completed', { turn: { id: 't', status: 'completed' } });
      return { result: { turn: { id: 't' } } };
    },
  }) });
  await chat.send({ prompt: '测试', signal: AbortSignal.timeout(5000), onSession() {}, onDelta: () => assert.fail(),
    onTrace(step, options) {
      traceEvents.push(step);
      trace = mergeTraceStep(trace, step, options);
    },
  });
  assert.equal(traceEvents[0]?.detail, '检查');
  assert.deepEqual(trace.map(s => [s.id, s.detail, s.status]), [
    ['r', '检查接口\n运行测试', 'done'], ['final', '完成验证', 'done'],
  ]);
});

test('Codex 历史仅显示公开摘要，忽略空项和非摘要字段', () => {
  const snapshot = codexSnapshot({ id: 'thread' }, [{ id: 't', status: 'inProgress', items: [
    { type: 'reasoning', id: 'a', summary: [], content: ['非摘要'], text: '非摘要' },
    { type: 'reasoning', id: 'b', summary: ['检查接口', { text: '运行测试' }], content: ['非摘要'] },
    { type: 'agentMessage', id: 'm', text: '回复' },
  ] }]);
  assert.deepEqual(snapshot.messages[0]?.trace?.map(s => s.detail), ['检查接口\n运行测试']);
});
