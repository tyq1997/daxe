import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** Issue 评论线程（TAN-9833）：@提及高亮、编辑保留 editedAt。 */
import { useEffect, useState } from 'react';
import { createCommentsApi } from "./api.js";
function highlight(body) {
    const parts = [];
    let last = 0;
    for (const match of body.matchAll(/@([A-Za-z0-9._-]+)/g)) {
        if (match.index > last)
            parts.push(body.slice(last, match.index));
        parts.push({ mention: match[0] });
        last = match.index + match[0].length;
    }
    if (last < body.length)
        parts.push(body.slice(last));
    return parts;
}
export function CommentThread({ issueId, api: apiProp, }) {
    const api = apiProp ?? createCommentsApi();
    const [comments, setComments] = useState([]);
    const [draft, setDraft] = useState('');
    const [editing, setEditing] = useState(null);
    const [editDraft, setEditDraft] = useState('');
    const [error, setError] = useState('');
    const [subscribed, setSubscribed] = useState(null);
    useEffect(() => {
        void api
            .list(issueId)
            .then(setComments)
            .catch((cause) => setError(cause instanceof Error ? cause.message : '加载评论失败'));
    }, [api, issueId]);
    useEffect(() => {
        let cancelled = false;
        setSubscribed(null);
        void api
            .status(issueId)
            .then((value) => { if (!cancelled)
            setSubscribed(value); })
            .catch((cause) => {
            if (!cancelled)
                setError(cause instanceof Error ? cause.message : '订阅状态加载失败');
        });
        return () => { cancelled = true; };
    }, [api, issueId]);
    const toggleSubscription = async () => {
        try {
            if (subscribed) {
                await api.unsubscribe(issueId);
                setSubscribed(false);
            }
            else {
                await api.subscribe(issueId);
                setSubscribed(true);
            }
            setError('');
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '订阅操作失败');
        }
    };
    const submit = async () => {
        const body = draft.trim();
        if (!body)
            return;
        setDraft('');
        try {
            const created = await api.create(issueId, body);
            setComments((previous) => [...previous, created]);
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '发送失败');
        }
    };
    const saveEdit = async (id) => {
        const body = editDraft.trim();
        if (!body)
            return;
        try {
            const updated = await api.edit(id, body);
            setComments((previous) => previous.map((item) => (item.id === id ? updated : item)));
            setEditing(null);
            setEditDraft('');
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '编辑失败');
        }
    };
    return (_jsxs("section", { className: "comment-thread", "data-testid": "comment-thread", children: [_jsxs("div", { className: "comment-thread__head", children: [_jsx("span", { children: "\u8BC4\u8BBA" }), _jsx("button", { type: "button", "data-testid": "subscription-toggle", "aria-pressed": subscribed === true, disabled: subscribed === null, onClick: () => void toggleSubscription(), children: subscribed === null ? '订阅状态…' : subscribed ? '已订阅' : '订阅' })] }), comments.map((comment) => (_jsxs("article", { className: "comment", "data-testid": `comment-${comment.id}`, children: [_jsxs("header", { children: [_jsx("strong", { children: comment.authorId }), comment.editedAt && _jsx("span", { className: "comment__edited", children: "\u5DF2\u7F16\u8F91" })] }), editing === comment.id ? (_jsxs("div", { children: [_jsx("textarea", { value: editDraft, "aria-label": "\u7F16\u8F91\u8BC4\u8BBA", onChange: (event) => setEditDraft(event.target.value) }), _jsx("button", { type: "button", onClick: () => void saveEdit(comment.id), children: "\u4FDD\u5B58" }), _jsx("button", { type: "button", onClick: () => setEditing(null), children: "\u53D6\u6D88" })] })) : (_jsx("p", { children: highlight(comment.body).map((part, index) => typeof part === 'string' ? (_jsx("span", { children: part }, index)) : (_jsx("mark", { className: "mention", children: part.mention }, index))) })), _jsx("button", { type: "button", onClick: () => {
                            setEditing(comment.id);
                            setEditDraft(comment.body);
                        }, children: "\u7F16\u8F91" })] }, comment.id))), _jsxs("div", { className: "comment-thread__composer", children: [_jsx("textarea", { value: draft, "aria-label": "\u5199\u8BC4\u8BBA\uFF08\u652F\u6301 @\u63D0\u53CA\uFF09", placeholder: "\u5199\u8BC4\u8BBA\u2026 \u7528 @name \u63D0\u53CA", onChange: (event) => setDraft(event.target.value) }), _jsx("button", { type: "button", onClick: () => void submit(), disabled: !draft.trim(), children: "\u53D1\u9001" })] }), error && (_jsx("p", { role: "alert", className: "comment-thread__error", children: error }))] }));
}
//# sourceMappingURL=CommentThread.js.map