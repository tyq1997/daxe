import { createElement, lazy, Suspense } from 'react';
import type { IssueBoardViewProps } from './IssueBoardView.tsx';

/**
 * 看板仅在用户切到「看板视图」时才渲染；dnd-kit 等拖拽依赖随之按需加载，
 * 列表首屏不再同步下载约 60 KB 的看板/拖拽代码。
 */
const Board = lazy(() =>
  import('./IssueBoardView.tsx').then((module) => ({ default: module.IssueBoardView })),
);

export function LazyIssueBoardView(props: IssueBoardViewProps): JSX.Element {
  return createElement(
    Suspense,
    {
      fallback: createElement(
        'div',
        {
          className: 'route-lazy-state',
          role: 'status',
          'data-route-lazy-state': 'loading',
        },
        '正在加载看板…',
      ),
    },
    createElement(Board, props),
  );
}
