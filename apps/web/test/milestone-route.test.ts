import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildProjectHash,
  NO_MILESTONE_FILTER,
  normalizeMilestoneValue,
  normalizeProjectViewState,
  parseProjectViewState,
  projectContextFromHash,
  projectHashWithState,
  projectIssueHref,
  serializeProjectViewState,
} from '../src/features/projects/milestone-route.ts';

test('默认链接：全部事项、概览、列表布局', () => {
  const state = parseProjectViewState('');
  assert.deepEqual(state, { tab: 'overview', layout: 'list', filter: '' });
  assert.equal(parseProjectViewState('tab=issues&m=m-1').layout, 'list');
  assert.equal(parseProjectViewState('tab=issues&view=unknown').layout, 'list');
  assert.equal(serializeProjectViewState(state), '');
  assert.equal(buildProjectHash('p/1', state), '#/project/p%2F1');
});

test('范围、标签页与布局可序列化，无里程碑与具体 ID 分开', () => {
  const state = parseProjectViewState('tab=issues&view=list&m=m-1');
  assert.deepEqual(state, { tab: 'issues', layout: 'list', filter: 'm-1' });
  assert.equal(serializeProjectViewState(state), 'tab=issues&m=m-1');

  const none = parseProjectViewState('tab=issues&view=board&m=none');
  assert.equal(none.filter, NO_MILESTONE_FILTER);
  assert.equal(serializeProjectViewState(none), 'tab=issues&view=board&m=__none__');
  assert.equal(normalizeMilestoneValue('all'), '');
  assert.equal(normalizeMilestoneValue('__none__'), NO_MILESTONE_FILTER);
});

test('旧链接别名按 ID 过滤，同名不同 ID 不合并', () => {
  const legacy = parseProjectViewState('tab=issues&layout=list&milestoneId=m-a');
  assert.deepEqual(legacy, { tab: 'issues', layout: 'list', filter: 'm-a' });
  const other = parseProjectViewState('tab=issues&layout=list&milestone=m-b');
  assert.equal(other.filter, 'm-b');
  assert.notEqual(legacy.filter, other.filter);
  assert.equal(parseProjectViewState('m=data-milestone-filter').filter, 'data-milestone-filter');
});

test('跨项目/已删除里程碑 ID 回退全部，保留其余状态', () => {
  const result = normalizeProjectViewState(
    { tab: 'issues', layout: 'list', filter: 'm-other-project' },
    [{ id: 'm-1' }, { id: 'm-2' }],
  );
  assert.deepEqual(result.state, { tab: 'issues', layout: 'list', filter: '' });
  assert.equal(result.changed, true);
  const valid = normalizeProjectViewState(
    { tab: 'issues', layout: 'board', filter: 'm-2' },
    [{ id: 'm-1' }, { id: 'm-2' }],
  );
  assert.equal(valid.changed, false);
});

test('TAN-11090：动态深链 ID 随状态归一化保留，外部 returnTo 仍丢弃', () => {
  const hash = projectHashWithState(
    '#/project/p1?tab=updates&update=u-1&returnTo=https%3A%2F%2Fevil.example',
    'p1',
    { tab: 'updates', layout: 'board', filter: '' },
  );
  assert.match(hash, /update=u-1/);
  assert.doesNotMatch(hash, /returnTo/);
});

test('更新状态时只保留白名单上下文参数，丢弃外部 returnTo', () => {
  const hash = projectHashWithState(
    '#/project/p1?teamId=team-a&m=m-old&returnTo=https%3A%2F%2Fevil.example',
    'p1',
    { tab: 'issues', layout: 'list', filter: 'm-new' },
  );
  assert.equal(hash, '#/project/p1?teamId=team-a&tab=issues&m=m-new');
  assert.doesNotMatch(hash, /returnTo/);
});

test('详情链接带回项目范围，不接收任意返回地址', () => {
  const href = projectIssueHref(
    { identifier: 'DCL-7', teamId: 'team-a', issueMilestoneId: 'm-1' },
    'p1',
    { tab: 'issues', layout: 'list', filter: NO_MILESTONE_FILTER },
  );
  const params = new URLSearchParams(href.slice(href.indexOf('?') + 1));
  assert.equal(params.get('issue'), 'DCL-7');
  assert.equal(params.get('teamId'), 'team-a');
  assert.equal(params.get('projectId'), 'p1');
  assert.equal(params.get('issueMilestoneId'), 'm-1');
  assert.equal(params.get('milestoneId'), null);
  assert.equal(params.get('fromProject'), '1');
  assert.equal(parseProjectViewState(params.toString()).layout, 'list');
  assert.equal(params.get('m'), NO_MILESTONE_FILTER);
  assert.equal(params.get('returnTo'), null);
});

test('详情链接继承来源项目 teamId，事项自身团队优先', () => {
  const context = projectContextFromHash('#/project/p1?teamId=team-a&view=board&returnTo=evil');
  assert.deepEqual(context, { teamId: 'team-a' });
  const inherited = projectIssueHref(
    { identifier: 'DCL-8' }, 'p1', { tab: 'issues', layout: 'board', filter: '' }, context,
  );
  assert.match(inherited, /teamId=team-a/);
  assert.doesNotMatch(inherited, /returnTo/);
  const own = projectIssueHref(
    { identifier: 'DCL-8', teamId: 'team-b' }, 'p1', { tab: 'issues', layout: 'board', filter: '' }, context,
  );
  assert.match(own, /teamId=team-b/);
  assert.doesNotMatch(own, /teamId=team-a/);
});

test('返回参数区分来源范围与事项归属：全部/未分配/指定 × 列表/看板', () => {
  for (const layout of ['list', 'board'] as const) {
    const scopes = [
      { filter: '', expected: '', encoded: 'all' },
      { filter: NO_MILESTONE_FILTER, expected: NO_MILESTONE_FILTER, encoded: NO_MILESTONE_FILTER },
      { filter: 'm-1', expected: 'm-1', encoded: 'm-1' },
    ];
    for (const scope of scopes) {
      const href = projectIssueHref(
        { identifier: 'DCL-7', teamId: 'team-a', issueMilestoneId: 'm-1' },
        'p1',
        { tab: 'issues', layout, filter: scope.filter },
      );
      const params = new URLSearchParams(href.slice(href.indexOf('?') + 1));
      assert.equal(params.get('m'), scope.encoded, `${layout}/${scope.encoded}`);
      assert.equal(params.get('issueMilestoneId'), 'm-1');
      assert.equal(params.get('milestoneId'), null);
      assert.equal(params.get('returnTo'), null);
      assert.deepEqual(
        parseProjectViewState(href.slice(href.indexOf('?') + 1)),
        { tab: 'issues', layout, filter: scope.expected },
      );
    }
  }
});
