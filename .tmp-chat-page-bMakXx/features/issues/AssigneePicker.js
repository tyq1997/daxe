import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useCallback, useEffect, useMemo, useState } from 'react';
import { avatarColor, initials, isAgentUnavailable, loadAgentsFromApi, statusLabel, } from "./assignee-model.js";
export { avatarColor, initials, isAgentUnavailable, loadAgentsFromApi, statusLabel, } from "./assignee-model.js";
function matches(name, query) {
    return name.toLowerCase().includes(query.trim().toLowerCase());
}
export function AssigneePicker({ value = null, onChange, agents: injectedAgents, people = [], loadAgents, teamId, searchPlaceholder = '搜索成员或智能体', }) {
    const [query, setQuery] = useState('');
    const [loaded, setLoaded] = useState(null);
    const [error, setError] = useState('');
    const fetcher = useCallback(() => (loadAgents ? loadAgents() : loadAgentsFromApi()), [loadAgents]);
    useEffect(() => {
        if (injectedAgents)
            return;
        let cancelled = false;
        void fetcher()
            .then((items) => {
            if (!cancelled)
                setLoaded(items);
        })
            .catch((err) => {
            if (!cancelled)
                setError(err instanceof Error ? err.message : '加载智能体失败');
        });
        return () => {
            cancelled = true;
        };
    }, [fetcher, injectedAgents]);
    const agents = injectedAgents ?? loaded ?? [];
    const visiblePeople = useMemo(() => people.filter((person) => matches(person.name, query)), [people, query]);
    const visibleAgents = useMemo(() => agents.filter((agent) => (!teamId || !agent.teamId || agent.teamId === teamId) && matches(agent.name, query)), [agents, query, teamId]);
    const selectedName = useMemo(() => {
        if (!value)
            return null;
        if (value.type === 'user')
            return people.find((person) => person.id === value.id)?.name ?? value.id;
        return agents.find((agent) => agent.id === value.id)?.name ?? value.id;
    }, [value, people, agents]);
    const option = (arg) => {
        const selected = value?.type === arg.type && value.id === arg.id;
        return (_jsx("li", { children: _jsxs("button", { type: "button", className: `assignee-option${selected ? ' is-selected' : ''}${arg.disabled ? ' is-disabled' : ''}`, "data-testid": `assignee-option-${arg.id}`, "data-type": arg.type, "data-status": arg.status ?? undefined, disabled: arg.disabled === true, "aria-disabled": arg.disabled === true, onClick: () => {
                    if (arg.disabled)
                        return;
                    onChange({ type: arg.type, id: arg.id });
                }, children: [_jsx("span", { className: "assignee-avatar", style: { background: avatarColor(arg.id) }, "aria-hidden": "true", children: initials(arg.name) }), _jsx("span", { className: "assignee-name", children: arg.name }), arg.source === 'remote' && _jsx("span", { className: "assignee-source", children: "\u8FDC\u7A0B" }), arg.status && (_jsxs("span", { className: `assignee-status is-${arg.status}`, "data-status": arg.status, children: [_jsx("span", { className: "assignee-status__dot", "aria-hidden": "true" }), statusLabel(arg.status)] })), arg.disabled && _jsx("span", { className: "assignee-unavailable", children: "\u4E0D\u53EF\u9009" })] }) }, arg.key));
    };
    return (_jsxs("div", { className: "assignee-picker", "data-testid": "assignee-picker", children: [_jsx("input", { type: "search", className: "assignee-picker__search", placeholder: searchPlaceholder, "aria-label": searchPlaceholder, value: query, onChange: (event) => setQuery(event.target.value) }), selectedName && (_jsxs("div", { className: "assignee-picker__current", children: ["\u5F53\u524D\uFF1A", selectedName, _jsx("button", { type: "button", className: "assignee-picker__clear", onClick: () => onChange(null), children: "\u53D6\u6D88\u6307\u6D3E" })] })), error && (_jsx("p", { className: "assignee-picker__error", role: "alert", children: error })), visiblePeople.length > 0 && (_jsxs("section", { className: "assignee-group", "aria-label": "\u6210\u5458", children: [_jsx("h4", { className: "assignee-group__title", children: "\u6210\u5458" }), _jsx("ul", { children: visiblePeople.map((person) => option({ key: `user:${person.id}`, name: person.name, type: 'user', id: person.id })) })] })), _jsxs("section", { className: "assignee-group", "aria-label": "\u667A\u80FD\u4F53", children: [_jsx("h4", { className: "assignee-group__title", children: "\u667A\u80FD\u4F53" }), visibleAgents.length === 0 ? (_jsx("p", { className: "assignee-group__empty", children: "\u6CA1\u6709\u5339\u914D\u7684\u667A\u80FD\u4F53" })) : (_jsx("ul", { children: visibleAgents.map((agent) => option({
                            key: `agent:${agent.id}`,
                            name: agent.name,
                            type: 'agent',
                            id: agent.id,
                            disabled: isAgentUnavailable(agent),
                            status: agent.status,
                            source: agent.source ?? 'team',
                        })) }))] })] }));
}
//# sourceMappingURL=AssigneePicker.js.map