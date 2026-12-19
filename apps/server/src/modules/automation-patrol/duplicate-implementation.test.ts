import assert from 'node:assert/strict';
import test from 'node:test';
import { findDuplicateTask, titleSimilarity } from './duplicate-implementation.ts';

test('相似标题会被识别为疑似重复实现（AND-11 / AND-27 案例）', () => {
  const issue = { id: 'x', title: 'AND-27: 项目与里程碑管理适配 AND-10 模型' };
  const hit = findDuplicateTask(issue, [
    { issueId: 't11', identifier: 'AND-11', title: '[A11 · Android] 项目与里程碑管理', phase: 'blocked' },
    { issueId: 't8', identifier: 'AND-8', title: '[A08 · PC] 桌面工作区对接云端同步', phase: 'approved' },
  ]);
  assert.ok(hit, '应命中被阻塞的 AND-11');
  assert.equal(hit.identifier, 'AND-11');
  assert.ok(hit.similarity >= 0.7, `相似度 ${hit.similarity}`);
});

test('已完成的同类事项不算重复；无关标题不命中', () => {
  const issue = { id: 'y', title: '[A15 · 服务端] 会话持久化和发送在线校验' };
  assert.equal(
    findDuplicateTask(issue, [
      { issueId: 'done1', identifier: 'AND-11', title: '[A11 · Android] 项目与里程碑管理', phase: 'done' },
      { issueId: 't9', identifier: 'AND-9', title: '[A09 · PC] 桌面端同步', phase: 'approved' },
    ]),
    undefined,
  );
  assert.equal(titleSimilarity('短标题', '另一个完全不同的标题内容'), 0, '过短标题不判断');
});
