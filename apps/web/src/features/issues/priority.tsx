/**
 * 优先级 UI（React）：徽标、菜单与 1–4 快捷键 hook。
 *
 * 纯模型/事件解析在 `priority-model.ts`；列表与详情都从这里取组件，保证行为一致。
 */

import { useCallback, useEffect } from 'react';
import { PRIORITY_META, PRIORITY_ORDER, priorityFromEvent } from './priority-model.ts';
import type { IssuePriority } from '../labels/types.ts';

export {
  PRIORITY_META,
  PRIORITY_ORDER,
  isTypingTarget,
  priorityFromEvent,
  priorityFromKey,
  type PriorityMeta,
} from './priority-model.ts';

function PriorityIcon({ priority }: { priority: IssuePriority }): JSX.Element {
  const { icon, color } = PRIORITY_META[priority];
  return (
    <span className={`priority-icon priority-icon--${icon} priority-icon--${priority}`}
      aria-hidden="true" style={icon === 'alert' ? { backgroundColor: color } : { color }}>
      {icon === 'alert' ? '!' : <><i /><i /><i /></>}
    </span>
  );
}

/** 优先级徽标：图标 + 文案 + 语义色。 */
export function PriorityBadge({ priority }: { priority: IssuePriority }): JSX.Element {
  const meta = PRIORITY_META[priority];
  return (
    <span
      className={`priority-badge priority-badge--${priority}`}
      data-priority={priority}
      title={meta.shortcut ? `${meta.label}（快捷键 ${meta.shortcut}）` : meta.label}
      aria-label={meta.label}
      style={{ color: meta.color }}
    >
      <PriorityIcon priority={priority} />
      <span className="priority-badge__label">{meta.label}</span>
    </span>
  );
}

/** 优先级下拉菜单：当前项 aria-checked=true，点击回调由调用方落库。 */
export function PriorityMenu({
  value,
  onSelect,
  compact = true,
}: {
  value: IssuePriority;
  onSelect: (priority: IssuePriority) => void;
  compact?: boolean;
}): JSX.Element {
  return (
    <div
      className={`priority-menu${compact ? ' priority-menu--compact' : ''}`}
      role="menu"
      aria-label="设置优先级"
    >
      {PRIORITY_ORDER.map((priority) => {
        const meta = PRIORITY_META[priority];
        return (
          <button
            key={priority}
            type="button"
            role="menuitemradio"
            aria-checked={priority === value}
            data-priority={priority}
            className={`priority-menu__item${priority === value ? ' is-active' : ''}`}
            onClick={() => onSelect(priority)}
            title={meta.shortcut ? `${meta.label}（${meta.shortcut}）` : meta.label}
          >
            <PriorityIcon priority={priority} />
            {!compact && <span className="priority-menu__label">{meta.label}</span>}
            {priority === value && <span className="priority-menu__current" aria-hidden="true">✓</span>}
            <kbd className="priority-menu__kbd">{meta.shortcut ?? '0'}</kbd>
          </button>
        );
      })}
    </div>
  );
}

/**
 * 列表与详情都挂这个 hook：1–4 设优先级、0 清空。
 * onPriority 里发 PATCH（带 version），失败由调用方回滚/提示。
 */
export function usePriorityShortcuts(
  onPriority: (priority: IssuePriority) => void,
  options: { enabled?: boolean } = {},
): void {
  const enabled = options.enabled ?? true;
  const handler = useCallback(
    (event: KeyboardEvent) => {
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
    },
    [onPriority],
  );

  useEffect(() => {
    if (!enabled) return;
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [enabled, handler]);
}
