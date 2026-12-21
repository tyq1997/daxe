import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Linear 风格工作区页面组。
 *
 * 侧栏三个入口在旧版里都指向 #/issues，视觉上却应该是三种不同语义：
 * - 团队「问题」：活跃问题分组列表（可筛选/排序/切分组）
 * - 团队「主页」：团队概览、资源、成员与快捷入口
 * - 「我的事项」：已分配 / 已创建 / 已订阅 / 动态
 *
 * 三页共用同一份真实数据加载器，避免重复请求和静态假数据。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createApiClient } from "../../lib/api.js";
import { createCommentsApi } from "../comments/api.js";
import { ACCESS_TOKEN_KEY, createSessionApiClient, createSharedTokenStorage } from "../auth/session.js";
import { ApiIssueSource } from "../issues/data.js";
import { createCyclesApi } from "../cycles/api.js";
import { groupCycles, progressPercent } from "../cycles/view.js";
import { createTriageApi, groupByTriageState, TRIAGE_STATE_LABEL, } from "../issues/triage-api.js";
import { IssueDetail } from "../issues/IssueDetail.js";
import { PRIORITY_LABEL, STATE_LABEL, STATE_ORDER, } from "../issues/types.js";
import { readCurrentTeam, TEAM_CHANGED_EVENT } from "../teams/team-context.js";
import { labelTeamHeaders } from "../labels/team-auth.js";
import { myIssues } from "./issue-scopes.js";
import { TeamResourceGrid, TeamResourcesPanel, useTeamResources } from "./TeamResources.js";
const EMPTY_DATA = {
    issues: [],
    labels: [],
    teams: [],
    members: [],
    projects: [],
    names: {},
    me: null,
    subscriptions: [],
    cycles: [],
};
/** 三页共享：一次拉取 issue / 标签 / 团队 / 项目 / 成员 / 当前用户。 */
function useWorkspaceData() {
    const [data, setData] = useState(EMPTY_DATA);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [version, setVersion] = useState(0);
    const reload = useCallback(() => setVersion((value) => value + 1), []);
    useEffect(() => {
        let cancelled = false;
        // TAN-11008 返修④：团队事项/我的事项两个正常入口共用此加载器，登录后
        // /api/issues 必须带 x-daex-team，否则 ACL 直接拒绝。动态读取当前团队，
        // 未登录仍回退 local-user（不带团队头，兼容桌面本地模式）。
        const client = createSessionApiClient(() => readCurrentTeam(localStorage), { onError: () => { } });
        const teamId = readCurrentTeam(localStorage);
        void (async () => {
            setLoading(true);
            setError('');
            try {
                const issues = await new ApiIssueSource(client).load();
                const signedIn = Boolean(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY));
                let labelError = '';
                const [labelsBody, agentsBody, teamsBody, projectsBody, membersBody, meBody, subscriptionBody, cyclesBody] = await Promise.all([
                    client
                        .get('/api/labels', { headers: labelTeamHeaders(teamId) })
                        .catch((cause) => {
                        labelError = cause instanceof Error ? cause.message : '标签加载失败';
                        return { items: [] };
                    }),
                    client.get('/api/agents').catch(() => ({ items: [] })),
                    client.get('/api/teams').catch(() => ({ items: [] })),
                    client.get('/api/projects').catch(() => []),
                    teamId
                        ? client.get(`/api/teams/${encodeURIComponent(teamId)}/members`).catch(() => ({ items: [] }))
                        : Promise.resolve({ items: [] }),
                    signedIn
                        ? client.get('/api/auth/me').catch(() => ({ user: null }))
                        : Promise.resolve({ user: { id: 'local-user', name: '本地用户' } }),
                    signedIn
                        ? createCommentsApi(client).subscribedIssues().catch(() => [])
                        : Promise.resolve([]),
                    teamId
                        ? createCyclesApi(client).list(teamId).catch(() => [])
                        : Promise.resolve([]),
                ]);
                if (cancelled)
                    return;
                if (labelError)
                    setError(`标签加载失败：${labelError}`);
                const names = {};
                for (const agent of agentsBody.items ?? [])
                    if (agent.id && agent.name)
                        names[agent.id] = agent.name;
                const members = membersBody.items ?? [];
                for (const member of members) {
                    const id = member.userId ?? member.id;
                    if (id && member.name)
                        names[id] = member.name;
                }
                // 跨团队归属可能在多个团队视图出现；按项目 ID 去重，保证同一 ID 只渲染一次。
                const rawProjects = Array.isArray(projectsBody) ? projectsBody : (projectsBody.items ?? []);
                const projects = [...new Map(rawProjects.map((project) => [project.id, project])).values()];
                setData({
                    issues,
                    labels: labelsBody.items ?? [],
                    teams: teamsBody.items ?? [],
                    members,
                    projects,
                    names,
                    me: meBody.user,
                    subscriptions: subscriptionBody,
                    cycles: cyclesBody,
                });
            }
            catch (cause) {
                if (!cancelled)
                    setError(cause instanceof Error ? cause.message : '数据加载失败');
            }
            finally {
                if (!cancelled)
                    setLoading(false);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [version]);
    useEffect(() => {
        const onTeamChanged = () => reload();
        window.addEventListener(TEAM_CHANGED_EVENT, onTeamChanged);
        return () => window.removeEventListener(TEAM_CHANGED_EVENT, onTeamChanged);
    }, [reload]);
    return { ...data, loading, error, reload };
}
function openCreateIssue() {
    document.querySelector('#create-btn')?.click();
}
function formatDate(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime()))
        return '';
    return `${date.getMonth() + 1}月${date.getDate()}日`;
}
function initial(value) {
    return value.trim().slice(0, 1).toUpperCase() || '?';
}
/* ---------------- 基础视觉原子 ---------------- */
function StateGlyph({ state }) {
    const body = {
        backlog: _jsx("circle", { cx: "8", cy: "8", r: "6", strokeDasharray: "2.4 2.2" }),
        todo: _jsx("circle", { cx: "8", cy: "8", r: "6" }),
        in_progress: (_jsxs(_Fragment, { children: [_jsx("circle", { cx: "8", cy: "8", r: "6" }), _jsx("path", { d: "M8 2a6 6 0 0 1 0 12Z", fill: "currentColor", stroke: "none" })] })),
        in_review: (_jsxs(_Fragment, { children: [_jsx("circle", { cx: "8", cy: "8", r: "6" }), _jsx("circle", { cx: "8", cy: "8", r: "3", fill: "currentColor", stroke: "none" })] })),
        done: (_jsxs(_Fragment, { children: [_jsx("circle", { cx: "8", cy: "8", r: "6", fill: "currentColor", stroke: "none" }), _jsx("path", { d: "m5.1 8 2 2 3.9-4", stroke: "var(--panel)", strokeWidth: "1.5", fill: "none" })] })),
        canceled: (_jsxs(_Fragment, { children: [_jsx("circle", { cx: "8", cy: "8", r: "6", fill: "currentColor", stroke: "none" }), _jsx("path", { d: "m6 6 4 4m0-4-4 4", stroke: "var(--panel)", strokeWidth: "1.5", fill: "none" })] })),
    };
    return (_jsx("svg", { className: `lw-glyph lw-glyph--${state}`, viewBox: "0 0 16 16", width: "16", height: "16", fill: "none", stroke: "currentColor", strokeWidth: "1.6", "aria-hidden": "true", children: body[state] }));
}
const PRIORITY_LEVEL = { urgent: 4, high: 3, medium: 2, low: 1, none: 0 };
function PriorityBars({ priority }) {
    const level = PRIORITY_LEVEL[priority];
    return (_jsx("svg", { className: `lw-priority lw-priority--${priority}`, viewBox: "0 0 14 14", width: "14", height: "14", "aria-label": PRIORITY_LABEL[priority], children: [0, 1, 2, 3].map((index) => (_jsx("rect", { x: 1 + index * 3.3, y: 10 - index * 2.6, width: "2.3", height: 2.6 + index * 2.6, rx: "0.6", fill: index < level ? 'currentColor' : 'var(--border)' }, index))) }));
}
function Avatar({ name, id }) {
    const text = name || (id ? initial(id) : '·');
    return (_jsx("span", { className: `lw-avatar${name ? '' : ' lw-avatar--empty'}`, title: name || '未指派', "aria-label": name || '未指派', children: initial(text) }));
}
function IssueRowView({ issue, labels, names, onSelect }) {
    const rowLabels = (issue.labelIds ?? [])
        .map((id) => labels.find((label) => label.id === id))
        .filter((label) => Boolean(label))
        .slice(0, 2);
    const assigneeName = issue.assignee ? names[issue.assignee.id] ?? issue.assignee.id : '';
    return (_jsxs("div", { className: "lw-row", role: "button", tabIndex: 0, onClick: () => onSelect(issue), onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelect(issue);
            }
        }, children: [_jsx("span", { className: "lw-row__state", children: _jsx(StateGlyph, { state: issue.state }) }), _jsx("span", { className: "lw-row__id", children: issue.identifier }), _jsx("span", { className: "lw-row__title", children: issue.title }), _jsx("span", { className: "lw-row__labels", children: rowLabels.map((label) => (_jsx("span", { className: "lw-label", style: { borderColor: label.color, color: label.color }, children: label.name }, label.id))) }), _jsx("span", { className: "lw-row__priority", children: _jsx(PriorityBars, { priority: issue.priority }) }), _jsx("span", { className: "lw-row__assignee", children: _jsx(Avatar, { name: assigneeName, id: issue.assignee?.id }) }), _jsx("span", { className: "lw-row__date", children: formatDate(issue.updatedAt) })] }));
}
function IssueGroup({ state, items, labels, names, onSelect, }) {
    const [open, setOpen] = useState(true);
    return (_jsxs("section", { className: "lw-group", children: [_jsxs("div", { className: "lw-group__head", children: [_jsxs("button", { className: "lw-group__toggle", type: "button", onClick: () => setOpen((value) => !value), "aria-expanded": open, children: [_jsx("span", { className: "lw-caret", "aria-hidden": "true", children: open ? '⌄' : '›' }), _jsx(StateGlyph, { state: state }), _jsx("strong", { children: STATE_LABEL[state] }), _jsx("span", { className: "lw-group__count", children: items.length })] }), _jsx("button", { className: "lw-group__add", type: "button", title: "\u5728\u6B64\u72B6\u6001\u4E0B\u65B0\u5EFA\u95EE\u9898", onClick: openCreateIssue, children: "+" })] }), open && items.map((issue) => (_jsx(IssueRowView, { issue: issue, labels: labels, names: names, onSelect: onSelect }, issue.id)))] }));
}
function EmptyState({ title, hint, action, }) {
    return (_jsxs("div", { className: "lw-empty", children: [_jsxs("svg", { className: "lw-empty__art", viewBox: "0 0 140 120", "aria-hidden": "true", fill: "none", stroke: "currentColor", strokeLinecap: "round", children: [_jsxs("g", { strokeWidth: "3", opacity: ".42", children: [_jsx("path", { d: "M47 33a34 34 0 0 0-14 14" }), _jsx("path", { d: "M93 33a34 34 0 0 1 14 14" }), _jsx("path", { d: "M47 87a34 34 0 0 1-14-14" }), _jsx("path", { d: "M93 87a34 34 0 0 0 14-14" })] }), _jsxs("g", { strokeWidth: "2.4", opacity: ".62", children: [_jsx("path", { d: "m29 42 4 8 8-4" }), _jsx("path", { d: "m111 42-4 8-8-4" }), _jsx("path", { d: "m29 78 4-8 8 4" }), _jsx("path", { d: "m111 78-4-8-8 4" })] }), _jsxs("g", { opacity: ".82", children: [_jsx("circle", { cx: "70", cy: "60", r: "21", strokeWidth: "2", opacity: ".3" }), _jsx("circle", { cx: "70", cy: "60", r: "14", strokeWidth: "2", opacity: ".55" }), _jsx("circle", { cx: "70", cy: "60", r: "7", strokeWidth: "2.4" })] })] }), _jsx("p", { className: "lw-empty__title", children: title }), hint && _jsx("p", { className: "lw-empty__hint", children: hint }), action && _jsx("button", { className: "lw-primary", type: "button", onClick: openCreateIssue, children: action })] }));
}
function PageTabs({ items, active, onChange, }) {
    return (_jsx("div", { className: "lw-tabs", role: "tablist", children: items.map((item) => (_jsx("button", { type: "button", role: "tab", "aria-selected": active === item.key, className: `lw-tab${active === item.key ? ' is-active' : ''}`, onClick: () => onChange(item.key), children: item.label }, item.key))) }));
}
function PageHeader({ title, crumb, action }) {
    return (_jsxs("div", { className: "lw-head", children: [crumb && _jsx("div", { className: "lw-crumb", children: crumb }), _jsxs("div", { className: "lw-head__row", children: [_jsx("h1", { children: title }), action && (_jsxs("button", { className: "lw-primary", type: "button", onClick: openCreateIssue, children: [_jsx("span", { "aria-hidden": "true", children: "+" }), " ", action] }))] })] }));
}
function LoadingCard() {
    return (_jsxs("div", { className: "lw-card lw-loading", role: "status", "aria-label": "\u6B63\u5728\u52A0\u8F7D", children: [_jsx("div", { className: "lw-skeleton" }), _jsx("div", { className: "lw-skeleton w80" }), _jsx("div", { className: "lw-skeleton w60" })] }));
}
export function TeamIssuesPage() {
    const { issues, labels, teams, names, loading, error, reload } = useWorkspaceData();
    const [tab, setTab] = useState('active');
    const [stateFilter, setStateFilter] = useState('all');
    const [sortBy, setSortBy] = useState('updated');
    const [grouped, setGrouped] = useState(true);
    const [toolOpen, setToolOpen] = useState(false);
    const [selected, setSelected] = useState(null);
    // 保留旧版 #/issues?issue=IDENTIFIER 深链：加载完成后直接打开详情。
    useEffect(() => {
        if (loading || issues.length === 0 || selected)
            return;
        const hashQuery = new URLSearchParams(location.hash.split('?')[1] ?? '');
        const target = hashQuery.get('issue') ?? new URLSearchParams(location.search).get('issue');
        if (!target)
            return;
        const match = issues.find((issue) => issue.identifier === target || issue.id === target || issue.identifier.toLowerCase() === target.toLowerCase());
        if (match)
            setSelected(match);
    }, [loading, issues, selected]);
    const team = teams.find((item) => item.id === readCurrentTeam(localStorage)) ?? teams[0];
    const scope = tab === 'all' ? issues : issues.filter((issue) => issue.state !== 'done' && issue.state !== 'canceled');
    const filtered = stateFilter === 'all' ? scope : scope.filter((issue) => issue.state === stateFilter);
    const ordered = useMemo(() => {
        const rows = [...filtered];
        if (sortBy === 'priority')
            rows.sort((a, b) => PRIORITY_LEVEL[b.priority] - PRIORITY_LEVEL[a.priority]);
        else if (sortBy === 'id')
            rows.sort((a, b) => a.identifier.localeCompare(b.identifier));
        else
            rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
        return rows;
    }, [filtered, sortBy]);
    const groups = useMemo(() => {
        const result = [];
        for (const state of STATE_ORDER) {
            const items = ordered.filter((issue) => issue.state === state);
            if (items.length > 0)
                result.push({ state, items });
        }
        return result;
    }, [ordered]);
    return (_jsxs("div", { className: "lw-page", children: [_jsx(PageHeader, { title: "\u95EE\u9898", crumb: `${team?.key ?? 'DAXE'} › 问题`, action: "\u65B0\u5EFA\u95EE\u9898" }), _jsxs("div", { className: "lw-card", children: [_jsxs("div", { className: "lw-card__bar", children: [_jsx(PageTabs, { active: tab, onChange: setTab, items: [
                                    { key: 'active', label: '活跃' },
                                    { key: 'special', label: '特别列表' },
                                    { key: 'all', label: '所有问题' },
                                ] }), _jsxs("div", { className: "lw-tools", children: [_jsx("a", { className: "lw-tool", href: `#/issues?teamId=${encodeURIComponent(team?.id ?? '')}`, title: "\u4F7F\u7528\u81EA\u5B9A\u4E49\u89C6\u56FE\u6253\u5F00\u56E2\u961F\u95EE\u9898", children: "\u89C6\u56FE" }), _jsxs("div", { className: "lw-tool-wrap", children: [_jsx("button", { className: `lw-tool${toolOpen ? ' is-active' : ''}`, type: "button", title: "\u7B5B\u9009\u72B6\u6001", "aria-label": "\u7B5B\u9009\u72B6\u6001", onClick: () => setToolOpen((value) => !value), children: _jsx("svg", { viewBox: "0 0 16 16", width: "15", height: "15", fill: "none", stroke: "currentColor", strokeWidth: "1.5", children: _jsx("path", { d: "M2 4h12M4 8h8M6 12h4" }) }) }), toolOpen && (_jsxs("div", { className: "lw-popover", children: [_jsx("button", { type: "button", className: stateFilter === 'all' ? 'is-active' : '', onClick: () => { setStateFilter('all'); setToolOpen(false); }, children: "\u5168\u90E8\u72B6\u6001" }), STATE_ORDER.map((state) => (_jsxs("button", { type: "button", className: stateFilter === state ? 'is-active' : '', onClick: () => { setStateFilter(state); setToolOpen(false); }, children: [_jsx(StateGlyph, { state: state }), " ", STATE_LABEL[state]] }, state)))] }))] }), _jsx("button", { className: "lw-tool", type: "button", title: `排序：${sortBy === 'updated' ? '最近更新' : sortBy === 'priority' ? '优先级' : '编号'}`, "aria-label": "\u5207\u6362\u6392\u5E8F", onClick: () => setSortBy((value) => value === 'updated' ? 'priority' : value === 'priority' ? 'id' : 'updated'), children: _jsx("svg", { viewBox: "0 0 16 16", width: "15", height: "15", fill: "none", stroke: "currentColor", strokeWidth: "1.5", children: _jsx("path", { d: "M3 5h10M5 8h8M8 11h5" }) }) }), _jsx("button", { className: `lw-tool${grouped ? ' is-active' : ''}`, type: "button", title: grouped ? '按状态分组' : '平铺列表', "aria-label": "\u5207\u6362\u5206\u7EC4", onClick: () => setGrouped((value) => !value), children: _jsxs("svg", { viewBox: "0 0 16 16", width: "15", height: "15", fill: "none", stroke: "currentColor", strokeWidth: "1.5", children: [_jsx("rect", { x: "2", y: "3", width: "12", height: "10", rx: "2" }), _jsx("path", { d: "M2 7h12" })] }) })] })] }), loading && _jsx(LoadingCard, {}), !loading && error && _jsxs("div", { className: "lw-error", children: [error, " ", _jsx("button", { type: "button", onClick: reload, children: "\u91CD\u8BD5" })] }), !loading && !error && tab === 'special' && (_jsx(EmptyState, { title: "\u8FD8\u6CA1\u6709\u7279\u522B\u5217\u8868", hint: "\u7279\u522B\u5217\u8868\u4F1A\u628A\u8DE8\u9879\u76EE\u7684\u95EE\u9898\u653E\u5728\u4E00\u8D77\uFF0C\u65B9\u4FBF\u96C6\u4E2D\u8DDF\u8FDB\u3002" })), !loading && !error && tab !== 'special' && ordered.length === 0 && (_jsx(EmptyState, { title: "\u8FD9\u91CC\u8FD8\u6CA1\u6709\u95EE\u9898", hint: "\u521B\u5EFA\u7B2C\u4E00\u4E2A\u95EE\u9898\uFF0C\u5F00\u59CB\u63A8\u8FDB\u56E2\u961F\u5DE5\u4F5C\u3002", action: "\u65B0\u5EFA\u95EE\u9898" })), !loading && !error && tab !== 'special' && ordered.length > 0 && (_jsx("div", { className: "lw-list", children: grouped ? groups.map((group) => (_jsx(IssueGroup, { state: group.state, items: group.items, labels: labels, names: names, onSelect: setSelected }, group.state))) : (_jsx("div", { className: "lw-group lw-group--flat", children: ordered.map((issue) => (_jsx(IssueRowView, { issue: issue, labels: labels, names: names, onSelect: setSelected }, issue.id))) })) }))] }), selected && (_jsx(IssueDetail, { issue: selected, onClose: () => setSelected(null), onSaved: (next) => {
                    setSelected((current) => current ? { ...current, ...next } : current);
                    reload();
                } }))] }));
}
const MY_ISSUES_PAGE_SIZE = 20;
export function MyIssuesPage() {
    const { issues, labels, names, me, subscriptions, loading, error, reload } = useWorkspaceData();
    const [tab, setTab] = useState('assigned');
    const [visible, setVisible] = useState(MY_ISSUES_PAGE_SIZE);
    const myId = me?.id ?? null;
    const rows = useMemo(() => myIssues(issues, myId, tab, subscriptions), [issues, myId, tab, subscriptions]);
    const visibleRows = useMemo(() => rows.slice(0, visible), [rows, visible]);
    const groups = useMemo(() => {
        const result = [];
        for (const state of STATE_ORDER) {
            const items = visibleRows.filter((issue) => issue.state === state);
            if (items.length > 0)
                result.push({ state, items });
        }
        return result;
    }, [visibleRows]);
    const [selected, setSelected] = useState(null);
    const changeTab = (next) => {
        setTab(next);
        setVisible(MY_ISSUES_PAGE_SIZE);
    };
    const emptyCopy = {
        assigned: { title: '没有分配给你的问题', hint: myId ? '被分配的问题会出现在这里。' : '登录后即可查看分配给你的问题。' },
        created: { title: '还没有你创建的问题', hint: '你创建的问题会自动出现在这里。' },
        subscribed: { title: '还没有订阅的问题', hint: '订阅问题后，动态会在这里汇总。' },
        activity: { title: '暂无近期动态', hint: '问题被更新后会显示在这里。' },
    };
    return (_jsxs("div", { className: "lw-page", children: [_jsx(PageHeader, { title: "\u6211\u7684\u4E8B\u9879", action: "\u65B0\u5EFA\u95EE\u9898" }), _jsxs("div", { className: "lw-card", children: [_jsxs("div", { className: "lw-card__bar", children: [_jsx(PageTabs, { active: tab, onChange: changeTab, items: [
                                    { key: 'assigned', label: '已分配' },
                                    { key: 'created', label: '已创建' },
                                    { key: 'subscribed', label: '已订阅' },
                                    { key: 'activity', label: '动态' },
                                ] }), _jsxs("span", { className: "lw-card__count", children: [rows.length, " \u4E2A\u95EE\u9898"] })] }), loading && _jsx(LoadingCard, {}), !loading && error && _jsxs("div", { className: "lw-error", children: [error, " ", _jsx("button", { type: "button", onClick: reload, children: "\u91CD\u8BD5" })] }), !loading && !error && rows.length === 0 && (_jsx(EmptyState, { title: emptyCopy[tab].title, hint: emptyCopy[tab].hint, action: "\u521B\u5EFA\u65B0\u95EE\u9898" })), !loading && !error && rows.length > 0 && (_jsxs(_Fragment, { children: [_jsx("div", { className: "lw-list", children: groups.map((group) => (_jsx(IssueGroup, { state: group.state, items: group.items, labels: labels, names: names, onSelect: setSelected }, group.state))) }), visible < rows.length && (_jsx("div", { className: "lw-more", children: _jsxs("button", { type: "button", onClick: () => setVisible((value) => value + MY_ISSUES_PAGE_SIZE), children: ["\u663E\u793A\u66F4\u591A\uFF08\u5269\u4F59 ", rows.length - visible, "\uFF09"] }) }))] }))] }), selected && (_jsx(IssueDetail, { issue: selected, onClose: () => setSelected(null), onSaved: (next) => {
                    setSelected((current) => current ? { ...current, ...next } : current);
                    reload();
                } }))] }));
}
const DESC_KEY_PREFIX = 'daex.team.description.';
export function TeamHomePage() {
    const { issues, teams, members, projects, cycles, loading, error, reload } = useWorkspaceData();
    const [tab, setTab] = useState('overview');
    const teamId = readCurrentTeam(localStorage);
    const team = teams.find((item) => item.id === teamId) ?? teams[0] ?? null;
    const resources = useTeamResources(team?.id ?? null);
    const storageKey = team ? DESC_KEY_PREFIX + team.id : DESC_KEY_PREFIX + 'default';
    const [description, setDescription] = useState(() => {
        try {
            return localStorage.getItem(storageKey) ?? '';
        }
        catch {
            return '';
        }
    });
    useEffect(() => {
        try {
            setDescription(localStorage.getItem(storageKey) ?? '');
        }
        catch {
            setDescription('');
        }
    }, [storageKey]);
    const saveDescription = (value) => {
        setDescription(value);
        try {
            if (value.trim())
                localStorage.setItem(storageKey, value);
            else
                localStorage.removeItem(storageKey);
        }
        catch { /* 隐私模式忽略 */ }
    };
    // 项目可跨团队共享：团队页只列出当前团队参与的项目，并按项目 ID 去重。
    const teamProjects = team
        ? [...new Map(projects.filter((project) => (project.teamIds?.length
                ? project.teamIds.includes(team.id)
                : (project.teamId ?? null) === team.id)).map((project) => [project.id, project])).values()]
        : projects;
    const teamIssues = team
        ? issues.filter((issue) => issue.projectId && teamProjects.some((p) => p.id === issue.projectId))
        : issues;
    const memberRows = members.map((member) => ({
        id: member.userId ?? member.id ?? '',
        name: member.name ?? member.email ?? '成员',
        email: member.email ?? '',
    }));
    return (_jsxs("div", { className: "lw-page", children: [_jsx(PageHeader, { title: team?.name ?? '团队主页', crumb: team ? `${team.key} › 概览` : '团队 › 概览' }), _jsxs("div", { className: "lw-card lw-home", children: [_jsx("div", { className: "lw-card__bar", children: _jsx(PageTabs, { active: tab, onChange: setTab, items: [
                                { key: 'overview', label: '概览' },
                                { key: 'docs', label: '文档' },
                                { key: 'cycles', label: '循环' },
                                { key: 'members', label: '成员' },
                            ] }) }), loading && _jsx(LoadingCard, {}), !loading && error && _jsxs("div", { className: "lw-error", children: [error, " ", _jsx("button", { type: "button", onClick: reload, children: "\u91CD\u8BD5" })] }), !loading && !error && tab === 'docs' && (_jsx(TeamResourcesPanel, { teamId: team?.id ?? null, state: resources })), !loading && !error && tab === 'cycles' && team && (_jsx(CycleViewSection, { teamId: team.id, cycles: cycles, issues: issues, reload: reload })), !loading && !error && tab === 'members' && (_jsxs("div", { className: "lw-member-list", children: [memberRows.length === 0 && _jsx(EmptyState, { title: "\u8FD8\u6CA1\u6709\u6210\u5458", hint: "\u9080\u8BF7\u6210\u5458\u52A0\u5165\u8FD9\u4E2A\u56E2\u961F\u3002" }), memberRows.map((member) => (_jsxs("div", { className: "lw-member-row", children: [_jsx(Avatar, { name: member.name, id: member.id }), _jsx("span", { className: "lw-member-row__name", children: member.name }), _jsx("span", { className: "lw-member-row__email", children: member.email })] }, member.id)))] })), !loading && !error && tab === 'overview' && (_jsxs("div", { className: "lw-home__grid", children: [_jsxs("div", { className: "lw-home__main", children: [_jsxs("div", { className: "lw-home__identity", children: [_jsx("span", { className: "lw-home__avatar", children: (team?.key ?? 'DA').slice(0, 2).toUpperCase() }), _jsxs("div", { className: "lw-home__identity-text", children: [_jsx("h2", { children: team?.name ?? 'daxe 工作区' }), _jsx("input", { className: "lw-home__desc", value: description, placeholder: "\u6DFB\u52A0\u63CF\u8FF0\u2026", "aria-label": "\u56E2\u961F\u63CF\u8FF0", onChange: (event) => setDescription(event.target.value), onBlur: (event) => saveDescription(event.target.value), onKeyDown: (event) => {
                                                            if (event.key === 'Enter')
                                                                event.currentTarget.blur();
                                                        } })] })] }), _jsxs("div", { className: "lw-home__stats", children: [_jsxs("div", { className: "lw-stat", children: [_jsx("strong", { children: memberRows.length }), _jsx("span", { children: "\u6210\u5458" })] }), _jsxs("div", { className: "lw-stat", children: [_jsx("strong", { children: teamProjects.length }), _jsx("span", { children: "\u9879\u76EE" })] }), _jsxs("div", { className: "lw-stat", children: [_jsx("strong", { children: teamIssues.length }), _jsx("span", { children: "\u95EE\u9898" })] })] }), _jsx(TeamResourceGrid, { items: resources.items, onAdd: () => setTab('docs') })] }), _jsxs("aside", { className: "lw-home__side", children: [_jsxs("div", { className: "lw-side-card", children: [_jsxs("div", { className: "lw-side-card__head", children: [_jsx("h4", { children: "\u6210\u5458" }), _jsx("button", { type: "button", onClick: () => setTab('members'), children: "\u67E5\u770B\u5168\u90E8" })] }), _jsxs("div", { className: "lw-side-avatars", children: [memberRows.length === 0 && _jsx("span", { className: "lw-muted", children: "\u6682\u65E0\u6210\u5458" }), memberRows.slice(0, 8).map((member) => _jsx(Avatar, { name: member.name, id: member.id }, member.id))] })] }), _jsxs("div", { className: "lw-side-card", children: [_jsx("h4", { children: "\u524D\u5F80" }), _jsxs("nav", { className: "lw-shortcuts", children: [_jsxs("a", { href: "#/chat", children: [_jsx("span", { children: "\u25CE" }), " \u8FDE\u63A5\u9891\u9053"] }), _jsxs("a", { href: "#/teams/settings", children: [_jsx("span", { children: "\u2699" }), " \u56E2\u961F\u8BBE\u7F6E"] }), _jsxs("a", { href: "#/issues", children: [_jsx("span", { children: "\u25C9" }), " \u95EE\u9898"] }), _jsxs("a", { href: "#/projects", children: [_jsx("span", { children: "\u25A6" }), " \u9879\u76EE"] }), _jsxs("a", { href: "#/issues", children: [_jsx("span", { children: "\u2637" }), " \u89C6\u56FE"] })] })] })] })] }))] })] }));
}
/* ---------------- TAN-11022：团队周期视图 ---------------- */
function CycleViewSection({ teamId, cycles, issues, reload, }) {
    const [message, setMessage] = useState(null);
    const [busy, setBusy] = useState(false);
    const [expanded, setExpanded] = useState(null);
    const [historyItems, setHistoryItems] = useState([]);
    const groups = groupCycles(cycles);
    const api = useMemo(() => createCyclesApi({
        get: (path) => createApiClient({
            onError: () => { },
            bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
        }).get(path),
        post: (path, body) => createApiClient({
            onError: () => { },
            bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
        }).post(path, body),
        patch: (path, body) => createApiClient({
            onError: () => { },
            bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
        }).patch(path, body),
    }), []);
    const create = async () => {
        setBusy(true);
        setMessage(null);
        try {
            await api.create(teamId, {});
            setMessage('已创建周期');
            reload();
        }
        catch (cause) {
            setMessage(cause instanceof Error ? cause.message : '创建失败');
        }
        finally {
            setBusy(false);
        }
    };
    const toggleIssue = async (cycle, issue) => {
        setMessage(null);
        const adding = issue.cycleId !== cycle.id;
        try {
            await api.setIssue(cycle.id, issue.id, adding ? cycle.id : null);
            reload();
        }
        catch (cause) {
            setMessage(cause instanceof Error ? cause.message : '更新事项归属失败');
        }
    };
    const showHistory = async (cycle) => {
        if (expanded === cycle.id) {
            setExpanded(null);
            return;
        }
        setExpanded(cycle.id);
        try {
            setHistoryItems(await api.history(cycle.id));
        }
        catch {
            setHistoryItems([]);
        }
    };
    const renderCycle = (cycle) => (_jsxs("div", { className: "lw-cycle-card", "data-testid": "cycle-card", "data-status": cycle.status, children: [_jsxs("div", { className: "lw-cycle-card__head", children: [_jsx("strong", { children: cycle.name }), _jsxs("span", { className: "lw-cycle-card__range", children: [cycle.startsAt.slice(0, 10), " \u2192 ", cycle.endsAt.slice(0, 10), " \u00B7 ", cycle.timezone] }), _jsx("span", { className: "lw-cycle-card__status", children: cycle.status === 'active' ? '进行中' : cycle.status === 'upcoming' ? '未开始' : '已结束' }), _jsxs("span", { className: "lw-cycle-card__progress", children: ["\u8FDB\u5EA6 ", progressPercent(cycle), "%\uFF08", cycle.completedCount, "/", cycle.issueCount, "\uFF09"] }), _jsx("button", { type: "button", onClick: () => void showHistory(cycle), children: expanded === cycle.id ? '收起历史' : '变更历史' })] }), cycle.status !== 'completed' && (_jsx("div", { className: "lw-cycle-card__issues", children: issues.filter((issue) => issue.teamId === teamId).map((issue) => (_jsxs("label", { className: "lw-cycle-issue", children: [_jsx("input", { type: "checkbox", checked: issue.cycleId === cycle.id, onChange: () => void toggleIssue(cycle, issue) }), _jsx("span", { className: "lw-row__id", children: issue.identifier }), _jsx("span", { className: "lw-row__title", children: issue.title })] }, issue.id))) })), expanded === cycle.id && (_jsxs("ul", { className: "lw-cycle-history", "data-testid": "cycle-history", children: [historyItems.length === 0 && _jsx("li", { className: "muted", children: "\u6682\u65E0\u53D8\u66F4" }), historyItems.map((item) => (_jsxs("li", { children: [_jsx("span", { className: "mono", children: item.createdAt.slice(0, 16).replace('T', ' ') }), " ", item.kind, item.reason ? ` · ${item.reason}` : ''] }, item.id)))] }))] }, cycle.id));
    if (cycles.length === 0) {
        return (_jsxs("div", { className: "lw-cycles", children: [_jsx(EmptyState, { title: "\u6682\u65E0\u5468\u671F", hint: "\u521B\u5EFA\u5468\u671F\u540E\uFF0C\u53EF\u4EE5\u6309\u5468\u671F\u8DDF\u8E2A\u56E2\u961F\u8FDB\u5EA6\u3002" }), _jsx("button", { className: "lw-primary", type: "button", disabled: busy, onClick: () => void create(), children: "\u521B\u5EFA\u5468\u671F" }), message && _jsx("p", { className: "lw-triage-message", role: "status", children: message })] }));
    }
    return (_jsxs("div", { className: "lw-cycles", "data-testid": "cycles-view", children: [_jsxs("div", { className: "lw-cycles__bar", children: [_jsx("button", { className: "lw-primary", type: "button", disabled: busy, onClick: () => void create(), children: "\u65B0\u5EFA\u5468\u671F" }), message && _jsx("span", { className: "lw-triage-message", role: "status", children: message })] }), _jsxs("section", { className: "lw-cycle-section", children: [_jsx("h3", { children: "\u5F53\u524D\u5468\u671F" }), groups.active.length === 0 ? _jsx("p", { className: "muted", children: "\u65E0\u8FDB\u884C\u4E2D\u7684\u5468\u671F" }) : groups.active.map(renderCycle)] }), _jsxs("section", { className: "lw-cycle-section", children: [_jsx("h3", { children: "\u672A\u6765\u5468\u671F" }), groups.upcoming.length === 0 ? _jsx("p", { className: "muted", children: "\u65E0\u672A\u6765\u5468\u671F" }) : groups.upcoming.map(renderCycle)] }), _jsxs("section", { className: "lw-cycle-section", children: [_jsx("h3", { children: "\u5386\u53F2\u5468\u671F" }), groups.history.length === 0 ? _jsx("p", { className: "muted", children: "\u65E0\u5386\u53F2\u5468\u671F" }) : groups.history.map(renderCycle)] })] }));
}
/* ---------------- TAN-11021：团队 Triage 分诊队列 ---------------- */
const TRIAGE_ACTION_LABEL = {
    accept: '接受',
    defer: '延后',
    duplicate: '标记重复',
    reject: '拒绝',
};
/**
 * 团队分诊队列：仅展示当前团队处于分诊状态的事项。
 * - 按分诊状态分组（待分诊/已接受/已延后/重复/已拒绝）；
 * - 每个事项可执行接受/延后/拒绝/标记重复，接受时可设状态、负责人、优先级；
 * - 每次操作要求填写原因，写入服务端活动与 issue.triage_reason；
 * - 团队未开启分诊或队列为空时展示空态。
 */
export function TeamTriagePage() {
    const { issues, teams, labels, names, loading, error, reload } = useWorkspaceData();
    const [busyId, setBusyId] = useState(null);
    const [reason, setReason] = useState({});
    const [message, setMessage] = useState(null);
    const [acceptState, setAcceptState] = useState({});
    const [acceptPriority, setAcceptPriority] = useState({});
    const [duplicateOf, setDuplicateOf] = useState({});
    const [detailId, setDetailId] = useState(null);
    const teamId = readCurrentTeam(localStorage);
    const team = teams.find((item) => item.id === teamId) ?? teams[0] ?? null;
    const triageEnabled = Boolean(team?.triageEnabled);
    const triageIssues = issues.filter((issue) => issue.teamId === team?.id && Boolean(issue.triageState));
    const groups = groupByTriageState(triageIssues);
    const api = useMemo(() => createTriageApi({
        post: (path, body) => createApiClient({
            onError: () => { },
            bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
        }).post(path, body),
    }), []);
    const perform = async (issue, action) => {
        setBusyId(issue.id);
        setMessage(null);
        const input = { action, reason: reason[issue.id]?.trim() || undefined };
        if (action === 'accept') {
            if (acceptState[issue.id])
                input.state = acceptState[issue.id];
            if (acceptPriority[issue.id])
                input.priority = acceptPriority[issue.id];
        }
        if (action === 'duplicate') {
            const original = duplicateOf[issue.id]?.trim();
            if (!original) {
                setMessage('请先选择要跳转的原事项');
                setBusyId(null);
                return;
            }
            input.duplicateOfId = original;
        }
        try {
            await api.act(issue.id, issue.version ?? 1, input);
            setReason((prev) => ({ ...prev, [issue.id]: '' }));
            setMessage(`${issue.identifier} 已${TRIAGE_ACTION_LABEL[action]}`);
            reload();
        }
        catch (cause) {
            setMessage(cause instanceof Error ? cause.message : '操作失败');
        }
        finally {
            setBusyId(null);
        }
    };
    const selectedDetail = triageIssues.find((issue) => issue.id === detailId) ?? null;
    return (_jsxs("div", { className: "lw-page", "data-testid": "team-triage-page", children: [_jsx(PageHeader, { title: "\u5206\u8BCA\u961F\u5217", crumb: team ? `${team.name} / 分诊` : '分诊' }), message && _jsx("p", { className: "lw-triage-message", role: "status", children: message }), loading ? (_jsx(LoadingCard, {})) : error ? (_jsx("p", { className: "lw-error", role: "alert", children: error })) : !team || !triageEnabled ? (_jsx(EmptyState, { title: "\u56E2\u961F\u5206\u8BCA\u672A\u542F\u7528", hint: "\u5728\u56E2\u961F\u8BBE\u7F6E\u4E2D\u5F00\u542F\u300C\u5206\u8BCA\u961F\u5217\u300D\u540E\u5373\u53EF\u4F7F\u7528\u3002", action: undefined })) : groups.length === 0 ? (_jsx(EmptyState, { title: "\u5206\u8BCA\u961F\u5217\u4E3A\u7A7A", hint: "\u65B0\u5EFA\u4E8B\u9879\u65F6\u9009\u62E9\u8FDB\u5165\u5206\u8BCA\u961F\u5217\uFF0C\u6216\u628A\u4E8B\u9879\u6765\u6E90\u8BBE\u4E3A Inbox\u3002" })) : (_jsx("div", { className: "lw-triage-groups", "data-testid": "triage-groups", children: groups.map((group) => (_jsxs("section", { className: "lw-group", children: [_jsxs("div", { className: "lw-group__head", children: [_jsx("strong", { children: TRIAGE_STATE_LABEL[group.state] ?? group.state }), _jsx("span", { className: "lw-group__count", children: group.items.length })] }), group.items.map((issue) => (_jsxs("div", { className: "lw-triage-row", "data-testid": "triage-row", "data-state": issue.triageState ?? '', children: [_jsxs("div", { className: "lw-triage-row__main", children: [_jsx("span", { className: "lw-row__id", children: issue.identifier }), _jsx("span", { className: "lw-row__title", children: issue.title }), issue.triageSource && _jsxs("span", { className: "lw-triage-source", children: ["\u6765\u6E90\uFF1A", issue.triageSource] }), issue.triageReason && _jsxs("span", { className: "lw-triage-reason", children: ["\u539F\u56E0\uFF1A", issue.triageReason] }), _jsx("button", { className: "lw-link", type: "button", onClick: () => setDetailId(issue.id), children: "\u8BE6\u60C5" })] }), _jsxs("div", { className: "lw-triage-row__actions", children: [_jsx("input", { className: "lw-triage-reason-input", "aria-label": `${issue.identifier} 操作原因`, placeholder: "\u586B\u5199\u539F\u56E0\uFF08\u53EF\u9009\uFF09", value: reason[issue.id] ?? '', onChange: (event) => setReason((prev) => ({ ...prev, [issue.id]: event.target.value })) }), issue.triageState === 'pending' && (_jsxs(_Fragment, { children: [_jsxs("select", { "aria-label": `${issue.identifier} 接受后状态`, value: acceptState[issue.id] ?? '', onChange: (event) => setAcceptState((prev) => ({ ...prev, [issue.id]: event.target.value })), children: [_jsx("option", { value: "", children: "\u4FDD\u6301\u72B6\u6001" }), _jsx("option", { value: "todo", children: "Todo" }), _jsx("option", { value: "in_progress", children: "In Progress" }), _jsx("option", { value: "in_review", children: "In Review" })] }), _jsxs("select", { "aria-label": `${issue.identifier} 接受后优先级`, value: acceptPriority[issue.id] ?? '', onChange: (event) => setAcceptPriority((prev) => ({ ...prev, [issue.id]: event.target.value })), children: [_jsx("option", { value: "", children: "\u4FDD\u6301\u4F18\u5148\u7EA7" }), _jsx("option", { value: "low", children: "Low" }), _jsx("option", { value: "medium", children: "Medium" }), _jsx("option", { value: "high", children: "High" }), _jsx("option", { value: "urgent", children: "Urgent" })] }), _jsx("button", { type: "button", disabled: busyId === issue.id, onClick: () => void perform(issue, 'accept'), children: "\u63A5\u53D7" })] })), issue.triageState !== 'rejected' && (_jsx("button", { type: "button", disabled: busyId === issue.id, onClick: () => void perform(issue, 'defer'), children: "\u5EF6\u540E" })), _jsx("button", { type: "button", disabled: busyId === issue.id, onClick: () => {
                                                window.location.hash = `#/issue/${encodeURIComponent(issue.identifier)}`;
                                            }, title: "\u6253\u5F00\u4E8B\u9879\u8BE6\u60C5\u4EE5\u6307\u6D3E\u8D1F\u8D23\u4EBA", children: "\u6307\u6D3E" }), _jsx("button", { type: "button", disabled: busyId === issue.id, onClick: () => void perform(issue, 'reject'), children: "\u62D2\u7EDD" }), _jsxs("div", { className: "lw-triage-duplicate", children: [_jsx("input", { "aria-label": `${issue.identifier} 重复原事项`, placeholder: "\u539F\u4E8B\u9879 ID", value: duplicateOf[issue.id] ?? '', onChange: (event) => setDuplicateOf((prev) => ({ ...prev, [issue.id]: event.target.value })) }), _jsx("button", { type: "button", disabled: busyId === issue.id, onClick: () => void perform(issue, 'duplicate'), children: "\u6807\u8BB0\u91CD\u590D" })] })] })] }, issue.id)))] }, group.state))) })), selectedDetail && (_jsxs("div", { className: "lw-triage-detail", children: [_jsxs("div", { className: "lw-triage-detail__head", children: [_jsx("strong", { children: selectedDetail.identifier }), _jsx("button", { type: "button", onClick: () => setDetailId(null), children: "\u5173\u95ED" })] }), _jsx("p", { children: selectedDetail.title }), selectedDetail.triageReason && _jsxs("p", { className: "lw-triage-reason", children: ["\u539F\u56E0\uFF1A", selectedDetail.triageReason] }), _jsx(IssueDetail, { issue: selectedDetail, onClose: () => setDetailId(null), onSaved: () => reload(), api: createApiClient({
                            onError: () => { },
                            bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
                        }) })] }))] }));
}
//# sourceMappingURL=LinearPages.js.map