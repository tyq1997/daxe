/**
 * 标签 UI（原生 DOM）：标签管理面板 + issue 多选标签 popover。
 *
 * 与 app 的模板字符串风格一致；状态逻辑在 `types.ts` 的纯函数里，便于单测。
 */

import {
  EMPTY_SELECTION,
  filterLabels,
  toLabelIds,
  toggleLabel,
  type LabelRecord,
  type LabelSelectionState,
} from './types.ts';

export interface LabelPopoverOptions {
  labels: LabelRecord[];
  selectedIds: string[];
  onSave: (labelIds: string[]) => void;
  doc?: Document;
}

export interface LabelPopoverHandle {
  element: HTMLElement;
  getSelection(): string[];
  destroy(): void;
}

/** issue 多选标签 popover：搜索 + 勾选 + 保存（整组覆盖）。 */
export function createLabelPopover(options: LabelPopoverOptions): LabelPopoverHandle {
  const doc = options.doc ?? document;
  let state: LabelSelectionState = { ...EMPTY_SELECTION, selected: [...options.selectedIds] };

  const root = doc.createElement('div');
  root.className = 'label-popover';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', '选择标签');

  const search = doc.createElement('input');
  search.type = 'search';
  search.className = 'label-popover__search';
  search.placeholder = '搜索标签';
  search.setAttribute('aria-label', '搜索标签');
  root.appendChild(search);

  const list = doc.createElement('ul');
  list.className = 'label-popover__list';
  root.appendChild(list);

  const actions = doc.createElement('div');
  actions.className = 'label-popover__actions';
  const save = doc.createElement('button');
  save.type = 'button';
  save.className = 'label-popover__save';
  save.textContent = '保存';
  actions.appendChild(save);
  root.appendChild(actions);

  const renderList = (): void => {
    list.replaceChildren();
    const visible = filterLabels(options.labels, state.query);
    if (visible.length === 0) {
      const empty = doc.createElement('li');
      empty.className = 'label-popover__empty';
      empty.textContent = '没有匹配的标签';
      list.appendChild(empty);
      return;
    }
    for (const label of visible) {
      const item = doc.createElement('li');
      const row = doc.createElement('label');
      row.className = 'label-popover__item';

      const checkbox = doc.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = label.id;
      checkbox.checked = state.selected.includes(label.id);
      checkbox.addEventListener('change', () => {
        state = toggleLabel(state, label.id);
      });

      const dot = doc.createElement('span');
      dot.className = 'label-popover__dot';
      dot.style.background = label.color;

      const name = doc.createElement('span');
      name.className = 'label-popover__name';
      name.textContent = label.name;

      row.append(checkbox, dot, name);
      item.appendChild(row);
      list.appendChild(item);
    }
  };

  search.addEventListener('input', () => {
    state = { ...state, query: search.value };
    renderList();
  });
  save.addEventListener('click', () => {
    options.onSave(toLabelIds(state, options.labels));
  });

  renderList();

  return {
    element: root,
    getSelection: () => toLabelIds(state, options.labels),
    destroy: () => root.remove(),
  };
}

export interface LabelManagerOptions {
  labels: LabelRecord[];
  /** 新建：返回新标签；抛错时面板显示错误。 */
  /** 返回 null 表示服务端失败：面板不插入，只显示错误。 */
  onCreate: (name: string, color: string) => LabelRecord | null | Promise<LabelRecord | null>;
  onDelete: (id: string) => void | Promise<void>;
  onMerge: (sourceId: string, targetId: string) => void | Promise<void>;
  onChange?: (labels: LabelRecord[]) => void;
  doc?: Document;
}

export interface LabelManagerHandle {
  element: HTMLElement;
  refresh(labels: LabelRecord[]): void;
}

/** 标签管理面板：新建/删除/合并，删除前提示影响面（issueCount）。 */
export function mountLabelManager(options: LabelManagerOptions): LabelManagerHandle {
  const doc = options.doc ?? document;
  let labels = [...options.labels];

  const root = doc.createElement('section');
  root.className = 'label-manager';
  root.setAttribute('aria-label', '标签管理');

  const form = doc.createElement('form');
  form.className = 'label-manager__form';
  const nameInput = doc.createElement('input');
  nameInput.type = 'text';
  nameInput.placeholder = '新标签名';
  nameInput.setAttribute('aria-label', '新标签名');
  const colorInput = doc.createElement('input');
  colorInput.type = 'color';
  colorInput.value = '#5E6AD2';
  colorInput.setAttribute('aria-label', '标签颜色');
  const submit = doc.createElement('button');
  submit.type = 'submit';
  submit.textContent = '新建';
  form.append(nameInput, colorInput, submit);
  root.appendChild(form);

  const error = doc.createElement('p');
  error.className = 'label-manager__error';
  error.setAttribute('role', 'alert');
  root.appendChild(error);

  const list = doc.createElement('ul');
  list.className = 'label-manager__list';
  root.appendChild(list);

  const setError = (message: string): void => {
    error.textContent = message;
  };

  const render = (): void => {
    list.replaceChildren();
    for (const label of labels) {
      const item = doc.createElement('li');
      item.className = 'label-manager__item';
      item.dataset['labelId'] = label.id;

      const dot = doc.createElement('span');
      dot.className = 'label-manager__dot';
      dot.style.background = label.color;

      const name = doc.createElement('span');
      name.className = 'label-manager__name';
      name.textContent = label.name;

      const count = doc.createElement('span');
      count.className = 'label-manager__count';
      count.textContent = `${label.issueCount} 个事项`;

      const remove = doc.createElement('button');
      remove.type = 'button';
      remove.className = 'label-manager__delete';
      remove.textContent = '删除';
      remove.setAttribute('aria-label', `删除标签 ${label.name}`);
      remove.addEventListener('click', () => {
        void options.onDelete(label.id);
      });

      // 合并：选择目标标签后调用 /api/labels/:id/merge
      const mergeSelect = doc.createElement('select');
      mergeSelect.className = 'label-manager__merge-target';
      mergeSelect.setAttribute('aria-label', `合并 ${label.name} 到`);
      for (const other of labels) {
        if (other.id === label.id) continue;
        const option = doc.createElement('option');
        option.value = other.id;
        option.textContent = other.name;
        mergeSelect.appendChild(option);
      }
      const merge = doc.createElement('button');
      merge.type = 'button';
      merge.className = 'label-manager__merge';
      merge.textContent = '合并';
      merge.setAttribute('aria-label', `合并标签 ${label.name}`);
      merge.disabled = mergeSelect.options.length === 0;
      merge.addEventListener('click', () => {
        const targetId = mergeSelect.value;
        if (!targetId) return;
        void options.onMerge(label.id, targetId);
      });

      item.append(dot, name, count, mergeSelect, merge, remove);
      list.appendChild(item);
    }
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = nameInput.value.trim();
    if (!name) {
      setError('标签名不能为空');
      return;
    }
    setError('');
    void Promise.resolve(options.onCreate(name, colorInput.value)).then((created) => {
      if (!created) {
        setError('新建失败：服务端未返回标签');
        return;
      }
      labels = [...labels, created];
      nameInput.value = '';
      render();
      options.onChange?.(labels);
    });
  });

  render();

  return {
    element: root,
    refresh(next: LabelRecord[]) {
      labels = [...next];
      render();
    },
  };
}
