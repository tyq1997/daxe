import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createLabelPopover, mountLabelManager } from './label-ui.ts';
import type { LabelRecord } from './types.ts';

const label = (id: string, name: string, color = '#5E6AD2'): LabelRecord => ({
  id,
  name,
  color,
  description: null,
  teamId: null,
  issueCount: 0,
  createdAt: '',
  updatedAt: '',
  version: 1,
});

function dom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  return { window: dom.window, document: dom.window.document };
}

test('标签 popover：勾选后保存整组 labelIds，搜索可过滤', () => {
  const { window, document } = dom();
  const labels = [label('label-a', 'bug'), label('label-b', 'frontend')];
  const saved: string[][] = [];
  const popover = createLabelPopover({
    labels,
    selectedIds: ['label-b'],
    onSave: (ids) => saved.push(ids),
    doc: document,
  });
  document.body.appendChild(popover.element);

  const boxes = [...popover.element.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  assert.equal(boxes.length, 2);
  assert.equal(boxes[0]?.checked, false);
  assert.equal(boxes[1]?.checked, true, '已选标签要回显');

  boxes[0]!.checked = true;
  boxes[0]!.dispatchEvent(new window.Event('change'));
  assert.deepEqual(popover.getSelection(), ['label-b', 'label-a'], '新勾选追加在尾部');

  popover.element.querySelector<HTMLButtonElement>('.label-popover__save')!.click();
  assert.deepEqual(saved, [['label-b', 'label-a']]);

  const search = popover.element.querySelector<HTMLInputElement>('.label-popover__search')!;
  search.value = 'front';
  search.dispatchEvent(new window.Event('input'));
  const visible = [...popover.element.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  assert.equal(visible.length, 1);
  assert.equal(visible[0]?.value, 'label-b');
});

test('标签 popover：取消勾选后不再提交该标签', () => {
  const { window, document } = dom();
  const popover = createLabelPopover({
    labels: [label('label-a', 'bug')],
    selectedIds: ['label-a'],
    onSave: () => undefined,
    doc: document,
  });
  const box = popover.element.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  box.checked = false;
  box.dispatchEvent(new window.Event('change'));
  assert.deepEqual(popover.getSelection(), []);
});

test('标签管理面板：新建标签后立即出现在列表（可在 popover 选择）', async () => {
  const { window, document } = dom();
  const labels: LabelRecord[] = [label('label-a', 'bug')];
  const manager = mountLabelManager({
    labels,
    onCreate: (name, color) => {
      const created = label(`label-${name}`, name, color);
      labels.push(created);
      return created;
    },
    onDelete: () => undefined,
    onMerge: () => undefined,
    doc: document,
  });
  document.body.appendChild(manager.element);

  manager.element.querySelector<HTMLInputElement>('input[type="text"]')!.value = 'P0';
  manager.element.querySelector('form')!.dispatchEvent(new window.Event('submit'));
  await new Promise((resolve) => setImmediate(resolve));

  const names = [...manager.element.querySelectorAll('.label-manager__name')].map(
    (el) => el.textContent,
  );
  assert.deepEqual(names, ['bug', 'P0']);

  manager.refresh(labels);
  const popover = createLabelPopover({
    labels,
    selectedIds: ['label-P0'],
    onSave: () => undefined,
    doc: document,
  });
  const checked = [
    ...popover.element.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
  ].filter((input) => input.checked);
  assert.deepEqual(
    checked.map((input) => input.value),
    ['label-P0'],
    '新建标签可在 issue 上选择',
  );
});

test('标签管理面板：空名字报错、删除按钮触发 onDelete', () => {
  const { window, document } = dom();
  const deleted: string[] = [];
  const manager = mountLabelManager({
    labels: [label('label-a', 'bug')],
    onCreate: () => label('x', 'x'),
    onDelete: (id) => {
      deleted.push(id);
    },
    onMerge: () => undefined,
    doc: document,
  });
  manager.element.querySelector('form')!.dispatchEvent(new window.Event('submit'));
  assert.equal(
    manager.element.querySelector('.label-manager__error')?.textContent,
    '标签名不能为空',
  );

  manager.element.querySelector<HTMLButtonElement>('.label-manager__delete')!.click();
  assert.deepEqual(deleted, ['label-a']);
});
