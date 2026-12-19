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
