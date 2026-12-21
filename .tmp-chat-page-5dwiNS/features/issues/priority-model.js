/**
 * 优先级模型（纯函数，无 DOM）：图标/颜色/快捷键规范与事件解析。
 *
 * DOM 渲染与快捷键绑定在 `priority.tsx`；拆开是为了让 Node 单测能直接导入（.tsx 不能被 node 类型剥离加载）。
 */
export const PRIORITY_META = {
    urgent: { key: 'urgent', label: 'Urgent', icon: '⇈', color: '#EB5757', shortcut: '1' },
    high: { key: 'high', label: 'High', icon: '↑', color: '#F2994A', shortcut: '2' },
    medium: { key: 'medium', label: 'Medium', icon: '=', color: '#F2C94C', shortcut: '3' },
    low: { key: 'low', label: 'Low', icon: '↓', color: '#6B6B72', shortcut: '4' },
    none: { key: 'none', label: 'None', icon: '·', color: '#8A8F98', shortcut: null },
};
export const PRIORITY_ORDER = ['urgent', 'high', 'medium', 'low', 'none'];
/** 快捷键 → 优先级；'0' 清空为 none，其它返回 null。 */
export function priorityFromKey(key) {
    if (key === '0')
        return 'none';
    const match = PRIORITY_ORDER.find((priority) => PRIORITY_META[priority].shortcut === key);
    return match ?? null;
}
/** 是否在输入类元素里（此时不应拦截数字键）。 */
export function isTypingTarget(target) {
    if (!target || typeof target !== 'object')
        return false;
    const element = target;
    const tag = (element.tagName ?? '').toUpperCase();
    return (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable === true);
}
/**
 * 解析键盘事件 → 目标优先级（不该处理时返回 null）。
 * 列表与详情都应把 keydown 交给这个函数，保证行为一致。
 */
export function priorityFromEvent(event) {
    if (event.isComposing)
        return null;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
        return null;
    if (isTypingTarget(event.target ?? null))
        return null;
    return priorityFromKey(event.key);
}
//# sourceMappingURL=priority-model.js.map