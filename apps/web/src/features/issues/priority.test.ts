import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { bindPriorityShortcuts, renderPriorityBadge, renderPriorityMenu } from './priority-dom.ts';
import { setIssueLabels, setIssuePriority } from './issue-state.ts';

interface Issue {
  id: string;
  title: string;
  status: 'todo';
  priority: 'none' | 'low' | 'medium' | 'high' | 'urgent';
  labels: string[];
  assignee: string;
}

function dom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  return { window: dom.window, document: dom.window.document };
}

const issue = (id: string, priority: Issue['priority']): Issue => ({
  id,
  title: id,
  status: 'todo',
  priority,
  labels: [],
  assignee: 'W1',
});

test('renderPriorityBadge：5 档都带 data-priority、语义色与快捷键提示', () => {
  const { document } = dom();
  for (const priority of ['urgent', 'high', 'medium', 'low', 'none'] as const) {
    const badge = renderPriorityBadge(priority, document);
    assert.equal(badge.dataset['priority'], priority);
    assert.match(badge.style.color, /^(#[0-9A-F]{6}|rgb\(.+\))$/i);
    assert.ok((badge.querySelector('.priority-badge__label')?.textContent ?? '').length > 0);
  }
  assert.match(renderPriorityBadge('urgent', document).title, /快捷键 1/);
});

test('renderPriorityMenu：点击某项回调对应优先级，当前项 aria-checked=true', () => {
  const { document } = dom();
  const picked: string[] = [];
  const menu = renderPriorityMenu('medium', (priority) => picked.push(priority), document);

  const current = menu.querySelector('[aria-checked="true"]');
  assert.equal(current?.getAttribute('data-priority'), 'medium');

  menu.querySelector<HTMLButtonElement>('[data-priority="urgent"]')!.click();
  assert.deepEqual(picked, ['urgent']);
  assert.equal(menu.querySelectorAll('[role="menuitemradio"]').length, 5);
});

test('bindPriorityShortcuts：1-4 / 0 触发，输入框与组合键不触发，解绑后失效', () => {
  const { window, document } = dom();
  const seen: string[] = [];
  const unbind = bindPriorityShortcuts((priority) => seen.push(priority), document);

  const press = (key: string, init: KeyboardEventInit = {}) => {
    const event = new window.KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    document.body.dispatchEvent(event);
    return event;
  };

  press('1');
  press('4');
  press('0');
  assert.deepEqual(seen, ['urgent', 'low', 'none']);

  // 输入框里按数字不改优先级
  const input = document.createElement('input');
  document.body.appendChild(input);
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: '1', bubbles: true }));
  assert.equal(seen.length, 3);

  // Ctrl/Meta/Alt 组合不触发
  press('2', { ctrlKey: true });
  press('2', { metaKey: true });
  assert.equal(seen.length, 3);

  unbind();
  press('3');
  assert.equal(seen.length, 3);
});

test('列表/详情共用的状态函数：改优先级与整组标签都返回新数组', () => {
  const list = [issue('A', 'low'), issue('B', 'high')];
  const next = setIssuePriority(list, 'A', 'urgent');
  assert.equal(next.find((item) => item.id === 'A')?.priority, 'urgent');
  assert.equal(list.find((item) => item.id === 'A')?.priority, 'low', '不修改原数组');

  const relabeled = setIssueLabels(list, 'B', ['label-a', 'label-b']);
  assert.deepEqual(relabeled.find((item) => item.id === 'B')?.labels, ['label-a', 'label-b']);
  assert.deepEqual(list.find((item) => item.id === 'B')?.labels, []);
});

test('连续两次改优先级：模型每次都更新（列表点击/快捷键共用同一状态函数）', () => {
  let list = [issue('A', 'low'), issue('B', 'high')];

  // 第一次：A low → none（点击一次）
  list = setIssuePriority(list, 'A', 'none');
  assert.equal(list.find((item) => item.id === 'A')?.priority, 'none');

  // 第二次：仍按 id 更新，不能因为上一次替换数组而丢状态
  list = setIssuePriority(list, 'A', 'urgent');
  assert.equal(list.find((item) => item.id === 'A')?.priority, 'urgent');
  assert.equal(list.find((item) => item.id === 'B')?.priority, 'high', '其它条不受影响');
});

test('renderPriorityBadge 重建后 data-priority 跟随新值（DOM 与模型一致）', () => {
  const { document } = dom();
  const host = document.createElement('div');
  host.append(renderPriorityBadge('low', document));
  assert.equal(host.querySelector('.priority-badge')?.getAttribute('data-priority'), 'low');

  host.replaceChildren(renderPriorityBadge('urgent', document));
  assert.equal(host.querySelectorAll('.priority-badge').length, 1, '重建不叠加');
  assert.equal(host.querySelector('.priority-badge')?.getAttribute('data-priority'), 'urgent');
});
