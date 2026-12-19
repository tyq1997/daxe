import { createElement, type ReactElement } from 'react';

export interface EmptyStateProps {
  title?: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
  /** 重置演示数据（二次确认由调用方负责）。 */
  onReset?: () => void;
  /** 插画风格：列表为空 / 无搜索结果 / 首次启动。 */
  kind?: 'first-run' | 'no-results' | 'empty';
}

/** 空态插画 + 行动按钮（TAN-9868 交付物之一；纯 SVG，不依赖图片资源）。 */
export function EmptyState({
  title,
  description,
  actionLabel,
  onAction,
  onReset,
  kind = 'empty',
}: EmptyStateProps): ReactElement {
  const copy = {
    'first-run': {
      title: title ?? '还没有任何事项',
      description:
        description ?? '点击“新建事项”创建你的第一个事项，开始安排工作。',
      action: actionLabel ?? '新建事项',
    },
    'no-results': {
      title: title ?? '没有匹配的事项',
      description: description ?? '试试清空筛选，或换一个关键词。',
      action: actionLabel ?? '清空筛选',
    },
    empty: {
      title: title ?? '这里还是空的',
      description: description ?? '创建第一条记录后就会出现在这里。',
      action: actionLabel ?? '新建',
    },
  }[kind];

  return createElement(
    'div',
    { className: `empty-state empty-state--${kind}`, 'data-testid': 'empty-state' },
    createElement(
      'svg',
      {
        className: 'empty-state__art',
        viewBox: '0 0 160 120',
        role: 'img',
        'aria-label': '空态插画',
      },
      createElement('ellipse', { cx: '80', cy: '104', rx: '54', ry: '8', fill: 'currentColor', opacity: '0.12' }),
      createElement('rect', {
        x: '34',
        y: '28',
        width: '92',
        height: '62',
        rx: '10',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2',
        opacity: '0.55',
      }),
      createElement('line', { x1: '46', y1: '46', x2: '104', y2: '46', stroke: 'currentColor', 'stroke-width': '2', opacity: '0.35' }),
      createElement('line', { x1: '46', y1: '60', x2: '92', y2: '60', stroke: 'currentColor', 'stroke-width': '2', opacity: '0.25' }),
      createElement('line', { x1: '46', y1: '74', x2: '78', y2: '74', stroke: 'currentColor', 'stroke-width': '2', opacity: '0.2' }),
      createElement('circle', { cx: '118', cy: '34', r: '10', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', opacity: '0.4' }),
      createElement('path', { d: 'M113 34h10M118 29v10', stroke: 'currentColor', 'stroke-width': '2', opacity: '0.5' }),
    ),
    createElement('h3', { className: 'empty-state__title' }, copy.title),
    createElement('p', { className: 'empty-state__desc' }, copy.description),
    onAction
      ? createElement(
          'button',
          { type: 'button', className: 'empty-state__action', 'data-testid': 'empty-action', onClick: onAction },
          copy.action,
        )
      : null,
    onReset
      ? createElement(
          'button',
          {
            type: 'button',
            className: 'empty-state__action empty-state__action--secondary',
            'data-testid': 'empty-reset-demo',
            onClick: onReset,
          },
          '重置演示数据',
        )
      : null,
  );
}