import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { discoverLocalMemory, localMemoryKinds } from './local-sources.ts';
import { LocalMemoryImports } from './local-import.ts';

async function put(home: string, path: string, contents: string | Buffer) {
  const file = join(home, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
}

test('离线读取各平台会话、技能、插件和文档；跳过 DSH 大型权限帧和配置凭据', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'daxe-offline-sources-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const frame = (row: unknown) => zstdCompressSync(Buffer.from(JSON.stringify(row)));
  const messages = [
    frame({ type: 'session', id: 'offline' }),
    frame({ type: 'user/message', data: { content: [{ type: 'text', text: '先前的提问' }] } }),
    frame({ type: 'permission/preset', data: 'x'.repeat(33 * 1024 * 1024) }),
    frame({ type: 'assistant/message', data: { message: { content: '最后的回答' } } }),
  ];
  await put(home, '.dsh/sessions/project/offline/session.v4.jsonl.zstd', Buffer.concat(messages));
  await put(
    home,
    '.dsh/sessions/project/offline/session.jsonl.zstd',
    Buffer.concat([
      frame({ type: 'user/message', data: { id: 'legacy-only', content: '升级前的记录' } }),
      messages[1]!,
    ]),
  );
  await put(
    home,
    '.dsh/sessions/project/archived/session.jsonl.zstd',
    frame({ type: 'user/message', data: { content: '仅在旧格式保存' } }),
  );
  await put(home, '.dsh/skills/writing/SKILL.md', '写作技能');
  await put(home, '.dsh/AGENTS.md', '工作区惯例');
  await put(
    home,
    '.dsh/profiles/desktop/package.json',
    JSON.stringify({ dependencies: { 'agent-tools': '2.0' }, token: 'private-credential' }),
  );
  await put(
    home,
    '.codex/archived_sessions/rollout-archived.jsonl',
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '存档对话' }],
      },
    }),
  );
  await put(home, '.codex/auth.json', 'private-credential');
  await put(
    home,
    '.workbuddy/projects/one/previous.jsonl',
    JSON.stringify({ message: { role: 'assistant', content: 'WorkBuddy 回复' } }),
  );
  await put(
    home,
    '.workbuddy/plugins/cache/tools/1/.claude-plugin/plugin.json',
    JSON.stringify({
      name: 'tools',
      version: '1',
      description: '插件介绍',
      secret: 'private-credential',
    }),
  );
  await put(home, '.claude/projects/home/memory/MEMORY.md', '项目记忆');
  const sources = await discoverLocalMemory(home, {});
  const values = await Promise.all(
    sources.map(async (item) => ({
      platform: item.platform,
      kind: item.kind,
      text: await item.read(),
    })),
  );
  assert.deepEqual(
    values
      .filter((v) => v.platform === 'DSH' && v.kind === 'session')
      .map((v) => v.text)
      .sort(),
    ['用户\n升级前的记录\n\n用户\n先前的提问\n\n助手\n最后的回答', '用户\n仅在旧格式保存'].sort(),
  );
  assert.equal(new Set(sources.map((s) => s.key)).size, 9);
  for (const text of [
    '写作技能',
    '工作区惯例',
    '存档对话',
    'WorkBuddy 回复',
    '插件介绍',
    '项目记忆',
    'agent-tools',
  ]) {
    assert.ok(
      values.some((v) => v.text.includes(text)),
      text,
    );
  }
  assert.ok(values.every((v) => !v.text.includes('private-credential')));
});

async function waitForEnd(imports: LocalMemoryImports, scope: string) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const job = imports.status(scope);
    if (job && ['done', 'error', 'partial'].includes(job.state)) return job;
    await setTimeout(10);
  }
  throw Error('导入超时');
}

test('按团队持久化、脱敏，远程失败后重试保留同一条来源与索引进度', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'daxe-local-index-'));
  const handle = openDatabase(join(home, 'daxe.db'));
  migrateDatabase(handle);
  let fail = true,
    sourceText = '第一条笔记\nBearer fixturetoken123';
  const removed: string[] = [],
    indexed: string[] = [];
  const imports = new LocalMemoryImports(
    () => handle,
    {
      async indexImport(_scope, _key, revision, _offset, contents) {
        if (fail) throw Error('测试服务临时不可用');
        assert.ok(contents.every((c) => !c.includes('fixturetoken123')));
        indexed.push(revision);
      },
      async removeImportRevision(_scope, _key, revision) {
        removed.push(revision);
      },
    },
    async () => [
      {
        key: 'offline',
        platform: 'DSH',
        kind: 'note',
        title: '工作笔记',
        read: async () => sourceText,
      },
      { key: 'empty', platform: 'DSH', kind: 'session', title: '空会话', read: async () => '' },
    ],
  );
  t.after(async () => {
    await imports.close();
    closeDatabase(handle);
    await rm(home, { recursive: true, force: true });
  });
  const scope = { teamId: 'team-one', userId: 'owner', shared: true };
  const start = () => imports.start(scope, 'agent-one', [...localMemoryKinds]);
  start();
  start();
  assert.equal((await waitForEnd(imports, scope.teamId)).state, 'error');
  assert.equal(imports.list(scope.teamId, 1).total, 1);
  assert.deepEqual(
    [imports.list('team-two', 1).total, imports.list(scope.teamId, 1).indexed],
    [0, 0],
  );
  assert.throws(() => imports.entry('team-two', 'offline'), /不存在/);
  assert.match(
    (imports.entry(scope.teamId, 'offline') as { content: string }).content,
    /Bearer \*\*\*/,
  );
  fail = false;
  start();
  const done = await waitForEnd(imports, scope.teamId);
  assert.deepEqual(
    [done.state, done.unchanged, done.empty, imports.list(scope.teamId, 1).indexed],
    ['done', 1, 1, 1],
  );
  start();
  await waitForEnd(imports, scope.teamId);
  assert.equal(indexed.length, 1);
  sourceText = '更新后的内容';
  start();
  await waitForEnd(imports, scope.teamId);
  assert.deepEqual(removed, [indexed[0]]);
  assert.equal(imports.list(scope.teamId, 1, '更新').total, 1);
  assert.equal(imports.list(scope.teamId, 1).total, 1);
});
