import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { buildSystemPrompt, CONTEXT_FIELD_DICT, estimateTokens } from './prompt.ts';

test('prompt：包含字段字典与当前 issue（可引用「这条」）', () => {
  const built = buildSystemPrompt({
    route: 'issues',
    selection: {
      type: 'issue',
      id: 'issue-1',
      identifier: 'DCL-7',
      title: '支持上下文注入',
      body: '描述正文：需要把当前 issue 带进提示',
    },
    filters: { state: 'todo' },
    recent: [{ kind: 'issue', id: 'issue-2', title: '上一个任务' }],
  });
  assert.ok(built.system.includes('selection.identifier: DCL-7'));
  assert.ok(built.system.includes('支持上下文注入'));
  assert.ok(built.system.includes('描述正文'));
  assert.ok(built.system.includes('filters:'));
  assert.ok(built.system.includes('字段字典'));
  assert.ok(Object.keys(CONTEXT_FIELD_DICT).length >= 10);
});

test('隐私：includeBodies=false 时不包含正文，且标记 body 丢弃', () => {
  const built = buildSystemPrompt(
    {
      selection: { type: 'issue', id: 'i1', identifier: 'DCL-1', title: '标题', body: '机密评论' },
      privacy: { includeBodies: false },
    },
    { includeBodies: false },
  );
  assert.ok(!built.system.includes('机密评论'));
  assert.ok(built.dropped.includes('body'));
  assert.ok(built.system.includes('privacy.includeBodies: false'));
});

test('预算裁剪：超预算丢 recent/filters 并给出 truncated', () => {
  const built = buildSystemPrompt(
    {
      selection: { type: 'issue', id: 'i1', identifier: 'DCL-1', title: '标题'.repeat(30), body: '正文'.repeat(400) },
      filters: { state: 'todo', priority: 'high' },
      view: { name: '我的待办', groupBy: 'status' },
      recent: Array.from({ length: 8 }, (_, i) => ({ kind: 'issue' as const, id: `i${i}`, title: `最近 ${i}` })),
    },
    { maxContextTokens: 150 },
  );
  assert.equal(built.truncated, true);
  assert.ok(built.dropped.length > 0);
  assert.ok(estimateTokens(built.system) <= 150 || built.dropped.includes('body'));
  assert.ok(!built.system.includes('recent[7]'), '最近的尾部条目应被丢弃');
});

test('prompt：无上下文也能生成稳定系统提示', () => {
  const built = buildSystemPrompt({});
  assert.ok(built.system.includes('你是 daxe 的对话副驾'));
  assert.equal(built.truncated, false);
  assert.deepEqual(built.dropped, []);
});

test('POST /api/chat/prompt：真实路由返回裁剪后的系统提示（需 token）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-chat-prompt-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  const app = buildApp({ env: { AUTH_TOKEN: 'test-token', LOG_LEVEL: 'silent' }, dbHandle: handle });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 句柄未释放 */
    }
  });

  const payload = {
    context: {
      route: 'issues',
      selection: { type: 'issue', id: 'i1', identifier: 'DCL-1', title: '拆分任务', body: '正文内容' },
      recent: [{ kind: 'issue', id: 'i2', title: '上一个' }],
    },
    maxContextTokens: 400,
  };
  const unauthorized = await app.inject({ method: 'POST', url: '/api/chat/prompt', payload });
  assert.equal(unauthorized.statusCode, 401);

  const ok = await app.inject({
    method: 'POST',
    url: '/api/chat/prompt',
    headers: { 'x-daex-token': 'test-token' },
    payload,
  });
  assert.equal(ok.statusCode, 200, ok.body);
  const built = ok.json() as { system: string; truncated: boolean; dropped: string[] };
  assert.match(built.system, /DCL-1/);
  assert.match(built.system, /拆分任务/);
  assert.match(built.system, /正文内容/);
  assert.equal(typeof built.truncated, 'boolean');
  assert.ok(Array.isArray(built.dropped));
});
