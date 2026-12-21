import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** TAN-11006：团队主页文档与资源面板。 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError } from "../../lib/api.js";
import { createTeamResourcesApi, createWorkspaceApiClient, groupResources, resourceHref, resourceKindLabel, } from "./resources-api.js";
function messageOf(error) {
    if (error instanceof ApiError)
        return error.message;
    return error instanceof Error ? error.message : '操作失败';
}
export function useTeamResources(teamId) {
    const [items, setItems] = useState([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const api = useMemo(() => createTeamResourcesApi(createWorkspaceApiClient()), []);
    const reload = useCallback(async () => {
        if (!teamId) {
            setItems([]);
            setError('');
            return;
        }
        setLoading(true);
        setError('');
        try {
            setItems(await api.list(teamId));
        }
        catch (cause) {
            setError(messageOf(cause));
        }
        finally {
            setLoading(false);
        }
    }, [api, teamId]);
    useEffect(() => {
        void reload();
    }, [reload]);
    const add = useCallback(async (input) => {
        if (!teamId)
            throw new Error('请先选择团队');
        const item = await api.add(teamId, input);
        setItems((current) => [...current, item]);
        return item;
    }, [api, teamId]);
    const update = useCallback(async (resourceId, input) => {
        if (!teamId)
            throw new Error('请先选择团队');
        const item = await api.update(teamId, resourceId, input);
        setItems((current) => current.map((row) => (row.id === item.id ? item : row)));
        return item;
    }, [api, teamId]);
    const remove = useCallback(async (resourceId) => {
        if (!teamId)
            throw new Error('请先选择团队');
        await api.remove(teamId, resourceId);
        setItems((current) => current.filter((row) => row.id !== resourceId));
    }, [api, teamId]);
    const search = useCallback((query, limit = 20) => (teamId ? api.search(teamId, query, limit) : Promise.resolve([])), [api, teamId]);
    return { items, loading, error, reload, add, update, remove, search };
}
export function TeamResourcesPanel({ teamId, state }) {
    const [showAdd, setShowAdd] = useState(false);
    const [mode, setMode] = useState('kb');
    const [query, setQuery] = useState('');
    const [candidates, setCandidates] = useState([]);
    const [candidateLoading, setCandidateLoading] = useState(false);
    const [linkUrl, setLinkUrl] = useState('');
    const [linkTitle, setLinkTitle] = useState('');
    const [group, setGroup] = useState('资源');
    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState('');
    useEffect(() => {
        if (!showAdd || mode === 'link' || !teamId)
            return;
        let cancelled = false;
        setCandidateLoading(true);
        state
            .search(query, 20)
            .then((rows) => {
            if (!cancelled)
                setCandidates(rows);
        })
            .catch((cause) => {
            if (!cancelled)
                setActionError(messageOf(cause));
        })
            .finally(() => {
            if (!cancelled)
                setCandidateLoading(false);
        });
        return () => {
            cancelled = true;
        };
    }, [showAdd, mode, query, state.search, teamId]);
    const run = async (task) => {
        setBusy(true);
        setActionError('');
        try {
            await task();
        }
        catch (cause) {
            setActionError(messageOf(cause));
        }
        finally {
            setBusy(false);
        }
    };
    const addCandidate = (candidate) => {
        void run(async () => {
            await state.add({ kind: candidate.kind, refId: candidate.refId, group: group.trim() || '资源' });
            setShowAdd(false);
            setQuery('');
        });
    };
    const addLink = () => {
        void run(async () => {
            await state.add({
                kind: 'link',
                url: linkUrl.trim(),
                title: linkTitle.trim() || linkUrl.trim(),
                group: group.trim() || '资源',
            });
            setLinkUrl('');
            setLinkTitle('');
            setShowAdd(false);
        });
    };
    const move = (item, delta) => {
        const siblings = state.items
            .filter((row) => row.group === item.group)
            .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt));
        const index = siblings.findIndex((row) => row.id === item.id);
        const target = siblings[index + delta];
        if (!target)
            return;
        void run(async () => {
            await state.update(item.id, { sortOrder: target.sortOrder });
            await state.update(target.id, { sortOrder: item.sortOrder });
        });
    };
    const groups = groupResources(state.items);
    return (_jsxs("div", { className: "lw-resources-manager", children: [_jsxs("div", { className: "lw-resources-toolbar", children: [_jsxs("div", { children: [_jsx("h3", { children: "\u6587\u6863\u4E0E\u8D44\u6E90" }), _jsx("p", { className: "lw-section-hint", children: "\u77E5\u8BC6\u5E93\u6587\u6863\u3001\u9879\u76EE\u548C\u94FE\u63A5\u6309\u5206\u7EC4\u6574\u7406\uFF1B\u79FB\u9664\u5173\u8054\u4E0D\u4F1A\u5220\u9664\u6E90\u6587\u6863\u3002" })] }), _jsx("button", { className: "lw-primary", type: "button", onClick: () => setShowAdd((value) => !value), children: showAdd ? '收起' : '+ 添加资源' })] }), state.error && (_jsxs("div", { className: "lw-error lw-resources-error", children: [state.error, " ", _jsx("button", { type: "button", onClick: () => void state.reload(), children: "\u91CD\u8BD5" })] })), actionError && _jsx("div", { className: "lw-error lw-resources-error", children: actionError }), showAdd && (_jsxs("div", { className: "lw-resources-add", children: [_jsx("div", { className: "lw-resources-add__tabs", children: ['kb', 'project', 'link'].map((value) => (_jsxs("button", { type: "button", className: mode === value ? 'is-active' : '', onClick: () => setMode(value), children: ["\u6DFB\u52A0", resourceKindLabel(value)] }, value))) }), _jsxs("label", { className: "lw-resources-field", children: ["\u5206\u7EC4", _jsx("input", { value: group, onChange: (event) => setGroup(event.target.value), placeholder: "\u8D44\u6E90" })] }), mode === 'link' ? (_jsxs("div", { className: "lw-resources-link", children: [_jsx("input", { value: linkUrl, onChange: (event) => setLinkUrl(event.target.value), placeholder: "https://example.com/docs" }), _jsx("input", { value: linkTitle, onChange: (event) => setLinkTitle(event.target.value), placeholder: "\u663E\u793A\u6807\u9898\uFF08\u53EF\u9009\uFF09" }), _jsx("button", { type: "button", disabled: busy || !linkUrl.trim(), onClick: addLink, children: "\u6DFB\u52A0\u94FE\u63A5" })] })) : (_jsxs("div", { className: "lw-resources-candidates", children: [_jsx("input", { value: query, onChange: (event) => setQuery(event.target.value), placeholder: mode === 'kb' ? '搜索本团队授权文档…' : '搜索本团队项目…' }), candidateLoading && _jsx("div", { className: "lw-muted", children: "\u6B63\u5728\u67E5\u627E\u2026" }), !candidateLoading && candidates.length === 0 && (_jsxs("div", { className: "lw-muted", children: ["\u6CA1\u6709\u53EF\u6DFB\u52A0\u7684", mode === 'kb' ? '文档' : '项目', "\u3002"] })), candidates.map((candidate) => (_jsxs("div", { className: "lw-resources-candidate", children: [_jsx("span", { className: "lw-resources-candidate__kind", children: resourceKindLabel(candidate.kind) }), _jsxs("span", { className: "lw-resources-candidate__text", children: [_jsx("strong", { children: candidate.title }), _jsx("small", { children: candidate.subtitle })] }), _jsx("button", { type: "button", disabled: busy, onClick: () => addCandidate(candidate), children: "\u6DFB\u52A0" })] }, `${candidate.kind}:${candidate.refId}`)))] }))] })), state.loading ? (_jsx("div", { className: "lw-muted lw-resources-empty", children: "\u6B63\u5728\u52A0\u8F7D\u8D44\u6E90\u2026" })) : groups.length === 0 ? (_jsx("div", { className: "lw-resource-empty", children: "\u8FD8\u6CA1\u6709\u56E2\u961F\u8D44\u6E90\u3002\u6DFB\u52A0\u5DF2\u6709\u6587\u6863\u3001\u9879\u76EE\u6216\u94FE\u63A5\u540E\u4F1A\u51FA\u73B0\u5728\u8FD9\u91CC\u3002" })) : (groups.map((entry) => (_jsxs("section", { className: "lw-resources-group", children: [_jsxs("h4", { children: [entry.name, " ", _jsx("span", { children: entry.items.length })] }), entry.items.map((item) => {
                        const href = resourceHref(item);
                        const siblings = entry.items;
                        const index = siblings.findIndex((row) => row.id === item.id);
                        return (_jsxs("div", { className: `lw-res-row${item.broken ? ' is-broken' : ''}`, children: [_jsx("span", { className: "lw-res-row__icon", children: item.kind === 'kb' ? '▤' : item.kind === 'project' ? '▦' : '↗' }), _jsxs("span", { className: "lw-res-row__text", children: [href ? (_jsx("a", { href: href, children: item.title })) : (_jsx("strong", { children: item.title })), _jsxs("small", { children: [resourceKindLabel(item.kind), item.broken && _jsxs("span", { className: "lw-res-row__broken", children: [" \u00B7 \u65AD\u94FE\uFF1A", item.brokenReason ?? '来源不可用'] })] })] }), _jsx("input", { className: "lw-res-row__group", defaultValue: item.group, "aria-label": `${item.title} 的分组`, onBlur: (event) => {
                                        const next = event.target.value.trim() || '资源';
                                        if (next !== item.group)
                                            void run(() => state.update(item.id, { group: next }));
                                    } }, `${item.id}:${item.group}`), _jsxs("span", { className: "lw-res-row__actions", children: [_jsx("button", { type: "button", disabled: busy || index === 0, onClick: () => move(item, -1), "aria-label": "\u4E0A\u79FB", children: "\u2191" }), _jsx("button", { type: "button", disabled: busy || index === siblings.length - 1, onClick: () => move(item, 1), "aria-label": "\u4E0B\u79FB", children: "\u2193" }), _jsx("button", { type: "button", disabled: busy, onClick: () => void run(() => state.remove(item.id)), "aria-label": "\u79FB\u9664\u5173\u8054", children: "\u79FB\u9664" })] })] }, item.id));
                    })] }, entry.name))))] }));
}
export function TeamResourceGrid({ items, onAdd }) {
    const visible = [...items].sort((a, b) => a.sortOrder - b.sortOrder).slice(0, 6);
    return (_jsxs("section", { className: "lw-home__resources", children: [_jsxs("div", { className: "lw-section-head", children: [_jsx("h3", { children: "\u56E2\u961F\u8D44\u6E90" }), _jsx("button", { className: "lw-primary lw-primary--link", type: "button", onClick: onAdd, children: "+ \u6DFB\u52A0" })] }), _jsx("p", { className: "lw-section-hint", children: "\u6DFB\u52A0\u6587\u6863\u548C\u94FE\u63A5\uFF0C\u901A\u8FC7\u521B\u5EFA\u5206\u533A\u8FDB\u884C\u6574\u7406\u3002" }), visible.length === 0 ? (_jsx("div", { className: "lw-resource-empty", children: "\u8FD8\u6CA1\u6709\u56E2\u961F\u8D44\u6E90\u3002\u6DFB\u52A0\u6587\u6863\u3001\u9879\u76EE\u6216\u94FE\u63A5\u540E\u4F1A\u51FA\u73B0\u5728\u8FD9\u91CC\u3002" })) : (_jsx("div", { className: "lw-resource-grid", children: visible.map((item) => {
                    const href = resourceHref(item);
                    const content = (_jsxs(_Fragment, { children: [_jsx("span", { className: "lw-resource__icon", children: item.kind === 'kb' ? '▤' : item.kind === 'project' ? '▦' : '↗' }), _jsxs("span", { className: "lw-resource__text", children: [_jsx("strong", { children: item.title }), _jsx("small", { children: item.broken ? `断链：${item.brokenReason ?? '来源不可用'}` : resourceKindLabel(item.kind) })] })] }));
                    return item.broken ? (_jsx("div", { className: "lw-resource is-broken", "aria-disabled": "true", "data-broken": "true", children: content }, item.id)) : (_jsx("a", { className: "lw-resource", href: href, children: content }, item.id));
                }) }))] }));
}
//# sourceMappingURL=TeamResources.js.map