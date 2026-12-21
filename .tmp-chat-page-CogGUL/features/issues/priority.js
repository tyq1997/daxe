import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * 优先级 UI（React）：徽标、菜单与 1–4 快捷键 hook。
 *
 * 纯模型/事件解析在 `priority-model.ts`；列表与详情都从这里取组件，保证行为一致。
 */
import { useCallback, useEffect } from 'react';
import { PRIORITY_META, PRIORITY_ORDER, priorityFromEvent } from "./priority-model.js";
export { PRIORITY_META, PRIORITY_ORDER, isTypingTarget, priorityFromEvent, priorityFromKey, } from "./priority-model.js";
/** 优先级徽标：图标 + 文案 + 语义色。 */
export function PriorityBadge({ priority }) {
    const meta = PRIORITY_META[priority];
    return (_jsxs("span", { className: `priority-badge priority-badge--${priority}`, "data-priority": priority, title: meta.shortcut ? `${meta.label}（快捷键 ${meta.shortcut}）` : meta.label, "aria-label": meta.label, style: { color: meta.color }, children: [_jsx("span", { className: "priority-badge__icon", "aria-hidden": "true", children: meta.icon }), _jsx("span", { className: "priority-badge__label", children: meta.label })] }));
}
/** 优先级下拉菜单：当前项 aria-checked=true，点击回调由调用方落库。 */
export function PriorityMenu({ value, onSelect, compact = true, }) {
    return (_jsx("div", { className: `priority-menu${compact ? ' priority-menu--compact' : ''}`, role: "menu", "aria-label": "\u8BBE\u7F6E\u4F18\u5148\u7EA7", children: PRIORITY_ORDER.map((priority) => {
            const meta = PRIORITY_META[priority];
            return (_jsxs("button", { type: "button", role: "menuitemradio", "aria-checked": priority === value, "data-priority": priority, className: `priority-menu__item${priority === value ? ' is-active' : ''}`, onClick: () => onSelect(priority), title: meta.shortcut ? `${meta.label}（${meta.shortcut}）` : meta.label, children: [_jsx("span", { className: "priority-menu__icon", "aria-hidden": "true", style: { color: meta.color }, children: meta.icon }), !compact && _jsx("span", { className: "priority-menu__label", children: meta.label }), meta.shortcut && _jsx("kbd", { className: "priority-menu__kbd", children: meta.shortcut })] }, priority));
        }) }));
}
/**
 * 列表与详情都挂这个 hook：1–4 设优先级、0 清空。
 * onPriority 里发 PATCH（带 version），失败由调用方回滚/提示。
 */
export function usePriorityShortcuts(onPriority, options = {}) {
    const enabled = options.enabled ?? true;
    const handler = useCallback((event) => {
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
    }, [onPriority]);
    useEffect(() => {
        if (!enabled)
            return;
        document.addEventListener('keydown', handler);
        return () => document.removeEventListener('keydown', handler);
    }, [enabled, handler]);
}
//# sourceMappingURL=priority.js.map