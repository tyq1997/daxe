import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hasActiveCodexTurn } from './codex-chat-activity.ts';
import { CodexChat } from './codex-chat.ts';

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
