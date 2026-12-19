import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
  activeNav,
  breadcrumbHtml,
  breadcrumbs,
  effectiveScope,
  issueDeepLink,
  issueReturnLink,
  parseRoute,
  requiresTeam,
  resolveTeamScope,
  routeScope,
  searchHitHref,
  teamHref,
  withQueryParam,
  workspaceHref,
} from '../src/features/navigation/routes.ts';
import { createFocusMemory, focusIssueRow } from '../src/features/navigation/focus-return.ts';
import { buildCommands, DEFAULT_COMMANDS, searchHitCommands } from '../src/features/command/model.ts';
import { Shell, SidebarTeamSection } from '../src/components/layout/shell.ts';

test('parseRoute：工作区/团队入口、深链接事项与查询串', () => {
  assert.deepEqual(parseRoute('').page, 'issues');
  assert.deepEqual(parseRoute('#/').page, 'issues');
  assert.equal(parseRoute('#/inbox').page, 'inbox');
  assert.equal(parseRoute('#/smart-issues').page, 'smart-issues');
  assert.equal(parseRoute('#/my-issues').page, 'my-issues');
  assert.equal(parseRoute('#/projects').page, 'projects');
  assert.equal(parseRoute('#/project/p1').page, 'project');
  assert.equal(parseRoute('#/team/home').page, 'team-home');
  assert.equal(parseRoute('#/team').page, 'team-home');
  assert.equal(parseRoute('#/team/triage').page, 'triage');
  assert.equal(parseRoute('#/teams/settings').page, 'teams');
  assert.equal(parseRoute('#/search').page, 'search');
  assert.equal(parseRoute('#/issues/legacy').page, 'issues');

  const deep = parseRoute('#/issues?teamId=team-b&issue=TAN-1&view=all');
  assert.equal(deep.page, 'issues');
  assert.equal(deep.teamId, 'team-b');
  assert.equal(deep.issue, 'TAN-1');
  assert.equal(deep.query.get('view'), 'all');
  // 空串视为未指定，避免把 `teamId=` 当成一个真实团队。
  assert.equal(parseRoute('#/issues?teamId=').teamId, null);
});

test('入口链接：团队入口带 teamId，工作区入口不带', () => {
  assert.equal(workspaceHref('inbox'), '#/inbox');
  assert.equal(workspaceHref('my-issues'), '#/my-issues');
  assert.equal(workspaceHref('projects'), '#/projects');
  assert.equal(workspaceHref('views'), '#/issues?view=all');

  assert.equal(teamHref('t1', 'home'), '#/team/home?teamId=t1');
  assert.equal(teamHref('t1', 'triage'), '#/team/triage?teamId=t1');
  assert.equal(teamHref('t1', 'issues'), '#/issues?teamId=t1');
  assert.equal(teamHref('t1', 'projects'), '#/projects?teamId=t1');
  assert.equal(teamHref('t1', 'views'), '#/issues?view=all&teamId=t1');
  // 没有团队时不给伪造的 teamId。
  assert.equal(teamHref(null, 'issues'), '#/issues');
  assert.equal(teamHref('  ', 'home'), '#/team/home');
});

test('范围判定：团队页永远团队范围，事项/项目看 teamId', () => {
  assert.equal(routeScope('team-home', null), 'team');
  assert.equal(requiresTeam('triage'), true);
  assert.equal(routeScope('issues', 't1'), 'team');
  assert.equal(routeScope('issues', null), 'workspace');
  assert.equal(routeScope('projects', 't1'), 'team');
  assert.equal(routeScope('project', null), 'workspace');
  assert.equal(routeScope('inbox', 't1'), 'workspace');
});

test('resolveTeamScope：URL > 上次切换 > 第一个团队 > 无', () => {
  assert.deepEqual(
    resolveTeamScope({ routeTeamId: 'b', storedTeamId: 'a', teamIds: ['a', 'b'] }),
    { teamId: 'b', source: 'url' },
  );
  assert.deepEqual(
    resolveTeamScope({ routeTeamId: null, storedTeamId: 'a', teamIds: ['a', 'b'] }),
    { teamId: 'a', source: 'stored' },
  );
  assert.deepEqual(
    resolveTeamScope({ routeTeamId: null, storedTeamId: null, teamIds: ['a', 'b'] }),
    { teamId: 'a', source: 'team-list' },
  );
  assert.deepEqual(resolveTeamScope({ teamIds: [] }), { teamId: null, source: 'none' });
  // 存储里是被删除的团队：不能把页面留在不存在的范围。
  assert.deepEqual(
    resolveTeamScope({ storedTeamId: 'gone', teamIds: ['a'] }),
    { teamId: 'a', source: 'team-list' },
  );
});

test('effectiveScope：与各页面真实取数顺序一致', () => {
  // 团队页：无 URL 团队时允许兜底到第一个团队（页面必须有团队）。
  assert.equal(
    effectiveScope({ page: 'team-home', storedTeamId: 'a', teamIds: ['a', 'b'] }).teamId,
    'a',
  );
  // 事项列表：URL > 上次切换（mountIssuesRoute 的回退顺序）。
  assert.equal(effectiveScope({ page: 'issues', routeTeamId: 'b', storedTeamId: 'a' }).teamId, 'b');
  assert.equal(effectiveScope({ page: 'issues', storedTeamId: 'a' }).source, 'stored');
  assert.equal(effectiveScope({ page: 'issues' }).scope, 'workspace');
  // 项目列表只看 URL：`#/projects` 就是全部工作区，不隐式按团队过滤。
  assert.equal(effectiveScope({ page: 'projects', storedTeamId: 'a' }).teamId, null);
  assert.equal(effectiveScope({ page: 'projects', routeTeamId: 'b' }).teamId, 'b');
});

test('选中态：团队与工作区同名入口不会同时高亮', () => {
  assert.deepEqual(activeNav('projects', null), { scope: 'workspace', key: 'projects' });
  assert.deepEqual(activeNav('projects', 't1'), { scope: 'team', key: 'projects' });
  assert.deepEqual(activeNav('issues', 't1'), { scope: 'team', key: 'issues' });
  assert.deepEqual(activeNav('issues', null), { scope: 'workspace', key: 'views' });
  assert.deepEqual(activeNav('team-home', 't1'), { scope: 'team', key: 'home' });
  assert.deepEqual(activeNav('triage', 't1'), { scope: 'team', key: 'triage' });
  assert.deepEqual(activeNav('inbox', 't1'), { scope: 'workspace', key: 'inbox' });
  assert.deepEqual(activeNav('settings', null), { scope: 'workspace', key: null });
});

test('面包屑：团队页有可返回的团队上级，工作区页只有分组', () => {
  const teamCrumbs = breadcrumbs({ page: 'issues', teamId: 't1', teamName: '产品团队' });
  assert.deepEqual(teamCrumbs.map((crumb) => crumb.label), ['daxe', '产品团队', '事项']);
  assert.equal(teamCrumbs[1]?.href, '#/team/home?teamId=t1');
  // 最后一级是当前页，不能是可点击链接。
  assert.equal(teamCrumbs[2]?.href, undefined);

  const homeCrumbs = breadcrumbs({ page: 'team-home', teamId: 't1', teamName: '产品团队' });
  assert.deepEqual(homeCrumbs.map((crumb) => crumb.label), ['daxe', '产品团队']);

  const workspaceCrumbs = breadcrumbs({ page: 'issues', teamId: null });
  assert.deepEqual(workspaceCrumbs.map((crumb) => crumb.label), ['daxe', '工作区', '事项']);
  assert.equal(workspaceCrumbs[1]?.href, undefined);

  const projectCrumbs = breadcrumbs({ page: 'project', teamId: 't1', teamName: '产品团队' });
  assert.equal(projectCrumbs[1]?.href, '#/projects?teamId=t1');
  assert.equal(projectCrumbs[2]?.label, '项目详情');

  // 团队名缺失时退回团队标识，不编造名称。
  assert.equal(breadcrumbs({ page: 'triage', teamId: 't1', teamKey: 'TAN' })[1]?.label, 'TAN');
  assert.equal(breadcrumbs({ page: 'triage', teamId: 't1' })[1]?.label, '团队');
});

test('返回路径：只增删 issue，保留团队与视图范围', () => {
  assert.equal(issueDeepLink('#/issues?teamId=t1', 'TAN-7'), '#/issues?teamId=t1&issue=TAN-7');
  assert.equal(issueReturnLink('#/issues?teamId=t1&issue=TAN-7'), '#/issues?teamId=t1');
  assert.equal(issueDeepLink('#/issues?view=all&teamId=t1', 'TAN-7'), '#/issues?view=all&teamId=t1&issue=TAN-7');
  assert.equal(issueReturnLink('#/issues?issue=TAN-7'), '#/issues');
  // 没有查询串时不留下裸问号。
  assert.equal(withQueryParam('#/inbox', 'issue', null), '#/inbox');
  assert.equal(withQueryParam('#/', 'issue', 'TAN-1'), '#/?issue=TAN-1');
  // 搜索命中跳转保留团队范围。
  assert.equal(searchHitHref('TAN-9', 't1'), '#/issues?teamId=t1&issue=TAN-9');
  assert.equal(searchHitHref('TAN-9', null), '#/issues?issue=TAN-9');
});

test('命令面板：团队范围生成团队入口，无团队时不伪造', () => {
  const teamCommands = buildCommands({ teamId: 't1', teamName: '产品团队' });
  const ids = teamCommands.map((command) => command.id);
  for (const id of ['team-home', 'team-issues', 'team-projects', 'team-triage']) {
    assert.ok(ids.includes(id), `缺少团队命令 ${id}`);
  }
  assert.equal(teamCommands.find((command) => command.id === 'new-issue')?.label, '在 产品团队 中新建事项');

  const workspaceCommands = buildCommands({ teamId: null });
  assert.ok(!workspaceCommands.some((command) => command.id.startsWith('team-')));
  assert.equal(workspaceCommands.find((command) => command.id === 'new-issue')?.label, '新建事项');
  // 旧调用方仍拿到工作区命令集合。
  assert.deepEqual(
    DEFAULT_COMMANDS.map((command) => command.id),
    workspaceCommands.map((command) => command.id),
  );
});

test('命令面板：搜索命中映射为带范围的详情深链接', () => {
  const commands = searchHitCommands(
    [{
      issueId: 'i1',
      identifier: 'TAN-1',
      title: '登录失败',
      state: 'todo',
      priority: 'high',
      updatedAt: '2026-12-01T00:00:00.000Z',
      snippet: '登录',
      source: 'title',
      group: 'todo',
      score: 1,
    }],
    't1',
  );
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.group, '搜索结果');
  assert.match(commands[0]?.label ?? '', /TAN-1/);
  assert.match(commands[0]?.keywords ?? '', /登录失败/);
});

test('焦点返回：抽屉关闭后回到原行，行不在时退回触发元素', () => {
  const dom = new JSDOM(
    '<div id="list"><div data-issue-id="i1" tabindex="0">A</div><div data-issue-id="i2" tabindex="0">B</div></div><button id="trigger">open</button>',
  );
  const doc = dom.window.document;
  const row = doc.querySelector<HTMLElement>('[data-issue-id="i2"]');
  assert.ok(row);
  row.focus();
  assert.equal(doc.activeElement, row);

  // 行仍在 DOM：按 issue id 精确归还。
  const memory = createFocusMemory(doc);
  memory.remember(row);
  assert.equal(memory.restore(), true);
  assert.equal(doc.activeElement, row);

  // 行被移除（筛选/刷新）：退回打开前的触发元素。
  row.remove();
  memory.remember(row);
  assert.equal(memory.restore(), false);
  const trigger = doc.querySelector<HTMLElement>('#trigger');
  assert.ok(trigger);
  memory.remember(trigger);
  assert.equal(memory.restore(), true);
  assert.equal(doc.activeElement, trigger);

  // 直接按 id 找行。
  assert.equal(focusIssueRow(doc, 'i1'), true);
  assert.equal(doc.activeElement?.getAttribute('data-issue-id'), 'i1');
  assert.equal(focusIssueRow(doc, 'missing'), false);
});

test('面包屑 HTML：上级是链接，当前页带 aria-current，文本不注入标记', () => {
  const html = breadcrumbHtml(breadcrumbs({ page: 'issues', teamId: 't1', teamName: '<img src=x>' }));
  assert.match(html, /<a class="crumb-link" href="#\/team\/home\?teamId=t1">&lt;img src=x&gt;<\/a>/);
  assert.match(html, /<span class="crumb-current" aria-current="page">事项<\/span>/);
  assert.equal((html.match(/crumb-sep/g) ?? []).length, 2);

  const workspaceHtml = breadcrumbHtml(breadcrumbs({ page: 'inbox', teamId: null }));
  assert.match(workspaceHtml, /<span class="crumb-mid">工作区<\/span>/);
  // 分组层级不可点击，避免造出「工作区」这条不存在的路由。
  assert.doesNotMatch(workspaceHtml, /crumb-link[^>]*>工作区/);
});

test('侧栏：团队入口带 teamId，工作区入口不带；每个入口有唯一范围键', () => {
  const dom = new JSDOM('<!doctype html><body><div data-sidebar-team-slot></div></body>');
  const doc = dom.window.document;
  const slot = doc.querySelector<HTMLElement>('[data-sidebar-team-slot]');
  assert.ok(slot);
  slot.innerHTML = SidebarTeamSection([{ id: 't1', name: '产品团队', key: 'TAN' }], 't1');
  const teamLinks = [...slot.querySelectorAll<HTMLAnchorElement>('a.nav-item')];
  assert.equal(teamLinks.length, 4);
  for (const link of teamLinks) {
    assert.equal(link.dataset['navScope'], 'team');
    assert.match(link.getAttribute('href') ?? '', /teamId=t1/);
  }
  // 团队名/标识按 HTML 转义输出。
  const hostile = new JSDOM('<!doctype html><body></body>');
  const hostileSlot = hostile.window.document.createElement('div');
  hostileSlot.innerHTML = SidebarTeamSection([{ id: 't2', name: '<b>x', key: 'X<y' }], 't2');
  assert.ok(!hostileSlot.querySelector('b'), '团队名不应作为标记注入');

  // 工作区入口与团队入口互斥：Shell 里的工作区链接不带 teamId。
  const shellHtml = Shell('expanded', 'light');
  const workspaceLinks = [...shellHtml.matchAll(/data-nav-scope="workspace" data-nav-key="([^"]+)"/g)]
    .map((match) => match[1]);
  assert.deepEqual(workspaceLinks, ['my-issues', 'workbench', 'smart-issues', 'projects', 'chat']);
  const shell = new JSDOM(shellHtml).window.document;
  assert.equal(shell.querySelectorAll('a[href="#/feedback"]').length, 1);
  assert.ok(shell.querySelector('#topbar-inbox-link[href="#/inbox"]'), '顶栏应包含消息通知入口');
  assert.equal(shell.querySelectorAll('a[href="#/chat"]').length, 1);
  assert.ok(shell.querySelector('[aria-label="常用导航"] a[href="#/chat"]'));
  assert.equal(slot.querySelector('a[data-nav-key="views"]'), null);
  assert.equal(shell.querySelector('a[href="#/projects?layout=timeline"], a[href="#/initiatives"], a[href="#/runs"], a[href="#/search"], #shell-search'), null);
  assert.doesNotMatch(shellHtml, /data-nav-scope="workspace"[^>]*\?teamId=/);
  assert.match(shellHtml, /data-breadcrumb-root/);
});
