import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { jsonlReadStats, resetJsonlReadStats } from '@daex/adapters';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AntigravityChat } from './antigravity-chat.ts';

test('Antigravity 2MB transcript 尾部快读、分页无重漏并跨 TTL 命中缓存', async t => {
  const root = mkdtempSync(join(tmpdir(), 'daex-agy-tail-'));
  const db = openDatabase(join(root, 'test.db'));
  t.after(() => { closeDatabase(db); rmSync(root, { recursive: true, force: true }); });
  migrateDatabase(db);
  const home = join(root, 'home');
  const id = '11111111-2222-4333-8444-555555555555';
  const directory = join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs');
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'transcript.jsonl');
  const expected: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  const lines: string[] = [];
  for (let index = 0; index < 1000; index++) {
    const user = `antigravity user ${String(index).padStart(4, '0')} ` + 'u'.repeat(1100);
    const assistant = `antigravity assistant ${String(index).padStart(4, '0')} ` + 'a'.repeat(1100);
    lines.push(JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>${user}</USER_REQUEST>` }));
    lines.push(JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', source: 'MODEL', content: assistant }));
    // Tool output rows take space but are not dialogue and must be skipped.
    lines.push(JSON.stringify({ type: 'TOOL_RESULT', content: 't'.repeat(200) }));
    expected.push({ role: 'user', content: user }, { role: 'assistant', content: assistant });
  }
  writeFileSync(file, lines.join('\n') + '\n');
  const size = statSync(file).size;
  assert.ok(size > 2 * 1024 * 1024, `fixture must exceed 2MB, got ${size}`);

  const chat = new AntigravityChat(db, 'agent-id', root, () => true, { cwd: root, env: {} }, true, home);
  const summaries = await chat.list();
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]?.title.startsWith('antigravity user 0000 '), true);
  assert.equal(summaries[0]?.title.length, 80);
  assert.equal(summaries[0]?.updatedAt, statSync(file).mtime.toISOString());

  resetJsonlReadStats();
  const listedAgain = await chat.list();
  assert.equal(listedAgain.length, 1);
  assert.equal(jsonlReadStats.opens, 0, 'warm list metadata must not re-open the transcript');

  resetJsonlReadStats();
  const started = performance.now();
  const first = await chat.read(id, undefined, 8);
  const elapsed = performance.now() - started;
  assert.deepEqual(first.messages.map(({ role, content }) => ({ role, content })), expected.slice(-8));
  assert.equal(first.session.title.startsWith('antigravity user 0000'), true);
  assert.ok(first.historyCursor);
  assert.ok(elapsed < 500, `cold tail read should be bounded, took ${elapsed.toFixed(1)}ms`);

  const pages = [first.messages];
  let cursor: string | undefined = first.historyCursor;
  let guard = 0;
  while (cursor) {
    assert.ok(guard++ < 2000, 'cursor loop must terminate');
    const page = await chat.read(id, cursor, 8);
    assert.equal(page.messages.length, 8);
    pages.unshift(page.messages);
    cursor = page.historyCursor;
  }
  const all = pages.flat();
  assert.deepEqual(all.map(({ role, content }) => ({ role, content })), expected);
  assert.equal(new Set(all.map((message) => message.id)).size, all.length);

  resetJsonlReadStats();
  const cached = await chat.read(id, undefined, 8);
  assert.deepEqual(cached, first);
  assert.equal(jsonlReadStats.opens, 0, 'cache hit must not open/read the transcript');
  assert.equal(jsonlReadStats.bytes, 0);

  const extra = 'appended antigravity answer ' + 'z'.repeat(1000);
  appendFileSync(file, JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', source: 'MODEL', content: extra }) + '\n');
  const changed = await chat.read(id, undefined, 8);
  assert.equal(changed.messages.at(-1)?.content, extra);
  assert.equal(changed.messages.at(-2)?.content.startsWith('antigravity assistant 0999'), true);
  assert.ok(jsonlReadStats.opens > 0, 'append must invalidate the (mtimeMs,size) cache');
});
