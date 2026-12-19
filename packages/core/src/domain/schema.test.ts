import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IssueSchema, AssigneeSchema } from './issue.ts';
import { ProjectSchema, resolveDefaultAssignee } from './project.ts';
import { ApiKeySchema } from '../provider/index.ts';
import { ActivityKindSchema, ActivitySchema } from './comment.ts';

const now = new Date().toISOString();

function issue(overrides: Record<string, unknown> = {}) {
  return {
    id: 'TAN-1',
    identifier: 'TAN-1',
    title: '示例 issue',
    state: 'todo',
    creator: { type: 'user', id: 'u1' },
    teamId: 'team-1',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('Issue 默认值：priority=none、assignee=null、labelIds=[]', () => {
  const parsed = IssueSchema.parse(issue());
  assert.equal(parsed.priority, 'none');
  assert.equal(parsed.assignee, null);
  assert.deepEqual(parsed.labelIds, []);
});

test('Issue 拒绝非法状态', () => {
  assert.throws(() => IssueSchema.parse(issue({ state: 'doing' })));
});

test('多态 assignee：agent 与 user 均可', () => {
  assert.deepEqual(AssigneeSchema.parse({ type: 'agent', id: 'a1' }), { type: 'agent', id: 'a1' });
  assert.deepEqual(AssigneeSchema.parse({ type: 'user', id: 'u1' }), { type: 'user', id: 'u1' });
  assert.throws(() => AssigneeSchema.parse({ type: 'robot', id: 'r1' }));
});

test('Project：defaultAgentId 必须在 agentPool 内', () => {
  const base = {
    id: 'p1',
    name: 'Daex',
    slug: 'daex',
    agentPool: ['a1'],
    defaultAgentId: 'a2',
    createdAt: now,
    updatedAt: now,
  };
  assert.throws(() => ProjectSchema.parse(base), /defaultAgentId 必须在 agentPool 中/);
  assert.doesNotThrow(() => ProjectSchema.parse({ ...base, defaultAgentId: 'a1' }));
});

test('Project：新建 issue 继承默认智能体受开关控制', () => {
  const project = ProjectSchema.parse({
    id: 'p1',
    name: 'Daex',
    slug: 'daex',
    agentPool: ['a1'],
    defaultAgentId: 'a1',
    inheritAgentOnNewIssue: true,
    createdAt: now,
    updatedAt: now,
  });
  assert.deepEqual(resolveDefaultAssignee(project), { type: 'agent', id: 'a1' });
  assert.equal(resolveDefaultAssignee({ ...project, inheritAgentOnNewIssue: false }), null);
});

test('ApiKey：hint 必须形如 ****abcd，且不存明文', () => {
  const base = {
    id: 'k1',
    providerId: 'prov-1',
    label: '生产',
    vaultRef: 'vault://daex/prov-1/k1',
    createdAt: now,
  };
  assert.doesNotThrow(() => ApiKeySchema.parse({ ...base, hint: '****abcd' }));
  assert.throws(() => ApiKeySchema.parse({ ...base, hint: 'abcd' }));
  const parsed = ApiKeySchema.parse(base);
  assert.equal('secret' in parsed, false);
});

test('ActivityKind：issue.deleted 属于共享契约（删除审计可被前端解析）', () => {
  assert.equal(ActivityKindSchema.safeParse('issue.deleted').success, true);
  assert.equal(ActivityKindSchema.safeParse('issue.updated').success, true);
  assert.equal(ActivityKindSchema.safeParse('issue.nope').success, false);

  const activity = ActivitySchema.parse({
    id: 'act-1',
    kind: 'issue.deleted',
    actor: { type: 'user', id: 'u1' },
    issueId: null,
    changes: [{ field: 'deleted', from: false, to: true }],
    metadata: { issueId: 'i-1', identifier: 'DCL-1' },
    createdAt: now,
  });
  assert.equal(activity.kind, 'issue.deleted');
  assert.equal(activity.metadata.identifier, 'DCL-1');
});
