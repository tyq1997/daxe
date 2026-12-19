import assert from 'node:assert/strict';
import test from 'node:test';
import { issueIdentifierFromHash, renderMarkdownPreview, validateAttachment } from '../src/features/issues/relations/render.ts';
import {
  inverseRelationType,
  relationCanonicalKey,
  RELATION_TYPES,
  subtaskProgress,
  subtaskProgressByState,
} from '../src/features/issues/relations/types.ts';
import { filterIssueOptions } from '../src/features/issues/issue-picker-model.ts';

test('subtaskProgress：只统计 done，canceled 从 total 排除', () => {
  assert.deepEqual(subtaskProgress([]), { done: 0, total: 0, percent: 0 });
  // 1 done + 1 canceled + 2 未完成 → 1/3（canceled 不抬高进度）
  assert.deepEqual(
    subtaskProgress([{ state: 'done' }, { state: 'todo' }, { state: 'canceled' }, { state: 'in_progress' }]),
    { done: 1, total: 3, percent: 33 },
  );
  // 只有 canceled 时，0/0 而不是 0/1
  assert.deepEqual(subtaskProgress([{ state: 'canceled' }]), { done: 0, total: 0, percent: 0 });
  assert.deepEqual(
    subtaskProgress([{ state: 'done' }, { state: 'done' }, { state: 'todo' }]),
    { done: 2, total: 3, percent: 67 },
  );
});

test('关系类型：四种且标签齐全', () => {
  assert.deepEqual(RELATION_TYPES, ['blocks', 'blocked_by', 'related', 'duplicate']);
});

test('hash 直达：#/issue/DCL-1 解析，非法 hash 返回 null', () => {
  assert.equal(issueIdentifierFromHash('#/issue/DCL-1'), 'DCL-1');
  assert.equal(issueIdentifierFromHash('#/issue/abc_def.9'), 'abc_def.9');
  assert.equal(issueIdentifierFromHash('#/issue/'), null);
  assert.equal(issueIdentifierFromHash('#/settings/providers'), null);
});

test('Markdown 预览：转义 HTML，渲染标题/粗体/代码/列表/链接', () => {
  const html = renderMarkdownPreview(
    '# 标题\n\n**粗体** 与 `code`\n\n- 一\n- 二\n\n[站点](https://example.com)\n<script>alert(1)</script>',
  );
  assert.ok(html.includes('<h1>标题</h1>'));
  assert.ok(html.includes('<strong>粗体</strong>'));
  assert.ok(html.includes('<code>code</code>'));
  assert.ok(html.includes('<ul><li>一</li><li>二</li></ul>'));
  assert.ok(html.includes('<a href="https://example.com"'));
  assert.ok(!html.includes('<script>'), '必须转义脚本标签');
  assert.ok(html.includes('&lt;script&gt;'));
});

test('Markdown 预览：javascript: 链接不渲染成 a 标签', () => {
  const html = renderMarkdownPreview('[x](javascript:alert(1))');
  assert.ok(!html.includes('<a '));
});

test('附件校验：非法类型与超限都有可读提示', () => {
  assert.match(validateAttachment({ name: 'a.exe', size: 10 }) ?? '', /不支持的文件类型/);
  assert.match(validateAttachment({ name: 'a', size: 10 }) ?? '', /无扩展名/);
  assert.match(validateAttachment({ name: 'a.png', size: 21 * 1024 * 1024 }) ?? '', /20 MB/);
  assert.equal(validateAttachment({ name: 'a.PNG', size: 1024 }), null);
});

test('TAN-11008：反向关系类型取反，对称关系保持不变', () => {
  assert.equal(inverseRelationType('blocks'), 'blocked_by');
  assert.equal(inverseRelationType('blocked_by'), 'blocks');
  assert.equal(inverseRelationType('related'), 'related');
  assert.equal(inverseRelationType('duplicate'), 'duplicate');
});

test('TAN-11008：关系规范化去重键区分有向阻塞与无向关系', () => {
  assert.equal(relationCanonicalKey('blocks', 'a', 'b'), relationCanonicalKey('blocked_by', 'b', 'a'));
  assert.notEqual(
    relationCanonicalKey('blocks', 'a', 'b'),
    relationCanonicalKey('blocked_by', 'a', 'b'),
  );
  assert.equal(relationCanonicalKey('related', 'a', 'b'), relationCanonicalKey('related', 'b', 'a'));
});

test('TAN-11008：子事项进度按团队状态类别统计，归档与取消不计入 total', () => {
  const tasks = [
    { state: 'done', archivedAt: null },
    { state: 'finished', archivedAt: null },
    { state: 'todo', archivedAt: null },
    { state: 'canceled', archivedAt: null },
    { state: 'done', archivedAt: '2026-12-01T00:00:00.000Z' },
  ];
  const result = subtaskProgressByState(
    tasks,
    (state) => state === 'done' || state === 'finished',
    (state) => state === 'canceled',
  );
  assert.deepEqual(result, { done: 2, total: 3, percent: 67 });
});

test('TAN-11008：事项选择器按编号/标题匹配，排除已选且可控制归档项', () => {
  const options = [
    { id: '1', identifier: 'DCL-12', title: '修复登录' },
    { id: '2', identifier: 'DCL-3', title: '登录样式' },
    { id: '3', identifier: 'DCL-9', title: '无关事项', archivedAt: '2026-01-01T00:00:00.000Z' },
  ];
  assert.deepEqual(
    filterIssueOptions(options, 'DCL-1', ['2']).map((item) => item.id),
    ['1'],
  );
  assert.deepEqual(
    filterIssueOptions(options, '登录').map((item) => item.id),
    ['1', '2'],
  );
  assert.deepEqual(
    filterIssueOptions(options, '', [], false).map((item) => item.id),
    ['1', '2'],
  );
});
