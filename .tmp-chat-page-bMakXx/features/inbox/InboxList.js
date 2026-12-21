import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** 未读 Inbox（TAN-9833）：@提及/评论通知，已读后刷新消失。 */
import { useEffect, useState } from 'react';
import { createInboxApi } from "./api.js";
export function InboxList({ api: apiProp }) {
    const api = apiProp ?? createInboxApi();
    const [items, setItems] = useState([]);
    const [unread, setUnread] = useState(0);
    const [error, setError] = useState('');
    const reload = async () => {
        try {
            const next = await api.list();
            setItems(next);
            setUnread(next.filter((item) => item.unread === 1).length);
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '加载收件箱失败');
        }
    };
    useEffect(() => {
        void reload();
    }, [api]);
    const read = async (id) => {
        await api.markRead(id);
        await reload();
    };
    return (_jsxs("section", { className: "inbox", "data-testid": "inbox", children: [_jsxs("header", { className: "inbox__header", children: [_jsx("h2", { children: "\u6536\u4EF6\u7BB1" }), _jsxs("span", { className: "inbox__unread", "data-testid": "inbox-unread", children: [unread, " \u672A\u8BFB"] }), _jsx("button", { type: "button", onClick: () => void api.markAllRead().then(reload), children: "\u5168\u90E8\u5DF2\u8BFB" })] }), items.length === 0 && _jsx("p", { className: "inbox__empty", children: "\u6CA1\u6709\u6D88\u606F" }), _jsx("ul", { children: items.map((item) => (_jsxs("li", { className: item.unread === 1 ? 'inbox__item is-unread' : 'inbox__item', "data-testid": `inbox-item-${item.id}`, children: [_jsx("span", { className: "inbox__kind", children: item.kind === 'mention' ? '@ 提及' : '评论' }), _jsx("span", { className: "inbox__issue", children: item.issueId }), item.unread === 1 ? (_jsx("button", { type: "button", onClick: () => void read(item.id), children: "\u6807\u8BB0\u5DF2\u8BFB" })) : (_jsx("span", { className: "inbox__read", children: "\u5DF2\u8BFB" }))] }, item.id))) }), error && (_jsx("p", { role: "alert", className: "inbox__error", children: error }))] }));
}
//# sourceMappingURL=InboxList.js.map