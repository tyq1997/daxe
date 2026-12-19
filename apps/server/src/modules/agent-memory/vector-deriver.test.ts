import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import type { MemoryScopeKey } from './backend.ts';
import {
  DERIVER_SYSTEM_PROMPT,
  parseDeriverResponse,
  type DeriverLlm,
} from './deriver.ts';
import {
  SqliteMemoryBackend,
  sqliteMemoryOptionsFromEnv,
  type SqliteMemoryBackendOptions,
} from './sqlite-memory.ts';
import {
  cosineSimilarity,
  decodeVector,
  encodeVector,
  recencyWeightedScore,
  rrfFuse,
  type EmbeddingFunction,
} from './vector-search.ts';

function setup(
  t: TestContext,
  options: SqliteMemoryBackendOptions = {},
): { handle: DbHandle; backend: SqliteMemoryBackend } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-vector-deriver-'));
  const handle = openDatabase(join(dir, 'memory.db'));
  migrateDatabase(handle);
  const backend = new SqliteMemoryBackend(handle, options);
  t.after(() => {
    backend.close();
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

function countOf(handle: DbHandle, table: string): number {
  return (handle.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
}

test('TAN-11225：Float32 向量 BLOB 往返一致，余弦相似度与 RRF 融合正确', () => {
  const original = new Float32Array([1, -2.5, 0.125, 3]);
  const blob = encodeVector(original);
  assert.equal(blob.byteLength, original.byteLength, '向量按 Float32 原始字节紧凑存储');
  assert.deepEqual([...decodeVector(blob)], [...original]);
  const unalignedBuffer = new ArrayBuffer(blob.byteLength + 3);
  const unaligned = new Uint8Array(unalignedBuffer, 3, blob.byteLength);
  unaligned.set(blob);
  assert.equal(unaligned.byteOffset % 4, 3);
  assert.deepEqual([...decodeVector(unaligned)], [...original], '未 4 字节对齐的 BLOB 也应正确还原');
  assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [1, 0, 0]) - 1) < 1e-6);
  assert.equal(cosineSimilarity([1, 0, 0], [0, 1, 0]), 0);
  assert.equal(cosineSimilarity([1, 2], [1, 2, 3]), 0, '维度不一致时返回 0 而不是抛错');

  const fused = rrfFuse([['a', 'b'], ['b', 'c']]);
  assert.equal(fused[0]?.id, 'b');
  assert.ok(Math.abs((fused[0]?.score ?? 0) - (1 / 61 + 1 / 62)) < 1e-12);
  assert.equal(fused.length, 3);
  const dedup = rrfFuse([['a', 'a', 'b']]);
  assert.ok(Math.abs((dedup.find((item) => item.id === 'a')?.score ?? 0) - 1 / 61) < 1e-12);
  assert.ok(Math.abs((dedup.find((item) => item.id === 'b')?.score ?? 0) - 1 / 62) < 1e-12);
  const nowMs = Date.parse('2026-12-20T00:00:00Z');
  assert.ok(
    recencyWeightedScore(-2, '2025-01-01T00:00:00Z', nowMs, 30 * 24 * 60 * 60 * 1000) <
      recencyWeightedScore(-2, '2026-12-19T00:00:00Z', nowMs, 30 * 24 * 60 * 60 * 1000),
    '相同 BM25 时更新的记忆应获得更高时间衰减加权',
  );
});

test('TAN-11225：OpenAI 兼容 Embedding 配置解析 baseUrl/apiKey/model，未配置时不启用任何外部调用', async () => {
  const calls: Array<{ url: string; auth: string | null; body: unknown }> = [];
  const fetchMock = (async (input: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
    const url = String(input);
    calls.push({
      url,
      auth: init?.headers?.['authorization'] ?? null,
      body: JSON.parse(init?.body ?? '{}'),
    });
    if (url.endsWith('/chat/completions')) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '[{"category":"fact","summary":"ok","confidence":0.9}]' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
  const options = sqliteMemoryOptionsFromEnv(
    {
      DAEX_MEMORY_EMBEDDING_BASE_URL: 'https://embed.example.test/v1///',
      DAEX_MEMORY_EMBEDDING_API_KEY: 'sk-test',
      DAEX_MEMORY_EMBEDDING_MODEL: 'embed-model',
      DAEX_MEMORY_AI_BASE_URL: 'https://chat.example.test/v1',
      DAEX_MEMORY_AI_API_KEY: 'sk-chat',
      DAEX_MEMORY_DERIVER_MODEL: 'fast-model',
      DAEX_MEMORY_DERIVER_BATCH_THRESHOLD: '4',
    },
    fetchMock,
  );
  assert.ok(options.embedding);
  assert.equal(options.embedding.model, 'embed-model');
  const vectors = await options.embedding.embed(['甲', '乙']);
  assert.equal(calls[0]?.url, 'https://embed.example.test/v1/embeddings');
  assert.equal(calls[0]?.auth, 'Bearer sk-test');
  assert.deepEqual(calls[0]?.body, { model: 'embed-model', input: ['甲', '乙'] });
  assert.deepEqual(
    (vectors as ReadonlyArray<ArrayLike<number>>).map((vector) => [...Array.from(vector)]),
    [[1, 0], [0, 1]],
    '响应按 index 还原顺序',
  );
  assert.equal(options.deriver?.enabled, true);
  assert.equal(options.deriver?.batchThreshold, 4);
  assert.equal(typeof options.deriver?.llm, 'function');
  const content = await options.deriver!.llm!({ system: '系统提示', user: '新增原文' });
  assert.match(content, /"summary":"ok"/);
  assert.equal(calls[1]?.url, 'https://chat.example.test/v1/chat/completions');
  assert.equal(calls[1]?.auth, 'Bearer sk-chat');
  const chatBody = calls[1]?.body as { model: string; messages: Array<{ role: string; content: string }> };
  assert.equal(chatBody.model, 'fast-model');
  assert.deepEqual(chatBody.messages, [
    { role: 'system', content: '系统提示' },
    { role: 'user', content: '新增原文' },
  ]);

  const disabled = sqliteMemoryOptionsFromEnv({ DAEX_MEMORY_DERIVER_ENABLED: '0' }, fetchMock);
  assert.equal(disabled.deriver?.enabled, false);
  const empty = sqliteMemoryOptionsFromEnv({}, fetchMock);
  assert.equal(empty.embedding, undefined);
  assert.equal(empty.deriver, undefined);
});

test('TAN-11225：向量 BLOB 存取一致，同义改写经 Float32 余弦 + RRF 排首位', async (t) => {
  const embed: EmbeddingFunction = async (texts) =>
    texts.map((text) => {
      if (text === '发布计划' || text.includes('容器编排')) return [1, 0, 0];
      if (text.includes('发布计划')) return [0, 1, 0];
      if (text.includes('代码评审')) return [0, 0, 1];
      return [0, 0, 0.2];
    });
  const { handle, backend } = setup(t, {
    embedding: { model: 'mock-embed', embed, timeoutMs: 500, queryTimeoutMs: 500 },
  });
  const scope = project('team-vector', 'proj-vector');
  const target = '部署采用容器编排，服务滚动升级';
  const literal = '发布计划草案模板';
  const other = '代码评审需要两名成员通过';
  const saved = await backend.rememberEntries(scope.teamId, 'user:alice', [target, literal, other], scope);
  await backend.flush();
  assert.ok(saved.id);
  assert.equal(saved.count, 3);
  assert.equal(backend.embeddingStats().indexed, 3);
  assert.equal(backend.embeddingStats().failed, 0);

  const row = handle.sqlite
    .prepare(
      `SELECT em.model AS model, em.dimensions AS dimensions, em.vector_blob AS blob,
              length(em.vector_blob) AS bytes
         FROM memory_embeddings em
         JOIN memory_entries e ON e.id = em.entry_id
        WHERE e.content = ?`,
    )
    .get(target) as { model: string; dimensions: number; blob: Uint8Array; bytes: number } | undefined;
  assert.ok(row, '写入后应生成 memory_embeddings 行');
  assert.equal(row.model, 'mock-embed');
  assert.equal(row.dimensions, 3);
  assert.equal(row.bytes, 3 * 4, '1536 维仅 6144 字节的紧凑 BLOB 存储');
  assert.deepEqual([...decodeVector(row.blob)], [1, 0, 0]);

  const hits = await backend.search(scope.teamId, '发布计划', 5, scope);
  assert.equal(hits[0]?.content, target, '无字面重叠的语义同义记忆应经向量路 + RRF 排首位');
  assert.equal(hits[1]?.content, literal, '字面命中的干扰项仍经 FTS5 路召回');
});

test('TAN-11225：无 Embedding 配置 / 写入失败 / 查询超时均静默降级纯 FTS5 且无未处理错误', async (t) => {
  {
    const { backend } = setup(t);
    const scope = shared('team-fallback-a');
    await backend.remember(scope.teamId, 'user', '发布计划草案模板', scope);
    await backend.remember(scope.teamId, 'user', '部署采用容器编排', scope);
    const hits = await backend.search(scope.teamId, '发布计划', 5, scope);
    assert.deepEqual(hits.map((hit) => hit.content), ['发布计划草案模板']);
    assert.equal((await backend.search(scope.teamId, '容器编排', 5, scope)).length, 1);
    assert.deepEqual(backend.embeddingStats(), { pending: 0, indexed: 0, failed: 0 });
  }

  {
    const failing: EmbeddingFunction = async () => {
      throw new Error('embedding unavailable');
    };
    const { handle, backend } = setup(t, {
      embedding: { model: 'fail', embed: failing, timeoutMs: 50, queryTimeoutMs: 50 },
    });
    const scope = shared('team-fallback-b');
    await backend.remember(scope.teamId, 'user', '部署采用容器编排', scope);
    await backend.flush();
    assert.ok(backend.embeddingStats().failed >= 1);
    assert.equal(countOf(handle, 'memory_embeddings'), 0);
    const hits = await backend.search(scope.teamId, '容器编排', 5, scope);
    assert.equal(hits[0]?.content, '部署采用容器编排');
  }

  {
    let hang = false;
    const embed: EmbeddingFunction = async (texts) => {
      if (hang) return new Promise<number[][]>(() => {});
      return texts.map((text) => (text.includes('容器编排') ? [1, 0, 0] : [0, 1, 0]));
    };
    const { backend } = setup(t, {
      embedding: { model: 'timeout', embed, timeoutMs: 100, queryTimeoutMs: 25 },
    });
    const scope = shared('team-fallback-c');
    await backend.remember(scope.teamId, 'user', '部署采用容器编排', scope);
    await backend.flush();
    assert.equal(backend.embeddingStats().indexed, 1);
    hang = true;
    const started = performance.now();
    const hits = await backend.search(scope.teamId, '容器编排', 5, scope);
    const elapsed = performance.now() - started;
    assert.equal(hits[0]?.content, '部署采用容器编排');
    assert.ok(elapsed < 1000, `查询向量超时应快速降级，实际 ${elapsed.toFixed(1)}ms`);
    const synonym = await backend.search(scope.teamId, '云原生发布', 5, scope);
    assert.deepEqual(synonym, [], 'FTS 无命中且查询向量超时时应静默返回空结果');
  }
});

test('TAN-11225：Deriver 达阈值才触发、冷却期内不重复；手动触发去重合并并写入 FTS/向量可召回', async (t) => {
  const scope = project('team-deriver', 'proj-deriver');
  let calls = 0;
  const prompts: Array<{ system: string; user: string }> = [];
  const llm: DeriverLlm = async (request) => {
    calls += 1;
    prompts.push({ system: request.system, user: request.user });
    if (calls === 1) {
      return JSON.stringify([
        { category: 'fact', summary: '项目使用 pnpm 管理依赖', confidence: 0.95, topic: 'package-manager' },
        { category: 'preference', summary: '用户偏好简洁中文回复', confidence: 0.9, topic: 'reply-style' },
        { category: 'convention', summary: '提交前必须运行相关测试', confidence: 0.85, topic: 'pre-commit-tests' },
      ]);
    }
    return JSON.stringify([
      { category: 'preference', summary: '用户偏好简洁中文回复', confidence: 0.92, topic: 'reply-style' },
      { category: 'conclusion', summary: '阶段结论：内置记忆引擎已具备混合检索与推演', confidence: 0.88, topic: 'm2-summary' },
      { category: 'fact', summary: '低置信度噪声不应被检索', confidence: 0.2, topic: 'noise' },
    ]);
  };
  const embed: EmbeddingFunction = async (texts) =>
    texts.map((text) => {
      if (text === '回答风格' || text === '用户偏好简洁中文回复') return [1, 0, 0];
      return [0, 1, 0];
    });
  const { handle, backend } = setup(t, {
    embedding: { model: 'mock-embed', embed, timeoutMs: 500, queryTimeoutMs: 500 },
    deriver: {
      batchThreshold: 3,
      cooldownMs: 60_000,
      timeoutMs: 1000,
      idleDelayMs: 0,
      maxPromptChars: 900,
      maxEntryChars: 120,
      llm,
    },
  });

  await backend.remember(scope.teamId, 'user:alice', '记忆一：项目使用 pnpm 管理依赖', scope);
  await backend.remember(scope.teamId, 'user:alice', '记忆二：用户偏好简洁中文回复', scope);
  await backend.flush();
  await delay(15);
  await backend.flush();
  assert.equal(calls, 0, '未达 batchThreshold 不应触发 Deriver');
  assert.equal(countOf(handle, 'memory_derivations'), 0);

  await backend.remember(scope.teamId, 'user:alice', '记忆三：提交前必须运行相关测试', scope);
  await backend.flush();
  assert.equal(calls, 1, '达到阈值触发一次');
  assert.equal(countOf(handle, 'memory_derivations'), 3);
  assert.equal(countOf(handle, 'memory_derivation_fts'), 3);
  assert.equal(countOf(handle, 'memory_derivation_embeddings'), 3);
  assert.ok(prompts[0]!.system.length + prompts[0]!.user.length <= 900, '提示词应受 maxPromptChars 限制');
  assert.equal(prompts[0]!.system, DERIVER_SYSTEM_PROMPT);
  assert.ok(prompts[0]!.user.includes('记忆一') && prompts[0]!.user.includes('记忆二') && prompts[0]!.user.includes('记忆三'));
  const categories = (
    handle.sqlite.prepare('SELECT category FROM memory_derivations ORDER BY category').all() as Array<{ category: string }>
  ).map((row) => row.category);
  assert.deepEqual(categories, ['convention', 'fact', 'preference']);

  const semantic = await backend.search(scope.teamId, '回答风格', 5, scope);
  assert.equal(semantic[0]?.content, '用户偏好简洁中文回复');
  assert.equal(semantic[0]?.peerId, 'daxe-deriver');
  assert.match(semantic[0]!.id, /^der_/);
  const literal = await backend.search(scope.teamId, '提交前必须运行相关测试', 5, scope);
  assert.ok(literal.some((hit) => hit.content === '提交前必须运行相关测试'));

  await backend.remember(scope.teamId, 'user:alice', '记忆四：新增条目 A', scope);
  await backend.remember(scope.teamId, 'user:alice', '记忆五：新增条目 B', scope);
  await backend.remember(scope.teamId, 'user:alice', '记忆六：新增条目 C', scope);
  await backend.flush();
  await delay(20);
  await backend.flush();
  assert.equal(calls, 1, '冷却期内不应重复自动触发');
  assert.equal(countOf(handle, 'memory_derivations'), 3);

  const manual = await backend.deriveNow(scope.teamId, scope);
  assert.equal(manual.ran, true);
  assert.equal(manual.processed, 3);
  assert.equal(manual.created, 2);
  assert.equal(manual.updated, 1);
  assert.equal(calls, 2);
  await backend.flush();
  assert.equal(countOf(handle, 'memory_derivations'), 5, '相同主题覆盖旧结论，其余类别正常新增');
  const preference = handle.sqlite
    .prepare("SELECT summary, source_entry_ids_json AS sources, confidence FROM memory_derivations WHERE category = 'preference'")
    .get() as { summary: string; sources: string; confidence: number };
  assert.equal(preference.summary, '用户偏好简洁中文回复');
  assert.equal(preference.confidence, 0.92);
  assert.equal(JSON.parse(preference.sources).length, 6, '两批来源合并去重');
  assert.equal(countOf(handle, 'memory_derivation_fts'), 5);
  assert.equal(countOf(handle, 'memory_derivation_embeddings'), 5);
  const noise = await backend.search(scope.teamId, '低置信度噪声', 5, scope);
  assert.ok(noise.every((hit) => hit.content !== '低置信度噪声不应被检索'), '低置信度结论不参与检索');

  const other = shared('team-deriver', 'bob');
  assert.deepEqual(await backend.search(scope.teamId, '回答风格', 5, other), []);
  const otherProject = project('team-deriver', 'other-proj');
  assert.deepEqual(await backend.search(scope.teamId, '回答风格', 5, otherProject), []);
});

test('TAN-11225：Deriver 关闭开关时零外部调用，低于阈值闲置时不轮询', async (t) => {
  let calls = 0;
  const llm: DeriverLlm = async () => {
    calls += 1;
    return '[]';
  };
  const disabled = setup(t, {
    deriver: { enabled: false, batchThreshold: 1, cooldownMs: 0, idleDelayMs: 0, llm },
  });
  const scope = shared('team-deriver-off');
  for (let index = 0; index < 5; index++) {
    await disabled.backend.remember(scope.teamId, 'user', `关闭开关记忆 ${index}`, scope);
  }
  await disabled.backend.flush();
  await delay(30);
  await disabled.backend.flush();
  assert.equal(calls, 0, '关闭开关时不得有任何 LLM 外部调用');
  assert.equal(countOf(disabled.handle, 'memory_derivations'), 0);

  let lowCalls = 0;
  const lowLlm: DeriverLlm = async () => {
    lowCalls += 1;
    return '[]';
  };
  const below = setup(t, {
    deriver: { batchThreshold: 5, cooldownMs: 60_000, idleDelayMs: 0, llm: lowLlm },
  });
  const belowScope = shared('team-deriver-low');
  await below.backend.remember(belowScope.teamId, 'user', '仅一条未达阈值记忆', belowScope);
  await below.backend.flush();
  await delay(30);
  await below.backend.flush();
  assert.equal(lowCalls, 0, '事件计数未达阈值，闲置等待也不会轮询触发');
});

test('TAN-11225：Deriver 超时与失败指数退避，解析容错并可手动触发恢复', async (t) => {
  assert.throws(() => parseDeriverResponse('not json'), /JSON/);
  const parsed = parseDeriverResponse(
    '```json\n[{"category":"fact","summary":" A ","confidence":2,"topic":" t "},{"category":"bad","summary":"x","confidence":0.9}]\n```',
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.category, 'fact');
  assert.equal(parsed[0]?.summary, 'A');
  assert.equal(parsed[0]?.confidence, 1);
  assert.equal(parsed[0]?.topic, 't');

  let calls = 0;
  let behavior: 'hang' | 'ok' = 'hang';
  const llm: DeriverLlm = async () => {
    calls += 1;
    if (behavior === 'hang') return new Promise<string>(() => {});
    return JSON.stringify([
      { category: 'fact', summary: '失败后恢复提炼的长期事实', confidence: 0.9, topic: 'recovery' },
    ]);
  };
  const { handle, backend } = setup(t, {
    deriver: {
      batchThreshold: 2,
      cooldownMs: 0,
      timeoutMs: 30,
      failureBackoffMs: 500,
      maxFailureBackoffMs: 500,
      idleDelayMs: 0,
      llm,
    },
  });
  const scope = shared('team-deriver-backoff');
  await backend.remember(scope.teamId, 'user', '待推演原文一', scope);
  await backend.remember(scope.teamId, 'user', '待推演原文二', scope);
  const started = performance.now();
  await backend.flush();
  const elapsed = performance.now() - started;
  assert.equal(calls, 1);
  assert.ok(elapsed < 1000, `Deriver 30ms 超时应及时返回，实际 ${elapsed.toFixed(1)}ms`);
  assert.equal(countOf(handle, 'memory_derivations'), 0);
  const state = handle.sqlite
    .prepare('SELECT failures, next_retry_at AS nextRetryAt FROM memory_deriver_state')
    .get() as { failures: number; nextRetryAt: string | null };
  assert.equal(state.failures, 1);
  assert.ok(state.nextRetryAt && Date.parse(state.nextRetryAt) > Date.now(), '失败后应写入退避截止时间');

  await backend.remember(scope.teamId, 'user', '待推演原文三', scope);
  await backend.remember(scope.teamId, 'user', '待推演原文四', scope);
  await backend.flush();
  await delay(20);
  await backend.flush();
  assert.equal(calls, 1, '失败退避期内不应重复自动外呼');
  assert.equal(countOf(handle, 'memory_derivation_sources'), 0);

  behavior = 'ok';
  const manual = await backend.deriveNow(scope.teamId, scope);
  assert.equal(manual.ran, true);
  assert.equal(calls, 2);
  assert.equal(manual.processed, 4);
  assert.equal(countOf(handle, 'memory_derivations'), 1);
  const recovered = await backend.search(scope.teamId, '恢复提炼的长期事实', 5, scope);
  assert.ok(recovered.some((hit) => hit.content === '失败后恢复提炼的长期事实'));
  const finalState = handle.sqlite
    .prepare('SELECT failures, next_retry_at AS nextRetryAt FROM memory_deriver_state')
    .get() as { failures: number; nextRetryAt: string | null };
  assert.equal(finalState.failures, 0);
  assert.equal(finalState.nextRetryAt, null);
});

test('TAN-11225：forget 清理推演结论及其 FTS/向量/台账，其他团队作用域不受影响', async (t) => {
  const scopeA = shared('team-forget-a');
  const scopeB = shared('team-forget-b');
  const { handle, backend } = setup(t, {
    embedding: { model: 'mock-embed', embed: async (texts) => texts.map(() => [1, 0.5]) },
    deriver: {
      batchThreshold: 1,
      cooldownMs: 60_000,
      idleDelayMs: 0,
      llm: async () =>
        JSON.stringify([{ category: 'convention', summary: '发布前检查清单', confidence: 0.9, topic: 'release-check' }]),
    },
  });
  await backend.remember(scopeA.teamId, 'user', '待清理的推演原文', scopeA);
  await backend.remember(scopeB.teamId, 'user', '其他作用域保留原文', scopeB);
  await backend.flush();
  assert.equal(countOf(handle, 'memory_derivations'), 2);
  assert.equal(countOf(handle, 'memory_derivation_embeddings'), 2);

  await backend.forget(scopeA.teamId, scopeA);
  for (const table of [
    'memory_derivations',
    'memory_derivation_fts',
    'memory_derivation_embeddings',
    'memory_derivation_meta',
    'memory_derivation_sources',
    'memory_deriver_state',
  ]) {
    assert.equal(countOf(handle, table), 1, `${table} 只应保留其他团队的 1 条`);
  }
  assert.equal(countOf(handle, 'memory_embeddings'), 1);
  assert.deepEqual(await backend.search(scopeA.teamId, '发布前检查清单', 5, scopeA), []);
  const kept = await backend.search(scopeB.teamId, '发布前检查清单', 5, scopeB);
  assert.ok(kept.some((hit) => hit.content === '发布前检查清单'));
});
