import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendCustomFieldSummary,
  applyIssueTemplate,
  defaultTeamTemplatePolicy,
  templateFieldViolations,
  type IssueTemplate,
} from './issue-template.ts';

const template: IssueTemplate = {
  id: 'tpl-1',
  name: '缺陷报告',
  description: null,
  teamId: null,
  isActive: true,
  isDefault: false,
  values: {
    title: '[缺陷] ',
    description: '复现步骤：',
    priority: 'high',
    projectId: 'proj-template',
    labelIds: ['label-bug'],
    customFieldValues: { severity: '高', branch: 'main' },
  },
  customFields: [
    { key: 'severity', label: '严重程度', type: 'select', required: true, options: ['低', '中', '高'], archived: false },
    { key: 'branch', label: '分支', type: 'text', required: false, archived: false },
  ],
  createdBy: 'local-user',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  version: 1,
};

test('应用模板：项目上下文覆盖模板，用户编辑优先，必填校验清晰', () => {
  const result = applyIssueTemplate({
    template,
    policy: defaultTeamTemplatePolicy(),
    teamId: 'team-a',
    projectContext: { projectId: 'proj-context', priority: 'urgent' },
    current: { title: '用户已改标题', priority: 'low' },
    editedFields: ['title', 'priority'],
  });
  assert.equal(result.values.title, '用户已改标题');
  assert.equal(result.values.priority, 'low');
  assert.equal(result.values.projectId, 'proj-context');
  assert.deepEqual(result.errors, []);
  assert.equal(result.canSubmit, true);
});

test('字段归档或跨团队应用：过滤字段并给出可恢复提示', () => {
  const policy = {
    allowedFields: [...defaultTeamTemplatePolicy().allowedFields, 'severity', 'branch'],
    archivedFields: [{ key: 'branch', replacedBy: 'release_branch', reason: '字段改名' }],
  };
  const result = applyIssueTemplate({
    template: { ...template, teamId: 'team-b' },
    policy,
    teamId: 'team-a',
  });
  assert.equal(result.values.customFieldValues?.['branch'], undefined);
  assert.ok(result.warnings.some((w) => w.code === 'FIELD_ARCHIVED' && w.recoverable && w.replacedBy === 'release_branch'));
  assert.ok(result.warnings.some((w) => w.code === 'TEMPLATE_TEAM_MISMATCH' && w.action === 'copy-to-team'));
});

test('团队字段策略校验与自定义表单描述渲染', () => {
  const violations = templateFieldViolations(template, {
    allowedFields: ['title', 'description', 'priority', 'projectId', 'labelIds', 'severity'],
    archivedFields: [],
  });
  assert.ok(violations.some((v) => v.field === 'branch' && v.recoverable));
  const description = appendCustomFieldSummary('复现步骤：', template.customFields, {
    severity: '高',
    branch: 'main',
  });
  assert.match(description, /复现步骤：/);
  assert.match(description, /自定义表单/);
  assert.match(description, /严重程度：高/);
});

test('必填自定义字段缺失或值非法时阻止提交', () => {
  const missing = applyIssueTemplate({
    template: { ...template, values: { ...template.values, customFieldValues: {} } },
    policy: { allowedFields: [...defaultTeamTemplatePolicy().allowedFields, 'severity', 'branch'], archivedFields: [] },
    teamId: 'team-a',
  });
  assert.ok(missing.errors.some((e) => e.field === 'custom:severity'));
  assert.equal(missing.canSubmit, false);

  const invalid = applyIssueTemplate({
    template: { ...template, values: { ...template.values, customFieldValues: { severity: '极高' } } },
    policy: { allowedFields: [...defaultTeamTemplatePolicy().allowedFields, 'severity', 'branch'], archivedFields: [] },
    teamId: 'team-a',
  });
  assert.ok(invalid.errors.some((e) => e.message.includes('下拉选项')));
  assert.equal(invalid.canSubmit, false);
});
