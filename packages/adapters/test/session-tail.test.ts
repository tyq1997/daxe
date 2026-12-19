import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DshChatHistory, dshHistoryReadStats } from '../src/dsh-chat-history.ts';
import type { NativeChatMessage } from '../src/codex-chat.ts';
import { hasActiveCodexTurn } from '../src/codex-chat-activity.ts';
import {
  BoundedLru, iterateJsonlBackwards, iterateJsonlForwards, jsonlReadStats, resetJsonlReadStats,
} from '../src/session-tail.ts';

test('tail/forward JSONL iterators preserve line order across chunk boundaries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'daxe-tail-lines-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'lines.jsonl');
  const lines = Array.from({ length: 200 }, (_, index) => JSON.stringify({
    index, text: `${index}:` + 'x'.repeat(index % 37 === 0 ? 5000 : index % 11),
  }));
  await writeFile(file, lines.join('\r\n') + '\r\n');
  const forward: string[] = [];
  for await (const line of iterateJsonlForwards(file, { chunkBytes: 1024 })) forward.push(line.text);
  assert.deepEqual(forward, lines);
  const backward: Array<{ text: string; start: number }> = [];
  for await (const line of iterateJsonlBackwards(file, { chunkBytes: 1024 })) backward.push({ text: line.text, start: line.start });
  assert.deepEqual(backward.map((line) => line.text), [...lines].reverse());
  for (const line of backward) assert.equal(lines[line.start - 1], undefined);
  assert.equal(backward.at(-1)?.start, 0);
  const firstWindow: string[] = [];
  for await (const line of iterateJsonlBackwards(file, { chunkBytes: 1024, endOffset: backward[10]!.start })) firstWindow.push(line.text);
  assert.deepEqual(firstWindow, lines.slice(0, lines.length - 11).reverse());
  assert.equal(jsonlReadStats.opens > 0, true);

  const lru = new BoundedLru<number, string>(3);
  for (let index = 0; index < 5; index++) lru.set(index, String(index));
  assert.equal(lru.size, 3);
  assert.equal(lru.get(0), undefined);
  assert.equal(lru.get(2), '2');
  lru.set(5, '5');
  assert.equal(lru.get(3), undefined);
});

test('DSH 2MB JSONL tail page matches full parse and backward cursors cover every message once', async t => {
  const root = await mkdtemp(join(tmpdir(), 'daxe-dsh-tail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'session-tail-large-test';
  const directory = join(root, 'sessions', 'workspace', id);
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'session.v4.jsonl');
  const createdAt = Date.UTC(2026, 0, 1);
  const title = 'large tail fixture';
  const expected: NativeChatMessage[] = [];
  const events: unknown[] = [
    { type: 'session', id, version: 4, cwd: root, createdAt },
    { type: 'session/title', seq: 0, time: createdAt, data: { title } },
  ];
  let seq = 0;
  for (let index = 0; index < 1000; index++) {
    const time = createdAt + index * 1000;
    const user = `user-${String(index).padStart(4, '0')} ` + 'u'.repeat(1100);
    const assistant = `assistant-${String(index).padStart(4, '0')} ` + 'a'.repeat(1100);
    events.push(
      { type: 'turn/start', seq: ++seq, time, data: {} },
      { type: 'user/message', seq: ++seq, time: time + 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: user }] } },
      { type: 'assistant/message', seq: ++seq, time: time + 2, data: { message: { content: [{ type: 'text', text: assistant }] } } },
      { type: 'turn/end', seq: ++seq, time: time + 3, data: { reason: { kind: 'completed' } } },
    );
    expected.push(
      { id: String(seq - 2), role: 'user', content: user, status: 'done', createdAt: new Date(time + 1).toISOString() },
      { id: String(seq - 1), role: 'assistant', content: assistant, status: 'done', createdAt: new Date(time + 2).toISOString() },
    );
  }
  await writeFile(file, events.map((event) => JSON.stringify(event)).join('\n') + '\n');
  const size = (await stat(file)).size;
  assert.ok(size > 2 * 1024 * 1024, `fixture must exceed 2MB, got ${size}`);

  const history = new DshChatHistory(join(root, 'sessions'), cwd => cwd === root);
  resetJsonlReadStats();
  const beforeStats = { ...dshHistoryReadStats };
  const started = performance.now();
  const first = await history.read(id, undefined, 8);
  const elapsed = performance.now() - started;
  assert.ok(first);
  assert.equal(first.session.title, title);
  assert.equal(first.interrupted, undefined);
  assert.deepEqual(first.messages, expected.slice(-8));
  assert.ok(first.historyCursor);
  assert.ok(dshHistoryReadStats.fullScans === beforeStats.fullScans, 'tail read must not full-scan the history');
  assert.ok(elapsed < 500, `cold tail read should be bounded, took ${elapsed.toFixed(1)}ms`);

  const pages: NativeChatMessage[][] = [first.messages];
  let cursor: string | undefined = first.historyCursor;
  let guard = 0;
  while (cursor) {
    assert.ok(guard++ < 2000, 'cursor loop must terminate');
    const page = await history.read(id, cursor, 8);
    assert.ok(page);
    assert.equal(page.messages.length, 8);
    pages.unshift(page.messages);
    cursor = page.historyCursor;
  }
  const all = pages.flat();
  assert.equal(all.length, expected.length);
  assert.deepEqual(all, expected);
  assert.equal(new Set(all.map((message) => message.id)).size, all.length);

  // The snapshot caches are module-wide. A second agent with a narrower
  // allowed-dir predicate must not reuse another agent's authorized snapshot.
  const denied = new DshChatHistory(join(root, 'sessions'), () => false);
  assert.equal(await denied.read(id, undefined, 8), null);
  assert.equal(await denied.read(id, first.historyCursor, 8), null);
});

test('DSH tail snapshot and list metadata caches hit after the short TTL and invalidate on append', async t => {
  const root = await mkdtemp(join(tmpdir(), 'daxe-dsh-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'session-tail-cache-test';
  const directory = join(root, 'sessions', 'workspace', id);
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'session.v4.jsonl');
  const createdAt = Date.UTC(2026, 0, 1);
  const events: unknown[] = [
    { type: 'session', id, version: 4, cwd: root, createdAt },
    { type: 'session/title', seq: 0, time: createdAt, data: { title: 'cached title' } },
  ];
  for (let index = 0; index < 300; index++) {
    events.push(
      { type: 'user/message', seq: index * 2 + 1, time: createdAt + index, data: {
        source: { kind: 'user' }, content: [{ type: 'text', text: `question-${index} ` + 'q'.repeat(900) }] } },
      { type: 'assistant/message', seq: index * 2 + 2, time: createdAt + index, data: {
        message: { content: [{ type: 'text', text: `answer-${index} ` + 'r'.repeat(900) }] } } },
    );
  }
  await writeFile(file, events.map((event) => JSON.stringify(event)).join('\n') + '\n');
  assert.ok((await stat(file)).size > 128 * 1024);

  const history = new DshChatHistory(join(root, 'sessions'), cwd => cwd === root);
  const first = await history.read(id, undefined, 8);
  assert.ok(first);
  assert.equal(first.messages.at(-1)?.content.startsWith('answer-299'), true);

  const ioBefore = { ...dshHistoryReadStats };
  resetJsonlReadStats();
  const cached = await history.read(id, undefined, 8);
  assert.deepEqual(cached, first);
  assert.deepEqual(dshHistoryReadStats, ioBefore, 'cache hit must not read the log header or scan the file');
  assert.equal(jsonlReadStats.opens, 0, 'cache hit must not open the log');
  assert.equal(jsonlReadStats.reads, 0);
  assert.equal(jsonlReadStats.bytes, 0);

  // Metadata (list) cache is separate from the recent-page snapshot and also
  // survives once warmed without re-reading the header/title rows.
  await history.list(true);
  resetJsonlReadStats();
  const listBefore = { ...dshHistoryReadStats };
  const listed = await history.list(true);
  assert.equal(listed[0]?.title, 'cached title');
  assert.deepEqual(dshHistoryReadStats, listBefore);
  assert.equal(jsonlReadStats.opens, 0);

  const extra = 'appended answer ' + 'z'.repeat(900);
  await appendFile(file, JSON.stringify({ type: 'assistant/message', seq: 9999, time: createdAt + 9999,
    data: { message: { content: [{ type: 'text', text: extra }] } } }) + '\n');
  const changed = await history.read(id, undefined, 8);
  assert.ok(changed);
  assert.equal(changed.messages.at(-1)?.content, extra);
  assert.equal(changed.messages.at(-2)?.content.startsWith('answer-299'), true);
  assert.ok(jsonlReadStats.opens > 0, 'append must invalidate the (mtimeMs,size) cache');

  await appendFile(file, JSON.stringify({ type: 'session/title', seq: 10000, time: createdAt + 10000,
    data: { title: 'new title after append' } }) + '\n');
  const retitled = await history.read(id, undefined, 8);
  assert.ok(retitled);
  assert.equal(retitled.session.title, 'new title after append');
});

test('DSH tail snapshot keeps the full parser interrupted state for an open turn', async t => {
  const root = await mkdtemp(join(tmpdir(), 'daxe-dsh-interrupted-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'session-tail-interrupted-test';
  const directory = join(root, 'sessions', 'workspace', id);
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'session.v4.jsonl');
  const createdAt = Date.UTC(2026, 0, 1);
  const events: unknown[] = [
    { type: 'session', id, version: 4, cwd: root, createdAt },
    { type: 'session/title', seq: 0, time: createdAt, data: { title: 'open turn' } },
  ];
  for (let index = 0; index < 120; index++) {
    events.push(
      { type: 'user/message', seq: index * 2 + 1, time: createdAt + index, data: {
        source: { kind: 'user' }, content: [{ type: 'text', text: `question-${index} ` + 'q'.repeat(900) }] } },
      { type: 'assistant/message', seq: index * 2 + 2, time: createdAt + index, data: {
        message: { content: [{ type: 'text', text: `answer-${index} ` + 'r'.repeat(900) }] } } },
    );
  }
  await writeFile(file, events.map((event) => JSON.stringify(event)).join('\n') + '\n');
  assert.ok((await stat(file)).size > 128 * 1024);

  const history = new DshChatHistory(join(root, 'sessions'), cwd => cwd === root);
  const open = await history.read(id, undefined, 8);
  assert.ok(open);
  assert.equal(open.messages.length, 8);
  assert.equal(open.messages.at(-1)?.content.startsWith('answer-119'), true);
  assert.equal(open.interrupted, true, 'a transcript that ends in a message is still an open turn');

  await appendFile(file, JSON.stringify({ type: 'turn/end', seq: 10000, time: createdAt + 10000,
    data: { reason: { kind: 'completed' } } }) + '\n');
  const closed = await history.read(id, undefined, 8);
  assert.ok(closed);
  assert.equal(closed.interrupted, undefined, 'turn/end completes the open turn');
});

test('DSH compact full-scan snapshot cache re-checks the caller allowed-dir predicate', async t => {
  const root = await mkdtemp(join(tmpdir(), 'daxe-dsh-authorized-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'session-tail-authorized-test';
  const directory = join(root, 'sessions', 'workspace', id);
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'session.v4.jsonl');
  const createdAt = Date.UTC(2026, 0, 1);
  await writeFile(file, [
    { type: 'session', id, version: 4, cwd: root, createdAt },
    { type: 'session/title', seq: 0, time: createdAt, data: { title: 'small' } },
    { type: 'user/message', seq: 1, time: createdAt, data: {
      source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
    { type: 'turn/end', seq: 2, time: createdAt, data: { reason: { kind: 'completed' } } },
  ].map((event) => JSON.stringify(event)).join('\n') + '\n');

  const allowed = new DshChatHistory(join(root, 'sessions'), cwd => cwd === root);
  assert.equal((await allowed.read(id, undefined, 8))?.messages[0]?.content, 'hello');
  const denied = new DshChatHistory(join(root, 'sessions'), () => false);
  assert.equal(await denied.read(id, undefined, 8), null);
});

test('Codex rollout activity reads complete tail lines and follows the newest lifecycle event', async t => {
  const root = await mkdtemp(join(tmpdir(), 'daxe-codex-activity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = join(root, 'sessions');
  await mkdir(sessions, { recursive: true });
  const file = join(sessions, 'rollout-tail-test.jsonl');
  const padding = Array.from({ length: 2500 }, (_, index) =>
    JSON.stringify({ type: 'response_item', index, payload: { text: `row-${index} ` + 'x'.repeat(600) } }));
  padding.push(JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }));
  await writeFile(file, padding.join('\n') + '\n');
  assert.ok((await stat(file)).size > 1024 * 1024);
  assert.equal(await hasActiveCodexTurn(file, sessions), true);
  await appendFile(file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } }) + '\n');
  assert.equal(await hasActiveCodexTurn(file, sessions), false);
});
