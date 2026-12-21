import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { useEffect, useState } from 'react';
import { agentTeamHeaders } from "./team-auth.js";
export function AgentMemory({ api, teams, currentTeamId }) {
    const [team, setTeam] = useState('');
    const teamId = team || currentTeamId;
    const [status, setStatus] = useState(null);
    const [query, setQuery] = useState('');
    const [content, setContent] = useState('');
    const [notes, setNotes] = useState(null);
    const [feedback, setFeedback] = useState('');
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        const controller = new AbortController();
        setStatus(null);
        setNotes(null);
        setFeedback('');
        setQuery('');
        setContent('');
        if (teamId) {
            void api.get('/api/agent-memory/status', { query: { teamId }, signal: controller.signal, headers: agentTeamHeaders(teamId) })
                .then((result) => { if (!controller.signal.aborted)
                setStatus(result); })
                .catch((error) => { if (!controller.signal.aborted)
                setFeedback(message(error)); });
        }
        return () => controller.abort();
    }, [api, teamId]);
    const submit = async (kind) => {
        setBusy(true);
        setFeedback('');
        try {
            if (kind === 'search') {
                const result = await api.post('/api/agent-memory/search', { teamId, query }, { headers: agentTeamHeaders(teamId) });
                setNotes(result.items);
            }
            else {
                await api.post('/api/agent-memory/remember', { teamId, content }, { headers: agentTeamHeaders(teamId) });
                setContent('');
                setFeedback('已保存到团队记忆');
            }
        }
        catch (error) {
            setFeedback(message(error));
        }
        finally {
            setBusy(false);
        }
    };
    return (_jsxs("details", { className: "agent-form", "aria-label": "\u56E2\u961F\u5171\u4EAB\u8BB0\u5FC6", children: [_jsx("summary", { children: "\u5171\u4EAB\u8BB0\u5FC6 \u00B7 Honcho" }), _jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u56E2\u961F" }), _jsxs("select", { value: teamId, disabled: busy, onChange: (event) => setTeam(event.target.value), children: [_jsx("option", { value: "", disabled: true, children: "\u9009\u62E9\u56E2\u961F" }), teams.map((item) => _jsx("option", { value: item.id, children: item.name }, item.id))] })] }), status && _jsxs("p", { className: "muted", children: [status.configured ? '已配置' : '请在 Daxe 服务端配置 Honcho', " \u00B7 \u5DE5\u4F5C\u533A ", _jsx("code", { children: status.workspace })] }), status?.configured && _jsxs(_Fragment, { children: [_jsxs("form", { onSubmit: (event) => { event.preventDefault(); if (query.trim())
                            void submit('search'); }, children: [_jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u641C\u7D22\u56E2\u961F\u8BB0\u5FC6" }), _jsx("input", { value: query, maxLength: 1000, onChange: (event) => setQuery(event.target.value) })] }), _jsx("button", { type: "submit", disabled: busy || !query.trim(), children: "\u641C\u7D22" })] }), notes && (notes.length
                        ? _jsx("ul", { children: notes.map((item) => _jsx("li", { children: item.content }, item.id)) })
                        : _jsx("p", { children: "\u6CA1\u6709\u5339\u914D\u7684\u8BB0\u5FC6" })), _jsxs("form", { onSubmit: (event) => { event.preventDefault(); if (content.trim())
                            void submit('remember'); }, children: [_jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u6DFB\u52A0\u9879\u76EE\u77E5\u8BC6\u6216\u4EA4\u63A5\u6458\u8981" }), _jsx("textarea", { value: content, maxLength: 4000, rows: 3, onChange: (event) => setContent(event.target.value) })] }), _jsx("button", { type: "submit", disabled: busy || !content.trim(), children: "\u4FDD\u5B58\u5230\u8BB0\u5FC6" })] })] }), feedback && _jsx("p", { role: "status", children: feedback })] }));
}
function message(error) {
    return error instanceof Error ? error.message : '共享记忆请求失败';
}
//# sourceMappingURL=AgentMemory.js.map