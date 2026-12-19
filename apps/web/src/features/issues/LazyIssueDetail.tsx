import { Suspense, createElement, lazy } from 'react';
import { ensureRouteStyle } from '../../lib/route-style.ts';
import type { IssueDetailProps } from './IssueDetail.tsx';

const IssueDetailChunk = lazy(() =>
  Promise.all([
    import('./IssueDetail.tsx'),
    ensureRouteStyle('issue-detail'),
    ensureRouteStyle('review'),
  ]).then(([module]) => ({ default: module.IssueDetail })),
);

/**
 * 事项详情含代码审查/测试报告/Diff 查看器，首次打开详情时才加载对应 chunk。
 * IssueListView 与 LinearPages 共用此入口，避免主包重新静态带入 review/*。
 */
export function IssueDetail(props: IssueDetailProps): JSX.Element {
  return createElement(
    Suspense,
    {
      fallback: createElement(
        'aside',
        {
          className: 'issue-detail',
          'data-testid': 'issue-detail-loading',
          role: 'status',
          'aria-live': 'polite',
        },
        '正在加载事项详情…',
      ),
    },
    createElement(IssueDetailChunk, props),
  );
}
