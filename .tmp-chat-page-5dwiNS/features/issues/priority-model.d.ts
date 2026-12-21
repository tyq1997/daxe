/**
 * 优先级模型（纯函数，无 DOM）：图标/颜色/快捷键规范与事件解析。
 *
 * DOM 渲染与快捷键绑定在 `priority.tsx`；拆开是为了让 Node 单测能直接导入（.tsx 不能被 node 类型剥离加载）。
 */
import type { IssuePriority } from '../labels/types.ts';
export interface PriorityMeta {
    key: IssuePriority;
    label: string;
    /** 单字符图标（列表/详情一致，避免图片资源）。 */
    icon: string;
    color: string;
    /** 快捷键：1=urgent … 4=low；None 无快捷键（按 0 清除）。 */
    shortcut: string | null;
}
export declare const PRIORITY_META: Record<IssuePriority, PriorityMeta>;
export declare const PRIORITY_ORDER: IssuePriority[];
/** 快捷键 → 优先级；'0' 清空为 none，其它返回 null。 */
export declare function priorityFromKey(key: string): IssuePriority | null;
/** 是否在输入类元素里（此时不应拦截数字键）。 */
export declare function isTypingTarget(target: EventTarget | null): boolean;
export interface ShortcutEvent {
    key: string;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    target?: EventTarget | null;
    isComposing?: boolean;
}
/**
 * 解析键盘事件 → 目标优先级（不该处理时返回 null）。
 * 列表与详情都应把 keydown 交给这个函数，保证行为一致。
 */
export declare function priorityFromEvent(event: ShortcutEvent): IssuePriority | null;
