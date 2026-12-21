import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { Component } from 'react';
/**
 * 全局错误边界：渲染异常时显示可重试的兜底 UI，而不是整页白屏。
 * 注意：只捕获 React 渲染/生命周期错误；事件处理与异步 Promise 需由调用方 toast。
 */
export class ErrorBoundary extends Component {
    state = { error: null };
    static getDerivedStateFromError(error) {
        return { error };
    }
    componentDidCatch(error, info) {
        this.props.onError?.(error, info);
        // 生产环境应接错误上报；这里保留 console 以便浏览器堆栈可查。
        console.error('[daex] render error', error, info.componentStack);
    }
    reset = () => {
        this.setState({ error: null });
    };
    render() {
        if (!this.state.error)
            return this.props.children;
        if (this.props.fallback)
            return this.props.fallback(this.state.error, this.reset);
        return (_jsxs("div", { role: "alert", style: {
                margin: '48px auto',
                maxWidth: 560,
                padding: 24,
                border: '1px solid #3a3f4b',
                borderRadius: 12,
                color: '#e6e8ee',
                background: 'var(--panel, #fff)',
                fontFamily: 'system-ui, sans-serif',
            }, children: [_jsx("h2", { style: { margin: '0 0 8px', fontSize: 18 }, children: "\u9875\u9762\u6E32\u67D3\u5931\u8D25" }), _jsx("p", { style: { margin: '0 0 16px', color: '#9ba1ad', fontSize: 13 }, children: "\u5DF2\u6355\u83B7\u5F02\u5E38\uFF0C\u5176\u4ED6\u529F\u80FD\u4ECD\u53EF\u4F7F\u7528\u3002\u53EF\u4EE5\u91CD\u8BD5\uFF0C\u6216\u5237\u65B0\u9875\u9762\u3002" }), _jsx("pre", { style: {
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
                    }, children: this.state.error.message }), _jsx("button", { type: "button", onClick: this.reset, style: {
                        padding: '8px 14px',
                        border: '1px solid #5e6ad2',
                        borderRadius: 8,
                        background: '#5e6ad2',
                        color: '#fff',
                        cursor: 'pointer',
                    }, children: "\u91CD\u8BD5" })] }));
    }
}
//# sourceMappingURL=error-boundary.js.map