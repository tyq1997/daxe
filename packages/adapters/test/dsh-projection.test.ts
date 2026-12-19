import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { DshChatHistory } from '../src/dsh-chat-history.ts';

const id = 'session-projection-test';
const createdAt = Date.UTC(2026, 0, 1);
const lastPromptAt = createdAt + 3000;
const row = (val: unknown) => ({ ver: 1, seq: 1, val });

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(process.cwd(), '.tmp-dsh-checkpoint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'sessions', 'workspace', id);
  const projections = join(root, 'storages', 'session_projcache', 'sessions');
  await mkdir(directory, { recursive: true });
  await mkdir(projections, { recursive: true });
  const header = { type: 'session', id, version: 4, cwd: root, createdAt };
  await writeFile(join(directory, 'session.v4.jsonl'), [
    header, { type: 'session/title', data: { title: 'log title' } },
  ].map(value => JSON.stringify(value)).join('\n') + '\n');
  return {
    history: new DshChatHistory(join(root, 'sessions'), cwd => cwd === root, projections),
    append(rows: unknown[]) {
      return appendFile(join(directory, 'session.v4.jsonl'), rows.map(value => JSON.stringify(value)).join('\n') + '\n');
    },
    checkpoint(version: number, rows: Record<string, unknown>, formatVersion?: number) {
      return writeFile(join(projections, id + '.json'), JSON.stringify({
        version, record: { identity: { cwd: root, createdAt, formatVersion }, rows },
      }));
    },
  };
}

test('DSH dialogue hides model context by provenance and retains genuine messages', async t => {
  const { history, append } = await fixture(t);
  const user = (seq: number, kind: string | undefined, text: string) => ({
    type: 'user/message', seq, data: {
      source: kind && { kind }, content: [{ type: 'text', text }],
    },
  });
  await append([
    user(1, 'user', '你好'),
    user(2, 'runtime-context', '<system-reminder>runtime</system-reminder>'),
    user(3, 'time-context', 'Time sampled while preparing the turn'),
    user(4, 'skill-catalog', 'Updated catalog'),
    user(5, 'user', '<system-reminder>quoted in my message</system-reminder>'),
    user(6, 'plugin:feishu-bridge', 'Sent from Feishu'),
    user(7, undefined, 'Legacy user message'),
    { type: 'assistant/message', seq: 8, data: { message: { content: [{ type: 'text', text: '你好！' }] } } },
  ]);
  assert.deepEqual((await history.read(id))?.messages.map(({ id, role }) => [id, role]), [
    ['1', 'user'], ['5', 'user'], ['6', 'user'], ['7', 'user'], ['8', 'assistant'],
  ]);
});

test('DSH compatibility versions 3 and 4 preserve predecessor titles without stale activity', async t => {
  const { history, checkpoint } = await fixture(t);
  for (const version of [3, 4]) {
    await checkpoint(version, { title: row('old title'), sessionListMetadata: row({ blank: true, lastPromptAt }) });
    const [item] = await history.list();
    assert.ok(item);
    assert.equal(item.title, 'old title');
    assert.equal(item.updatedAt, new Date(createdAt).toISOString());
    assert.deepEqual((await history.read(id))?.session, item);
  }
  await checkpoint(3, { title: row(null) });
  assert.equal((await history.list())[0]?.title, '未命名');
  await checkpoint(4, { title: row('') });
  assert.equal((await history.list())[0]?.title, 'log title');
});

test('DSH reads titles and activity after a checkpoint payload larger than one MiB', async t => {
  const { history, checkpoint } = await fixture(t);
  await checkpoint(7, {
    payload: row('x'.repeat(1024 * 1024)), title: row('checkpoint title'),
    sessionListMetadata: row({ blank: false, lastPromptAt }),
  }, 4);
  const [item] = await history.list();
  assert.ok(item);
  assert.equal(item.title, 'checkpoint title');
  assert.equal(item.updatedAt, new Date(lastPromptAt).toISOString());
  assert.deepEqual((await history.read(id))?.session, item);
});

test('DSH rejects a malformed activity state as a whole and preserves valid sibling title rows', async t => {
  const { history, checkpoint } = await fixture(t);
  for (const state of [
    { blank: true, lastPromptAt: new Date(lastPromptAt).toISOString() },
    { blank: true }, { blank: 0, lastPromptAt }, { lastPromptAt },
  ]) {
    await checkpoint(7, { title: row('current title'), sessionListMetadata: row(state) }, 4);
    const [item] = await history.list();
    assert.ok(item);
    assert.equal(item.title, 'current title');
    assert.equal(item.updatedAt, new Date(createdAt).toISOString());
    assert.deepEqual((await history.read(id))?.session, item);
  }
  await checkpoint(7, { title: row('current title'), sessionListMetadata: { ver: 1, val: {} } }, 4);
  assert.equal((await history.list())[0]?.title, 'log title');
});
