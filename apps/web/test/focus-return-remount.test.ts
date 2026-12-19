/** TAN-11087 返修：项目视图卸载→重新挂载后，焦点与滚动仍回到原卡片/行。 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { captureIssueReturn, readSafeReturnHash } from '../src/features/issues/issue-selection.ts';
import { renderProjectDetail } from '../src/features/projects/view.ts';
import {
  cancelIssueFocusRestore,
  pendingIssueFocus,
  rememberIssueFocus,
  scheduleIssueFocusRestore,
} from '../src/features/navigation/focus-return.ts';

const SOURCE = '#/project/proj-1?tab=issues&view=board&m=milestone-1';

test('TAN-11104：团队项目里程碑列表重挂载后回到原事项链接', (t) => {
  const source = '#/project/proj-1?teamId=team-a&tab=issues&view=list&m=milestone-1';
  const { window } = new JSDOM('<!doctype html><div id="content"></div>', {
    url: `http://localhost/${source}`,
  });
  const doc = window.document as unknown as Document;
  const content = doc.querySelector<HTMLElement>('#content')!;
  const globals = Object.getOwnPropertyDescriptors(globalThis);
  const overrides = {
    document: doc,
    location: window.location,
    history: window.history,
  };
  Object.assign(globalThis, overrides);
  t.after(() => {
    cancelIssueFocusRestore();
    for (const key of Object.keys(overrides)) {
      const descriptor = globals[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    window.close();
  });
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1 });

  const milestone = {
    id: 'milestone-1', projectId: 'proj-1', name: 'M1', description: null, targetAt: null,
    state: 'open' as const, position: 0, version: 1, issueCounts: { total: 2, done: 0 },
    progressPercent: 0, overdue: false,
  };
  const project = {
    id: 'proj-1', name: '团队项目', slug: 'proj-1', state: 'in_progress', leadId: null,
    startAt: null, targetAt: null, version: 1, startedIssueCount: 0,
    issueCounts: { total: 3, done: 0, canceled: 0 }, progressPercent: 0, milestones: [milestone],
  };
  const issue = { id: 'issue-uuid-1', identifier: 'AAA-1', title: '目标事项', state: 'todo', milestone_id: milestone.id };
  const groups = [
    { id: milestone.id, name: milestone.name, issues: [{ ...issue, id: 'other', identifier: 'AAA-2' }, issue] },
    { id: '__none__', name: '未分配', issues: [{ ...issue, id: 'unassigned', identifier: 'AAA-3', milestone_id: null }] },
  ];
  const selector = '.project-issue-row[data-issue-id="issue-uuid-1"]';
  const original = renderProjectDetail(content, project, groups);
  const originalLink = content.querySelector<HTMLAnchorElement>(`${selector} a`)!;
  content.scrollTop = 125;
  originalLink.focus();
  assert.equal(doc.activeElement, originalLink);
  // JSDOM 不合成 Enter 的原生链接激活，直接走相同的 click 监听。
  originalLink.addEventListener('click', (event) => event.preventDefault(), { once: true });
  originalLink.click();
  assert.equal(pendingIssueFocus()?.id, issue.id);
  const detailHash = originalLink.hash;
  assert.match(detailHash, /^#\/issues\?issue=AAA-1/);
  const history = window.history;
  history.pushState(captureIssueReturn(source, detailHash, history.state), '', detailHash);
  original.unmount();
  content.replaceChildren();
  content.scrollTop = 0;
  assert.equal(doc.activeElement, doc.body);

  const back = readSafeReturnHash(history.state);
  assert.equal(back, source);
  history.pushState(null, '', back);
  assert.equal(scheduleIssueFocusRestore(doc, back), true);
  const remounted = renderProjectDetail(content, project, groups);
  t.after(() => remounted.unmount());
  const row = content.querySelector<HTMLElement>(selector)!;
  const link = content.querySelector<HTMLAnchorElement>(`${selector} a`)!;
  const otherLink = content.querySelector<HTMLAnchorElement>('.project-issue-row[data-issue-id="other"] a')!;
  const otherFocus = t.mock.method(otherLink, 'focus');
  t.mock.timers.tick(80);
  assert.notEqual(link, originalLink);
  assert.equal(doc.activeElement, link);
  assert.equal(otherFocus.mock.callCount(), 0);
  assert.equal(row.dataset['issueMilestone'], milestone.id);
  assert.equal(window.location.hash, source);
  assert.equal(content.querySelector('[data-issue-layout="list"]')?.getAttribute('aria-pressed'), 'true');
  assert.equal(content.querySelector('.project-issue-row[data-issue-id="unassigned"]'), null);

  t.mock.timers.tick(480);
  assert.equal(doc.activeElement, link);
  assert.equal(content.scrollTop, 125);
  assert.equal(pendingIssueFocus(), null);
});

function makeDom() {
  const dom = new JSDOM('<!doctype html><div id="content"><button data-tab="issues">问题</button></div>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  });
  return dom.window.document;
}

test('目标卡片重新挂载后恢复焦点，并保留已归位的焦点', async (t) => {
  cancelIssueFocusRestore();
  const doc = makeDom();
  const content = doc.querySelector<HTMLElement>('#content')!;
  const card = doc.createElement('button');
  card.dataset['issueId'] = 'issue-uuid-1';
  card.dataset['testid'] = 'board-card-issue-uuid-1';
  content.append(card);
  card.focus();
  assert.equal(doc.activeElement, card);

  rememberIssueFocus(doc, { id: 'issue-uuid-1', identifier: 'AAA-1' }, card, SOURCE, 'team-a');
  assert.equal(pendingIssueFocus()?.triggerTestId, 'board-card-issue-uuid-1');
  card.remove();
  assert.equal(doc.activeElement, doc.body);

  assert.equal(scheduleIssueFocusRestore(doc, SOURCE, 600), true);
  const hiddenList = doc.createElement('ul');
  hiddenList.hidden = true;
  hiddenList.innerHTML = '<li data-issue-id="issue-uuid-1"><a href="#/issues?issue=AAA-1" data-issue-focus-target>事项</a></li>';
  content.append(hiddenList);
  const remounted = doc.createElement('button');
  remounted.dataset['issueId'] = 'issue-uuid-1';
  remounted.dataset['testid'] = 'board-card-issue-uuid-1';
  content.append(remounted);
  const focus = t.mock.method(remounted, 'focus');
  await new Promise((done) => setTimeout(done, 650));
  assert.equal(doc.activeElement, remounted);
  assert.equal(focus.mock.callCount(), 1);
  assert.equal(pendingIssueFocus(), null);
  cancelIssueFocusRestore();
});

test('匹配元素调用 focus 后仍未获焦时回退到同页控件', (t) => {
  t.after(cancelIssueFocusRestore);
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1 });
  const doc = makeDom();
  const issue = { id: 'issue-uuid-1', identifier: 'AAA-1' };
  rememberIssueFocus(doc, issue, null, SOURCE);
  assert.equal(scheduleIssueFocusRestore(doc, SOURCE, 200), true);
  const unavailable = doc.createElement('button');
  unavailable.dataset['issueId'] = issue.id;
  unavailable.disabled = true;
  doc.querySelector('#content')!.append(unavailable);

  t.mock.timers.tick(80);
  assert.equal(doc.activeElement, doc.body);
  assert.ok(pendingIssueFocus());
  t.mock.timers.tick(160);
  assert.equal(doc.activeElement?.getAttribute('data-tab'), 'issues');
  t.mock.timers.tick(480);
  assert.equal(pendingIssueFocus(), null);
});

test('目标因权限/删除不可用时回退到同页可见控件，不落回 BODY', async () => {
  cancelIssueFocusRestore();
  const doc = makeDom();
  const card = doc.createElement('button');
  card.dataset['issueId'] = 'issue-gone';
  doc.querySelector('#content')!.append(card);
  card.focus();
  rememberIssueFocus(doc, { id: 'issue-gone', identifier: 'AAA-2' }, card, SOURCE, 'team-a');
  card.remove();
  scheduleIssueFocusRestore(doc, SOURCE, 200);
  await new Promise((done) => setTimeout(done, 1000));
  assert.notEqual(doc.activeElement, doc.body);
  assert.equal(doc.activeElement?.getAttribute('data-tab'), 'issues');
  assert.equal(pendingIssueFocus(), null);
  cancelIssueFocusRestore();
});
