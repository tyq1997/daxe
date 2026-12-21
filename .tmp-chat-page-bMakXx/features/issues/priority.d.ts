/**
 * 优先级 UI（React）：徽标、菜单与 1–4 快捷键 hook。
 *
 * 纯模型/事件解析在 `priority-model.ts`；列表与详情都从这里取组件，保证行为一致。
 */
import type { IssuePriority } from '../labels/types.ts';
export { PRIORITY_META, PRIORITY_ORDER, isTypingTarget, priorityFromEvent, priorityFromKey, type PriorityMeta, } from './priority-model.ts';
/** 优先级徽标：图标 + 文案 + 语义色。 */
export declare function PriorityBadge({ priority }: {
    priority: IssuePriority;
}): JSX.Element;
/** 优先级下拉菜单：当前项 aria-checked=true，点击回调由调用方落库。 */
export declare function PriorityMenu({ value, onSelect, compact, }: {
    value: IssuePriority;
    onSelect: (priority: IssuePriority) => void;
    compact?: boolean;
}): JSX.Element;
/**
 * 列表与详情都挂这个 hook：1–4 设优先级、0 清空。
 * onPriority 里发 PATCH（带 version），失败由调用方回滚/提示。
 */
export declare function usePriorityShortcuts(onPriority: (priority: IssuePriority) => void, options?: {
    enabled?: boolean;
}): void;
