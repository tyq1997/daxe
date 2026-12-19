import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AppError } from '../../http/errors.ts';
import { memoryDigest, type MemoryBackend, type MemoryScopeKey } from './backend.ts';
import { HonchoMemory } from './honcho.ts';
import {
  SqliteMemoryBackend,
  buildMemoryFtsQuery,
  buildMemoryFtsText,
  installMemoryTables,
  memoryFtsTokens,
} from './sqlite-memory.ts';

function setup(t: TestContext): { handle: DbHandle; backend: SqliteMemoryBackend } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-sqlite-memory-'));
  const handle = openDatabase(join(dir, 'memory.db'));
  migrateDatabase(handle);
  const backend = new SqliteMemoryBackend(handle);
  t.after(() => {
    try {
      closeDatabase(handle);
    } catch {
      /* Windows 上可能已关闭 */
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      /* Windows WAL 句柄短暂占用 */
    }
  });
  return { handle, backend };
}

const shared = (teamId: string, userId = 'alice'): MemoryScopeKey => ({ teamId, userId, shared: true });
const project = (teamId: string, projectId: string, userId = 'alice'): MemoryScopeKey =>
  ({ teamId, userId, projectId, shared: true });
const personal = (teamId: string, userId: string, projectId?: string): MemoryScopeKey =>
  ({ teamId, userId, ...(projectId ? { projectId } : {}) });

const isNotFound = (error: unknown) => error instanceof AppError && error.code === 'NOT_FOUND';

test('TAN-11224：四张记忆表迁移幂等，WAL、必需列与复合索引齐全', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-sqlite-memory-schema-'));
  const handle = openDatabase(join(dir, 'memory.db'));
  t.after(() => {
    try {
      closeDatabase(handle);
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      /* best effort */
    }
  });

  const applied = migrateDatabase(handle);
  assert.ok(applied.includes('0098_memory_backend.sql'), '迁移 0098 应被记录');
  assert.deepEqual(migrateDatabase(handle), [], '重复迁移应为空操作');
  installMemoryTables(handle.sqlite);
  installMemoryTables(handle.sqlite);
  assert.equal(String(handle.sqlite.pragma('journal_mode', { simple: true })).toLowerCase(), 'wal');

  const objects = handle.sqlite
    .prepare(
      "SELECT name, type, sql FROM sqlite_master WHERE name IN ('memory_entries','memory_fts','memory_embeddings','memory_derivations')",
    )
    .all() as Array<{ name: string; type: string; sql: string | null }>;
  assert.deepEqual(
    objects.map((item) => item.name).sort(),
    ['memory_derivations', 'memory_embeddings', 'memory_entries', 'memory_fts'],
  );
  const ftsSql = objects.find((item) => item.name === 'memory_fts')?.sql ?? '';
  assert.match(ftsSql, /fts5/i);
  assert.match(ftsSql, /search_text/i);
  assert.match(ftsSql, /unicode61/i);

  const columns = (table: string) =>
    (handle.sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
  for (const name of [
    'id', 'team_id', 'scope_type', 'scope_id', 'session_key', 'author', 'content',
    'metadata_json', 'revision', 'created_at', 'updated_at',
  ]) {
    assert.ok(columns('memory_entries').includes(name), `memory_entries 缺少列 ${name}`);
  }
  assert.deepEqual(columns('memory_embeddings'), ['entry_id', 'model', 'dimensions', 'vector_blob', 'updated_at']);
  for (const name of [
    'id', 'team_id', 'scope_type', 'scope_id', 'category', 'summary',
    'source_entry_ids_json', 'confidence', 'created_at', 'updated_at',
  ]) {
    assert.ok(columns('memory_derivations').includes(name), `memory_derivations 缺少列 ${name}`);
  }

  const indexColumns = (
    handle.sqlite.prepare('PRAGMA index_info(memory_entries_scope_session_created_idx)').all() as Array<{ name: string }>
  ).map((column) => column.name);
  assert.deepEqual(indexColumns, ['team_id', 'session_key', 'created_at']);
  assert.throws(() =>
    handle.sqlite
      .prepare(
        `INSERT INTO memory_entries
           (id, team_id, scope_type, scope_id, session_key, author, content, metadata_json, revision, created_at, updated_at)
         VALUES ('bad', 't', 'bogus', 'x', 's', 'a', 'c', '{}', 1, 'now', 'now')`,
      )
      .run(),
  );
});

test('中文 bigram + 英文标识符分词与 FTS5 MATCH 表达式', () => {
  const indexed = buildMemoryFtsText(
    '开源仓库 推送私钥 轮巡阻塞 TAN-11218 dsh-remote-bridge.mjs MemoryBackend',
  ).split(' ');
  for (const token of [
    '开源', '源仓', '仓库', '推送', '送私', '私钥', '轮巡', '巡阻', '阻塞',
    'tan', '11218', 'dsh', 'remote', 'bridge', 'mjs', 'memorybackend', 'memory', 'backend',
  ]) {
    assert.ok(indexed.includes(token), `索引缺少 token ${token}`);
  }
  assert.equal(memoryFtsTokens('轮巡阻塞').join(' '), '轮巡 巡阻 阻塞');
  assert.equal(
    buildMemoryFtsQuery('开源仓库 TAN-11218 dsh-remote-bridge.mjs'),
    '"开源 源仓 仓库" AND "tan 11218" AND "dsh remote bridge mjs"',
  );
  assert.equal(buildMemoryFtsQuery('*** () : --'), '', '纯标点查询不应生成 MATCH 表达式');
  assert.equal(
    buildMemoryFtsQuery('foo" OR bar'),
    '"foo" AND "or" AND "bar"',
    'FTS 操作符必须被当作普通词并加引号',
  );
});

test('MemoryBackend 契约：HonchoMemory 与 SqliteMemoryBackend 均满足统一接口', (t) => {
  const { backend } = setup(t);
  const backends: MemoryBackend[] = [new HonchoMemory({}), backend];
  for (const candidate of backends) {
    for (const method of [
      'search', 'remember', 'rememberEntries', 'rememberRecords', 'indexImport', 'removeImportRevision',
      'projectReferences', 'listMessages', 'getMessage', 'forget', 'check', 'status',
    ]) {
      assert.equal(
        typeof (candidate as unknown as Record<string, unknown>)[method],
        'function',
        `统一接口缺少方法 ${method}`,
      );
    }
  }
  assert.equal(backend.injectContext, false);
  assert.equal(backend.status('team-a').engine, 'sqlite-fts5');
});

test('remember/rememberEntries/getMessage/search：中英文与混合关键词召回、BM25 排序、自动脱敏', async (t) => {
  const { handle, backend } = setup(t);
  const scope = project('team-a', 'proj-a');
  const contents = [
    '开源仓库规范：提交前检查 diff，并运行相关测试。',
    '部署流程使用 TAN-11218 与 dsh-remote-bridge.mjs 远程桥接。',
    '轮巡阻塞时先记录阻塞原因，再等待人工处理。',
    'mixed 混合检索：memory_entries 表支持 FTS5 全文检索与中文召回。',
  ];
  const saved = await backend.rememberEntries(
    scope.teamId, 'user:alice', contents, scope, '团队记忆 标题',
  );
  assert.equal(saved.count, 4);
  assert.ok(saved.id);
  assert.match(saved.session, /^daxe-team-memory-/);

  const search = (query: string, limit = 5) => backend.search(scope.teamId, query, limit, scope);
  assert.deepEqual((await search('开源仓库')).map((hit) => hit.content), [contents[0]]);
  assert.deepEqual((await search('TAN-11218')).map((hit) => hit.content), [contents[1]]);
  assert.deepEqual((await search('dsh-remote-bridge.mjs')).map((hit) => hit.content), [contents[1]]);
  assert.deepEqual((await search('remote-bridge')).map((hit) => hit.content), [contents[1]]);
  assert.deepEqual((await search('11218')).map((hit) => hit.content), [contents[1]]);
  assert.deepEqual((await search('轮巡阻塞')).map((hit) => hit.content), [contents[2]]);
  assert.deepEqual((await search('桥')).map((hit) => hit.content), [contents[1]], '中文单字查询应命中');
  assert.deepEqual((await search('全文检索 中文')).map((hit) => hit.content), [contents[3]]);
  assert.deepEqual((await search('memory_entries 中文')).map((hit) => hit.content), [contents[3]]);
  assert.deepEqual(await search('***'), []);
  const hit = (await search('开源仓库'))[0]!;
  assert.equal(hit.peerId, 'user:alice');
  assert.equal(typeof hit.id, 'string');

  const message = await backend.getMessage(scope, saved.id!);
  assert.equal(message.id, saved.id);
  assert.equal(message.content, contents[0]);
  assert.match(message.createdAt, /^\d{4}-\d{2}-\d{2}T/);

  const single = await backend.remember(scope.teamId, 'user:bob', '单条记录：增量更新', scope);
  assert.ok(single.id);
  assert.equal((await backend.getMessage(scope, single.id!)).content, '单条记录：增量更新');
  const empty = await backend.rememberEntries(scope.teamId, 'user:bob', [], scope);
  assert.equal(empty.id, null);
  assert.equal(empty.count, 0);

  // 自动脱敏：正文、标题与 FTS 索引均不得落明文。
  const secretSaved = await backend.rememberEntries(
    scope.teamId,
    'user:alice',
    ['凭证 sk-abcdefgh12345678 Bearer abcdefghijklmnop api_key=supersecretvalue'],
    scope,
    'token=supersecrettitle',
  );
  const redacted = await backend.getMessage(scope, secretSaved.id!);
  assert.equal(redacted.content, '凭证 sk-*** Bearer *** api_key=***');
  const listed = await backend.listMessages(scope, 1);
  assert.equal(listed.items.find((item) => item.id === secretSaved.id)?.title, 'token=***');
  const stored = handle.sqlite
    .prepare('SELECT content, metadata_json AS metadataJson FROM memory_entries')
    .all() as Array<{ content: string; metadataJson: string }>;
  const indexed = handle.sqlite
    .prepare('SELECT content, search_text AS searchText FROM memory_fts')
    .all() as Array<{ content: string; searchText: string }>;
  for (const row of [...stored, ...indexed]) {
    const text = JSON.stringify(row);
    for (const raw of ['abcdefgh12345678', 'abcdefghijklmnop', 'supersecretvalue', 'supersecrettitle']) {
      assert.ok(!text.includes(raw), `明文密钥 ${raw} 不应落库/落索引`);
    }
  }
  assert.equal((await search('abcdefgh1')).length, 0);

  // 同一作用域多篇文档下的 BM25 排序：词频更高者优先。
  const rankScope = shared('team-rank');
  const high = '轮巡阻塞 轮巡阻塞 轮巡阻塞 轮巡阻塞 轮巡阻塞 轮巡阻塞';
  const low = '轮巡记录 阻塞记录 额外说明 无关内容 更多填充文字';
  await backend.rememberEntries(rankScope.teamId, 'author', [low, high], rankScope);
  const ranked = await backend.search(rankScope.teamId, '轮巡 阻塞', 5, rankScope);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0]?.content, high);

  const status = backend.status(scope.teamId);
  assert.equal(status.configured, true);
  assert.equal(status.engine, 'sqlite-fts5');
  assert.equal(status.injectContext, false);
  const health = await backend.check(scope.teamId);
  assert.equal(health.ok, true);
  assert.equal(health.workspace, status.workspace);
  assert.equal(health.engine, 'sqlite-fts5');
  assert.ok((health.entries ?? 0) >= 5);
});

test('多团队/多项目/个人作用域严格隔离，无 scope 的团队级检索不越界', async (t) => {
  const { backend } = setup(t);
  const scopes = {
    teamA: shared('team-a'),
    projectOne: project('team-a', 'proj-1'),
    projectTwo: project('team-a', 'proj-2'),
    alicePersonal: personal('team-a', 'alice'),
    bobPersonal: personal('team-a', 'bob'),
    alicePersonalProject: personal('team-a', 'alice', 'proj-1'),
    teamB: shared('team-b'),
  };
  const markers = {
    teamA: 'team-alpha-marker 团队共享',
    projectOne: 'project-one-marker 项目一',
    projectTwo: 'project-two-marker 项目二',
    alicePersonal: 'personal-alice-marker 个人甲',
    bobPersonal: 'personal-bob-marker 个人乙',
    alicePersonalProject: 'personal-project-alice-marker 个人项目甲',
    teamB: 'team-bravo-marker 团队乙',
  } as const;
  const ids = new Map<string, string>();
  for (const key of Object.keys(scopes) as Array<keyof typeof scopes>) {
    const saved = await backend.remember(scopes[key].teamId, 'author:' + key, markers[key], scopes[key]);
    ids.set(key, saved.id!);
  }

  const found = async (query: string, scope: MemoryScopeKey) =>
    (await backend.search(scope.teamId, query, 10, scope)).map((hit) => hit.content);
  assert.deepEqual(await found('team-alpha-marker', scopes.teamA), [markers.teamA]);
  assert.deepEqual(await found('project-one-marker', scopes.projectOne), [markers.projectOne]);
  assert.deepEqual(await found('project-two-marker', scopes.projectTwo), [markers.projectTwo]);
  assert.deepEqual(await found('personal-alice-marker', scopes.alicePersonal), [markers.alicePersonal]);
  assert.deepEqual(await found('personal-bob-marker', scopes.bobPersonal), [markers.bobPersonal]);
  assert.deepEqual(await found('team-bravo-marker', scopes.teamB), [markers.teamB]);

  assert.deepEqual(await found('personal-bob-marker', scopes.alicePersonal), []);
  assert.deepEqual(await found('personal-alice-marker', scopes.bobPersonal), []);
  assert.deepEqual(await found('project-one-marker', scopes.projectTwo), []);
  assert.deepEqual(await found('personal-project-alice-marker', scopes.projectOne), [], '个人项目记忆不得混入共享项目作用域');
  assert.deepEqual(await found('project-one-marker', scopes.alicePersonalProject), [], '共享项目记忆不得混入个人项目作用域');
  assert.deepEqual(await found('team-alpha-marker', scopes.teamB), []);
  assert.deepEqual(await found('team-bravo-marker', scopes.teamA), []);

  // 不传 scope 时保持 Honcho 的 workspace 级行为：本团队全部 draft/memory 可见，但绝不跨团队。
  const allTeamA = await backend.search('team-a', 'marker', 20);
  assert.equal(allTeamA.length, 6);
  assert.ok(allTeamA.every((hit) => hit.content !== markers.teamB));
  assert.equal((await backend.search('team-b', 'marker', 20)).length, 1);

  // listMessages / getMessage 仅限自身分区。
  assert.equal((await backend.listMessages(scopes.alicePersonal, 1)).items.length, 1);
  assert.equal((await backend.listMessages(scopes.bobPersonal, 1)).items[0]?.id, ids.get('bobPersonal'));
  assert.equal((await backend.listMessages(scopes.projectOne, 1)).items[0]?.id, ids.get('projectOne'));
  await assert.rejects(backend.getMessage(scopes.bobPersonal, ids.get('alicePersonal')!), isNotFound);
  await assert.rejects(backend.getMessage(scopes.projectOne, ids.get('alicePersonalProject')!), isNotFound);
  await assert.rejects(backend.getMessage(scopes.teamB, ids.get('alicePersonal')!), isNotFound);
  await assert.rejects(backend.getMessage(scopes.teamA, 'does-not-exist'), isNotFound);

  // 无 scope 写入仍落在团队 legacy session，且只有同团队无 scope 检索能找到。
  const legacy = await backend.remember('team-legacy', 'author', 'legacy-shared-marker 旧数据');
  assert.equal(legacy.session, 'daxe-shared-memory');
  assert.deepEqual(
    (await backend.search('team-legacy', 'legacy-shared-marker', 5)).map((hit) => hit.id),
    [legacy.id],
  );
  assert.equal((await backend.search('team-other', 'legacy-shared-marker', 5)).length, 0);
});

test('rememberRecords 去重、长文分块与脱敏', async (t) => {
  const { handle, backend } = setup(t);
  const scope = personal('team-a', 'alice', 'proj-records');
  const long = '长文'.repeat(1800); // 3600 个字符 → 3500 + 100 两段
  const records = [
    { key: 'record-1', title: '项目约束', content: '只允许本地构建\n约束：禁止推送到生产' },
    { key: 'record-2', title: '长文记录', content: long },
    { key: 'record-3', title: '密钥约束', content: '调用需要 api_key=supersecretvalue 并携带 Bearer abcdefghijklmnop' },
  ];
  await backend.rememberRecords(scope, 'codex:agent-1', records);
  const countEntries = () =>
    (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM memory_entries').get() as { count: number }).count;
  assert.equal(countEntries(), 4, '1 + 2 分块 + 1');
  const before = countEntries();
  await backend.rememberRecords(scope, 'codex:agent-1', records);
  await backend.rememberRecords(scope, 'codex:agent-1', [
    { key: 'record-1', title: '改动后的标题', content: '更新但不重复' },
  ]);
  assert.equal(countEntries(), before, '相同 key 不得重复写入');
  await backend.rememberRecords(scope, 'codex:agent-1', [
    { key: 'dup', title: '重复', content: '唯一重复正文' },
    { key: 'dup', title: '重复 2', content: '另一段不应写入' },
  ]);
  assert.equal(countEntries(), before + 1, '同一批内重复 key 只保留第一条');

  const hits = await backend.search(scope.teamId, '本地构建', 5, scope);
  assert.equal(hits[0]?.content, '只允许本地构建\n约束：禁止推送到生产');
  assert.equal(hits[0]?.peerId, 'codex:agent-1');
  const longHits = await backend.search(scope.teamId, '长文', 5, scope);
  assert.ok(longHits.length >= 2, '长文两个分块都应可被检索');
  const chunkCount = (
    handle.sqlite
      .prepare("SELECT COUNT(*) AS count FROM memory_entries WHERE json_extract(metadata_json,'$.fileName') = '长文记录'")
      .get() as { count: number }
  ).count;
  assert.equal(chunkCount, 2);
  const listed = await backend.listMessages(scope, 1);
  assert.ok(listed.items.some((item) => item.title === '项目约束'));
  assert.ok(listed.items.some((item) => item.title === '长文记录'));

  const secretRow = handle.sqlite
    .prepare("SELECT content FROM memory_entries WHERE json_extract(metadata_json,'$.daxeRecord') = ?")
    .get(memoryDigest('record-3')) as { content: string };
  assert.ok(!secretRow.content.includes('supersecretvalue'));
  assert.ok(!secretRow.content.includes('abcdefghijklmnop'));
  assert.ok(secretRow.content.includes('api_key=***'));
  assert.equal(secretRow.content.includes('Bearer ***'), true);

  assert.equal((await backend.search('team-a', '本地构建', 5, personal('team-a', 'bob', 'proj-records'))).length, 0);
  assert.equal((await backend.search('team-a', '本地构建', 5, shared('team-a'))).length, 0);
});

test('listMessages 分页、关键词与 peer 过滤，空页和空 peer 列表边界', async (t) => {
  const { backend } = setup(t);
  const scope = shared('team-list');
  for (let index = 0; index < 25; index++) {
    await backend.rememberEntries(
      scope.teamId,
      `agent:${index % 3}`,
      [`分页记录 ${index} ${index % 2 === 0 ? 'even' : 'odd'} 关键词`],
      scope,
      `文件 ${index}`,
    );
  }
  const first = await backend.listMessages(scope, 1);
  assert.equal(first.items.length, 20);
  assert.equal(first.hasMore, true);
  const second = await backend.listMessages(scope, 2);
  assert.equal(second.items.length, 5);
  assert.equal(second.hasMore, false);
  const all = [...first.items, ...second.items];
  assert.equal(new Set(all.map((item) => item.id)).size, 25);
  assert.equal(all[0]?.title, '文件 24');
  assert.equal(all.at(-1)?.title, '文件 0');
  assert.ok(all.every((item) => item.peerId?.startsWith('agent:')));
  assert.ok(all.every((item) => typeof item.createdAt === 'string' && item.createdAt.length > 0));
  assert.deepEqual(await backend.listMessages(scope, 3), { items: [], hasMore: false });
  assert.deepEqual(await backend.listMessages(scope, 1000), { items: [], hasMore: false });
  assert.equal((await backend.listMessages(scope, 0)).items.length, 20, 'page 边界归一为第 1 页');

  const byTitle = await backend.listMessages(scope, 1, '文件 1');
  assert.equal(byTitle.items.length, 11);
  assert.equal(byTitle.hasMore, false);
  assert.ok(byTitle.items.every((item) => item.title.includes('文件 1')));
  const even = await backend.listMessages(scope, 1, 'even');
  assert.equal(even.items.length, 13);
  assert.deepEqual(await backend.listMessages(scope, 2, 'even'), { items: [], hasMore: false });

  const peer0 = await backend.listMessages(scope, 1, undefined, ['agent:0']);
  assert.equal(peer0.items.length, 9);
  assert.equal(peer0.hasMore, false);
  assert.ok(peer0.items.every((item) => item.peerId === 'agent:0'));
  assert.deepEqual(await backend.listMessages(scope, 1, undefined, []), { items: [], hasMore: false });
  assert.deepEqual(await backend.listMessages(scope, 1, '分页', ['agent:unknown']), { items: [], hasMore: false });
  assert.deepEqual(await backend.listMessages(shared('missing-team'), 1), { items: [], hasMore: false });
});

test('indexImport 幂等去重、按 scope 召回，removeImportRevision 只清理指定版本', async (t) => {
  const { handle, backend } = setup(t);
  const scopeA = project('team-a', 'proj-a');
  const scopeB = project('team-a', 'proj-b');
  const otherTeam = project('team-b', 'proj-a');
  const importCount = () =>
    (handle.sqlite.prepare("SELECT COUNT(*) AS count FROM memory_entries WHERE scope_type = 'import'").get() as {
      count: number;
    }).count;

  const batch = ['导入正文 开源仓库 第一段', '导入正文 推送私钥 第二段'];
  await backend.indexImport(scopeA, 'source-1', 'rev-1', 0, batch, '导入标题 rev1');
  await backend.indexImport(scopeA, 'source-1', 'rev-1', 0, batch, '导入标题 rev1');
  assert.equal(importCount(), 2, '同一批重放不重复');
  await backend.indexImport(scopeA, 'source-1', 'rev-1', 1, ['导入正文 增量批次 内容'], '导入标题 rev1');
  assert.equal(importCount(), 3);
  await backend.indexImport(scopeB, 'source-b', 'rev-1', 0, ['项目B 独立导入 内容'], '导入标题 B');
  assert.equal(importCount(), 4);

  const hitsA = await backend.search('team-a', '开源仓库', 5, scopeA);
  assert.equal(hitsA.length, 1);
  assert.ok(hitsA[0]?.content.includes('第一段'));
  assert.equal(hitsA[0]?.peerId, 'daxe-local-import');
  assert.equal((await backend.search('team-a', '推送私钥', 5, scopeA)).length, 1);
  assert.equal((await backend.search('team-a', '项目B 独立导入', 5, scopeA)).length, 0);
  assert.equal((await backend.search('team-a', '项目B 独立导入', 5, scopeB)).length, 1);
  assert.equal((await backend.search('team-a', '开源仓库', 5, scopeB)).length, 0);
  assert.equal((await backend.search('team-b', '开源仓库', 5, otherTeam)).length, 0);
  assert.ok((await backend.search('team-a', '开源仓库', 10)).some((hit) => hit.content.includes('第一段')));
  assert.equal((await backend.search('team-b', '开源仓库', 10)).length, 0);
  assert.equal((await backend.listMessages(scopeA, 1)).items.length, 0, '导入条目走导入索引，不混入普通列表');

  await backend.indexImport(scopeA, 'source-2', 'rev-1', 0, ['api_key=importsecretvalue'], 'token=importtitle');
  const raw = handle.sqlite
    .prepare("SELECT content, metadata_json AS metadataJson FROM memory_entries WHERE json_extract(metadata_json,'$.importKey') = 'source-2'")
    .get() as { content: string; metadataJson: string };
  assert.ok(!String(raw).includes('importsecretvalue'));
  assert.ok(!raw.metadataJson.includes('importtitle'));
  const storedImport = handle.sqlite
    .prepare("SELECT scope_type AS scopeType, scope_id AS scopeId FROM memory_entries WHERE json_extract(metadata_json,'$.importKey') = 'source-1' LIMIT 1")
    .get() as { scopeType: string; scopeId: string };
  assert.deepEqual(storedImport, { scopeType: 'import', scopeId: 'source-1' });

  await backend.indexImport(scopeA, 'source-1', 'rev-2', 0, ['导入正文 新版本 开源仓库'], '导入标题 rev2');
  await backend.removeImportRevision('team-b', 'source-1', 'rev-1');
  assert.ok((await backend.search('team-a', '第一段', 5, scopeA)).length > 0, '其他团队清理不得影响本团队');
  await backend.removeImportRevision('team-a', 'source-1', 'rev-1');
  assert.equal((await backend.search('team-a', '第一段', 5, scopeA)).length, 0);
  assert.equal((await backend.search('team-a', '第二段', 5, scopeA)).length, 0);
  assert.equal((await backend.search('team-a', '增量批次', 5, scopeA)).length, 0);
  assert.equal((await backend.search('team-a', '新版本', 5, scopeA)).length, 1, '新版本仍保留');
  assert.equal((await backend.search('team-a', '项目B 独立导入', 5, scopeB)).length, 1, '不同来源 key 不受影响');
  assert.equal(
    (handle.sqlite.prepare("SELECT COUNT(*) AS count FROM memory_entries WHERE json_extract(metadata_json,'$.importKey') = 'source-1' AND json_extract(metadata_json,'$.importRevision') = 'rev-1'").get() as { count: number }).count,
    0,
  );
  assert.equal(
    (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM memory_entries').get() as { count: number }).count,
    (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM memory_fts').get() as { count: number }).count,
  );
  await backend.removeImportRevision('team-a', 'unknown', 'rev');
});

test('forget 按 scope 清理条目/FTS/向量/派生，并保留其他作用域', async (t) => {
  const { handle, backend } = setup(t);
  const scope = shared('team-a');
  const kept = personal('team-a', 'bob');
  const otherTeam = shared('team-b');
  const saved = await backend.remember(scope.teamId, 'alice', '待清理 alpha 记忆', scope);
  const keptSaved = await backend.remember(kept.teamId, 'bob', '保留 bob 记忆', kept);
  const otherSaved = await backend.remember(otherTeam.teamId, 'eve', '其他团队 保留', otherTeam);

  const now = new Date().toISOString();
  handle.sqlite
    .prepare('INSERT INTO memory_embeddings (entry_id, model, dimensions, vector_blob, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(saved.id!, 'test-model', 3, Buffer.from(new Float32Array([1, 2, 3]).buffer), now);
  const embedding = handle.sqlite
    .prepare('SELECT dimensions, vector_blob AS blob FROM memory_embeddings WHERE entry_id = ?')
    .get(saved.id!) as { dimensions: number; blob: Buffer };
  assert.equal(embedding.dimensions, 3);
  assert.deepEqual(
    [...new Float32Array(embedding.blob.buffer, embedding.blob.byteOffset, embedding.blob.byteLength / 4)],
    [1, 2, 3],
  );
  handle.sqlite
    .prepare(
      `INSERT INTO memory_derivations
         (id, team_id, scope_type, scope_id, category, summary, source_entry_ids_json, confidence, created_at, updated_at)
       VALUES ('der-1', ?, 'team', ?, 'fact', '摘要', ?, 0.9, ?, ?)`,
    )
    .run(scope.teamId, scope.teamId, JSON.stringify([saved.id]), now, now);

  await backend.indexImport(scope, 'forget-source', 'rev-1', 0, ['导入待清理 内容'], '导入标题');
  assert.ok((await backend.search(scope.teamId, '导入待清理', 5, scope)).length > 0);
  const removed = await backend.forget(scope.teamId, scope);
  assert.equal(removed.deleted, true);
  assert.equal(removed.session, saved.session);
  assert.equal((await backend.search(scope.teamId, '待清理', 5, scope)).length, 0);
  assert.equal((await backend.search(scope.teamId, '待清理', 5)).length, 0);
  assert.equal((await backend.search(scope.teamId, '导入待清理', 5, scope)).length, 0);
  for (const [sql, params] of [
    ['SELECT COUNT(*) AS count FROM memory_entries WHERE id = ?', [saved.id]],
    ['SELECT COUNT(*) AS count FROM memory_embeddings WHERE entry_id = ?', [saved.id]],
    ['SELECT COUNT(*) AS count FROM memory_derivations WHERE id = ?', ['der-1']],
  ] as Array<[string, unknown[]]>) {
    assert.equal((handle.sqlite.prepare(sql).get(...params) as { count: number }).count, 0, sql);
  }
  assert.equal(
    (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM memory_entries').get() as { count: number }).count,
    (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM memory_fts').get() as { count: number }).count,
  );
  assert.equal((await backend.getMessage(kept, keptSaved.id!)).content, '保留 bob 记忆');
  assert.equal((await backend.getMessage(otherTeam, otherSaved.id!)).content, '其他团队 保留');
  assert.ok((await backend.search(scope.teamId, '保留 bob', 5, kept)).length > 0);
  assert.ok((await backend.search(otherTeam.teamId, '其他团队', 5, otherTeam)).length > 0);
  const again = await backend.forget(scope.teamId, scope);
  assert.equal(again.deleted, true);
});

test('projectReferences 按项目作用域召回并排序，无项目返回空数组', async (t) => {
  const { backend } = setup(t);
  const scope = project('team-a', 'proj-ref');
  const route = 'TAN-11218 实现路由按需加载\n约束：首屏体积控制在 500KB 以内';
  const timer = 'TAN-11219 移除顶层计时器，降低整页重渲染';
  const blocker = '轮巡阻塞时记录数据库锁等待\n约束：先排查长事务再重试';
  await backend.rememberEntries(scope.teamId, 'alice', [route], scope, 'TAN-11218 路由拆分');
  await backend.rememberEntries(scope.teamId, 'alice', [timer], scope, 'TAN-11219 计时器');
  await backend.rememberEntries(scope.teamId, 'alice', [blocker], scope, '轮巡阻塞处理');
  await backend.rememberEntries(scope.teamId, 'alice', ['背景资料，不含关键词'], scope, '普通记录');

  const byIssue = await backend.projectReferences(scope, 'TAN-11218 相关实现决策、验收结果与交接');
  assert.equal(byIssue[0], route);
  assert.ok(byIssue.length <= 3);
  const byChinese = await backend.projectReferences(scope, '轮巡阻塞 相关实现决策、验收结果与交接');
  assert.equal(byChinese[0], blocker);
  const fallback = await backend.projectReferences(scope, 'zzzz-99999 完全无关查询');
  assert.equal(fallback.length, 3);
  assert.equal((await backend.projectReferences({ ...scope, projectId: null }, 'TAN-11218')).length, 0);
  assert.equal((await backend.projectReferences({ ...scope, projectId: undefined }, 'TAN-11218')).length, 0);
  assert.equal((await backend.projectReferences(project('team-a', 'other'), 'TAN-11218')).length, 0);
  assert.equal((await backend.projectReferences(shared('team-a'), 'TAN-11218')).length, 0);
});

test('5,000 条中英文混合记忆下单次 search() 耗时 < 50ms', async (t) => {
  const { handle, backend } = setup(t);
  const scope = shared('team-perf');
  const total = 5000;
  for (let start = 0; start < total; start += 500) {
    const batch: string[] = [];
    for (let index = start; index < Math.min(total, start + 500); index++) {
      const marker = index === 4321 ? ' 银河灯塔 ' : '';
      batch.push(
        `记忆 ${index} 开源仓库 推送私钥 轮巡阻塞 TAN-${10000 + index} ` +
        `dsh-remote-bridge.mjs memory_entries ${index % 2 === 0 ? 'even' : 'odd'}${marker}`,
      );
    }
    const saved = await backend.rememberEntries(scope.teamId, 'seed', batch, scope);
    assert.equal(saved.count, batch.length);
  }
  assert.equal(
    (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM memory_entries').get() as { count: number }).count,
    total,
  );
  await backend.search(scope.teamId, '预热', 1, scope);

  const measure = async (query: string) => {
    const started = performance.now();
    const hits = await backend.search(scope.teamId, query, 5, scope);
    return { elapsed: performance.now() - started, hits };
  };
  const unique = await measure('银河灯塔');
  assert.equal(unique.hits.length, 1);
  assert.match(unique.hits[0]!.content, /^记忆 4321 /);
  assert.ok(unique.elapsed < 50, `中文唯一词 search 耗时 ${unique.elapsed.toFixed(2)}ms，应 < 50ms`);

  const common = await measure('开源仓库');
  assert.equal(common.hits.length, 5);
  assert.ok(common.elapsed < 50, `中文高频词 search 耗时 ${common.elapsed.toFixed(2)}ms，应 < 50ms`);

  const mixed = await measure('TAN-14321 dsh-remote-bridge.mjs');
  assert.equal(mixed.hits.length, 1);
  assert.match(mixed.hits[0]!.content, /^记忆 4321 /);
  assert.ok(mixed.elapsed < 50, `中英混合 search 耗时 ${mixed.elapsed.toFixed(2)}ms，应 < 50ms`);
  t.diagnostic(
    `5,000 条：中文唯一词 ${unique.elapsed.toFixed(2)}ms，中文高频词 ${common.elapsed.toFixed(2)}ms，` +
    `中英混合 ${mixed.elapsed.toFixed(2)}ms`,
  );
});
