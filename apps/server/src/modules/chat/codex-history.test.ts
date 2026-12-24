import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { CodexChat, type CodexHistoryRequest, type NativeChatMessage } from '@daex/adapters';
import { saveQuotaTurn } from './quota-turns.ts';
import { deleteCodexHistory, readCodexHistory, saveCodexMessages } from './codex-history.ts';

const now = Math.floor(Date.now() / 1000) - 500;
const iso = (i: number) => new Date((now + i) * 1000).toISOString();
const line = (type: string, turn_id: string, props: object = {}) =>
  JSON.stringify({ type: 'event_msg', payload: { type, turn_id, ...props } }) + '\n';
const start = (i: number) => line('task_started', 't' + i, { started_at: now + i }) +
  line('user_message', 't' + i, { message: '继续' });
const turn = (i: number) => start(i) + line('task_complete', 't' + i, { last_agent_message: '答复' + i });
const msg = (i: number): NativeChatMessage => ({
  id: 'm' + i, role: 'assistant', content: '答复' + i, createdAt: iso(i), turnId: 't' + i, status: 'done',
});

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'daxe-codex-index-'));
  await mkdir(join(home, 'sessions'));
  const file = join(home, 'sessions', 'rollout-test-thread.jsonl');
  const dbPath = join(home, 'index.db');
  const db = new Database(dbPath);
  t.after(async () => {
    if (db.open) db.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const session = { id: 'thread', cwd: home, title: 'test', updatedAt: iso(1) };
  const options: CodexHistoryRequest = { session, home, file, compact: false,
    load: async () => ({ session, busy: false, messages: [] }) };
  const read = (overrides: Partial<CodexHistoryRequest> = {}) => readCodexHistory(db, 'agent', { ...options, ...overrides });
  return { db, dbPath, home, file, session, options, read };
}

test('Codex 索引：超过 128 MiB 的单轮、首屏后台导入、轮内分页和增量恢复', async t => {
  const { db, dbPath, file, options, read } = await fixture(t);
  const handle = await open(file, 'w');
  try {
    await handle.write(start(1));
    const noise = JSON.stringify({ type: 'response_item', payload: { private: 'x'.repeat(1024 * 1024) } }) + '\n';
    for (let i = 0; i < 129; i++) await handle.write(noise);
    for (let i = 0; i < 113; i++) await handle.write(line('agent_message', 't1', { message: '进度' + i }));
    await handle.write(line('turn_aborted', 't1'));
  } finally { await handle.close(); }
  const first = await read({ compact: true });
  assert.equal(first.indexing, true);
  const [page, other] = await Promise.all([read(), read()]);
  assert.deepEqual(page, other);
  assert.equal(page.interrupted, true);
  assert.equal(page.messages.length, 50);
  const middle = await read({ cursor: page.historyCursor });
  assert.equal(middle.messages.length, 50);
  const oldest = await read({ cursor: middle.historyCursor });
  assert.equal(oldest.historyCursor, undefined);
  assert.deepEqual([...oldest.messages, ...middle.messages, ...page.messages].map(m => m.content),
    ['继续', ...Array.from({ length: 113 }, (_, i) => '进度' + i)]);
  assert.ok((db.pragma('page_count', { simple: true }) as number) < 256, '工具结果不复制入库');
  db.close();
  const reopened = new Database(dbPath);
  try {
    reopened.exec("CREATE TRIGGER no_replay BEFORE INSERT ON codex_history_turns WHEN NEW.tid='t1' BEGIN SELECT RAISE(ABORT, 'replayed'); END");
    await appendFile(file, turn(2));
    const next = await readCodexHistory(reopened, 'agent', options);
    assert.equal(next.messages.at(-1)?.content, '答复2');
    assert.equal(next.historyGeneration, page.historyGeneration);
    assert.equal(next.interrupted, false);
    assert.deepEqual((await readCodexHistory(reopened, 'agent', { ...options, cursor: page.historyCursor })).messages, middle.messages);
  } finally { reopened.close(); }
});

test('Codex 索引：多于 30 轮，重复输入、增量分片、回滚、截断与旧游标失效', async t => {
  const { file, read } = await fixture(t);
  await writeFile(file, Array.from({ length: 62 }, (_, i) => turn(i)).join('') + start(62));
  const delta = (delta: string) => line('agent_message_content_delta', 't62', { item_id: 'item', delta });
  const bytes = Buffer.from(delta('补充'));
  await appendFile(file, Buffer.concat([Buffer.from(delta('先')), bytes.subarray(0, -6)]));
  const first = await read();
  assert.equal(first.messages.at(-1)?.content, '先');
  assert.equal(first.busy, true);
  await appendFile(file, Buffer.concat([bytes.subarray(-6), Buffer.from(line('task_complete', 't62', { last_agent_message: '先补充' }))]));
  const second = await read();
  assert.equal(second.messages.at(-1)?.content, '先补充');
  assert.equal(second.messages.at(-1)?.status, 'done');
  assert.equal(second.busy, false);
  await appendFile(file, line('thread_rolled_back', '', { num_turns: 2 }));
  const rolled = await read();
  assert.equal(rolled.messages.at(-1)?.content, '答复60');
  assert.equal((await read({ cursor: rolled.historyCursor })).messages.length, 50);
  await writeFile(file, turn(100));
  const replaced = await read();
  assert.deepEqual(replaced.messages.map(m => m.content), ['继续', '答复100']);
  await assert.rejects(read({ cursor: rolled.historyCursor }), /历史记录已变化/);
});

test('Codex 索引：按账号及智能体隔离，删除清理所有副本，保留附件引用与公开操作', async t => {
  const { db, home, read, options } = await fixture(t);
  const visible = { ...msg(1), imagePaths: ['a.png'], trace: [{ kind: 'tool' as const, label: '检查' }] };
  saveCodexMessages(db, 'agent', 'thread', home, 't1', [visible]);
  assert.deepEqual((await read({ file: undefined })).messages, [visible]);
  assert.deepEqual((await read({ file: undefined, home: home + '-other' })).messages, []);
  assert.deepEqual((await readCodexHistory(db, 'other', { ...options, file: undefined })).messages, []);
  deleteCodexHistory(db, 'agent', 'thread');
  assert.equal(db.prepare('SELECT 1 FROM codex_history_messages').get(), undefined);
  assert.equal(db.prepare('SELECT 1 FROM codex_history_turns').get(), undefined);
});

test('Codex 索引：每次回读校验目录，原生分页与日志去重，私有字段不入库', async t => {
  const { db, home, file } = await fixture(t);
  await writeFile(file, turn(1) + start(2) + line('agent_reasoning', 't2', { message: '不应入库' }) +
    line('agent_message', 't2', { message: '答复2' }) + line('task_complete', 't2', { last_agent_message: '答复2' }));
  let allowed = true;
  const chat = new CodexChat({ binary: 'stub', cwd: home, env: { CODEX_HOME: home }, acceptCwd: () => allowed,
    historyIndex: input => readCodexHistory(db, 'agent', input) });
  Object.assign(chat, { withChannel: async (run: (channel: unknown) => Promise<unknown>) => run({
    request: async (method: string, params: { cursor?: string }) => {
      if (method === 'thread/read') return { result: { thread: { id: 'thread', path: file, cwd: home } } };
      if (method === 'thread/queue/list') return { result: { data: [] } };
      const i = params.cursor ? 1 : 2;
      return { result: { nextCursor: i === 2 ? 'older' : undefined, data: [{
        id: 't' + i, startedAt: now + i, items: [
          { type: 'userMessage', id: 'u' + i, content: [{ text: '继续\n<project-memory>不应入库</project-memory>' }] },
          { type: 'agentMessage', id: 'a' + i, text: '答复' + i },
        ],
      }] } };
    },
  }) });
  const page = await chat.read('thread');
  assert.deepEqual(page.messages.map(m => m.id), ['u2', 'a2']);
  const prior = await chat.read('thread', page.historyCursor);
  assert.deepEqual(prior.messages.map(m => m.id), ['u1', 'a1']);
  assert.equal(prior.historyCursor, undefined);
  assert.equal(db.prepare("SELECT 1 FROM codex_history_messages WHERE body LIKE '%不应入库%'").get(), undefined);
  allowed = false;
  await assert.rejects(chat.read('thread'), /目录/);
});

test('Codex 索引：旧版额度中断只迁入一次，进程重启后未完成的检查点可恢复', async t => {
  const { db, dbPath, home, file, options, read } = await fixture(t);
  await writeFile(file, turn(1) + start(2));
  saveQuotaTurn(db, 'agent', 'thread', { turnId: 't2', startedAt: iso(2), prompts: [{ text: '继续', offset: 0 }],
    text: '额度前的进度', error: '使用额度已达上限', trace: [] });
  const migrated = await read();
  assert.deepEqual(migrated.messages.map(m => m.content), ['继续', '答复1', '继续', '额度前的进度']);
  assert.equal(migrated.interrupted, true);
  assert.equal(migrated.busy, false);
  assert.equal(db.prepare('SELECT 1 FROM native_chat_quota_turns').get(), undefined);
  await appendFile(file, start(3));
  saveCodexMessages(db, 'agent', 'thread', home, 't3', [
    { ...msg(3), id: 'user', role: 'user', content: '继续' },
    { ...msg(3), content: '最后的片段', status: 'streaming' },
  ]);
  assert.equal((await read()).messages.at(-1)?.status, 'streaming');
  db.close();
  const reopened = new Database(dbPath);
  try {
    const page = await readCodexHistory(reopened, 'agent', options);
    assert.equal(page.messages.at(-1)?.content, '最后的片段');
    assert.equal(page.messages.at(-1)?.status, 'canceled');
    assert.equal(page.interrupted, true);
    assert.equal(page.busy, false);
  } finally { reopened.close(); }
});

test('Codex 索引：未变化的首屏复用索引，文件追加立即刷新，短暂空结果不清空正文', async t => {
  const { file, session, read } = await fixture(t);
  await writeFile(file, turn(1));
  let calls = 0;
  const load = async () => ({ session, busy: false, messages: ++calls === 1 ?
    [{ ...msg(1), role: 'user' as const, id: 'q', content: '继续' }, { ...msg(1), content: '更完整的答复' }] : [] });
  const initial = await read({ compact: true, load });
  const warm = await read({ compact: true, load });
  assert.deepEqual(warm, initial);
  assert.equal(calls, 1);
  await appendFile(file, turn(2));
  const refreshed = await read({ compact: true, load });
  assert.equal(calls, 2);
  assert.deepEqual(refreshed.messages.map(m => m.content), ['继续', '更完整的答复', '继续', '答复2']);
  await writeFile(file, '');
  assert.deepEqual((await read({ compact: true, load })).messages, []);
});

test('Codex 索引：原生列表暂时超时仍可读取已验证的历史，权限异常必须上抛', async t => {
  const { file, read } = await fixture(t);
  await writeFile(file, turn(1));
  const slow = async () => { throw Error('request timed out'); };
  assert.deepEqual((await read({ load: slow })).messages.map(m => m.content), ['继续', '答复1']);
  await assert.rejects(read({ load: async () => { throw Error('没有权限'); } }), /没有权限/);
  await assert.rejects(read({ file: undefined, load: slow }), /timed out/);
});

test('Codex 索引：刚接受插话就触发额度时保留没有回复的最后一条提问', async t => {
  const { db, home, file, read } = await fixture(t);
  await writeFile(file, turn(1));
  const question = { ...msg(1), role: 'user' as const, content: '继续' };
  saveCodexMessages(db, 'agent', 'thread', home, 't1', [
    { ...question, id: 'u1' }, msg(1), { ...question, id: 'u2' },
    { ...msg(1), id: 'error', content: '', status: 'error', error: '使用额度已达上限' },
  ]);
  const result = await read();
  assert.deepEqual(result.messages.map(m => m.content), ['继续', '答复1', '继续', '']);
  assert.equal(result.interrupted, true);
});
