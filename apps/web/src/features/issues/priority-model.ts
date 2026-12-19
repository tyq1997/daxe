/**
 * 优先级模型（纯函数，无 DOM）：图标/颜色/快捷键规范与事件解析。
 *
 * DOM 渲染与快捷键绑定在 `priority.tsx`；拆开是为了让 Node 单测能直接导入（.tsx 不能被 node 类型剥离加载）。
 */

import { PRIORITY_LABEL, type IssuePriority } from './types.ts';

export interface PriorityMeta {
  key: IssuePriority;
  label: string;
  /** 卡片、列表和菜单共用同一图形。 */
  icon: 'alert' | 'bars' | 'dashes';
  color: string;
  /** 快捷键：1=urgent … 4=low；None 无快捷键（按 0 清除）。 */
  shortcut: string | null;
}

export const PRIORITY_META: Record<IssuePriority, PriorityMeta> = {
  urgent: { key: 'urgent', label: PRIORITY_LABEL.urgent, icon: 'alert', color: '#D44348', shortcut: '1' },
  high: { key: 'high', label: PRIORITY_LABEL.high, icon: 'bars', color: '#C0681E', shortcut: '2' },
  medium: { key: 'medium', label: PRIORITY_LABEL.medium, icon: 'bars', color: '#A8750A', shortcut: '3' },
  low: { key: 'low', label: PRIORITY_LABEL.low, icon: 'bars', color: '#5470B8', shortcut: '4' },
  none: { key: 'none', label: PRIORITY_LABEL.none, icon: 'dashes', color: '#7C8088', shortcut: null },
};

export const PRIORITY_ORDER: IssuePriority[] = ['urgent', 'high', 'medium', 'low', 'none'];

/** 快捷键 → 优先级；'0' 清空为 none，其它返回 null。 */
export function priorityFromKey(key: string): IssuePriority | null {
  if (key === '0') return 'none';
  const match = PRIORITY_ORDER.find((priority) => PRIORITY_META[priority].shortcut === key);
  return match ?? null;
}

/** 是否在输入类元素里（此时不应拦截数字键）。 */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as { tagName?: string; isContentEditable?: boolean };
  const tag = (element.tagName ?? '').toUpperCase();
  return (
    tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable === true
  );
}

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
export function priorityFromEvent(event: ShortcutEvent): IssuePriority | null {
  if (event.isComposing) return null;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
  if (isTypingTarget(event.target ?? null)) return null;
  return priorityFromKey(event.key);
}
