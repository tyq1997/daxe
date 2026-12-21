import { type ReactElement } from 'react';
import { type Root } from 'react-dom/client';
/**
 * 统一的 React 挂载入口：所有 React 岛都必须走这里。
 * 任一岛渲染异常都会被 ErrorBoundary 接住并写入本地错误日志，而不是白屏。
 */
export declare function mountReact(rootElement: HTMLElement, element: ReactElement): Root;
