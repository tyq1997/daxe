import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useMemo, useRef, useState } from 'react';
import { filterLines } from "./runsModel.js";
const LEVELS = ['all', 'info', 'warn', 'error'];
/** 日志流：级别过滤、自动跟随、复制/下载、工具卡片折叠。 */
export function LogStream({ lines, tools = [], autoScroll = true }) {
    const [level, setLevel] = useState('all');
    const [follow, setFollow] = useState(autoScroll);
    const [copied, setCopied] = useState(false);
    const scrollRef = useRef(null);
    const visible = useMemo(() => filterLines(lines, level), [lines, level]);
    useEffect(() => {
        if (!follow)
            return;
        const element = scrollRef.current;
        if (element)
            element.scrollTop = element.scrollHeight;
    }, [visible, follow]);
    const text = () => visible.map((line) => `[${line.level}] ${line.text}`).join('\n');
    const copy = async () => {
        try {
            await navigator.clipboard?.writeText(text());
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
        }
        catch {
            /* 剪贴板不可用时忽略 */
        }
    };
    const download = () => {
        const blob = new Blob([text()], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'run.log';
        anchor.click();
        URL.revokeObjectURL(url);
    };
    return (_jsxs("section", { className: "log-stream", "aria-label": "\u8FD0\u884C\u65E5\u5FD7", children: [_jsxs("header", { className: "log-stream__bar", children: [_jsxs("label", { children: ["\u7EA7\u522B", _jsx("select", { value: level, onChange: (event) => setLevel(event.target.value), children: LEVELS.map((item) => (_jsx("option", { value: item, children: item }, item))) })] }), _jsx("button", { type: "button", onClick: () => setFollow((current) => !current), children: follow ? '停止跟随' : '跟随最新' }), _jsx("button", { type: "button", onClick: () => void copy(), children: copied ? '已复制' : '复制' }), _jsx("button", { type: "button", onClick: download, children: "\u4E0B\u8F7D" })] }), _jsxs("div", { className: "log-stream__scroll", ref: scrollRef, onScroll: () => {
                    const element = scrollRef.current;
                    if (!element)
                        return;
                    setFollow(element.scrollHeight - element.scrollTop - element.clientHeight < 24);
                }, role: "log", "aria-live": "polite", children: [visible.length === 0 && _jsx("p", { className: "log-stream__empty", children: "\u6682\u65E0\u65E5\u5FD7" }), visible.map((line) => (_jsxs("div", { className: `log-line log-line--${line.level}`, "data-level": line.level, children: [_jsx("span", { className: "log-line__seq", children: line.seq }), _jsx("span", { className: "log-line__text", children: line.text })] }, `${line.seq}-${line.text.slice(0, 12)}`)))] }), tools.length > 0 && (_jsx("div", { className: "tool-cards", children: tools.map((tool) => (_jsxs("details", { className: `tool-card tool-card--${tool.status}`, "data-call-id": tool.callId, children: [_jsxs("summary", { children: [_jsx("span", { className: "tool-card__name", children: tool.name }), _jsx("span", { className: "tool-card__status", children: tool.status }), tool.durationMs !== null && _jsxs("span", { className: "tool-card__duration", children: [tool.durationMs, "ms"] })] }), _jsxs("div", { className: "tool-card__body", children: [_jsx("p", { className: "tool-card__label", children: "\u5165\u53C2" }), _jsx("pre", { children: stringify(tool.input) }), _jsx("p", { className: "tool-card__label", children: "\u7ED3\u679C" }), _jsx("pre", { children: stringify(tool.output) })] })] }, tool.callId))) }))] }));
}
function stringify(value) {
    if (value === undefined)
        return '—';
    if (typeof value === 'string')
        return value;
    try {
        return JSON.stringify(value, null, 2);
    }
    catch {
        return String(value);
    }
}
//# sourceMappingURL=LogStream.js.map