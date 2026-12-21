import { useEffect, useRef } from 'react';
/** 输入框/可编辑区域不触发单键快捷键（Cmd/Ctrl+K 仍可用）。 */
export function isEditableTarget(target) {
    if (!target || typeof target !== 'object')
        return false;
    const element = target;
    const tag = element.tagName?.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || element.isContentEditable === true || element.getAttribute?.('role') === 'textbox';
}
/** 纯函数：单键/组合键 → 动作；供 hook 与单测共用。 */
export function resolveHotkey(key, options = {}) {
    const editable = options.targetEditable === true;
    if ((options.metaKey || options.ctrlKey) && key.toLowerCase() === 'k')
        return 'palette';
    if ((options.metaKey || options.ctrlKey) && key === 'Enter')
        return 'save';
    if (editable)
        return null;
    if (options.pendingG) {
        const lower = key.toLowerCase();
        if (lower === 'i')
            return 'inbox';
        if (lower === 'p')
            return 'projects';
        if (lower === 'a')
            return 'agents';
    }
    if (key === '?')
        return 'help';
    if (key === 'c' || key === 'C')
        return 'new-issue';
    if (key === '/')
        return 'search';
    if (key === 'j' || key === 'J')
        return 'next';
    if (key === 'k' || key === 'K')
        return 'previous';
    if (key === 'x' || key === 'X')
        return 'select';
    return null;
}
/** 全局快捷键：单键在输入框内不触发；G 序列 1s 内有效。 */
export function useHotkeys(handlers, enabled = true) {
    const pendingG = useRef(null);
    const ref = useRef(handlers);
    ref.current = handlers;
    useEffect(() => {
        if (!enabled)
            return;
        const onKey = (event) => {
            const editable = isEditableTarget(event.target);
            if (event.key.toLowerCase() === 'g' && !editable && !event.metaKey && !event.ctrlKey) {
                pendingG.current = Date.now();
                return;
            }
            const pending = pendingG.current !== null && Date.now() - pendingG.current < 1_000;
            if (pending)
                pendingG.current = null;
            const action = resolveHotkey(event.key, {
                metaKey: event.metaKey,
                ctrlKey: event.ctrlKey,
                targetEditable: editable,
                pendingG: pending,
            });
            if (!action)
                return;
            if (action === 'palette' || action === 'help' || action === 'save')
                event.preventDefault();
            const handler = {
                palette: ref.current.palette,
                'new-issue': ref.current.newIssue,
                search: ref.current.search,
                help: ref.current.help,
                inbox: ref.current.inbox,
                projects: ref.current.projects,
                agents: ref.current.agents,
                next: ref.current.next,
                previous: ref.current.previous,
                select: ref.current.select,
                save: ref.current.save,
            }[action];
            handler?.();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [enabled]);
}
//# sourceMappingURL=use-hotkeys.js.map