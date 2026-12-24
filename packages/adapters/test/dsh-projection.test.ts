import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { randomBytes } from 'node:crypto';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { DshChatHistory, readDshCompressedHistory } from '../src/dsh-chat-history.ts';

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
    root,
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

function checkedFrame(events: unknown[], damage = false) {
  const bytes = zstdCompressSync(Buffer.from(events.map(event => JSON.stringify(event)).join('\n')), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
  if (damage) bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
  return bytes;
}

test('DSH 压缩日志跳过校验失败的小帧和跨块大帧，不暴露未通过校验的行，后续消息仍可分页和导入', async t => {
  const { root, history } = await fixture(t);
  const path = join(root, 'sessions', 'workspace', id, 'session.v4.jsonl.zstd');
  const message = (seq: number, content: string) => ({ type: 'user/message', seq, data: { content } });
  const header = checkedFrame([{ type: 'session', id, version: 4, cwd: root, createdAt }]);
  const before = checkedFrame([{ type: 'session/title', data: { title: 'daxe打包' } }, message(1, '第一轮')]);
  const bad = checkedFrame([message(2, '不要显示')], true);
  assert.throws(() => zstdDecompressSync(bad), /checksum/i);
  const large = checkedFrame([message(3, '提前输出的行也不可显示'),
    { type: 'tool/result', data: randomBytes(440_000).toString('base64') }], true);
  assert.ok(large.length > 256 * 1024);
  const after = checkedFrame([message(4, '后续消息'), { type: 'turn/end' }]);
  const log = Buffer.concat([header, before, bad, large, after]);
  await writeFile(path, log);
  assert.equal((await history.list())[0]?.title, 'daxe打包');
  const page = await history.read(id, undefined, 1);
  assert.deepEqual(page?.messages.map(m => m.content), ['后续消息']);
  assert.match(page?.historyWarning ?? '', /2 个压缩块校验失败/);
  assert.ok(page?.historyCursor);
  const older = await history.read(id, page.historyCursor, 1);
  assert.deepEqual(older?.messages.map(m => m.content), ['第一轮']);
  assert.equal(older?.historyWarning, page.historyWarning);
  assert.equal(older?.historyCursor, undefined);
  const imported: string[] = [];
  for await (const row of readDshCompressedHistory(path)) {
    if (row['type'] === 'user/message') imported.push((row['data'] as { content: string }).content);
  }
  assert.deepEqual(imported, ['第一轮', '后续消息']);
  assert.deepEqual(await readFile(path), log);
  await appendFile(path, checkedFrame([message(5, '新消息')]));
  assert.deepEqual((await history.read(id))?.messages.map(m => m.content), ['第一轮', '后续消息', '新消息']);
  await writeFile(path, Buffer.concat([header, before, after]));
  assert.equal((await history.read(id))?.historyWarning, undefined);
});

test('DSH 头帧损坏时拒绝使用后续会话头，未写完的末帧在补齐后显示', async t => {
  const { root, history } = await fixture(t);
  const path = join(root, 'sessions', 'workspace', id, 'session.v4.jsonl.zstd');
  const header = { type: 'session', id, version: 4, cwd: root, createdAt };
  const head = checkedFrame([header]);
  const body = checkedFrame([{ type: 'user/message', data: { content: '完成后可读' } }]);
  await writeFile(path, Buffer.concat([checkedFrame([{ ...header, cwd: 'untrusted' }], true), head, body]));
  await assert.rejects(history.read(id), /会话头校验失败/);
  await writeFile(path, Buffer.concat([head, body.subarray(0, -2)]));
  assert.deepEqual((await history.read(id))?.messages, []);
  await appendFile(path, body.subarray(-2));
  const complete = await history.read(id);
  assert.equal(complete?.messages[0]?.content, '完成后可读');
  assert.equal(complete?.historyWarning, undefined);
  const denied = new DshChatHistory(join(root, 'sessions'), () => false);
  assert.equal(await denied.read(id), null);
});
