import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** 工具调用卡片：名称 + 参数 + 结果/错误，默认折叠长内容。 */
export function ToolCard({ tool }) {
    const ok = tool.ok !== false;
    return (_jsxs("div", { className: `tool-card ${ok ? 'is-ok' : 'is-error'}`, "data-call-id": tool.callId, children: [_jsxs("div", { className: "tool-card__head", children: [_jsx("span", { className: "tool-card__name", children: tool.name }), _jsx("span", { className: "tool-card__status", children: ok ? '完成' : '失败' })] }), tool.arguments !== undefined && (_jsx("pre", { className: "tool-card__args", children: stringify(tool.arguments) })), tool.error ? (_jsx("p", { className: "tool-card__error", children: tool.error })) : tool.result !== undefined ? (_jsx("pre", { className: "tool-card__result", children: stringify(tool.result) })) : null] }));
}
function stringify(value) {
    if (typeof value === 'string')
        return value;
    try {
        return JSON.stringify(value, null, 2);
    }
    catch {
        return String(value);
    }
}
//# sourceMappingURL=ToolCard.js.map