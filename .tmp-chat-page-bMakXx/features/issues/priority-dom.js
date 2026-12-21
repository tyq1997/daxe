/**
 * 优先级 DOM 渲染与快捷键绑定（.ts 便于 Node 单测直接加载；.tsx 入口再导出）。
 */
import { PRIORITY_META, PRIORITY_ORDER, priorityFromEvent } from "./priority-model.js";
/** 优先级徽标：图标 + 文案 + 语义色。 */
export function renderPriorityBadge(priority, doc = document) {
    const meta = PRIORITY_META[priority];
    const badge = doc.createElement('span');
    badge.className = `priority-badge priority-badge--${priority}`;
    badge.dataset['priority'] = priority;
    badge.title = meta.shortcut ? `${meta.label}（快捷键 ${meta.shortcut}）` : meta.label;
    badge.setAttribute('aria-label', meta.label);
    badge.style.color = meta.color;
    const icon = doc.createElement('span');
    icon.className = 'priority-badge__icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = meta.icon;
    badge.appendChild(icon);
    const label = doc.createElement('span');
    label.className = 'priority-badge__label';
    label.textContent = meta.label;
    badge.appendChild(label);
    return badge;
}
/** 优先级菜单（列表与详情共用）：当前项 aria-checked=true。 */
export function renderPriorityMenu(value, onSelect, doc = document) {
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
        const icon = doc.createElement('span');
        icon.className = 'priority-menu__icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = meta.icon;
        icon.style.color = meta.color;
        item.appendChild(icon);
        const label = doc.createElement('span');
        label.className = 'priority-menu__label';
        label.textContent = meta.label;
        item.appendChild(label);
        if (meta.shortcut) {
            const kbd = doc.createElement('kbd');
            kbd.className = 'priority-menu__kbd';
            kbd.textContent = meta.shortcut;
            item.appendChild(kbd);
        }
        menu.appendChild(item);
    }
    return menu;
}
/** 绑定 1–4 / 0：返回解绑函数；列表与详情挂同一个 binder。 */
export function bindPriorityShortcuts(onPriority, doc = document) {
    const handler = (event) => {
        const priority = priorityFromEvent({
            key: event.key,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            shiftKey: event.shiftKey,
            target: event.target,
            isComposing: event.isComposing,
        });
        if (!priority)
            return;
        event.preventDefault();
        onPriority(priority);
    };
    doc.addEventListener('keydown', handler);
    return () => doc.removeEventListener('keydown', handler);
}
//# sourceMappingURL=priority-dom.js.map