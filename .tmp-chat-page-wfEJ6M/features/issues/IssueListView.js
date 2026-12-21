import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { avatarColor, initials } from "./assignee-model.js";
import { ALL_COLUMNS, DEFAULT_VIEW, PRIORITY_LABEL, } from "./types.js";
import { stateLabel } from "../workflow-states/model.js";
import { workflowStates } from "../workflow-states/api.js";
import { applyFilters, clearFilters, hasActiveFilters, removeChip, sortIssues, toChips, toggleFilterValue, } from "./filters/model.js";
import { flattenGroups, groupIssues } from "./filters/grouping.js";
import { parseView, toSearchParams } from "./filters/url-state.js";
import { clearViewCache, currentViewContext, extractSharedViewToken, loadViewCache, saveViewCache, ViewApi, ViewRequestGuard, viewContextKey, } from "./views.js";
import { ApiIssueSource } from "./data.js";
import { extractIssueParam, resolveSelectedIssue, selectionNotice } from "./issue-selection.js";
import { IssueDetail } from "./IssueDetail.js";
import { createRunApi } from "../runs/api.js";
import { PriorityBadge } from "./priority.js";
import { LabelGroupManager, LabelPicker } from "../labels/label-components.js";
import { createLabelApi, createLabelGroupApi } from "../labels/api.js";
import { createIssueApi } from "./issues-api.js";
import { IssueBoardView } from "./IssueBoardView.js";
import { IssuePageController, } from "../labels/page-controller.js";
import { LabelManager } from "../labels/label-components.js";
import { createApiClient, toast } from "../../lib/api.js";
import { AUTH_CHANGED_EVENT, ACCESS_TOKEN_KEY, createSessionApiClient, createSharedTokenStorage } from "../auth/session.js";
import { readCurrentTeam, TEAM_CHANGED_EVENT } from "../teams/team-context.js";
import { mapApiIssue } from "./data.js";
const CONTROLLER_STATE = {
    'in-progress': 'in_progress',
    todo: 'todo',
    done: 'done',
    blocked: 'canceled',
};
/** controller 行 → 列表行（保持视图类型不变）。 */
function fromControllerRow(row) {
    return {
        id: row.id,
        identifier: row.identifier,
        title: row.title,
        state: CONTROLLER_STATE[row.status] ?? 'todo',
        priority: row.priority,
        assignee: row.assigneeId
            ? { type: row.assigneeType ?? 'user', id: row.assigneeId }
            : null,
        labelIds: row.labels,
        version: row.version,
        projectId: row.projectId,
        updatedAt: row.updatedAt || new Date().toISOString(),
        createdAt: row.updatedAt || new Date().toISOString(),
    };
}
/** 列表行 → controller 行（seed/性能模式注入用）。 */
function toControllerRow(row) {
    const status = row.state === 'in_progress' || row.state === 'in_review'
        ? 'in-progress'
        : row.state === 'done'
            ? 'done'
            : row.state === 'canceled'
                ? 'blocked'
                : 'todo';
    return {
        id: row.id,
        identifier: row.identifier,
        title: row.title,
        status,
        priority: row.priority,
        labels: row.labelIds ?? [],
        assignee: row.assignee?.id ?? '未指派',
        assigneeType: row.assignee?.type ?? null,
        assigneeId: row.assignee?.id ?? null,
        projectId: row.projectId ?? null,
        updatedAt: row.updatedAt,
        version: row.version ?? 1,
    };
}
const ROW_HEIGHT = { compact: 32, comfortable: 42 };
/** 关闭虚拟化时的行条目：按固定行高铺满（测试/小屏）。 */
function flatItems(virtualizer, count) {
    void virtualizer;
    return Array.from({ length: count }, (_, index) => ({
        index,
        size: 42,
        start: index * 42,
        key: index,
    }));
}
const GROUP_HEADER_HEIGHT = 36;
const OVERSCAN = 8;
export function IssueListView({ source, initialSearch, onUrlChange, labelsApi: injectedLabels, issuesApi: injectedIssues, groupApi: injectedGroups, virtualize = false, teamId = null, states: statesProp, }) {
    // 按当前团队加载状态配置；显式传入的 states 优先（测试/嵌入方可覆盖）。
    const [loadedStates, setLoadedStates] = useState([]);
    useEffect(() => {
        const statesTeamId = teamId ?? (typeof localStorage === 'undefined' ? null : readCurrentTeam(localStorage));
        if (!statesTeamId) {
            setLoadedStates([]);
            return;
        }
        let alive = true;
        workflowStates(statesTeamId)
            .then((items) => {
            if (alive)
                setLoadedStates(items);
        })
            .catch(() => {
            if (alive)
                setLoadedStates([]);
        });
        return () => {
            alive = false;
        };
    }, [teamId]);
    const states = statesProp ?? loadedStates;
    const search = initialSearch ?? (typeof location === 'undefined' ? '' : location.search);
    const [view, setView] = useState(() => parseView(new URLSearchParams(search)));
    const [issues, setIssues] = useState([]);
    const [state, setState] = useState('loading');
    const [error, setError] = useState('');
    const [viewContext, setViewContext] = useState(() => currentViewContext(teamId));
    const [initialCache] = useState(() => loadViewCache(viewContext));
    const [views, setViews] = useState(initialCache.views);
    const [activeViewId, setActiveViewId] = useState(initialCache.activeViewId);
    const [showColumns, setShowColumns] = useState(false);
    const [boardMode, setBoardMode] = useState(false);
    const [swimlane, setSwimlane] = useState('none');
    const [hiddenColumns, setHiddenColumns] = useState([]);
    // 深链 `#/issues?issue=DCL-1`：加载完成后选中并打开详情。
    const [deepLinkIssue] = useState(() => extractIssueParam(search, typeof location === 'undefined' ? '' : location.hash));
    const [selectedIssueId, setSelectedIssueId] = useState(null);
    // 关闭深链详情后不要立刻被深链重新打开。
    const [dismissedDeepLink, setDismissedDeepLink] = useState(false);
    const api = useRef(new ViewApi());
    // TAN-11011 返修：标签接口按当前团队鉴权，每次请求动态读取登录态与当前团队。
    const labelAccessOptions = {
        bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
        getTeamId: () => teamId ?? readCurrentTeam(typeof localStorage === 'undefined' ? null : localStorage),
    };
    const labelsApi = useRef(injectedLabels ?? createLabelApi(labelAccessOptions));
    // TAN-11008 返修④：登录后列表请求必须带团队上下文（JWT 下缺 x-daex-team 会被 ACL 拒）。
    // 动态读取当前团队：团队/登录态切换后下一次请求即使用新团队，不会沿用旧 ref。
    const listTeamRef = useRef(teamId);
    listTeamRef.current =
        teamId ?? readCurrentTeam(typeof localStorage === 'undefined' ? null : localStorage);
    const issuesApi = useRef(injectedIssues ??
        createIssueApi({
            client: createSessionApiClient(() => listTeamRef.current),
        }));
    const groupApi = useRef(injectedGroups ?? createLabelGroupApi(labelAccessOptions));
    const [showManager, setShowManager] = useState(false);
    const [showGroupManager, setShowGroupManager] = useState(false);
    const [showViewManager, setShowViewManager] = useState(false);
    const [viewName, setViewName] = useState('');
    const [viewScope, setViewScope] = useState('personal');
    const [viewBusy, setViewBusy] = useState(false);
    const [viewError, setViewError] = useState('');
    const [sharedLink, setSharedLink] = useState('');
    const contextKey = viewContextKey(viewContext);
    const requestGuard = useRef(new ViewRequestGuard());
    const sharedGuard = useRef(new ViewRequestGuard());
    const appliedContext = useRef(contextKey);
    // 会话/团队变化立即换上下文：登录、退出、切团队、token 刷新都同步更新缓存键。
    useEffect(() => {
        const sync = () => {
            const next = currentViewContext(teamId);
            setViewContext((previous) => {
                if (viewContextKey(previous) === viewContextKey(next))
                    return previous;
                // 先让所有进行中的读/写请求作废，避免迟到响应落到新上下文。
                requestGuard.current.invalidate();
                sharedGuard.current.invalidate();
                return next;
            });
        };
        sync();
        if (typeof window === 'undefined')
            return;
        window.addEventListener(TEAM_CHANGED_EVENT, sync);
        window.addEventListener(AUTH_CHANGED_EVENT, sync);
        window.addEventListener('storage', sync);
        return () => {
            window.removeEventListener(TEAM_CHANGED_EVENT, sync);
            window.removeEventListener(AUTH_CHANGED_EVENT, sync);
            window.removeEventListener('storage', sync);
        };
    }, [teamId]);
    // 服务端视图跨设备回读；按当前上下文隔离缓存，迟到请求直接丢弃。
    useEffect(() => {
        const request = requestGuard.current.begin(contextKey);
        const controller = new AbortController();
        const cached = loadViewCache(viewContext);
        const switched = appliedContext.current !== contextKey;
        appliedContext.current = contextKey;
        // 立即清掉上一上下文的界面状态，再装入当前上下文自己的缓存。
        setViews([]);
        setActiveViewId(null);
        setSharedLink('');
        if (switched) {
            // 账号/团队切换：旧筛选、选中项、分享/编辑面板都不能留给新上下文。
            setView(DEFAULT_VIEW);
            setSelectedIssueId(null);
            setDismissedDeepLink(true);
            setShowViewManager(false);
            setViewName('');
            setViewScope('personal');
            setViewError('');
            setViewBusy(false);
        }
        setViews(cached.views);
        setActiveViewId(cached.activeViewId);
        void api.current.listViews(teamId, controller.signal).then((result) => {
            if (!request.isCurrent())
                return;
            if (!result.ok) {
                if (result.reason === 'unauthorized' || result.reason === 'forbidden') {
                    // 401/403 后不再展示任何缓存，避免串到其他账号。
                    clearViewCache(viewContext);
                    setViews([]);
                    setActiveViewId(null);
                }
                else if (result.reason === 'error') {
                    setViews([]);
                    setActiveViewId(null);
                }
                // offline：保留当前上下文缓存（loadViewCache 的结果），不显示别人的数据。
                return;
            }
            const active = result.views.some((item) => item.id === cached.activeViewId)
                ? cached.activeViewId
                : null;
            setViews(result.views);
            setActiveViewId(active);
            saveViewCache(viewContext, { views: result.views, activeViewId: active });
        });
        return () => {
            controller.abort();
        };
        // 筛选由 URL 自身驱动，列表刷新只跟上下文/团队走，避免 URL 回写时重拉并清空。
    }, [contextKey, teamId]);
    // 分享深链单独读取：只在同一代请求内应用共享配置。
    useEffect(() => {
        const token = extractSharedViewToken(search, typeof location === 'undefined' ? '' : location.hash);
        if (!token)
            return;
        const request = sharedGuard.current.begin(contextKey);
        void api.current
            .getShared(token)
            .then((shared) => {
            if (!request.isCurrent())
                return;
            setView(shared.config);
            setActiveViewId(null);
            toast(`已打开共享视图：${shared.name}`, 'info');
        })
            .catch((error) => {
            if (!request.isCurrent())
                return;
            toast(error instanceof Error ? error.message : '无法打开共享视图');
        });
    }, [contextKey, search]);
    const effectiveTeamId = teamId ?? (typeof localStorage === 'undefined' ? null : readCurrentTeam(localStorage));
    const controller = useRef(new IssuePageController({
        issuesApi: issuesApi.current,
        labelsApi: labelsApi.current,
        groupApi: groupApi.current,
        teamId: effectiveTeamId ?? undefined,
        // 单一数据源：issues/labels/groups 都来自 controller state。
        onState: (next) => {
            setLabels(next.labels);
            setLabelGroups(next.groups);
            setIssues(next.issues.map(fromControllerRow));
            if (next.offline)
                setState('ready');
        },
        onError: (message) => toast(message),
    }));
    const [labels, setLabels] = useState([]);
    const [labelGroups, setLabelGroups] = useState([]);
    const [fallbackLabels, setFallbackLabels] = useState([]);
    const fallbackRequested = useRef(false);
    const displayLabels = labels.length > 0 ? labels : fallbackLabels;
    const displayGroups = labelGroups;
    const [assigneeNames, setAssigneeNames] = useState({});
    const [labelEditorFor, setLabelEditorFor] = useState(null);
    // 加载负责人姓名（agent + 当前团队成员），列表/看板显示真实名字而不是 id。
    useEffect(() => {
        let cancelled = false;
        const token = (() => { try {
            return localStorage.getItem('daex.token') ?? '';
        }
        catch {
            return '';
        } })();
        const headers = token ? { 'x-daex-token': token } : {};
        void fetch('/api/agents', { headers })
            .then((response) => response.json())
            .then((body) => {
            if (cancelled)
                return;
            const next = {};
            for (const item of body.items ?? [])
                if (item.id && item.name)
                    next[item.id] = item.name;
            setAssigneeNames((prev) => ({ ...prev, ...next }));
        })
            .catch(() => undefined);
        const team = typeof localStorage === 'undefined' ? null : readCurrentTeam(localStorage);
        if (team) {
            void fetch(`/api/teams/${encodeURIComponent(team)}/members`, { headers })
                .then((response) => response.json())
                .then((body) => {
                if (cancelled)
                    return;
                const next = {};
                for (const item of body.items ?? []) {
                    const id = item.userId ?? item.id;
                    if (id && item.name)
                        next[id] = item.name;
                }
                setAssigneeNames((prev) => ({ ...prev, ...next }));
            })
                .catch(() => undefined);
        }
        return () => { cancelled = true; };
    }, []);
    // 兜底：controller 的 labels 失败时，单独再拉一次标签；只请求一次，避免无限循环。
    useEffect(() => {
        if (labels.length > 0 || fallbackRequested.current)
            return;
        fallbackRequested.current = true;
        let cancelled = false;
        void labelsApi.current.list().then((items) => {
            if (!cancelled && items.length > 0)
                setFallbackLabels(items);
        }).catch(() => undefined);
        return () => { cancelled = true; };
    }, [labels.length]);
    const scrollRef = useRef(null);
    // 数据加载：卸载/重新筛选时中断，避免旧响应覆盖新状态。
    // 默认走真实接口；seed 仅在显式传 source 时使用（演示/性能验收）。
    const activeSource = useMemo(() => source ?? new ApiIssueSource(), [source]);
    const activeSourceLoad = useCallback(async (signal) => {
        try {
            const rows = await activeSource.load(signal);
            if (signal?.aborted)
                return undefined;
            setIssues(rows);
            setState('ready');
            return rows;
        }
        catch (e) {
            if (signal?.aborted)
                return;
            setError(e instanceof Error ? e.message : '加载失败');
            setState('error');
        }
    }, [activeSource]);
    useEffect(() => {
        const abort = new AbortController();
        setState('loading');
        setError('');
        if (source) {
            // seed/性能模式：先等 source 返回，再注入 controller（不能用闭包里的旧 issues）。
            void activeSourceLoad(abort.signal).then((rows) => {
                if (abort.signal.aborted || !rows)
                    return;
                controller.current.hydrate({ issues: rows.map(toControllerRow), labels: [] });
            });
        }
        else {
            // 唯一数据源：issues（listAll 翻页）+ labels 都由 controller 加载。
            void controller.current.load().then(() => {
                if (!abort.signal.aborted)
                    setState(controller.current.getState().error ? 'error' : 'ready');
            });
        }
        return () => abort.abort();
    }, [source, activeSourceLoad]);
    // 标签：从 /api/labels 加载；失败只提示，不影响 issue 列表。
    // 优先级：PATCH 带 version；409 由 controller reload 回滚并提示（成功经 onState 同步）。
    const saveLabels = useCallback((issue, labelIds) => {
        void controller.current.setIssueLabels(issue.id, labelIds).then((ok) => {
            if (ok)
                setLabelEditorFor(null);
        });
    }, []);
    // 标签管理：新建/编辑/删除/合并都走 controller → /api/labels。
    const createLabel = useCallback((name, color) => {
        void controller.current.createLabel(name, color);
    }, []);
    const updateLabel = useCallback((id, name, color) => {
        void controller.current.updateLabel(id, name, color);
    }, []);
    const deleteLabel = useCallback((id) => {
        void controller.current.deleteLabel(id);
    }, []);
    const mergeLabels = useCallback((sourceId, targetId) => {
        void controller.current.mergeLabels(sourceId, targetId);
    }, []);
    // TAN-11011：标签组管理（重命名/移动/互斥/停用/合并/迁移标签）。
    const createLabelGroup = useCallback((name, isExclusive) => {
        void controller.current.createLabelGroup(name, isExclusive);
    }, []);
    const updateLabelGroup = useCallback((id, patch) => {
        void controller.current.updateLabelGroup(id, patch);
    }, []);
    const mergeLabelGroups = useCallback((sourceId, targetId) => {
        void controller.current.mergeLabelGroups(sourceId, targetId);
    }, []);
    const removeLabelGroup = useCallback((id) => {
        void controller.current.removeLabelGroup(id);
    }, []);
    const moveLabelToGroup = useCallback((labelId, groupId) => {
        void controller.current.moveLabelToGroup(labelId, groupId);
    }, []);
    // 视图 → URL（刷新保持）
    useEffect(() => {
        const params = toSearchParams(view);
        if (onUrlChange)
            onUrlChange(params);
        else if (typeof history !== 'undefined') {
            const qs = params.toString();
            history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
        }
    }, [view, onUrlChange]);
    // 深链/点击选中：深链优先，数据变化后重新解析（例如刷新）。
    const [runStarting, setRunStarting] = useState(false);
    const runApi = useMemo(() => createRunApi({ token: () => localStorage.getItem('daex.token') }), []);
    /** 手动运行：优先用 issue 的 agent 指派，否则取第一个已注册 agent。 */
    const startRunForIssue = async (target) => {
        setRunStarting(true);
        try {
            let agentId = target.assignee?.type === 'agent' ? target.assignee.id : null;
            if (!agentId) {
                const agents = await createApiClient().get('/api/agents');
                agentId = agents.items[0]?.id ?? null;
            }
            if (!agentId)
                throw new Error('没有可用的智能体');
            const run = await runApi.start(target.id, { agentId });
            location.hash = `#/runs/${run.id}`;
        }
        catch (error) {
            setError(error instanceof Error ? error.message : '启动运行失败');
        }
        finally {
            setRunStarting(false);
        }
    };
    const selectedIssue = useMemo(() => {
        const target = selectedIssueId ?? (dismissedDeepLink ? null : deepLinkIssue);
        return resolveSelectedIssue(issues, target);
    }, [issues, selectedIssueId, deepLinkIssue, dismissedDeepLink]);
    const deepLinkNotice = useMemo(() => selectionNotice(issues, deepLinkIssue), [issues, deepLinkIssue]);
    const filtered = useMemo(() => applyFilters(issues, view.filters), [issues, view.filters]);
    const sorted = useMemo(() => sortIssues(filtered, view.sortBy), [filtered, view.sortBy]);
    const groups = useMemo(() => groupIssues(sorted, view.groupBy, states), [sorted, view.groupBy, states]);
    const rows = useMemo(() => flattenGroups(groups), [groups]);
    const virtualizer = useVirtualizer({
        // virtualize=false 时禁用（jsdom 无布局测量，测试需要真实渲染行）
        enabled: virtualize && rows.length > 200,
        count: rows.length,
        getScrollElement: () => scrollRef.current,
        estimateSize: (index) => rows[index]?.kind === 'group' ? GROUP_HEADER_HEIGHT : ROW_HEIGHT[view.density],
        overscan: OVERSCAN,
    });
    const chips = toChips(view.filters);
    const activeFilters = hasActiveFilters(view.filters);
    const patch = useCallback((next) => {
        setView((prev) => ({ ...prev, ...next }));
    }, []);
    const onChipRemove = useCallback((chip) => {
        setView((prev) => ({ ...prev, filters: removeChip(prev.filters, chip) }));
    }, []);
    const mergeView = useCallback((saved) => {
        const next = [...views.filter((v) => v.id !== saved.id), saved];
        setViews(next);
        saveViewCache(viewContext, { views: next, activeViewId });
    }, [views, viewContext, activeViewId]);
    const messageOf = (error) => error instanceof Error ? error.message : '操作失败，请稍后重试';
    const onSaveView = useCallback(async () => {
        const name = viewName.trim();
        if (!name) {
            setViewError('请先填写视图名称');
            return;
        }
        const write = requestGuard.current.begin(contextKey);
        setViewBusy(true);
        setViewError('');
        try {
            const created = await api.current.save(name, view, viewScope, teamId);
            if (!write.isCurrent())
                return;
            mergeView(created);
            setActiveViewId(created.id);
            saveViewCache(viewContext, {
                views: [...views.filter((v) => v.id !== created.id), created],
                activeViewId: created.id,
            });
            setViewName('');
            setShowViewManager(false);
            toast('视图已保存，可跨设备回读', 'info');
        }
        catch (error) {
            if (!write.isCurrent())
                return;
            setViewError(messageOf(error));
            toast(messageOf(error));
        }
        finally {
            if (write.isCurrent())
                setViewBusy(false);
        }
    }, [viewName, view, viewScope, teamId, contextKey, mergeView, viewContext, views]);
    const onApplyView = useCallback((id) => {
        const target = views.find((v) => v.id === id);
        if (!target)
            return;
        setActiveViewId(id);
        saveViewCache(viewContext, { views, activeViewId: id });
        setView(target.config);
    }, [views, viewContext]);
    const onRenameView = useCallback(async (target) => {
        if (target.id.startsWith('local-')) {
            toast('该视图尚未保存到服务端，请先重新保存');
            return;
        }
        const name = typeof prompt === 'function' ? prompt('重命名视图', target.name) : null;
        if (!name?.trim())
            return;
        const write = requestGuard.current.begin(contextKey);
        try {
            const updated = await api.current.update(target.id, {
                name: name.trim(),
                version: target.version,
            });
            if (!write.isCurrent())
                return;
            mergeView(updated);
            toast('视图已重命名', 'info');
        }
        catch (error) {
            if (!write.isCurrent())
                return;
            toast(messageOf(error));
        }
    }, [contextKey, mergeView]);
    const onDuplicateView = useCallback(async (target) => {
        if (target.id.startsWith('local-')) {
            toast('该视图尚未保存到服务端，请先重新保存');
            return;
        }
        const write = requestGuard.current.begin(contextKey);
        try {
            const copied = await api.current.duplicate(target.id);
            if (!write.isCurrent())
                return;
            mergeView(copied);
            toast(`已复制为「${copied.name}」`, 'info');
        }
        catch (error) {
            if (!write.isCurrent())
                return;
            toast(messageOf(error));
        }
    }, [contextKey, mergeView]);
    const onDeleteView = useCallback(async (target) => {
        const write = requestGuard.current.begin(contextKey);
        if (!target.id.startsWith('local-')) {
            try {
                await api.current.remove(target.id);
            }
            catch (error) {
                if (write.isCurrent())
                    toast(messageOf(error));
                return;
            }
        }
        if (!write.isCurrent())
            return;
        const next = views.filter((v) => v.id !== target.id);
        const nextActive = activeViewId === target.id ? null : activeViewId;
        setViews(next);
        setActiveViewId(nextActive);
        saveViewCache(viewContext, { views: next, activeViewId: nextActive });
        toast('视图已删除', 'info');
    }, [views, activeViewId, viewContext, contextKey]);
    const onFavoriteView = useCallback(async (target) => {
        if (target.id.startsWith('local-')) {
            const next = views.map((v) => (v.id === target.id ? { ...v, favorite: !v.favorite } : v));
            setViews(next);
            saveViewCache(viewContext, { views: next, activeViewId });
            return;
        }
        const write = requestGuard.current.begin(contextKey);
        try {
            const updated = await api.current.setFavorite(target.id, !target.favorite);
            if (!write.isCurrent())
                return;
            mergeView(updated);
        }
        catch (error) {
            if (!write.isCurrent())
                return;
            toast(messageOf(error));
        }
    }, [views, mergeView, viewContext, activeViewId, contextKey]);
    const onShareView = useCallback(async (target) => {
        if (target.id.startsWith('local-')) {
            toast('该视图尚未保存到服务端，请先重新保存');
            return;
        }
        const write = requestGuard.current.begin(contextKey);
        try {
            const result = await api.current.setShare(target.id, !target.shared);
            if (!write.isCurrent())
                return;
            mergeView(result.view);
            if (!result.shareUrl) {
                setSharedLink('');
                toast('分享链接已撤销', 'info');
                return;
            }
            setSharedLink(result.shareUrl);
            try {
                await navigator.clipboard?.writeText(new URL(result.shareUrl, location.href).href);
                if (write.isCurrent())
                    toast('分享链接已复制到剪贴板', 'info');
            }
            catch {
                if (write.isCurrent())
                    toast('分享链接已生成，请在下方复制', 'info');
            }
        }
        catch (error) {
            if (!write.isCurrent())
                return;
            toast(messageOf(error));
        }
    }, [contextKey, mergeView]);
    return (_jsxs("div", { className: "issue-view", "data-testid": "issue-view", children: [_jsx(Toolbar, { view: view, views: views, activeViewId: activeViewId, onPatch: patch, onApplyView: onApplyView, onOpenViewManager: () => setShowViewManager((open) => !open), showColumns: showColumns, onToggleColumns: () => setShowColumns((v) => !v) }), showViewManager && (_jsx(ViewManager, { views: views, name: viewName, scope: viewScope, teamId: teamId, busy: viewBusy, error: viewError, sharedLink: sharedLink, onNameChange: setViewName, onScopeChange: setViewScope, onSave: onSaveView, onApply: onApplyView, onRename: onRenameView, onDuplicate: onDuplicateView, onDelete: onDeleteView, onFavorite: onFavoriteView, onShare: onShareView })), _jsxs("div", { className: "label-manager-bar", children: [_jsx("button", { type: "button", className: `btn${showManager ? ' is-active' : ''}`, "aria-expanded": showManager, onClick: () => setShowManager((value) => !value), children: "\u6807\u7B7E\u7BA1\u7406" }), _jsx("button", { type: "button", className: `btn${showGroupManager ? ' is-active' : ''}`, "aria-expanded": showGroupManager, onClick: () => setShowGroupManager((value) => !value), children: "\u6807\u7B7E\u7EC4" }), showManager && (_jsx(LabelManager, { labels: displayLabels, onCreate: createLabel, onUpdate: updateLabel, onDelete: deleteLabel, onMerge: mergeLabels })), showGroupManager && (_jsx(LabelGroupManager, { groups: displayGroups, labels: displayLabels, onCreate: createLabelGroup, onUpdate: updateLabelGroup, onMerge: mergeLabelGroups, onRemove: removeLabelGroup, onMoveLabel: moveLabelToGroup }))] }), chips.length > 0 && (_jsxs("div", { className: "filter-chips", "data-testid": "filter-chips", children: [chips.map((chip) => (_jsxs("button", { type: "button", className: "chip", onClick: () => onChipRemove(chip), title: "\u79FB\u9664\u8BE5\u7B5B\u9009", children: [chip.label, " ", _jsx("span", { "aria-hidden": "true", children: "\u00D7" })] }, chip.key))), _jsx("button", { type: "button", className: "chip chip-clear", onClick: () => setView((prev) => ({ ...prev, filters: clearFilters() })), children: "\u6E05\u9664\u5168\u90E8" })] })), _jsx(QuickFilters, { view: view, onPatch: patch, states: states }), _jsxs("div", { className: "issue-board-bar", children: [_jsx("button", { type: "button", className: `btn${boardMode ? ' is-active' : ''}`, "data-testid": "toggle-board", onClick: () => setBoardMode((value) => !value), children: boardMode ? '列表视图' : '看板视图' }), boardMode && (_jsxs("label", { children: ["\u6CF3\u9053", _jsxs("select", { value: swimlane, onChange: (event) => setSwimlane(event.target.value), children: [_jsx("option", { value: "none", children: "\u65E0" }), _jsx("option", { value: "priority", children: "\u4F18\u5148\u7EA7" }), _jsx("option", { value: "assignee", children: "\u8D1F\u8D23\u4EBA" }), _jsx("option", { value: "label", children: "\u6807\u7B7E" })] })] }))] }), state === 'ready' && boardMode && (_jsx(IssueBoardView, { issues: sorted, states: states, swimlane: swimlane, hidden: hiddenColumns, labels: displayLabels, onToggleColumn: (column) => setHiddenColumns((previous) => previous.includes(column) ? previous.filter((item) => item !== column) : [...previous, column]), onQuickCreate: async (title, state) => {
                    const teamId = typeof localStorage === 'undefined' ? null : readCurrentTeam(localStorage);
                    if (!teamId)
                        throw new Error('请先在团队设置中选择团队');
                    const created = await issuesApi.current.create({ teamId, title, state });
                    setIssues((previous) => [...previous, mapApiIssue(created)]);
                }, onMove: async (issue, _from, to, index) => {
                    const updated = await issuesApi.current.move(issue.id, issue.version ?? 1, to, index);
                    setIssues((previous) => previous.map((item) => item.id === issue.id
                        ? { ...item, state: to, sortOrder: index, version: updated.version, updatedAt: updated.updatedAt ?? item.updatedAt }
                        : item));
                } })), state === 'loading' && _jsx(SkeletonRows, { density: view.density }), state === 'error' && (_jsxs("div", { className: "issue-error", role: "alert", "data-testid": "issue-error", children: [_jsx("strong", { children: "\u52A0\u8F7D\u5931\u8D25" }), _jsx("p", { children: error || '请稍后重试' })] })), state === 'ready' && rows.length === 0 && (_jsx("div", { className: "issue-empty", "data-testid": "issue-empty", children: activeFilters ? '没有匹配的事项，试试清除筛选。' : '还没有事项。' })), state === 'ready' && !boardMode && rows.length > 0 && (_jsxs(_Fragment, { children: [_jsxs("div", { className: "issue-list-header", "aria-hidden": "true", children: [_jsx("span", { children: "ID" }), _jsx("span", { children: "\u72B6\u6001" }), _jsx("span", { children: "\u6807\u9898" }), _jsx("span", { children: "\u6807\u7B7E" }), _jsx("span", { children: "\u4F18\u5148\u7EA7" }), _jsx("span", { children: "\u8D1F\u8D23\u4EBA" }), _jsx("span", { children: "\u66F4\u65B0\u65F6\u95F4" })] }), _jsx("div", { className: "issue-scroll", ref: scrollRef, "data-testid": "issue-scroll", children: _jsx("div", { style: { height: virtualize && virtualizer.getVirtualItems().length > 0 ? virtualizer.getTotalSize() : rows.length * 42, position: 'relative' }, children: (virtualize && virtualizer.getVirtualItems().length > 0
                                ? virtualizer.getVirtualItems()
                                : flatItems(virtualizer, rows.length)).map((item) => {
                                const row = rows[item.index];
                                if (!row)
                                    return null;
                                return (_jsx("div", { className: row.kind === 'group' ? 'group-row' : 'issue-row', "data-index": item.index, style: {
                                        position: 'absolute',
                                        top: 0,
                                        left: 0,
                                        width: '100%',
                                        height: item.size,
                                        transform: `translateY(${item.start}px)`,
                                    }, children: row.kind === 'group' ? (_jsxs("span", { className: "group-title", children: [row.label, " ", _jsx("span", { className: "group-count", children: row.count })] })) : (_jsx(IssueRowView, { issue: row.issue, columns: view.columns, density: view.density, labels: displayLabels, groups: displayGroups, assigneeNames: assigneeNames, editingLabels: labelEditorFor === row.issue.id, onToggleLabelEditor: () => setLabelEditorFor((current) => current === row.issue.id ? null : row.issue.id), onSaveLabels: (ids) => saveLabels(row.issue, ids), onSelect: () => setSelectedIssueId(row.issue.identifier), states: states })) }, row.key));
                            }) }) })] })), !selectedIssue && deepLinkNotice && (_jsx("p", { className: "issue-detail-notice", role: "status", children: deepLinkNotice })), selectedIssue && (_jsx(IssueDetail, { states: states, running: runStarting, onRun: () => void startRunForIssue(selectedIssue), issue: selectedIssue, onClose: () => {
                    setSelectedIssueId(null);
                    setDismissedDeepLink(true);
                }, onSaved: (next) => setIssues((prev) => prev.map((item) => (item.id === selectedIssue.id ? { ...item, ...next } : item))) })), _jsxs("div", { className: "issue-footer", "data-testid": "issue-footer", children: ["\u5171 ", issues.length, " \u6761 \u00B7 \u7B5B\u9009\u540E ", filtered.length, " \u6761 \u00B7 \u6E32\u67D3\u884C ", rows.length] })] }));
}
function scopeLabel(scope) {
    return scope === 'team' ? '团队' : scope === 'workspace' ? '工作区' : '个人';
}
function ViewManager(props) {
    return (_jsxs("section", { className: "view-manager", "data-testid": "view-manager", "aria-label": "\u89C6\u56FE\u7BA1\u7406", children: [_jsxs("div", { className: "view-manager-save", children: [_jsx("input", { "aria-label": "\u89C6\u56FE\u540D\u79F0", placeholder: "\u89C6\u56FE\u540D\u79F0", value: props.name, onChange: (event) => props.onNameChange(event.target.value) }), _jsxs("select", { "aria-label": "\u5171\u4EAB\u8303\u56F4", value: props.scope, onChange: (event) => props.onScopeChange(event.target.value), children: [_jsx("option", { value: "personal", children: "\u4E2A\u4EBA" }), _jsx("option", { value: "team", disabled: !props.teamId, children: "\u56E2\u961F" }), _jsx("option", { value: "workspace", children: "\u5DE5\u4F5C\u533A" })] }), _jsx("button", { type: "button", disabled: props.busy, onClick: props.onSave, children: "\u4FDD\u5B58\u5F53\u524D\u89C6\u56FE" })] }), props.error && (_jsx("p", { className: "view-manager-error", role: "alert", children: props.error })), props.sharedLink && (_jsx("p", { className: "view-manager-link", children: _jsx("a", { href: props.sharedLink, children: props.sharedLink }) })), _jsx("ul", { className: "view-manager-list", children: props.views.map((view) => (_jsxs("li", { children: [_jsxs("button", { type: "button", onClick: () => props.onApply(view.id), children: [view.favorite ? '★ ' : '', view.name] }), _jsx("span", { className: "view-manager-scope", children: scopeLabel(view.scope) }), view.viaShare && _jsx("span", { className: "view-manager-scope", children: "\u53EA\u8BFB\u5206\u4EAB" }), _jsx("button", { type: "button", disabled: view.viaShare === true, onClick: () => props.onFavorite(view), children: view.favorite ? '取消收藏' : '收藏' }), _jsx("button", { type: "button", disabled: view.canEdit === false, onClick: () => props.onRename(view), children: "\u91CD\u547D\u540D" }), _jsx("button", { type: "button", disabled: view.viaShare === true, onClick: () => props.onDuplicate(view), children: "\u590D\u5236" }), _jsx("button", { type: "button", disabled: view.canEdit === false, onClick: () => props.onShare(view), children: view.shared ? '撤销分享' : '分享链接' }), _jsx("button", { type: "button", disabled: view.canEdit === false, onClick: () => props.onDelete(view), children: "\u5220\u9664" })] }, view.id))) })] }));
}
function Toolbar(props) {
    const { view, onPatch } = props;
    return (_jsxs("div", { className: "issue-toolbar", children: [_jsx("input", { className: "issue-search", type: "search", placeholder: "\u641C\u7D22\u4E8B\u9879\u2026", defaultValue: view.filters.search, onChange: (e) => onPatch({ filters: { ...view.filters, search: e.target.value } }) }), _jsxs("label", { children: ["\u5206\u7EC4", _jsxs("select", { value: view.groupBy, onChange: (e) => onPatch({ groupBy: e.target.value }), children: [_jsx("option", { value: "status", children: "\u72B6\u6001" }), _jsx("option", { value: "priority", children: "\u4F18\u5148\u7EA7" }), _jsx("option", { value: "assignee", children: "\u8D1F\u8D23\u4EBA" }), _jsx("option", { value: "label", children: "\u6807\u7B7E" }), _jsx("option", { value: "project", children: "\u9879\u76EE" }), _jsx("option", { value: "none", children: "\u4E0D\u5206\u7EC4" })] })] }), _jsxs("label", { children: ["\u6392\u5E8F", _jsxs("select", { value: view.sortBy, onChange: (e) => onPatch({ sortBy: e.target.value }), children: [_jsx("option", { value: "priority", children: "\u4F18\u5148\u7EA7" }), _jsx("option", { value: "updated", children: "\u66F4\u65B0\u65F6\u95F4" }), _jsx("option", { value: "created", children: "\u521B\u5EFA\u65F6\u95F4" }), _jsx("option", { value: "manual", children: "\u624B\u52A8" })] })] }), _jsxs("label", { children: ["\u5BC6\u5EA6", _jsxs("select", { value: view.density, onChange: (e) => onPatch({ density: e.target.value }), children: [_jsx("option", { value: "comfortable", children: "\u8212\u9002" }), _jsx("option", { value: "compact", children: "\u7D27\u51D1" })] })] }), _jsx("button", { type: "button", onClick: props.onToggleColumns, children: "\u5217" }), props.showColumns && (_jsx("div", { className: "column-menu", "data-testid": "column-menu", children: ALL_COLUMNS.map((col) => (_jsxs("label", { className: "column-item", children: [_jsx("input", { type: "checkbox", checked: view.columns.includes(col.key), onChange: () => {
                                const has = view.columns.includes(col.key);
                                const columns = has
                                    ? view.columns.filter((c) => c !== col.key)
                                    : [...view.columns, col.key];
                                onPatch({ columns });
                            } }), col.label] }, col.key))) })), _jsxs("select", { className: "view-select", value: props.activeViewId ?? '', onChange: (e) => props.onApplyView(e.target.value), title: "\u5207\u6362\u5DF2\u4FDD\u5B58\u89C6\u56FE", children: [_jsx("option", { value: "", children: "\u81EA\u5B9A\u4E49\u89C6\u56FE" }), props.views.map((v) => (_jsx("option", { value: v.id, children: v.name }, v.id)))] }), _jsx("button", { type: "button", onClick: props.onOpenViewManager, children: "\u89C6\u56FE\u7BA1\u7406" }), _jsx("button", { type: "button", onClick: () => onPatch({
                    filters: { ...DEFAULT_VIEW.filters },
                    groupBy: DEFAULT_VIEW.groupBy,
                    sortBy: DEFAULT_VIEW.sortBy,
                }), children: "\u91CD\u7F6E" })] }));
}
function QuickFilters({ view, onPatch, states, }) {
    return (_jsxs("div", { className: "quick-filters", children: [['todo', 'in_progress', 'in_review'].map((s) => (_jsx("button", { type: "button", className: view.filters.states.includes(s) ? 'chip is-active' : 'chip', onClick: () => onPatch({ filters: toggleFilterValue(view.filters, 'states', s) }), children: stateLabel(s, states) }, s))), ['urgent', 'high'].map((p) => (_jsx("button", { type: "button", className: view.filters.priorities.includes(p) ? 'chip is-active' : 'chip', onClick: () => onPatch({ filters: toggleFilterValue(view.filters, 'priorities', p) }), children: PRIORITY_LABEL[p] }, p)))] }));
}
function IssueRowView({ issue, columns, density, labels, groups = [], assigneeNames, editingLabels, onToggleLabelEditor, onSaveLabels, onSelect, states, }) {
    return (_jsxs("div", { className: `issue-item density-${density}`, onClick: onSelect, role: "button", tabIndex: 0, children: [columns.includes('id') && _jsx("span", { className: "issue-id mono", children: issue.identifier }), columns.includes('status') && (_jsx("span", { className: `status status-${issue.state}`, children: stateLabel(issue.state, states) })), columns.includes('title') && _jsx("span", { className: "issue-title", children: issue.title }), columns.includes('labels') && (_jsxs("span", { className: "issue-labels", children: [(issue.labelIds ?? []).map((id) => {
                        const label = labels.find((item) => item.id === id);
                        return (_jsxs("span", { className: "label-pill", style: label ? { borderColor: label.color } : undefined, title: label?.name ?? id, children: [_jsx("span", { className: "label-pill__dot", style: { background: label?.color ?? 'var(--muted)' }, "aria-hidden": "true" }), _jsx("span", { className: "label-pill__name", children: label?.name ?? id })] }, id));
                    }), _jsx("button", { type: "button", className: "label-chip label-chip--edit", "aria-label": "\u7F16\u8F91\u6807\u7B7E", onClick: onToggleLabelEditor, children: "+" }), editingLabels && (_jsx(LabelPicker, { labels: labels, groups: groups, selectedIds: issue.labelIds ?? [], onSave: onSaveLabels }))] })), columns.includes('priority') && (_jsx("span", { className: "issue-priority", children: _jsx(PriorityBadge, { priority: issue.priority }) })), columns.includes('assignee') && (_jsxs("span", { className: "issue-assignee", title: issue.assignee?.name ?? assigneeNames[issue.assignee?.id ?? ''] ?? issue.assignee?.id ?? '未指派', children: [issue.assignee ? (_jsx("span", { className: "assignee-avatar", style: { background: avatarColor(issue.assignee.id) }, "aria-hidden": "true", children: initials(issue.assignee.name ?? assigneeNames[issue.assignee.id] ?? issue.assignee.id) })) : null, issue.assignee?.name ?? assigneeNames[issue.assignee?.id ?? ''] ?? issue.assignee?.id ?? '—'] })), columns.includes('updated') && (_jsx("span", { className: "issue-updated mono", children: issue.updatedAt.slice(0, 16).replace('T', ' ') }))] }));
}
export function SkeletonRows({ density }) {
    const height = ROW_HEIGHT[density];
    return (_jsx("div", { className: "skeleton", "data-testid": "issue-skeleton", "aria-busy": "true", children: Array.from({ length: 12 }, (_, i) => (_jsx("div", { className: "skeleton-row", style: { height } }, i))) }));
}
//# sourceMappingURL=IssueListView.js.map