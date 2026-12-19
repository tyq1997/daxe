import assert from 'node:assert/strict';
import test from 'node:test';
import { HELP_SHORTCUTS, DEFAULT_COMMANDS } from './model.ts';
import { isEditableTarget, resolveHotkey } from '../../hooks/use-hotkeys.ts';
import { selectRange, toggleSelection } from './selection.ts';

test('快捷键：Cmd+K 面板、C 新建、/ 搜索、G 序列导航、? 帮助', () => {
  assert.equal(resolveHotkey('k', { metaKey: true }), 'palette');
  assert.equal(resolveHotkey('k', { ctrlKey: true }), 'palette');
  assert.equal(resolveHotkey('c'), 'new-issue');
  assert.equal(resolveHotkey('/'), 'search');
  assert.equal(resolveHotkey('?'), 'help');
  assert.equal(resolveHotkey('i', { pendingG: true }), 'inbox');
  assert.equal(resolveHotkey('p', { pendingG: true }), 'projects');
  assert.equal(resolveHotkey('a', { pendingG: true }), 'agents');
  assert.equal(resolveHotkey('Enter', { metaKey: true }), 'save');
});

test('Ctrl+C 和 Cmd+C 始终交给系统复制', () => {
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    for (const targetEditable of [false, true]) {
      assert.equal(resolveHotkey('c', { ...modifier, targetEditable }), null);
      assert.equal(resolveHotkey('C', { ...modifier, targetEditable, pendingG: true }), null);
    }
  }
});

test('输入框内单键不触发，Cmd+K 仍可打开', () => {
  assert.equal(isEditableTarget({ tagName: 'INPUT' } as unknown as EventTarget), true);
  assert.equal(isEditableTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget), true);
  assert.equal(resolveHotkey('c', { targetEditable: true }), null);
  assert.equal(resolveHotkey('k', { targetEditable: true, metaKey: true }), 'palette');
});

test('帮助面板列出全部快捷键；默认命令覆盖导航/操作/视图', () => {
  const labels = HELP_SHORTCUTS.map(([key]) => key).join('|');
  for (const key of ['⌘/Ctrl + K', 'C', '/', 'G 然后 I', 'G 然后 P', 'G 然后 A', 'J / K', 'X', 'Shift + Click', '⌘/Ctrl + Enter', '?']) {
    assert.ok(labels.includes(key), `帮助缺少 ${key}`);
  }
  assert.ok(DEFAULT_COMMANDS.some((command) => command.id === 'new-issue'));
  assert.ok(DEFAULT_COMMANDS.some((command) => command.id === 'search'));
  assert.ok(DEFAULT_COMMANDS.some((command) => command.id === 'settings'));
});

test('Shift+Click 范围选择与普通切换', () => {
  assert.deepEqual(selectRange(['a', 'b', 'c', 'd'], 'b', 'd'), ['b', 'c', 'd']);
  assert.deepEqual(selectRange(['a', 'b'], null, 'b'), ['b']);
  assert.deepEqual(toggleSelection([], ['a', 'b', 'c'], null, 'b', false), { selected: ['b'], anchorId: 'b' });
  assert.deepEqual(toggleSelection(['b'], ['a', 'b', 'c'], 'b', 'c', true), { selected: ['b', 'c'], anchorId: 'b' });
});
