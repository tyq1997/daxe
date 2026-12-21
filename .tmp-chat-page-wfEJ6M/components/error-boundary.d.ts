import { Component, type ErrorInfo, type ReactNode } from 'react';
export interface ErrorBoundaryProps {
    children: ReactNode;
    fallback?: (error: Error, reset: () => void) => ReactNode;
    onError?: (error: Error, info: ErrorInfo) => void;
}
interface ErrorBoundaryState {
    error: Error | null;
}
/**
 * 全局错误边界：渲染异常时显示可重试的兜底 UI，而不是整页白屏。
 * 注意：只捕获 React 渲染/生命周期错误；事件处理与异步 Promise 需由调用方 toast。
 */
export declare class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
    state: ErrorBoundaryState;
    static getDerivedStateFromError(error: Error): ErrorBoundaryState;
    componentDidCatch(error: Error, info: ErrorInfo): void;
    private reset;
    render(): ReactNode;
}
export {};
