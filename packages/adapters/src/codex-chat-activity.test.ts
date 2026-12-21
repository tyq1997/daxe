import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hasActiveCodexTurn } from './codex-chat-activity.ts';
import { CodexChat } from './codex-chat.ts';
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
  assert.equal((await read()).messages.length, 1);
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
  await writeFile(path, prior + start + noise + '\n');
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
  data.shift();
  await appendFile(path, row('thread_rolled_back', 'live', { num_turns: 1 }));
  assert.deepEqual((await read()).messages.map(m => m.id), ['old-message', 'u1', 'a1']);
});
