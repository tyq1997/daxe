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
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info);
    // 生产环境应接错误上报；这里保留 console 以便浏览器堆栈可查。
    console.error('[daex] render error', error, info.componentStack);
  }

  private reset = (): void => {
    this.setState({ error: null });
  };

  override render(): ReactNode {
    if (!this.state.error) return this.props.children;
    if (this.props.fallback) return this.props.fallback(this.state.error, this.reset);
    return (
      <div
        role="alert"
        style={{
          margin: '48px auto',
          maxWidth: 560,
          padding: 24,
          border: '1px solid #3a3f4b',
          borderRadius: 12,
          color: '#e6e8ee',
          background: 'var(--panel, #fff)',
          fontFamily: 'system-ui, sans-serif',
        }}
      >
        <h2 style={{ margin: '0 0 8px', fontSize: 18 }}>页面渲染失败</h2>
        <p style={{ margin: '0 0 16px', color: '#9ba1ad', fontSize: 13 }}>
          已捕获异常，其他功能仍可使用。可以重试，或刷新页面。
        </p>
        <pre
          style={{
            margin: '0 0 16px',
            padding: 12,
            maxHeight: 160,
            overflow: 'auto',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            fontSize: 12,
            color: '#ff9aa2',
            background: 'var(--bg, #f7f7fb)',
            borderRadius: 8,
          }}
        >
          {this.state.error.message}
        </pre>
        <button
          type="button"
          onClick={this.reset}
          style={{
            padding: '8px 14px',
            border: '1px solid #5e6ad2',
            borderRadius: 8,
            background: '#5e6ad2',
            color: '#fff',
            cursor: 'pointer',
          }}
        >
          重试
        </button>
      </div>
    );
  }
}
