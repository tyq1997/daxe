import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
  url: 'http://localhost/',
});
const { window } = dom;
globalThis.window = window as unknown as Window & typeof globalThis;
globalThis.document = window.document as unknown as Document;
globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
globalThis.Event = window.Event as unknown as typeof Event;
globalThis.location = window.location as unknown as Location;
globalThis.history = window.history as unknown as History;

const { renderProjectsList, renderProjectDetail } = await import('../src/features/projects/view.ts');
const { NO_MILESTONE_FILTER, parseProjectViewState } = await import(
  '../src/features/projects/milestone-route.ts'
);

function container(): HTMLElement {
  const el = window.document.querySelector<HTMLElement>('#app')!;
  el.innerHTML = '';
  return el;
}

test('项目列表：进度、延期标记与详情链接', () => {
  const root = container();
  renderProjectsList(root, [
    {
      id: 'p1',
      name: '验收项目',
      state: 'in_progress',
      targetAt: '2020-01-01T00:00:00.000Z',
      issueCounts: { total: 2, done: 1 },
      progressPercent: 50,
      teamId: 'team-test-id',
      teamIds: ['team-test-id'],
      teamNames: { 'team-test-id': '设计团队' },
    },
  ]);

  const card = root.querySelector<HTMLElement>('.project-card')!;
  assert.equal(card.dataset['progress'], '50');
  assert.equal(card.classList.contains('is-overdue'), true);
  assert.match(card.getAttribute('href') ?? '', /#\/project\/p1/);
  assert.match(card.textContent ?? '', /已延期/);
  assert.match(card.textContent ?? '', /主团队 设计团队/);
  assert.doesNotMatch(card.textContent ?? '', /team-test-id/);
});

test('项目详情：里程碑分组与延期高亮，未分组进「未分配」', () => {
  const root = container();
  renderProjectDetail(
    root,
    {
      id: 'p1',
      name: '验收项目',
      slug: 'acc',
      description: '简介第一行\n第二行\n\n## 范围\n\n* 项目\n* 里程碑\n\n1. 导入\n2. 查看\n\n最后一段',
      state: 'in_progress',
      leadId: null,
      startAt: null,
      targetAt: null,
      version: 1,
      issueCounts: { total: 2, done: 0, canceled: 0 },
      progressPercent: 0,
      milestones: [
        {
          id: 'm1',
          projectId: 'p1',
          name: 'M1',
          description: null,
          targetAt: '2020-01-01T00:00:00.000Z',
          state: 'open',
          position: 0,
          version: 1,
          issueCounts: { total: 1, done: 0 },
          progressPercent: 0,
          overdue: true,
        },
      ],
    },
    [
      { id: 'm1', name: 'M1', issues: [{ id: 'i1', identifier: 'DCL-1', title: '任务', state: 'todo', milestone_id: 'm1' }] },
      { id: '__none__', name: '未分配', issues: [{ id: 'i2', identifier: 'DCL-2', title: '散任务', state: 'todo', milestone_id: null }] },
    ],
  );

  assert.equal(root.querySelector<HTMLElement>('.project-header')?.dataset['progress'], '0');
  assert.equal(root.querySelector('[data-milestone-id="m1"]')?.classList.contains('is-overdue'), true);
  assert.equal(root.querySelectorAll('.project-milestones .milestone').length, 1);
  assert.match(root.querySelector('.project-new-issue')?.getAttribute('href') ?? '', /projectId=p1/);
  const description = root.querySelector('.project-detail__markdown')!;
  assert.deepEqual([...description.children].map(el => el.tagName), ['P', 'H2', 'UL', 'OL', 'P']);
  assert.ok(description.querySelector('p > br'));
  assert.equal(description.querySelector('h2')?.textContent, '范围');
  assert.equal(description.querySelectorAll('ol > li').length, 2);
  root.querySelector<HTMLButtonElement>('[data-milestone-filter="m1"]')!.click();
  assert.equal(root.querySelector('[data-issue-layout="list"]')?.getAttribute('aria-pressed'), 'true');
  assert.equal(root.querySelector<HTMLElement>('[data-panel="issues"]')?.hidden, false);
  assert.equal(root.querySelector('[data-issue-milestone="__none__"]'), null);
  assert.match(root.querySelector('[data-project-side-progress]')?.textContent ?? '', /M1 · 1 项/);
  root.querySelector<HTMLButtonElement>('[data-clear-milestone]')!.click();
  assert.ok(root.querySelector('[data-issue-milestone="__none__"]'));
  assert.equal(root.querySelectorAll('[data-state-group]').length, 1);
  assert.equal(root.querySelectorAll('[data-state-group="todo"] .lw-row--editable').length, 2);
  assert.ok(root.querySelector('details[data-side-section="activity"]'));
});



function projectFixture(): never {
  const milestone = (id: string, total: number) => ({
    id,
    projectId: 'p1',
    name: '同名里程碑',
    description: null,
    targetAt: null,
    state: 'open',
    position: 0,
    version: 1,
    issueCounts: { total, done: 0 },
    progressPercent: 0,
    overdue: false,
  });
  return {
    id: 'p1',
    name: '验收项目',
    slug: 'acc',
    state: 'in_progress',
    leadId: null,
    startAt: null,
    targetAt: null,
    version: 1,
    issueCounts: { total: 2, done: 0, canceled: 0 },
    startedIssueCount: 0,
    progressPercent: 0,
    milestones: [milestone('m1', 1), milestone('m2', 0)],
  } as never;
}

function groupsFixture(): Array<{ id: string; name: string; issues: Array<Record<string, unknown>> }> {
  return [
    { id: 'm1', name: 'M1', issues: [{ id: 'i1', identifier: 'DCL-1', title: '任务', state: 'todo', milestone_id: 'm1' }] },
    { id: 'm2', name: 'M2', issues: [] },
    { id: '__none__', name: '未分配', issues: [{ id: 'i2', identifier: 'DCL-2', title: '散任务', state: 'todo', milestone_id: null }] },
  ] as never;
}

test('TAN-11091：URL 还原标签页、列表布局与里程碑范围，两种布局共用数据', () => {
  window.location.hash = '#/project/p1?tab=issues&view=list&m=m1';
  const root = container();
  renderProjectDetail(root, projectFixture(), groupsFixture());

  assert.equal(root.querySelector<HTMLElement>('[data-panel="issues"]')?.hidden, false);
  assert.equal(root.querySelector<HTMLElement>('[data-panel="overview"]')?.hidden, true);
  assert.equal(root.querySelector<HTMLElement>('[data-issue-layout="list"]')?.getAttribute('aria-pressed'), 'true');
  assert.match(root.querySelector('[data-project-issue-scope]')?.textContent ?? '', /M1 · 1/);
  assert.equal(root.querySelector('[data-issue-milestone="__none__"]'), null);
  assert.equal(root.querySelector('[data-issue-milestone="m2"]'), null);
  assert.equal(
    root.querySelector<HTMLElement>('.project-side-filters [data-milestone-filter="m1"]')?.getAttribute('aria-pressed'),
    'true',
  );
  assert.match(root.querySelector('[data-project-side-progress]')?.textContent ?? '', /同名里程碑 · 1 项/);
  const issueHref = root.querySelector<HTMLAnchorElement>('.project-issue-row a')?.getAttribute('href') ?? '';
  assert.match(issueHref, /issue=DCL-1/);
  assert.match(issueHref, /projectId=p1/);
  assert.match(issueHref, /m=m1/);
  assert.equal(parseProjectViewState(issueHref.split('?')[1]!).layout, 'list');
});

test('TAN-11091：跨项目里程碑 ID 回退全部并清理 URL', () => {
  window.location.hash = '#/project/p1?tab=issues&m=m-other';
  const root = container();
  renderProjectDetail(root, projectFixture(), groupsFixture());

  assert.equal(window.location.hash, '#/project/p1?tab=issues');
  assert.match(root.querySelector('[data-project-issue-scope]')?.textContent ?? '', /全部问题 · 2/);
  assert.ok(root.querySelector('[data-issue-milestone="__none__"]'));
});

test('TAN-11091：侧栏筛选、布局与清除筛选写入历史参数', () => {
  window.location.hash = '#/project/p1';
  const root = container();
  root.dataset['projectIssueLayout'] = 'board';
  renderProjectDetail(root, projectFixture(), groupsFixture());

  root.querySelector<HTMLButtonElement>('.project-side-filters [data-milestone-filter="m2"]')!.click();
  assert.equal(root.querySelector('[data-issue-layout="list"]')?.getAttribute('aria-pressed'), 'true');
  assert.match(window.location.hash, /tab=issues/);
  assert.match(window.location.hash, /m=m2/);
  assert.match(root.querySelector('[data-project-issue-scope]')?.textContent ?? '', /M2 · 0/);
  assert.equal(root.querySelector<HTMLElement>('[data-project-issue-empty]')?.hidden, false);

  root.querySelector<HTMLButtonElement>('[data-issue-layout="board"]')!.click();
  assert.match(window.location.hash, /view=board/);

  root.querySelector<HTMLButtonElement>('[data-clear-milestone]')!.click();
  assert.doesNotMatch(window.location.hash, /[?&]m=/);
  assert.ok(root.querySelector('[data-issue-milestone="__none__"]'));
});

test('TAN-11101：两个布局切换共用现有按钮，历史同步保留侧栏焦点', () => {
  const listHash = '#/project/p1?teamId=team-a&tab=issues&m=m1';
  const boardHash = '#/project/p1?teamId=team-a&tab=issues&view=board&m=m1';
  window.history.replaceState(null, '', listHash);
  const root = container();
  const navigated: string[] = [];
  const detail = renderProjectDetail(root, projectFixture(), groupsFixture(), undefined, (hash) => {
    navigated.push(hash);
  });
  try {
    const board = root.querySelector<HTMLButtonElement>('[data-issue-layout="board"]')!;
    const list = root.querySelector<HTMLButtonElement>('[data-issue-layout="list"]')!;
    const link = root.querySelector<HTMLAnchorElement>('.project-issue-row[data-issue-id="i1"] a')!;
    const historyLength = window.history.length;
    board.focus();
    board.click();
    assert.equal(document.activeElement, board);
    assert.equal(board.getAttribute('aria-pressed'), 'true');
    assert.equal(window.location.hash, boardHash);
    assert.match(link.hash, /[?&]view=board/);
    list.focus();
    list.click();
    assert.equal(document.activeElement, list);
    assert.equal(list.getAttribute('aria-pressed'), 'true');
    assert.equal(window.location.hash, listHash);
    assert.doesNotMatch(link.hash, /[?&]view=/);
    assert.equal(window.history.length, historyLength + 2);
    assert.deepEqual(navigated, [boardHash, listHash]);

    const summary = root.querySelector<HTMLElement>('[data-side-section="progress"] [data-role="history"] > summary')!;
    summary.focus();
    assert.equal(detail.syncIssueLayoutFromHistory(listHash, boardHash), true);
    assert.equal(board.getAttribute('aria-pressed'), 'true');
    assert.equal(document.activeElement, summary);
    assert.equal(detail.syncIssueLayoutFromHistory(boardHash, listHash), true);
    assert.equal(list.getAttribute('aria-pressed'), 'true');
    assert.equal(document.activeElement, summary);
    assert.equal(detail.syncIssueLayoutFromHistory(listHash, boardHash.replace('m=m1', 'm=m2')), false);
    assert.equal(detail.syncIssueLayoutFromHistory(listHash, boardHash.replace('/p1?', '/p2?')), false);
    assert.equal(detail.syncIssueLayoutFromHistory(listHash, boardHash.replace('tab=issues', 'tab=updates')), false);
  } finally {
    detail.unmount();
  }
});

test('TAN-11091：概览里程碑链接带当前布局进入同一筛选范围', () => {
  window.location.hash = '#/project/p1?view=board';
  const root = container();
  renderProjectDetail(root, projectFixture(), groupsFixture());

  const link = root.querySelector<HTMLAnchorElement>('.project-milestone__link')?.getAttribute('href') ?? '';
  assert.match(link, /#\/project\/p1\?/);
  assert.match(link, /tab=issues/);
  assert.match(link, /view=board/);
  assert.match(link, /m=m1/);
});

test('TAN-11091 返修①：概览里程碑链接继承 teamId/布局，点击后团队仍在', () => {
  window.location.hash = '#/project/p1?teamId=team-a&view=list&returnTo=https%3A%2F%2Fevil.example';
  const root = container();
  renderProjectDetail(root, projectFixture(), groupsFixture());

  const href = root.querySelector<HTMLAnchorElement>('.project-milestone__link')?.getAttribute('href') ?? '';
  const params = new URLSearchParams(href.slice(href.indexOf('?') + 1));
  assert.equal(params.get('teamId'), 'team-a');
  assert.equal(parseProjectViewState(params.toString()).layout, 'list');
  assert.equal(params.get('tab'), 'issues');
  assert.equal(params.get('m'), 'm1');
  assert.equal(params.get('returnTo'), null);

  // 浏览器按 href 写入 hash 后重新进入项目路由。
  window.location.hash = href;
  const afterClick = container();
  renderProjectDetail(afterClick, projectFixture(), groupsFixture());
  assert.match(window.location.hash, /teamId=team-a/);
  assert.doesNotMatch(window.location.hash, /returnTo/);
  assert.match(afterClick.querySelector('[data-project-issue-scope]')?.textContent ?? '', /M1 · 1/);
  assert.equal(afterClick.querySelector<HTMLElement>('[data-issue-layout="list"]')?.getAttribute('aria-pressed'), 'true');
  assert.match(afterClick.querySelector<HTMLAnchorElement>('.project-milestone__link')?.getAttribute('href') ?? '', /teamId=team-a/);
});

test('TAN-11091 返修②：详情链接区分来源范围与事项归属，返回后恢复原范围和布局', () => {
  const cases = [
    { source: '#/project/p1?teamId=team-a&view=list', filter: '', issueId: 'i1', issueMilestone: 'm1', scope: /全部问题 · 2/, layout: 'list' },
    { source: '#/project/p1?teamId=team-a&view=board&m=__none__', filter: NO_MILESTONE_FILTER, issueId: 'i2', issueMilestone: null, scope: /未分配 · 1/, layout: 'board' },
    { source: '#/project/p1?teamId=team-a&view=list&m=m1', filter: 'm1', issueId: 'i1', issueMilestone: 'm1', scope: /M1 · 1/, layout: 'list' },
  ];
  for (const item of cases) {
    window.location.hash = item.source;
    const root = container();
    renderProjectDetail(root, projectFixture(), groupsFixture());

    // 项目列表仅显示筛选后的事项，来源范围和事项归属分别编码。
    const href = root.querySelector<HTMLAnchorElement>(`.project-issue-row[data-issue-id="${item.issueId}"] a`)?.getAttribute('href') ?? '';
    const query = href.slice(href.indexOf('?') + 1);
    const params = new URLSearchParams(query);
    assert.equal(params.get('issueMilestoneId'), item.issueMilestone, item.source);
    assert.equal(params.get('milestoneId'), null, item.source);
    assert.equal(params.get('teamId'), 'team-a', item.source);
    assert.equal(params.get('m'), item.filter || 'all', item.source);
    assert.deepEqual(parseProjectViewState(query), {
      tab: 'issues', layout: item.layout, filter: item.filter,
    });

    // 打开详情后返回项目：原 hash 中的范围与布局仍可还原。
    const projectHash = window.location.hash;
    window.location.hash = href;
    assert.match(window.location.hash, /^#\/issues/);
    window.location.hash = projectHash;
    const back = container();
    renderProjectDetail(back, projectFixture(), groupsFixture());
    assert.match(back.querySelector('[data-project-issue-scope]')?.textContent ?? '', item.scope);
    assert.equal(back.querySelector<HTMLElement>(`[data-issue-layout="${item.layout}"]`)?.getAttribute('aria-pressed'), 'true');
    assert.match(back.querySelector<HTMLAnchorElement>('.project-milestone__link')?.getAttribute('href') ?? '', /teamId=team-a/);
  }
});

test('项目卡片：展示智能体头像/状态/当前运行数', () => {
  const root = container();
  renderProjectsList(root, [
    {
      id: 'p-agents',
      name: '带智能体项目',
      state: 'in_progress',
      targetAt: null,
      issueCounts: { total: 1, done: 0 },
      progressPercent: 0,
      agents: [
        { id: 'a1', name: 'Hermes', role: 'lead', status: 'busy', activeRuns: 2 },
        { id: 'a2', name: 'Codex', role: 'member', status: 'idle', activeRuns: 0 },
      ],
    } as never,
  ]);
  const chips = root.querySelectorAll('.agent-chip');
  assert.equal(chips.length, 2);
  assert.match(chips[0]?.textContent ?? '', /Hermes/);
  assert.match(chips[0]?.getAttribute('title') ?? '', /busy/);
  assert.match(chips[0]?.textContent ?? '', /·2/);
  assert.equal(chips[1]?.getAttribute('data-status'), 'idle');
});

/** TAN-11090 返修：深链定位的 DOM 复测夹具。只拦截项目动态 API，其余请求返回空响应。 */
type UpdatePage = { items: Array<Record<string, unknown>>; nextCursor: string | null };
type PageHandler = (before: string | null) => UpdatePage | Promise<UpdatePage>;

function updateRow(id: string, body: string, createdAt: string): Record<string, unknown> {
  return {
    id, projectId: 'p1', body, health: 'on_track', kind: 'update',
    authorId: 'u1', authorName: '测试作者', supersedesId: null,
    selectedRecipientIds: [], createdAt, updatedAt: createdAt, version: 1, editable: false,
  };
}

function installUpdatesFetch(handler: PageHandler, calls: string[] = []): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/api/projects/') && url.includes('/updates')) {
      const before = new URL(url, 'http://localhost/').searchParams.get('before');
      calls.push(before ?? 'first');
      const page = await handler(before);
      return new Response(JSON.stringify(page), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return () => { globalThis.fetch = original; };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`等待超时：${label}`);
}

test('TAN-11090 返修①：首屏未命中自动续页，精确命中并按 ID 去重', async () => {
  const calls: string[] = [];
  const restore = installUpdatesFetch((before) => {
    if (before === null) {
      return { items: [updateRow('recent', '最近更新', '2026-12-06T09:00:00.000Z')], nextCursor: 'c1' };
    }
    if (before === 'c1') {
      return { items: [updateRow('earlier', '早期更新：中英文混合 long content with spaces', '2026-12-05T09:00:00.000Z')], nextCursor: null };
    }
    return assert.fail(`意外游标 ${before}`);
  }, calls);
  try {
    window.location.hash = '#/project/p1?tab=updates&update=earlier';
    const root = container();
    const detail = renderProjectDetail(root, projectFixture(), groupsFixture());
    const focus = root.querySelector<HTMLElement>('.project-update-focus')!;
    assert.equal(focus.dataset['focusState'], 'loading', '首屏必须显示定位中');
    assert.match(focus.textContent ?? '', /正在定位/);

    await waitFor(() => focus.dataset['focusState'] === 'found', '后页命中');
    assert.deepEqual(calls, ['first', 'c1'], '首屏之后才请求第二页');
    assert.equal(root.querySelectorAll('[data-update-id="earlier"]').length, 1);
    assert.ok(root.querySelector('[data-update-id="earlier"]')?.classList.contains('is-focused'));
    assert.match(focus.textContent ?? '', /已定位/);
    assert.match(focus.textContent ?? '', /返回项目动态/);
    detail.unmount();
  } finally {
    restore();
  }
});

test('TAN-11090 返修②：授权范围内耗尽仍无匹配时确认不可访问', async () => {
  const calls: string[] = [];
  const restore = installUpdatesFetch((before) => {
    if (before === null) {
      return { items: [updateRow('recent', '最近更新', '2026-12-06T09:00:00.000Z')], nextCursor: 'c1' };
    }
    if (before === 'c1') {
      return { items: [updateRow('other', '另一条历史更新', '2026-12-04T09:00:00.000Z')], nextCursor: null };
    }
    return assert.fail(`意外游标 ${before}`);
  }, calls);
  try {
    window.location.hash = '#/project/p1?tab=updates&update=does-not-exist';
    const root = container();
    const detail = renderProjectDetail(root, projectFixture(), groupsFixture());
    const focus = root.querySelector<HTMLElement>('.project-update-focus')!;
    await waitFor(() => focus.dataset['focusState'] === 'missing', '耗尽后不可访问');
    assert.deepEqual(calls, ['first', 'c1']);
    assert.match(focus.textContent ?? '', /未找到这条动态/);
    assert.match(focus.querySelector('a')?.getAttribute('href') ?? '', /tab=updates/);
    assert.doesNotMatch(focus.textContent ?? '', /正在定位/);
    detail.unmount();
  } finally {
    restore();
  }
});

test('TAN-11090 返修③：切换链接后旧响应迟到不覆盖新定位', async () => {
  let pendingResolve: ((page: UpdatePage) => void) | null = null;
  const pending = new Promise<UpdatePage>((resolve) => { pendingResolve = resolve; });
  let handler: PageHandler = (before) => (before === null ? pending : { items: [], nextCursor: null });
  const restore = installUpdatesFetch((before) => handler(before));
  try {
    window.location.hash = '#/project/p1?tab=updates&update=earlier';
    const oldRoot = container();
    const oldDetail = renderProjectDetail(oldRoot, projectFixture(), groupsFixture());
    const oldFocus = oldRoot.querySelector<HTMLElement>('.project-update-focus')!;
    assert.equal(oldFocus.dataset['focusState'], 'loading');

    // 切换深链：项目路由会卸载旧详情并重渲染新详情。
    oldDetail.unmount();
    handler = () => ({ items: [updateRow('later', '新的目标动态', '2026-12-06T10:00:00.000Z')], nextCursor: null });
    window.location.hash = '#/project/p1?tab=updates&update=later';
    const newRoot = container();
    const newDetail = renderProjectDetail(newRoot, projectFixture(), groupsFixture());
    const newFocus = newRoot.querySelector<HTMLElement>('.project-update-focus')!;
    await waitFor(() => newFocus.dataset['focusState'] === 'found', '新链接命中');

    pendingResolve!({ items: [updateRow('earlier', '迟到的旧响应', '2026-12-05T09:00:00.000Z')], nextCursor: null });
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(newFocus.dataset['focusState'], 'found');
    assert.equal(newRoot.querySelectorAll('[data-update-id="later"]').length, 1);
    assert.equal(newRoot.querySelectorAll('[data-update-id="earlier"]').length, 0, '旧响应不得写入新详情');
    assert.match(newFocus.textContent ?? '', /已定位/);
    assert.doesNotMatch(newFocus.textContent ?? '', /迟到的旧响应/);
    newDetail.unmount();
  } finally {
    restore();
  }
});

test('TAN-11090 返修④：网络错误单独提示，并可从错误态重试定位', async () => {
  let offline = true;
  const restore = installUpdatesFetch((before) => {
    if (offline) throw new Error('offline');
    return before === null
      ? { items: [updateRow('retry-target', '重试后命中', '2026-12-05T09:00:00.000Z')], nextCursor: null }
      : { items: [], nextCursor: null };
  });
  try {
    window.location.hash = '#/project/p1?tab=updates&update=retry-target';
    const root = container();
    const detail = renderProjectDetail(root, projectFixture(), groupsFixture());
    const focus = root.querySelector<HTMLElement>('.project-update-focus')!;
    await waitFor(() => focus.dataset['focusState'] === 'error', '网络错误提示');
    assert.match(focus.textContent ?? '', /网络/);
    assert.ok(focus.querySelector('[data-focus-retry]'));

    offline = false;
    focus.querySelector<HTMLButtonElement>('[data-focus-retry]')!.click();
    await waitFor(() => focus.dataset['focusState'] === 'found', '重试后命中');
    assert.equal(root.querySelectorAll('[data-update-id="retry-target"]').length, 1);
    detail.unmount();
  } finally {
    restore();
  }
});
