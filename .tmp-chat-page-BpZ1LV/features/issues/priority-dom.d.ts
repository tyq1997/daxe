/**
 * 优先级 DOM 渲染与快捷键绑定（.ts 便于 Node 单测直接加载；.tsx 入口再导出）。
 */
import type { IssuePriority } from '../labels/types.ts';
/** 优先级徽标：图标 + 文案 + 语义色。 */
export declare function renderPriorityBadge(priority: IssuePriority, doc?: Document): HTMLElement;
/** 优先级菜单（列表与详情共用）：当前项 aria-checked=true。 */
export declare function renderPriorityMenu(value: IssuePriority, onSelect: (priority: IssuePriority) => void, doc?: Document): HTMLElement;
/** 绑定 1–4 / 0：返回解绑函数；列表与详情挂同一个 binder。 */
export declare function bindPriorityShortcuts(onPriority: (priority: IssuePriority) => void, doc?: Document): () => void;
