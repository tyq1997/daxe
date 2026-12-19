import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { hashEmbedding, normalizeVector } from '@daex/core';
import { openDatabase } from '../../../db/client.ts';
import { migrateDatabase } from '../../../db/migrate.ts';
import { HybridSearchEngine } from './engine.ts';
import { loadSearchChunks } from './loader.ts';
import type { SearchChunk } from './types.ts';

const DIM = 64;

/** 造一条分块；embedding 可由外部指定（用于构造“语义相近但无字面重叠”的固定集）。 */
function chunk(index: number, text: string, embedding?: number[]): SearchChunk {
  return {
    id: `c${index}`,
    documentId: `d${index}`,
    sourcePath: `/docs/file-${index}.md`,
    title: `文档 ${index}`,
    ordinal: index,
    text,
    charOffset: index * 100,
    ...(embedding ? { embedding: normalizeVector(embedding) } : {}),
  };
}

/** 1 万条确定性分块（模拟真实知识库）。 */
function corpus(size = 10_000): SearchChunk[] {
  const topics = ['部署', '回滚', '监控', '限流', '鉴权', '索引', '分片', '缓存', '队列', '备份'];
  const chunks: SearchChunk[] = [];
  for (let i = 0; i < size; i += 1) {
    const topic = topics[i % topics.length] as string;
    const text = `${topic}手册第 ${i} 节：这里描述了 ${topic} 的配置、排障与演练步骤，示例编号 ${i}。请结合 runbook 操作。`;
    chunks.push(chunk(i, text, hashEmbedding(text, DIM)));
  }
  return chunks;
}

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor(0.95 * sorted.length));
  return sorted[index] as number;
}

test('10k chunks：混合检索 P95 < 300ms（索引构建不计入）', async () => {
  const chunks = corpus(10_000);
  const engine = new HybridSearchEngine(chunks);
  assert.equal(engine.size, 10_000);

  const queries = [
    '部署步骤',
    '回滚演练',
    '监控告警配置',
    '限流阈值',
    '鉴权失败',
    '索引重建',
    '分片策略',
    '缓存穿透',
    '队列积压',
    '备份恢复',
  ];
  // 预热
  await engine.search(queries[0] as string, { topK: 10 });

  const samples: number[] = [];
  for (let round = 0; round < 3; round += 1) {
    for (const query of queries) {
      const started = performance.now();
      const hits = await engine.search(query, { topK: 10 });
      samples.push(performance.now() - started);
      assert.ok(hits.length > 0, `查询应有命中：${query}`);
    }
  }

  const value = p95(samples);
  console.log('[perf] 10k chunks 混合检索 P95 = ' + value.toFixed(2) + 'ms（' + samples.length + ' 次）');
  assert.ok(value < 300, `P95 应 < 300ms，实际 ${value.toFixed(2)}ms（样本 ${samples.length}）`);
});

test('固定集：混合召回优于纯 BM25（同义词改写，无字面重叠）', async () => {
  // 查询「怎样弹性扩编」，目标分块「容量规划：按水位调整副本数」——字面无共同 token。
  // 用注入向量模拟「真实 embedding 能识别同义」：query 与 target 同向，干扰项正交。
  const query = '怎样弹性扩编';
  const queryVector = new Array<number>(DIM).fill(0);
  queryVector[0] = 1;
  const targetVector = new Array<number>(DIM).fill(0);
  targetVector[0] = 1;
  const target = chunk(1, '容量规划：按水位调整副本数', targetVector);
  const distractors = Array.from({ length: 20 }, (_, i) => {
    const vector = new Array<number>(DIM).fill(0);
    vector[(i % (DIM - 1)) + 1] = 1;
    return chunk(i + 2, `无关记录 ${i}：账单导出与财务对账`, vector);
  });
  const chunks = [target, ...distractors];

  const hybrid = new HybridSearchEngine(chunks, async (texts) => texts.map(() => queryVector));
  const hits = await hybrid.search(query, { topK: 5 });
  assert.equal(hits[0]?.chunk.id, 'c1', '混合检索应把同义目标排第一');

  // 纯 BM25：同一查询没有任何字面 token 命中目标
  const bm25Only = new HybridSearchEngine(
    chunks.map((item) => ({ ...item, embedding: undefined })),
  );
  const bm25Hits = await bm25Only.search(query, { topK: 5 });
  assert.equal(bm25Hits.length, 0, '纯 BM25 对该同义改写应无命中');
});

test('引用可定位：文件路径、偏移、片段与源正文一致', async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-kb-search-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  try {
    handle.sqlite
      .prepare('INSERT INTO kb_collections (id, name) VALUES (?, ?)')
      .run('col-1', 'demo');
    handle.sqlite
      .prepare(
        'INSERT INTO kb_sources (id, collection_id, path, kind, content_hash, status) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('src-1', 'col-1', '/docs/部署手册.md', 'markdown', 'h1', 'indexed');
    const body = '第一段：部署前检查。\f第二段：执行回滚演练，确认监控告警。';
    handle.sqlite
      .prepare('INSERT INTO kb_documents (id, collection_id, source_id, title, body) VALUES (?, ?, ?, ?, ?)')
      .run('doc-1', 'col-1', 'src-1', '部署手册', body);
    handle.sqlite
      .prepare('INSERT INTO kb_chunks (id, document_id, ordinal, text) VALUES (?, ?, ?, ?)')
      .run('chunk-1', 'doc-1', 0, '第一段：部署前检查。');
    handle.sqlite
      .prepare('INSERT INTO kb_chunks (id, document_id, ordinal, text) VALUES (?, ?, ?, ?)')
      .run('chunk-2', 'doc-1', 1, '第二段：执行回滚演练，确认监控告警。');

    const chunks = loadSearchChunks(handle, 'col-1');
    assert.equal(chunks.length, 2);
    const second = chunks.find((item) => item.id === 'chunk-2');
    assert.equal(second?.sourcePath, '/docs/部署手册.md');
    assert.equal(second?.page, 2, '含分页符时页码应为 2');
    assert.equal(second?.charOffset, body.indexOf('第二段'));

    const engine = new HybridSearchEngine(chunks);
    const hits = await engine.search('回滚演练', { topK: 3 });
    assert.equal(hits[0]?.citation.chunkId, 'chunk-2');
    assert.equal(hits[0]?.citation.sourcePath, '/docs/部署手册.md');
    assert.equal(hits[0]?.citation.page, 2);
    assert.equal(body.slice(hits[0]!.citation.charOffset).startsWith('第二段'), true, '偏移可定位到源正文');
  } finally {
    handle.sqlite.close();
  }
});


