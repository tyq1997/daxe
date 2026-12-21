import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { Fragment, useEffect, useRef, useState } from 'react';
import { renderMarkdown } from "./markdown.js";
import { ToolCard } from "./ToolCard.js";
/** 消息列表：Markdown 渲染、工具卡片、流式光标、滚动跟随与「回到底部」。 */
export function MessageList({ messages, onRetry, references }) {
    const scrollRef = useRef(null);
    const [follow, setFollow] = useState(true);
    const [copiedId, setCopiedId] = useState(null);
    useEffect(() => {
        if (!follow)
            return;
        const element = scrollRef.current;
        if (element)
            element.scrollTop = element.scrollHeight;
    }, [messages, follow]);
    const handleScroll = () => {
        const element = scrollRef.current;
        if (!element)
            return;
        const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
        setFollow(atBottom);
    };
    const copy = async (message) => {
        try {
            await navigator.clipboard?.writeText(message.content);
            setCopiedId(message.id);
            setTimeout(() => setCopiedId((current) => (current === message.id ? null : current)), 1200);
        }
        catch {
            /* 剪贴板不可用时静默 */
        }
    };
    return (_jsxs("div", { className: "message-list", children: [_jsx("div", { className: "message-list__scroll", ref: scrollRef, onScroll: handleScroll, "data-follow": follow, role: "log", "aria-live": "polite", children: messages.map((message, index) => {
                    const day = new Date(message.createdAt).toLocaleDateString('zh-CN');
                    const previous = index > 0 ? new Date(messages[index - 1].createdAt).toLocaleDateString('zh-CN') : null;
                    const showDate = day !== previous;
                    return (_jsxs(Fragment, { children: [showDate ? _jsx("div", { className: "message-date-sep", "data-testid": "message-date-sep", children: day }) : null, _jsx("article", { className: `chat-message chat-message--${message.role} is-${message.status}`, "data-message-id": message.id, "data-status": message.status, children: message.role === 'tool' && message.tool ? (_jsx(ToolCard, { tool: message.tool })) : (_jsxs(_Fragment, { children: [_jsxs("div", { className: "chat-message__body", children: [renderMarkdown(message.content), message.status === 'streaming' && (_jsx("span", { className: "streaming-cursor", "aria-label": "\u751F\u6210\u4E2D", children: "\u258D" }))] }), message.role === 'assistant' && references && references.length > 0 && (_jsx("div", { className: "chat-message__citations", "data-testid": "message-citations", children: references.map((reference, index) => (_jsxs("span", { className: "chat-citation", children: ["[", index + 1, "] ", reference.title, reference.citation ? _jsx("code", { children: reference.citation }) : null] }, `${reference.title}-${reference.citation}`))) })), message.status === 'canceled' && (_jsx("p", { className: "chat-message__notice", children: "\u5DF2\u505C\u6B62\u751F\u6210" })), message.status === 'error' && (_jsx("p", { className: "chat-message__error", children: message.error ?? '生成失败' })), _jsxs("div", { className: "chat-message__actions", children: [_jsx("button", { type: "button", onClick: () => void copy(message), children: copiedId === message.id ? '已复制' : '复制' }), (message.status === 'error' || message.status === 'canceled') && onRetry && (_jsx("button", { type: "button", onClick: () => onRetry(message.id), children: "\u91CD\u8BD5" }))] })] })) })] }, message.id));
                }) }), !follow && (_jsx("button", { type: "button", className: "back-to-bottom", onClick: () => {
                    setFollow(true);
                    const element = scrollRef.current;
                    if (element)
                        element.scrollTop = element.scrollHeight;
                }, children: "\u56DE\u5230\u5E95\u90E8" }))] }));
}
//# sourceMappingURL=MessageList.js.map