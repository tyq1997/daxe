/**
 * 优先级 DOM 渲染与快捷键绑定（.ts 便于 Node 单测直接加载；.tsx 入口再导出）。
 */

import { PRIORITY_META, PRIORITY_ORDER, priorityFromEvent } from './priority-model.ts';
import type { IssuePriority } from '../labels/types.ts';

function renderPriorityIcon(priority: IssuePriority, doc: Document): HTMLElement {
  const { icon, color } = PRIORITY_META[priority];
  const mark = doc.createElement('span');
  mark.className = `priority-icon priority-icon--${icon} priority-icon--${priority}`;
  mark.setAttribute('aria-hidden', 'true');
  if (icon === 'alert') {
    mark.style.backgroundColor = color;
    mark.textContent = '!';
  } else {
    mark.style.color = color;
    mark.append(doc.createElement('i'), doc.createElement('i'), doc.createElement('i'));
  }
  return mark;
}

/** 优先级徽标：图标 + 文案 + 语义色。 */
export function renderPriorityBadge(
  priority: IssuePriority,
  doc: Document = document,
): HTMLElement {
  const meta = PRIORITY_META[priority];
  const badge = doc.createElement('span');
  badge.className = `priority-badge priority-badge--${priority}`;
  badge.dataset['priority'] = priority;
  badge.title = meta.shortcut ? `${meta.label}（快捷键 ${meta.shortcut}）` : meta.label;
  badge.setAttribute('aria-label', meta.label);
  badge.style.color = meta.color;

  badge.appendChild(renderPriorityIcon(priority, doc));

  const label = doc.createElement('span');
  label.className = 'priority-badge__label';
  label.textContent = meta.label;
  badge.appendChild(label);
  return badge;
}

/** 优先级菜单（列表与详情共用）：当前项 aria-checked=true。 */
export function renderPriorityMenu(
  value: IssuePriority,
  onSelect: (priority: IssuePriority) => void,
  doc: Document = document,
): HTMLElement {
  const menu = doc.createElement('div');
  menu.className = 'priority-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '设置优先级');

  for (const priority of PRIORITY_ORDER) {
    const meta = PRIORITY_META[priority];
    const item = doc.createElement('button');
    item.type = 'button';
    item.className = `priority-menu__item${priority === value ? ' is-active' : ''}`;
    item.setAttribute('role', 'menuitemradio');
    item.setAttribute('aria-checked', String(priority === value));
    item.dataset['priority'] = priority;
    item.addEventListener('click', () => onSelect(priority));

    item.appendChild(renderPriorityIcon(priority, doc));

    const label = doc.createElement('span');
    label.className = 'priority-menu__label';
    label.textContent = meta.label;
    item.appendChild(label);

    if (priority === value) {
      const current = doc.createElement('span');
      current.className = 'priority-menu__current';
      current.setAttribute('aria-hidden', 'true');
      current.textContent = '✓';
      item.appendChild(current);
    }
    const kbd = doc.createElement('kbd');
    kbd.className = 'priority-menu__kbd';
    kbd.textContent = meta.shortcut ?? '0';
    item.appendChild(kbd);
    menu.appendChild(item);
  }
  return menu;
}

/** 绑定 1–4 / 0：返回解绑函数；列表与详情挂同一个 binder。 */
export function bindPriorityShortcuts(
  onPriority: (priority: IssuePriority) => void,
  doc: Document = document,
): () => void {
  const handler = (event: KeyboardEvent): void => {
    const priority = priorityFromEvent({
      key: event.key,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      target: event.target,
      isComposing: event.isComposing,
    });
    if (!priority) return;
    event.preventDefault();
    onPriority(priority);
  };
  doc.addEventListener('keydown', handler);
  return () => doc.removeEventListener('keydown', handler);
}
