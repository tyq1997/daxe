import assert from 'node:assert/strict';
import test from 'node:test';
import {
  customFieldsFromText,
  archivedFieldsFromText,
  validateIssueTemplateValues,
} from '../src/features/issue-templates/validation.ts';

test('模板自定义字段 JSON：与 core schema 一致地补默认值、去空白并拒绝非法结构', () => {
  const fields = customFieldsFromText(JSON.stringify([
    { key: ' module ', label: ' 所属模块 ', type: 'text' },
    { key: 'env', label: '环境', type: 'select', options: [' dev ', 'prod'], required: true },
  ]));
  assert.deepEqual(fields, [
    { key: 'module', label: '所属模块', type: 'text', required: false, archived: false },
    {
      key: 'env',
      label: '环境',
      type: 'select',
      required: true,
      archived: false,
      options: ['dev', 'prod'],
    },
  ]);
  assert.throws(() => customFieldsFromText('{bad json'), /自定义表单 JSON 无效/);
  assert.throws(() => customFieldsFromText('{}'), /应为数组/);
  assert.throws(() => customFieldsFromText('[{"key":"a","label":"A","type":"select"}]'), /options/);
  assert.throws(() => customFieldsFromText('[{"key":"1bad","label":"A","type":"text"}]'), /自定义表单 JSON 无效/);
  assert.throws(() => customFieldsFromText('[{"key":"ok","label":"A","type":"text","extra":1}]'), /自定义表单 JSON 无效/);
  assert.throws(() => customFieldsFromText(JSON.stringify(Array.from({ length: 51 }, (_, i) => ({
    key: `k${i}`, label: String(i), type: 'text',
  })))), /最多 50 个字段/);
});

test('模板归档字段与预填值校验：拒绝非法归档、错误优先级和不成对负责人', () => {
  assert.deepEqual(archivedFieldsFromText('[{"key":" branch ","reason":" 已改名 ","replacedBy":"release_branch"}]'), [
    { key: 'branch', reason: ' 已改名 ', replacedBy: 'release_branch' },
  ]);
  assert.throws(() => archivedFieldsFromText('[{"key":"branch","other":true}]'), /归档字段 JSON 无效/);
  assert.throws(() => archivedFieldsFromText('[{"key":"bad-key"}]'), /归档字段 JSON 无效/);

  assert.deepEqual(validateIssueTemplateValues({
    title: ' 标题 ',
    description: '描述',
    priority: 'high',
    labelIds: [' a ', 'b'],
    customFieldValues: { module: 'web', count: 2, done: false, cleared: null },
  }), {
    title: '标题',
    description: '描述',
    priority: 'high',
    labelIds: ['a', 'b'],
    customFieldValues: { module: 'web', count: 2, done: false, cleared: null },
  });
  assert.throws(() => validateIssueTemplateValues({
    priority: 'impossible' as never,
  }), /模板预填值无效/);
  assert.throws(() => validateIssueTemplateValues({
    assigneeType: 'agent',
  }), /assigneeType 与 assigneeId 必须同时提供或同时为空/);
  assert.throws(() => validateIssueTemplateValues({
    assigneeType: 'agent',
    assigneeId: null,
  }), /模板预填值无效/);
  assert.throws(() => validateIssueTemplateValues({
    estimate: 101,
  }), /模板预填值无效/);
});
