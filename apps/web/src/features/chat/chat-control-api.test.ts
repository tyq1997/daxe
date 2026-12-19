import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chatContextFromLocation, createChatControlApi, shouldOrchestrate } from './chat-control-api.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

test('shouldOrchestrate：操作指令走编排，普通聊天不走', () => {
  assert.equal(shouldOrchestrate('把当前 issue 设为高优并派给 codex 运行'), true);
  assert.equal(shouldOrchestrate('新建项目「支付」并拆 5 个 issue'), true);
  assert.equal(shouldOrchestrate('把这个项目的未指派 issue 都交给 codex 自动处理'), true);
  assert.equal(shouldOrchestrate('给 codex 开启自动处理并暂停其他智能体'), true);
  assert.equal(shouldOrchestrate('帮我解释一下这段代码'), false);
});

test('createChatControlApi：POST /api/chat/orchestrate 并带上下文', async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  const client = {
    async post<T>(url: string, body: unknown) {
      calls.push({ url, body });
      return { intent: 'issue.prioritize_and_run', ok: true, steps: [], message: 'ok', alternatives: [], undo: () => false } as T;
    },
  } as never;

  const api = createChatControlApi(client);
  const result = await api.orchestrate('设为高优', { issueId: 'issue-1', projectId: 'p1', actor: 'user' });
  assert.equal(result.ok, true);
  assert.equal(calls[0]?.url, '/api/chat/orchestrate');
  assert.deepEqual(calls[0]?.body, {
    utterance: '设为高优',
    issueId: 'issue-1',
    projectId: 'p1',
    actor: 'user',
  });
});

test('chatContextFromLocation：hash 深链（#/issues?issue=、#/project/:id）也能取到', () => {
  // 关键路径：应用是 hash 路由，location.search 为空
  assert.deepEqual(chatContextFromLocation('', '#/issues?issue=DCL-1'), { issueId: 'DCL-1' });
  assert.deepEqual(chatContextFromLocation('', '#/project/p1'), { projectId: 'p1' });
  assert.deepEqual(chatContextFromLocation('', '#/project/p1?issue=DCL-2'), {
    projectId: 'p1',
    issueId: 'DCL-2',
  });

  // query 形式仍兼容
  assert.deepEqual(chatContextFromLocation('?issue=DCL-1'), { issueId: 'DCL-1' });
  assert.deepEqual(chatContextFromLocation('?projectId=proj-1'), { projectId: 'proj-1' });
  assert.deepEqual(chatContextFromLocation('', ''), {});
});

test('ChatDock 在 #/issues?issue= 与 #/project/ 下的 POST body 带上下文', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const client = {
    async post<T>(url: string, body: Record<string, unknown>) {
      calls.push({ url, body });
      return { intent: 'issue.prioritize_and_run', ok: true, steps: [], message: 'ok', alternatives: [] } as T;
    },
  } as never;
  const api = createChatControlApi(client);

  await api.orchestrate('把当前 issue 设为高优并派给 codex 运行', chatContextFromLocation('', '#/issues?issue=DCL-7'));
  await api.orchestrate('把这个项目的未指派 issue 都交给 codex 自动处理', chatContextFromLocation('', '#/project/p9'));

  assert.equal(calls[0]?.body['issueId'], 'DCL-7');
  assert.equal(calls[1]?.body['projectId'], 'p9');
});

test('undo：POST /api/chat/undo 带 token 并返回 ok', async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  const client = {
    async post<T>(url: string, body: unknown) {
      calls.push({ url, body });
      return { ok: true } as T;
    },
  } as never;
  const ok = await createChatControlApi(client).undo('undo-1');
  assert.equal(ok, true);
  assert.deepEqual(calls[0], { url: '/api/chat/undo', body: { token: 'undo-1' } });
});

test('ChatDock 已挂载编排入口与 ResultCard（静态守卫，防回退成孤立模块）', () => {
  const source = readFileSync(join(HERE, 'ChatDock.tsx'), 'utf8');
  assert.match(source, /createChatControlApi/, 'ChatDock 必须调用编排 API');
  assert.match(source, /shouldOrchestrate\(/, 'ChatDock 必须分流操作指令');
  assert.match(source, /<ResultCard/, 'ChatDock 必须渲染结果卡');
  assert.match(source, /onUndo=/, '结果卡必须能撤销');
  assert.match(source, /undoToken/, '撤销必须走可序列化 token');
  assert.match(source, /chatContextFromLocation\(/, '必须带 issue/项目上下文');
});