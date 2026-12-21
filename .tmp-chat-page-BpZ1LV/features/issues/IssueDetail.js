import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, createApiClient } from "../../lib/api.js";
import { ACCESS_TOKEN_KEY, createSessionApiClient, createSharedTokenStorage } from "../auth/session.js";
import { PRIORITY_LABEL } from "./types.js";
import { boardColumns, isCanceledState, isCompletedState, stateLabel } from "../workflow-states/model.js";
import { createIssueRelationsApi } from "./relations/api.js";
import { AssigneePicker } from "./AssigneePicker.js";
import { IssuePicker } from "./IssuePicker.js";
import { ALLOWED_ATTACHMENT_EXT, renderMarkdownPreview, validateAttachment } from "./relations/render.js";
import { RELATION_LABEL, RELATION_TYPES, subtaskProgressByState } from "./relations/types.js";
import { CommentThread } from "../comments/CommentThread.js";
import { createCommentsApi } from "../comments/api.js";
/**
 * Issue 详情抽屉（M1-4）。
 *
 * - 480px 右侧抽屉；`#/issue/DCL-1` 直开；Esc 关闭
 * - 行内编辑：标题/描述（编辑·预览）、state、priority、assignee、labels、project、milestone、estimate、dueDate
 * - 子 issue 进度、四类关系增删、附件（20MB/白名单）、活动时间线与评论
 */
const ALLOWED_EXT = ALLOWED_ATTACHMENT_EXT;
/** 与其余页面共用的登录态客户端：团队接口只认 Bearer，静态 token 仅作桌面门禁。 */
export function createIssueDetailClient() {
    return createApiClient({
        bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
        onError: () => { },
    });
}
/**
 * 取全部子 issue：服务端 `parentId` 过滤 + `nextCursor` 翻页，最多 20 页（2000 条）。
 * 不依赖首页是否包含父 issue，也不会因 >100 条而截断。
 */
async function loadSubtasks(client, parentId) {
    const rows = [];
    let cursor;
    for (let page = 0; page < 20; page += 1) {
        const data = await client.get('/api/issues', {
            query: { limit: 100, parentId, includeArchived: true, ...(cursor ? { cursor } : {}) },
        });
        const items = data.items ?? [];
        rows.push(...items);
        const next = data.nextCursor ?? null;
        if (!next || items.length === 0)
            break;
        cursor = next;
    }
    return rows;
}
export function IssueDetail({ issue, onRun, running = false, onClose, onSaved, api, states }) {
    const stateColumns = boardColumns(states);
    // TAN-11008 返修④：按「事项 ID + 实际团队」绑定每次请求。
    // generation 在切项时自增；旧作用域的响应一律丢弃，避免覆盖新事项记录。
    const scopeRef = useRef({
        issueId: issue.id,
        teamId: issue.teamId ?? null,
        generation: 0,
    });
    const currentScope = scopeRef.current;
    if (currentScope.issueId !== issue.id) {
        // 实例复用切项：立刻换作用域（含新事项的团队），generation 自增使旧响应作废。
        scopeRef.current = {
            issueId: issue.id,
            teamId: issue.teamId ?? null,
            generation: currentScope.generation + 1,
        };
    }
    // 用一个稳定的客户端工厂：每次请求显式带上当时作用域的团队，绝不再共享可变 ref。
    // 即便调用方注入了 api（我的事项/团队事项的分诊详情入口），也按事项实际归属加团队头。
    const baseClient = useMemo(() => api ?? null, [api]);
    const clientFor = useCallback((scope) => {
        const base = baseClient ?? createSessionApiClient(scope.teamId);
        const signedIn = Boolean(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY));
        if (!baseClient || !scope.teamId || !signedIn)
            return base;
        const withTeam = (options) => ({
            ...options,
            headers: { ...options?.headers, 'x-daex-team': scope.teamId ?? '' },
        });
        return {
            request: (path, options) => base.request(path, withTeam(options)),
            get: (path, options) => base.get(path, withTeam(options)),
            post: (path, body, options) => base.post(path, body, withTeam(options)),
            patch: (path, body, options) => base.patch(path, body, withTeam(options)),
            put: (path, body, options) => base.put(path, body, withTeam(options)),
            delete: (path, options) => base.delete(path, withTeam(options)),
        };
    }, [baseClient]);
    const isCurrent = useCallback((scope) => scopeRef.current.generation === scope.generation &&
        scopeRef.current.issueId === scope.issueId, []);
    // UI/选择器用的客户端随作用域（事项 ID + 实际团队）变化而重建；
    // 切到新事项后选择器首轮搜索即带新团队，不会复用旧团队的客户端。
    const scopeKey = `${scopeRef.current.issueId}|${scopeRef.current.teamId ?? ''}`;
    const client = useMemo(() => clientFor(scopeRef.current), [clientFor, scopeKey]);
    const relationsApi = useMemo(() => createIssueRelationsApi(client), [client]);
    const [detail, setDetail] = useState(null);
    // TAN-11019：候选查询与写回用事项真实团队（详情返回优先），不跟随当前选中团队。
    const issueTeamId = detail?.teamId ?? issue.teamId ?? '';
    const teamHeaders = useMemo(() => {
        const headers = {};
        if (issueTeamId)
            headers['x-daex-team'] = issueTeamId;
        return headers;
    }, [issueTeamId]);
    const [subtasks, setSubtasks] = useState([]);
    const [relations, setRelations] = useState([]);
    const [attachments, setAttachments] = useState([]);
    const [activities, setActivities] = useState([]);
    const [error, setError] = useState('');
    const [editingDesc, setEditingDesc] = useState(false);
    const [draftTitle, setDraftTitle] = useState(issue.title);
    const [draftDesc, setDraftDesc] = useState('');
    const [relationType, setRelationType] = useState('blocks');
    const [relationTarget, setRelationTarget] = useState(null);
    const [relationPickerKey, setRelationPickerKey] = useState(0);
    const [parentPickerKey, setParentPickerKey] = useState(0);
    const [newSubtaskTitle, setNewSubtaskTitle] = useState('');
    const [busyAction, setBusyAction] = useState(false);
    const [uploadError, setUploadError] = useState('');
    const [projects, setProjects] = useState([]);
    const [milestones, setMilestones] = useState([]);
    const titleTimer = useRef(null);
    const descTimer = useRef(null);
    const currentState = detail?.state ?? issue.state;
    const stateOptions = stateColumns.some((column) => column.state === currentState)
        ? stateColumns
        : [...stateColumns, { state: currentState, label: stateLabel(currentState, states) }];
    const refresh = useCallback(async () => {
        // 捕获当前作用域：切项后 generation 变化，旧响应直接丢弃，不覆盖新事项。
        const scope = scopeRef.current;
        const client = clientFor(scope);
        const relationsApi = createIssueRelationsApi(client);
        try {
            const [full, subtaskRows, rel, att, act, projectList] = await Promise.all([
                client.get(`/api/issues/${encodeURIComponent(scope.issueId)}`, {
                    headers: teamHeaders,
                }),
                loadSubtasks(client, scope.issueId),
                relationsApi.listRelations(scope.issueId, { includeReverse: true }),
                relationsApi.listAttachments(scope.issueId),
                client.get(`/api/issues/${encodeURIComponent(scope.issueId)}/activities`, {
                    headers: teamHeaders,
                }),
                client
                    .get('/api/projects', {
                    ...(issueTeamId ? { query: { teamId: issueTeamId, limit: 100 } } : {}),
                    headers: teamHeaders,
                })
                    .catch(() => []),
            ]);
            if (!isCurrent(scope))
                return;
            // 服务端返回的归属团队为准；只更新仍活跃的作用域。
            scopeRef.current = {
                ...scopeRef.current,
                teamId: full.teamId ?? scope.teamId ?? null,
            };
            setProjects(projectList);
            setDetail(full);
            setDraftTitle(full.title);
            setDraftDesc(full.description ?? '');
            setSubtasks(subtaskRows);
            setRelations(rel);
            setAttachments(att);
            setActivities(act.items ?? []);
            setError('');
        }
        catch (e) {
            if (!isCurrent(scope))
                return;
            setError(e instanceof ApiError ? e.message : e instanceof Error ? e.message : '加载详情失败');
        }
    }, [clientFor, isCurrent, issueTeamId, teamHeaders]);
    // 切项后必须重新读取：refresh 本身稳定，显式依赖 issue.id 触发首轮读取。
    useEffect(() => {
        void refresh();
    }, [refresh, issue.id]);
    // TAN-11019：里程碑候选只来自事项当前项目；换项目时同步清空旧里程碑。
    useEffect(() => {
        let active = true;
        const scope = scopeRef.current;
        const projectId = detail?.projectId;
        if (!projectId) {
            setMilestones([]);
            return;
        }
        void client
            .get(`/api/projects/${encodeURIComponent(projectId)}`, { headers: teamHeaders })
            .then((body) => {
            if (active && isCurrent(scope))
                setMilestones(body.milestones ?? []);
        })
            .catch(() => {
            if (active && isCurrent(scope))
                setMilestones([]);
        });
        return () => { active = false; };
    }, [client, detail?.projectId, teamHeaders, isCurrent]);
    // Esc 关闭
    useEffect(() => {
        const onKey = (event) => {
            if (event.key === 'Escape')
                onClose();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);
    const patch = useCallback(async (input) => {
        if (!detail)
            return;
        const scope = scopeRef.current;
        const client = clientFor(scope);
        try {
            const next = await client.patch(`/api/issues/${encodeURIComponent(scope.issueId)}`, { ...input, version: detail.version }, { headers: teamHeaders });
            if (!isCurrent(scope))
                return;
            setDetail(next);
            onSaved?.({
                title: next.title,
                state: next.state,
                priority: next.priority,
                projectId: next.projectId,
                milestoneId: next.milestoneId,
                teamId: next.teamId,
                version: next.version,
            });
            setError('');
        }
        catch (e) {
            if (!isCurrent(scope))
                return;
            const message = e instanceof ApiError && e.status === 409
                ? '该事项已被其他人修改，请刷新后重试'
                : e instanceof Error
                    ? e.message
                    : '保存失败';
            setError(message);
        }
    }, [clientFor, detail, isCurrent, onSaved, teamHeaders]);
    const teamId = detail?.teamId ?? issue.teamId ?? '';
    const relationExcludeIds = useMemo(() => [issue.id, ...relations.map((relation) => relation.relatedIssueId)], [issue.id, relations]);
    const parentExcludeIds = useMemo(() => [issue.id, ...subtasks.map((task) => task.id)], [issue.id, subtasks]);
    const runAction = useCallback(async (action, failureMessage) => {
        // 动作绑定到发起时的事项；切换后旧动作不能刷新/覆盖新事项数据。
        const scope = scopeRef.current;
        setBusyAction(true);
        setError('');
        try {
            await action();
            if (!isCurrent(scope))
                return;
            await refresh();
        }
        catch (e) {
            if (!isCurrent(scope))
                return;
            setError(e instanceof ApiError ? e.message : e instanceof Error ? e.message : failureMessage);
        }
        finally {
            if (isCurrent(scope))
                setBusyAction(false);
        }
    }, [isCurrent, refresh]);
    const createSubtask = useCallback(async () => {
        const title = newSubtaskTitle.trim();
        if (!title) {
            setError('请输入子事项标题');
            return;
        }
        if (!teamId) {
            setError('当前事项缺少团队，无法新建子事项');
            return;
        }
        await runAction(async () => {
            await client.post('/api/issues', { teamId, title, parentId: issue.id });
            setNewSubtaskTitle('');
        }, '新建子事项失败');
    }, [client, issue.id, newSubtaskTitle, runAction, teamId]);
    const attachSubtask = useCallback(async (target) => {
        await runAction(async () => {
            await client.patch(`/api/issues/${encodeURIComponent(target.id)}`, {
                parentId: issue.id,
                version: target.version ?? 1,
            });
            setParentPickerKey((key) => key + 1);
        }, '挂接子事项失败');
    }, [client, issue.id, runAction]);
    const detachSubtask = useCallback(async (task) => {
        await runAction(async () => {
            await client.patch(`/api/issues/${encodeURIComponent(task.id)}`, {
                parentId: null,
                version: task.version ?? 1,
            });
        }, '解除子事项归属失败');
    }, [client, runAction]);
    const addRelation = useCallback(async () => {
        if (!relationTarget) {
            setError('请先搜索并选择要关联的事项');
            return;
        }
        await runAction(async () => {
            await relationsApi.addRelation(issue.id, relationType, relationTarget.id);
            setRelationTarget(null);
            setRelationPickerKey((key) => key + 1);
        }, '添加关联失败');
    }, [issue.id, relationTarget, relationType, relationsApi, runAction]);
    // 标题/描述：300ms 防抖落库
    const onTitleChange = (value) => {
        setDraftTitle(value);
        if (titleTimer.current)
            clearTimeout(titleTimer.current);
        titleTimer.current = setTimeout(() => void patch({ title: value.trim() || '未命名' }), 300);
    };
    const onDescChange = (value) => {
        setDraftDesc(value);
        if (descTimer.current)
            clearTimeout(descTimer.current);
        descTimer.current = setTimeout(() => void patch({ description: value }), 300);
    };
    const progress = subtaskProgressByState(subtasks, (state) => isCompletedState(state, states), (state) => isCanceledState(state, states));
    return (_jsxs("aside", { className: "issue-detail", "data-testid": "issue-detail", style: {
            width: 'min(480px, 100vw)',
            position: 'fixed',
            top: 0,
            right: 0,
            height: '100dvh',
            overflowY: 'auto',
            background: 'var(--panel)',
            borderLeft: '1px solid var(--border)',
            boxShadow: 'var(--shadow-pop)',
            zIndex: 50,
            padding: 16,
        }, children: [_jsxs("header", { className: "issue-detail-head", children: [_jsx("span", { className: "mono", children: detail?.identifier ?? issue.identifier }), onRun && (_jsx("button", { type: "button", className: "btn btn-primary", "data-testid": "issue-detail-run", onClick: onRun, disabled: running, style: { marginLeft: 8 }, children: running ? '运行中…' : '运行' })), _jsx("button", { type: "button", "aria-label": "\u5173\u95ED\u8BE6\u60C5", onClick: onClose, "data-testid": "issue-detail-close", children: "\u00D7" })] }), _jsx("span", { className: "sr-only", "data-testid": "issue-detail-title", children: draftTitle }), error && (_jsx("div", { className: "issue-detail-error", role: "alert", "data-testid": "detail-error", children: error })), _jsxs("section", { className: "issue-detail-body", children: [_jsx("input", { className: "detail-title", "aria-label": "\u6807\u9898", value: draftTitle, onChange: (event) => onTitleChange(event.target.value) }), _jsxs("div", { className: "detail-desc", children: [_jsx("div", { className: "detail-desc-bar", children: _jsx("button", { type: "button", onClick: () => setEditingDesc((v) => !v), "data-testid": "desc-toggle", children: editingDesc ? '预览' : '编辑' }) }), editingDesc ? (_jsx("textarea", { "aria-label": "\u63CF\u8FF0", value: draftDesc, onChange: (event) => onDescChange(event.target.value), rows: 8 })) : (_jsx("div", { className: "markdown", "data-testid": "desc-preview", dangerouslySetInnerHTML: { __html: renderMarkdownPreview(draftDesc) } }))] }), _jsxs("div", { className: "detail-props", children: [_jsxs("label", { children: ["\u72B6\u6001", _jsx("select", { "aria-label": "\u72B6\u6001", value: currentState, onChange: (event) => void patch({ state: event.target.value }), children: stateOptions.map(({ state, label }) => (_jsx("option", { value: state, children: label }, state))) })] }), _jsxs("label", { children: ["\u4F18\u5148\u7EA7", _jsx("select", { "aria-label": "\u4F18\u5148\u7EA7", value: detail?.priority ?? issue.priority, onChange: (event) => void patch({ priority: event.target.value }), children: Object.entries(PRIORITY_LABEL).map(([value, label]) => (_jsx("option", { value: value, children: label }, value))) })] }), _jsxs("div", { className: "detail-assignee", children: [_jsx("span", { className: "detail-assignee__label", children: "\u8D1F\u8D23\u4EBA" }), _jsx(AssigneePicker, { ...(detail?.teamId ? { teamId: detail.teamId } : {}), value: detail?.assigneeType && detail?.assigneeId
                                            ? { type: detail.assigneeType, id: detail.assigneeId }
                                            : (issue.assignee ?? null), onChange: (next) => void patch({ assigneeType: next?.type ?? null, assigneeId: next?.id ?? null }) })] }), _jsxs("label", { children: ["\u9879\u76EE", _jsxs("select", { "aria-label": "\u9879\u76EE", value: detail?.projectId ?? '', onChange: (event) => {
                                            const projectId = event.target.value || null;
                                            void patch({ projectId, milestoneId: null });
                                        }, children: [_jsx("option", { value: "", children: "\u65E0\u9879\u76EE" }), projects.map((project) => (_jsx("option", { value: project.id, children: project.name }, project.id)))] })] }), _jsxs("label", { children: ["\u91CC\u7A0B\u7891", _jsxs("select", { "aria-label": "\u91CC\u7A0B\u7891", value: detail?.milestoneId ?? '', disabled: !detail?.projectId, onChange: (event) => void patch({ milestoneId: event.target.value || null }), children: [_jsx("option", { value: "", children: "\u672A\u5206\u914D" }), milestones.map((milestone) => (_jsx("option", { value: milestone.id, children: milestone.name }, milestone.id)))] })] }), _jsxs("label", { children: ["\u4F30\u70B9", _jsx("input", { "aria-label": "\u4F30\u70B9", type: "number", min: 0, defaultValue: detail?.estimate ?? '', onBlur: (event) => void patch({ estimate: event.target.value === '' ? null : Number(event.target.value) }) })] }), _jsxs("label", { children: ["\u622A\u6B62\u65E5\u671F", _jsx("input", { "aria-label": "\u622A\u6B62\u65E5\u671F", type: "date", defaultValue: detail?.dueAt?.slice(0, 10) ?? '', onBlur: (event) => void patch({ dueAt: event.target.value || null }) })] }), _jsxs("label", { children: ["\u6807\u7B7E\uFF08\u9017\u53F7\u5206\u9694\uFF09", _jsx("input", { "aria-label": "\u6807\u7B7E", defaultValue: (issue.labelIds ?? []).join(','), onBlur: (event) => void patch({
                                            labelIds: event.target.value
                                                .split(',')
                                                .map((item) => item.trim())
                                                .filter(Boolean),
                                        }) })] })] }), _jsxs("section", { className: "detail-subtasks", "data-testid": "subtasks", children: [_jsxs("div", { className: "detail-section__head", children: [_jsxs("h3", { children: ["\u5B50\u4E8B\u9879 ", _jsxs("span", { className: "count", children: [progress.done, "/", progress.total] })] }), _jsxs("span", { className: "muted", children: [progress.percent, "%"] })] }), _jsx("div", { className: "progress-bar", "aria-label": `子任务完成 ${progress.percent}%`, children: _jsx("span", { style: { width: `${progress.percent}%` } }) }), _jsxs("ul", { className: "detail-subtasks__list", children: [subtasks.map((task) => (_jsxs("li", { "data-testid": `subtask-${task.identifier}`, children: [_jsx("a", { className: "mono detail-subtask__link", href: `#/issue/${encodeURIComponent(task.identifier)}`, "data-testid": `subtask-link-${task.identifier}`, children: task.identifier }), _jsx("span", { className: `status status-${task.state}`, children: stateLabel(task.state, states) }), _jsx("span", { className: "detail-subtask__title", children: task.title }), task.archivedAt && _jsx("span", { className: "badge", children: "\u5DF2\u5F52\u6863" }), _jsx("button", { type: "button", className: "detail-subtask__detach", "data-testid": `subtask-detach-${task.identifier}`, disabled: busyAction, onClick: () => void detachSubtask(task), children: "\u89E3\u9664\u5F52\u5C5E" })] }, task.id))), subtasks.length === 0 && _jsx("li", { className: "muted", children: "\u6682\u65E0\u5B50\u4E8B\u9879" })] }), _jsxs("div", { className: "detail-subtasks__create", children: [_jsx("input", { "aria-label": "\u65B0\u5B50\u4E8B\u9879\u6807\u9898", placeholder: "\u65B0\u5B50\u4E8B\u9879\u6807\u9898", value: newSubtaskTitle, onChange: (event) => setNewSubtaskTitle(event.target.value) }), _jsx("button", { type: "button", "data-testid": "subtask-create", disabled: busyAction || !newSubtaskTitle.trim(), onClick: () => void createSubtask(), children: "\u65B0\u5EFA\u5B50\u4E8B\u9879" })] }), _jsxs("details", { className: "detail-subtasks__attach", children: [_jsx("summary", { children: "\u6302\u63A5\u5DF2\u6709\u4E8B\u9879" }), _jsx(IssuePicker, { client: client, teamId: teamId || undefined, excludeIds: parentExcludeIds, onSelect: (option) => void attachSubtask(option), placeholder: "\u641C\u7D22\u7F16\u53F7\u6216\u6807\u9898\u4EE5\u6302\u63A5\u5B50\u4E8B\u9879", testIdPrefix: "parent-issue-picker" }, parentPickerKey)] })] }), _jsxs("section", { className: "detail-relations", "data-testid": "relations", children: [_jsxs("div", { className: "detail-section__head", children: [_jsx("h3", { children: "\u5173\u8054" }), _jsx("span", { className: "muted", children: "\u542B\u53CD\u5411\u5173\u7CFB" })] }), _jsxs("ul", { children: [relations.map((relation) => (_jsxs("li", { "data-testid": `relation-${relation.id}`, children: [_jsx("span", { className: "badge", children: RELATION_LABEL[relation.type] }), relation.direction === 'incoming' && _jsx("span", { className: "muted", children: "\uFF08\u53CD\u5411\uFF09" }), _jsx("a", { className: "mono detail-relation__link", href: `#/issue/${encodeURIComponent(relation.relatedIdentifier)}`, title: "\u8DF3\u8F6C\u5230\u5173\u8054\u4E8B\u9879", "data-testid": `relation-link-${relation.relatedIdentifier}`, children: relation.relatedIdentifier }), _jsx("span", { className: "detail-relation__title", children: relation.relatedTitle }), _jsx("button", { type: "button", "aria-label": "\u5220\u9664\u5173\u7CFB", "data-testid": `relation-remove-${relation.id}`, disabled: busyAction, onClick: () => void runAction(() => relationsApi.removeRelation(issue.id, relation.id), '删除关系失败').then(refresh), children: "\u00D7" })] }, `${relation.id}-${relation.direction}`))), relations.length === 0 && _jsx("li", { className: "muted", children: "\u6682\u65E0\u5173\u8054" })] }), _jsxs("div", { className: "relation-add", children: [_jsx("select", { "aria-label": "\u5173\u7CFB\u7C7B\u578B", value: relationType, onChange: (event) => setRelationType(event.target.value), children: RELATION_TYPES.map((type) => (_jsx("option", { value: type, children: RELATION_LABEL[type] }, type))) }), _jsx(IssuePicker, { client: client, teamId: teamId || undefined, excludeIds: relationExcludeIds, selectedId: relationTarget?.id ?? null, onSelect: setRelationTarget, placeholder: "\u641C\u7D22\u7F16\u53F7\u6216\u6807\u9898\u9009\u62E9\u4E8B\u9879", testIdPrefix: "relation-issue-picker" }, relationPickerKey), relationTarget && (_jsxs("p", { className: "relation-add__selected", "data-testid": "relation-selected", children: ["\u5DF2\u9009\u62E9 ", _jsx("span", { className: "mono", children: relationTarget.identifier }), " ", relationTarget.title] })), _jsx("button", { type: "button", "data-testid": "relation-add", disabled: !relationTarget || busyAction, onClick: () => void addRelation(), children: "\u6DFB\u52A0" })] })] }), _jsxs("section", { className: "detail-attachments", "data-testid": "attachments", children: [_jsx("h3", { children: "\u9644\u4EF6\uFF08\u226420MB\uFF09" }), _jsx("input", { type: "file", "aria-label": "\u4E0A\u4F20\u9644\u4EF6", accept: ALLOWED_EXT.join(','), onChange: (event) => {
                                    const file = event.target.files?.[0];
                                    if (!file)
                                        return;
                                    const message = validateAttachment(file);
                                    if (message) {
                                        setUploadError(message);
                                        return;
                                    }
                                    setUploadError('');
                                    void relationsApi
                                        .uploadAttachment(issue.id, file)
                                        .then(refresh)
                                        .catch((e) => setUploadError(e instanceof Error ? e.message : '上传失败'));
                                } }), uploadError && (_jsx("p", { className: "issue-detail-error", role: "alert", "data-testid": "attachment-error", children: uploadError })), _jsx("ul", { children: attachments.map((file) => (_jsxs("li", { children: [_jsx("a", { href: `/api/issues/${issue.id}/attachments/${file.id}`, target: "_blank", rel: "noreferrer", children: file.name }), _jsxs("span", { className: "muted", children: [(file.size / 1024).toFixed(0), " KB"] }), _jsx("button", { type: "button", "aria-label": "\u5220\u9664\u9644\u4EF6", onClick: () => void relationsApi.removeAttachment(issue.id, file.id).then(refresh), children: "\u00D7" })] }, file.id))) })] }), _jsxs("section", { className: "detail-timeline", "data-testid": "timeline", children: [_jsx("h3", { children: "\u6D3B\u52A8" }), _jsx("ul", { children: activities.slice(0, 20).map((activity) => {
                                    const reason = activity.metadata?.['reason'];
                                    const action = activity.metadata?.['action'];
                                    return (_jsxs("li", { children: [_jsx("span", { className: "mono", children: activity.createdAt.slice(0, 16).replace('T', ' ') }), ' ', activity.kind, typeof action === 'string' && activity.kind.startsWith('issue.triage_')
                                                ? `（${action}）`
                                                : '', typeof reason === 'string' && reason.trim()
                                                ? _jsxs("span", { className: "activity-reason", title: "\u64CD\u4F5C\u539F\u56E0", children: [" \u00B7 \u539F\u56E0\uFF1A", reason] })
                                                : null, activity.actorId && _jsxs("span", { className: "activity-actor", children: [" \u00B7 ", activity.actorId] })] }, activity.id));
                                }) }), _jsx("h3", { children: "\u8BC4\u8BBA" }), _jsx(CommentThread, { issueId: issue.id, api: createCommentsApi(client) })] })] })] }));
}
//# sourceMappingURL=IssueDetail.js.map