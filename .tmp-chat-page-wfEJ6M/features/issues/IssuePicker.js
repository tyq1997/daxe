import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** TAN-11008：按编号或标题搜索事项的复用选择器。 */
import { useEffect, useMemo, useState } from 'react';
import { API_PAGE_LIMIT, mapApiIssue } from "./data.js";
import { filterIssueOptions, issueToOption } from "./issue-picker-model.js";
export { filterIssueOptions } from "./issue-picker-model.js";
export function IssuePicker({ client, teamId, excludeIds = [], selectedId = null, onSelect, placeholder = '搜索编号或标题', testIdPrefix = 'issue-picker', includeArchived = true, }) {
    const [query, setQuery] = useState('');
    const [options, setOptions] = useState([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setError('');
        const timer = setTimeout(() => {
            const term = query.trim();
            void client
                .get('/api/issues', {
                query: {
                    limit: API_PAGE_LIMIT,
                    includeArchived: true,
                    ...(teamId ? { teamId } : {}),
                    ...(term ? { search: term } : {}),
                },
            })
                .then((data) => {
                if (cancelled)
                    return;
                setOptions((data.items ?? []).map((row) => issueToOption(mapApiIssue(row))));
            })
                .catch((reason) => {
                if (cancelled)
                    return;
                setError(reason instanceof Error ? reason.message : '搜索事项失败');
            })
                .finally(() => {
                if (!cancelled)
                    setLoading(false);
            });
        }, 220);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [client, query, teamId]);
    const visible = useMemo(() => filterIssueOptions(options, query, excludeIds, includeArchived).slice(0, 20), [options, query, excludeIds, includeArchived]);
    return (_jsxs("div", { className: "issue-picker", "data-testid": testIdPrefix, children: [_jsx("input", { type: "search", className: "issue-picker__search", placeholder: placeholder, "aria-label": placeholder, value: query, onChange: (event) => setQuery(event.target.value) }), loading && _jsx("p", { className: "issue-picker__hint", children: "\u641C\u7D22\u4E2D\u2026" }), error && (_jsx("p", { className: "issue-picker__error", role: "alert", "data-testid": `${testIdPrefix}-error`, children: error })), !loading && !error && visible.length === 0 && (_jsx("p", { className: "issue-picker__hint", children: "\u6CA1\u6709\u5339\u914D\u7684\u4E8B\u9879" })), _jsx("ul", { className: "issue-picker__list", children: visible.map((option) => {
                    const archived = Boolean(option.archivedAt);
                    return (_jsx("li", { children: _jsxs("button", { type: "button", className: `issue-picker__option${option.id === selectedId ? ' is-selected' : ''}`, "data-testid": `${testIdPrefix}-option-${option.identifier}`, disabled: archived, "aria-disabled": archived, onClick: () => onSelect(option), children: [_jsx("span", { className: "mono issue-picker__id", children: option.identifier }), _jsx("span", { className: "issue-picker__title", children: option.title }), archived && _jsx("span", { className: "issue-picker__archived", children: "\u5DF2\u5F52\u6863" })] }) }, option.id));
                }) })] }));
}
//# sourceMappingURL=IssuePicker.js.map