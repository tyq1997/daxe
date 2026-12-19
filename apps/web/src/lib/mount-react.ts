import { createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ErrorBoundary } from '../components/error-boundary.tsx';
import { appendErrorLog } from './error-log.ts';

/**
 * 统一的 React 挂载入口：所有 React 岛都必须走这里。
 * 任一岛渲染异常都会被 ErrorBoundary 接住并写入本地错误日志，而不是白屏。
 */
export function mountReact(rootElement: HTMLElement, element: ReactElement): Root {
  const root = createRoot(rootElement);
  renderReact(root, element);
  return root;
}

/** Reconcile an existing island without replacing its error boundary. */
export function renderReact(root: Root, element: ReactElement): void {
  root.render(
    createElement(ErrorBoundary, {
      onError: (error: Error) => {
        try {
          appendErrorLog(globalThis.localStorage, {
            kind: 'error',
            message: error.message,
            ...(error.stack ? { stack: error.stack } : {}),
            at: new Date().toISOString(),
          });
        } catch {
          // 隐私模式下 localStorage 不可用：忽略日志，不影响兜底 UI
        }
      },
      children: element,
    }),
  );
}
