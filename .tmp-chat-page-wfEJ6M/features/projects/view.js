import { isOverdue } from "./progress.js";
import { createTimelineView } from "./timeline-view.js";
import { filterAndSortProjects } from "./timeline-model.js";
import { milestoneErrorText, normalizeMilestoneDrafts } from "./milestone-input.js";
import { ProjectsApi, ProjectLabelsApi, } from "./api.js";
import { loadProjectMemberCandidates } from "./member-candidates.js";
import { renderProjectAssets } from "./assets-view.js";
import { readCurrentTeam } from "../teams/team-context.js";
import { ApiError, createApiClient } from "../../lib/api.js";
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from "../auth/session.js";
/** 项目列表卡片（原生 DOM，避免为本页引入框架）。 */
import { LINEAR_ICONS } from "../../components/icons/linear-icons.js";
function linearIcon(name, cls = 'project-table__icon') {
    const svg = LINEAR_ICONS[name];
    return svg ? svg.replace('<svg ', `<svg class="${cls}" `) : '';
}
function hydrateLeadNames(container) {
    const team = typeof localStorage === 'undefined' ? null : readCurrentTeam(localStorage);
    const nodes = [...container.querySelectorAll('[data-lead-id]')];
    const ids = [...new Set(nodes.map((node) => node.dataset['leadId'] ?? '').filter(Boolean))];
    if (!team || ids.length === 0)
        return;
    void createApiClient().get(`/api/teams/${encodeURIComponent(team)}/members`)
        .then((body) => {
        const names = new Map((body.items ?? []).map((item) => [item.userId ?? item.id ?? '', item.name ?? '']));
        for (const node of nodes) {
            const name = names.get(node.dataset['leadId'] ?? '');
            if (name) {
                node.textContent = name;
                node.title = name;
            }
        }
    })
        .catch(() => undefined);
}
/** TAN-11014：只展示已保存的项目成员，不再把团队全部成员当作项目成员。 */
async function hydrateProjectMembers(container, project) {
    const node = container.querySelector('[data-project-members]');
    try {
        const view = await new ProjectsApi().members(project.id);
        const text = view.items.length > 0
            ? view.items.map((item) => `${item.name}${item.isLead ? ' · 负责人' : ''}`).join('、')
            : '—';
        if (node) {
            node.textContent = text;
            node.title = text;
        }
        const names = new Map(view.items.map((item) => [item.userId, item.name]));
        for (const lead of container.querySelectorAll('[data-lead-id]')) {
            const name = names.get(lead.dataset['leadId'] ?? '');
            if (name) {
                lead.textContent = name;
                lead.title = name;
            }
        }
    }
    catch {
        if (node) {
            node.textContent = '成员加载失败';
            node.title = '成员加载失败';
        }
    }
}
/** TAN-11020：健康度只认服务端字段，不再用状态/日期在前端另算一套口径。 */
const HEALTH_META = {
    on_track: { label: '正常', tone: 'ok' },
    at_risk: { label: '有风险', tone: 'risk' },
    off_track: { label: '偏离轨道', tone: 'risk' },
};
function projectHealth(health) {
    return HEALTH_META[health ?? ''] ?? { label: '待更新', tone: 'neutral' };
}
/** 列表与详情共用的更新新鲜度说明；不伪造健康等级。 */
function healthHint(project) {
    const parts = [];
    parts.push(project.lastUpdateAt ? `最近更新 ${project.lastUpdateAt.slice(0, 16).replace('T', ' ')}` : '还没有状态更新');
    if (project.healthStale)
        parts.push('超过 14 天未更新');
    if (project.dueReminder)
        parts.push('已过目标日期且未完成');
    return parts.join(' · ');
}
function updateTime(value) {
    const time = Date.parse(value);
    return Number.isFinite(time) ? new Date(time).toLocaleString('zh-CN', { hour12: false }) : value;
}
function healthOptions(selected, emptyLabel) {
    const options = [
        ['', emptyLabel],
        ['on_track', '正常'],
        ['at_risk', '有风险'],
        ['off_track', '偏离轨道'],
    ];
    return options
        .map(([value, label]) => `<option value="${value}"${value === (selected ?? '') ? ' selected' : ''}>${label}</option>`)
        .join('');
}
function projectStateLabel(state) {
    return { backlog: 'Backlog', planned: '计划中', in_progress: '进行中', completed: '已完成', done: '已完成', canceled: '已取消' }[state] ?? state;
}
/** TAN-11016：把后端中文错误映射成操作提示，覆盖自引用/重复/循环/越权。 */
export function projectDependencyError(message) {
    if (/自身|self/i.test(message))
        return '不能添加项目自身的依赖';
    if (/已存在|重复|duplicate|unique/i.test(message))
        return '该依赖关系已存在，请勿重复添加';
    if (/循环|cycle/i.test(message))
        return '该依赖会形成循环，请调整后再添加';
    if (/不存在|NOT_FOUND|404/i.test(message))
        return '项目不存在或无权访问该项目';
    if (/权限|FORBIDDEN|403/i.test(message))
        return '没有权限执行该操作';
    return message;
}
function dependencyItemHtml(item) {
    const date = item.targetAt ? item.targetAt.slice(0, 10) : '无目标日期';
    const label = item.archived ? `${projectStateLabel(item.state)} · 已归档` : projectStateLabel(item.state);
    return `<li class="project-dependency-item" data-relation-id="${esc(item.id)}">
    <a href="#/project/${encodeURIComponent(item.relatedProjectId)}" title="${esc(item.slug)}">${esc(item.name)}</a>
    <span class="project-dependency-item__meta">${esc(label)} · ${esc(date)}</span>
    <button type="button" class="project-dependency-remove" aria-label="移除与${esc(item.name)}的依赖关系" data-relation-id="${esc(item.id)}">移除</button>
  </li>`;
}
function renderDependencyGroups(host, list) {
    const blockedBy = host.querySelector('[data-dependency-group="blockedBy"] ul');
    const blocks = host.querySelector('[data-dependency-group="blocks"] ul');
    if (blockedBy) {
        blockedBy.innerHTML = list.blockedBy.length === 0
            ? '<li class="project-dependency-empty">没有被阻塞依赖</li>'
            : list.blockedBy.map(dependencyItemHtml).join('');
    }
    if (blocks) {
        blocks.innerHTML = list.blocks.length === 0
            ? '<li class="project-dependency-empty">没有阻塞其他项目</li>'
            : list.blocks.map(dependencyItemHtml).join('');
    }
    const count = (host.closest('.project-detail__panel') ?? host).querySelector('[data-dependency-count]');
    if (count)
        count.textContent = `${list.items.length} 条依赖`;
}
/** Linear 风格项目表格：保留现有项目路由与数据，只替换列表视图。 */
export function renderProjectsList(container, projects, optionsInput = {}, legacyArchived = false) {
    const options = typeof optionsInput === 'function'
        ? { onArchivedChange: optionsInput, archived: legacyArchived }
        : optionsInput;
    const archived = options.archived ?? legacyArchived;
    // 未显式注入时也构造同源客户端，避免任何调用方漏传导致保存只改本地草稿。
    const api = options.api ?? new ProjectsApi();
    container.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'projects-linear-head';
    head.innerHTML = `<div><h1>项目</h1><p data-project-count>${projects.length} 个项目 · 全部工作区</p></div><button type="button" class="projects-new">${linearIcon('plus', 'projects-new__icon')} 新建项目</button>`;
    container.append(head);
    const toolbar = document.createElement('div');
    toolbar.className = 'projects-linear-toolbar';
    toolbar.innerHTML = `<label class="projects-linear-search"><span class="sr-only">搜索项目</span><input type="search" placeholder="搜索项目…" aria-label="搜索项目"></label>
    <label><span class="sr-only">筛选项目状态</span><select aria-label="筛选项目状态"><option value="all">所有状态</option><option value="backlog">Backlog</option><option value="planned">计划中</option><option value="in_progress">进行中</option><option value="done">已完成</option><option value="canceled">已取消</option></select></label>
    <label><span class="sr-only">按标签筛选项目</span><select data-project-label aria-label="按标签筛选项目"><option value="all">所有标签</option></select></label>
    <label><span class="sr-only">项目分组</span><select data-project-group aria-label="项目分组"><option value="none">不分组</option><option value="label">按标签</option><option value="team">按团队</option><option value="state">按状态</option></select></label>
    <label><span class="sr-only">项目排序</span><select data-project-sort aria-label="项目排序"><option value="name">按名称</option><option value="target">按目标日期</option><option value="priority">按优先级</option></select></label>
    <label class="projects-archived-filter"><input type="checkbox" data-project-archived /> 显示归档项目</label>
    <button type="button" class="project-label-manage">管理标签</button>
    <div class="projects-layout-switch" role="group" aria-label="项目视图"><button type="button" data-project-layout="list" aria-pressed="true">列表</button><button type="button" data-project-layout="timeline" aria-pressed="false">时间线</button></div>
    <span class="projects-linear-toolbar__count" aria-live="polite"></span>`;
    container.append(toolbar);
    if (projects.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'projects-empty';
        empty.textContent = '还没有项目';
        container.append(empty);
        return;
    }
    const table = document.createElement('div');
    table.className = 'projects-linear-table';
    table.innerHTML = `<div class="projects-linear-table__head">
    <span>名称</span><span>健康度</span><span>优先级</span><span>负责人</span><span>目标日期</span><span>问题</span><span>状态</span>
  </div>`;
    const body = document.createElement('div');
    body.className = 'projects-linear-table__body';
    for (const project of projects) {
        const health = projectHealth(project.health);
        const hint = healthHint(project);
        const primaryTeam = project.primaryTeamId ?? project.teamId ?? null;
        const row = document.createElement('a');
        row.className = 'projects-linear-row project-card';
        row.href = `#/project/${encodeURIComponent(project.id)}`;
        row.dataset['projectId'] = project.id;
        row.dataset['progress'] = String(project.progressPercent);
        const overdue = isOverdue(project.targetAt ?? null, project.state);
        if (overdue)
            row.classList.add('is-overdue');
        row.innerHTML = `
      <span class="projects-linear-row__name">${linearIcon('projects', 'projects-linear-row__icon')}<strong>${esc(project.name)}</strong><small class="projects-linear-row__teams" title="${esc((project.teamIds ?? []).join(', '))}">${primaryTeam ? `主团队 ${esc(primaryTeam)}` : '工作区'}</small>${project.archivedAt ? '<small class="projects-linear-row__archived">已归档</small>' : ''}<span class="projects-linear-row__labels">${(project.labels ?? []).map((label) => `<span class="project-label-chip" data-label-id="${esc(label.id)}" style="--chip-color:${esc(label.color)}">${esc(label.name)}</span>`).join('')}</span></span>
      <span class="projects-health projects-health--${health.tone}" title="${esc(hint)}"><i></i>${health.label}${project.healthStale || project.dueReminder ? '<em class="projects-health__flag" aria-label="需要关注">!</em>' : ''}</span>
      <span class="projects-linear-row__muted">${project.priority && project.priority !== 'none' ? project.priority : '—'}</span>
      <span class="projects-linear-row__lead" data-lead-id="${project.leadId ?? ''}" title="${project.leadId ?? ''}"><b>${project.leadId ? project.leadId.slice(0, 1).toUpperCase() : '—'}</b>${(project.agents ?? []).map((agent) => `<span class="agent-chip" data-status="${esc(agent.status)}" title="${esc(agent.status)}">${esc(agent.name)}·${agent.activeRuns}</span>`).join('')}</span>
      <span class="projects-linear-row__muted" data-target-date data-project-id="${project.id}">${project.targetAt ? project.targetAt.slice(0, 10) : '—'}${overdue ? '<b class="projects-linear-row__overdue">已延期</b>' : ''}</span>
      <span class="projects-linear-row__count">${project.issueCounts.done}/${project.issueCounts.total}</span>
      <span class="projects-state"><i></i>${projectStateLabel(project.state)}</span>`;
        body.append(row);
    }
    table.append(body);
    container.append(table);
    const timelineHost = document.createElement('div');
    timelineHost.className = 'projects-timeline-host';
    timelineHost.hidden = true;
    container.append(timelineHost);
    const filteredEmpty = document.createElement('p');
    filteredEmpty.className = 'projects-empty projects-filter-empty';
    filteredEmpty.hidden = true;
    filteredEmpty.textContent = '没有符合条件的项目';
    container.append(filteredEmpty);
    const search = toolbar.querySelector('input[type="search"]');
    const stateFilter = toolbar.querySelector('select[aria-label="筛选项目状态"]');
    const sort = toolbar.querySelector('select[data-project-sort]');
    const labelFilter = toolbar.querySelector('select[data-project-label]');
    const groupBy = toolbar.querySelector('select[data-project-group]');
    const archivedToggle = toolbar.querySelector('input[data-project-archived]');
    if (archivedToggle)
        archivedToggle.checked = archived;
    const allLabels = [...new Map(projects.flatMap((project) => project.labels ?? []).map((label) => [label.id, label])).values()];
    const labelById = new Map(allLabels.map((label) => [label.id, label]));
    for (const label of allLabels) {
        const scope = label.teamId ? `团队 ${label.teamId}` : '工作区';
        labelFilter?.add(new Option(`${label.name} · ${scope}`, label.id));
    }
    toolbar.querySelector('.project-label-manage')?.addEventListener('click', () => {
        openProjectLabelManager();
    });
    archivedToggle?.addEventListener('change', () => {
        const nextArchived = archivedToggle.checked;
        if (options.onArchivedChange) {
            options.onArchivedChange(nextArchived);
            return;
        }
        void new ProjectsApi().list(undefined, { archived: nextArchived })
            .then((next) => renderProjectsList(container, next, undefined, nextArchived))
            .catch(() => { archivedToggle.checked = archived; });
    });
    const count = toolbar.querySelector('.projects-linear-toolbar__count');
    const rows = [...body.querySelectorAll('.projects-linear-row')];
    const priorityRank = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 };
    const sortRows = (list) => [...list].sort((a, b) => {
        const left = projects.find((item) => item.id === a.dataset['projectId']);
        const right = projects.find((item) => item.id === b.dataset['projectId']);
        if (!left || !right)
            return 0;
        if (sort?.value === 'target') {
            return (left.targetAt ?? '9999').localeCompare(right.targetAt ?? '9999') || left.name.localeCompare(right.name, 'zh-CN');
        }
        if (sort?.value === 'priority') {
            return (priorityRank[left.priority ?? 'none'] ?? 4) - (priorityRank[right.priority ?? 'none'] ?? 4)
                || left.name.localeCompare(right.name, 'zh-CN');
        }
        return left.name.localeCompare(right.name, 'zh-CN');
    });
    // 分组时同一项目可能出现在多个标签/团队组；用副本避免把同一个 DOM 行搬来搬去。
    let groupClones = [];
    const cloneRow = (row) => {
        const clone = row.cloneNode(true);
        clone.classList.add('projects-linear-row--group');
        clone.dataset['projectId'] = row.dataset['projectId'];
        return clone;
    };
    const filters = { query: '', state: 'all', sort: 'name' };
    const timeline = createTimelineView(timelineHost, {
        ...options.timeline,
        api: options.timeline?.api ?? api,
        loadDetails: options.timeline?.loadDetails ?? ((id) => api.detail(id)),
        onProjectUpdated: (updated) => {
            for (const node of body.querySelectorAll('[data-target-date]')) {
                if (node.dataset['projectId'] === updated.id) {
                    node.textContent = updated.targetAt ? updated.targetAt.slice(0, 10) : '—';
                }
            }
            options.timeline?.onProjectUpdated?.(updated);
        },
    });
    const updateFilter = () => {
        filters.query = search?.value.trim() ?? '';
        filters.state = stateFilter?.value ?? 'all';
        filters.sort = sort?.value ?? 'name';
        const query = filters.query.trim().toLocaleLowerCase();
        const labelId = labelFilter?.value ?? 'all';
        let visible = 0;
        const visibleProjects = [];
        for (const row of rows) {
            const project = projects.find((item) => item.id === row.dataset['projectId']);
            const matches = Boolean(project)
                && (!query || (project?.name ?? '').toLocaleLowerCase().includes(query))
                && (filters.state === 'all' || project?.state === filters.state)
                && (labelId === 'all' || (project?.labelIds ?? project?.labels?.map((l) => l.id) ?? []).includes(labelId));
            row.hidden = !matches;
            if (matches) {
                visible += 1;
                if (project)
                    visibleProjects.push(project);
            }
        }
        body.querySelectorAll('.projects-group-title').forEach((node) => node.remove());
        for (const clone of groupClones)
            clone.remove();
        groupClones = [];
        for (const row of rows)
            row.remove();
        const mode = groupBy?.value ?? 'none';
        if (mode === 'none') {
            for (const row of sortRows(rows))
                body.append(row);
        }
        else {
            // 按标签 ID（而非名称）分组：同名但不同作用域的标签互不合并。
            const groups = new Map();
            const groupTitles = new Map();
            for (const row of rows) {
                if (row.hidden)
                    continue;
                const project = projects.find((item) => item.id === row.dataset['projectId']);
                const keys = mode === 'label'
                    ? ((project?.labels ?? []).length
                        ? (project.labels ?? []).map((label) => ({
                            id: label.id,
                            title: `${label.name} · ${label.teamId ? `团队 ${label.teamId}` : '工作区'}`,
                        }))
                        : [{ id: '__no_label__', title: '无标签' }])
                    : mode === 'team'
                        ? (project?.teamIds?.length
                            ? project.teamIds.map((id) => ({ id, title: id }))
                            : [{ id: project?.teamId ?? '__workspace__', title: project?.teamId ?? '工作区' }])
                        : [{ id: project?.state ?? 'unknown', title: projectStateLabel(project?.state ?? '') }];
                for (const key of keys) {
                    if (!groups.has(key.id))
                        groups.set(key.id, []);
                    groupTitles.set(key.id, key.title);
                    groups.get(key.id).push(cloneRow(row));
                }
            }
            for (const [id, groupRows] of groups) {
                const title = document.createElement('div');
                title.className = 'projects-group-title';
                title.dataset['groupId'] = id;
                title.textContent = `${groupTitles.get(id) ?? labelById.get(id)?.name ?? id} · ${groupRows.length}`;
                // 排序在组内完成，不再全局重排，避免行被移到分组标题之后。
                body.append(title, ...sortRows(groupRows));
                groupClones.push(...groupRows);
            }
            for (const row of rows)
                if (row.hidden)
                    body.append(row);
        }
        if (count)
            count.textContent = `${visible} / ${projects.length}`;
        filteredEmpty.hidden = visible > 0;
        const summary = head.querySelector('[data-project-count]');
        if (summary)
            summary.textContent = `${visible} 个项目 · ${archived ? '归档' : '全部工作区'}`;
        timeline.apply(filterAndSortProjects(visibleProjects, filters), filters);
    };
    search?.addEventListener('input', updateFilter);
    stateFilter?.addEventListener('change', updateFilter);
    labelFilter?.addEventListener('change', updateFilter);
    groupBy?.addEventListener('change', updateFilter);
    sort?.addEventListener('change', updateFilter);
    const layoutButtons = [...toolbar.querySelectorAll('[data-project-layout]')];
    const setLayout = (layout) => {
        table.hidden = layout !== 'list';
        timelineHost.hidden = layout !== 'timeline';
        for (const button of layoutButtons) {
            button.setAttribute('aria-pressed', String(button.dataset['projectLayout'] === layout));
        }
        if (layout === 'timeline')
            timeline.activate();
    };
    for (const button of layoutButtons) {
        button.addEventListener('click', () => setLayout(button.dataset['projectLayout'] === 'timeline' ? 'timeline' : 'list'));
    }
    updateFilter();
    hydrateLeadNames(container);
}
function esc(value) {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
/** 服务端在写事务中重查到新关联时返回 400 + requiresConfirmation，不能当普通失败吞掉。 */
function isLabelConfirmConflict(cause) {
    if (!(cause instanceof ApiError))
        return false;
    if (!['VALIDATION', 'VALIDATION_ERROR', 'CONFLICT'].includes(cause.code))
        return false;
    const body = cause.body;
    return body?.error?.details?.requiresConfirmation === true;
}
/** TAN-11015：项目标签管理入口（独立作用域，不影响事项标签）。 */
function openProjectLabelManager() {
    if (typeof document === 'undefined' || document.querySelector('#project-label-manager'))
        return;
    const overlay = document.createElement('div');
    overlay.id = 'project-label-manager';
    overlay.className = 'create-project-overlay';
    overlay.innerHTML = `<section class="create-project-dialog project-label-manager">
    <header class="create-project-dialog__head"><strong>管理项目标签</strong><button type="button" data-close aria-label="关闭">×</button></header>
    <div class="project-label-create">
      <input class="project-label-new-name" maxlength="40" placeholder="标签名称" aria-label="新标签名称" />
      <input class="project-label-new-color" type="color" value="#5e6ad2" aria-label="新标签颜色" />
      <select class="project-label-new-scope" aria-label="新标签作用域"><option value="">工作区</option></select>
      <button type="button" class="project-label-create-btn">新建</button>
    </div>
    <p class="project-label-hint">加载标签中…</p>
    <div class="project-label-list"></div>
    <p class="create-project-error" role="alert"></p>
    <footer class="create-project-dialog__foot"><button type="button" data-close>关闭</button></footer>
  </section>`;
    document.body.append(overlay);
    const close = () => overlay.remove();
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay || event.target.hasAttribute('data-close'))
            close();
    });
    const hint = overlay.querySelector('.project-label-hint');
    const errorHost = overlay.querySelector('.create-project-error');
    const list = overlay.querySelector('.project-label-list');
    const scopeSelect = overlay.querySelector('.project-label-new-scope');
    const showError = (cause) => {
        if (errorHost)
            errorHost.textContent = cause instanceof Error ? cause.message : '操作失败';
    };
    const api = new ProjectLabelsApi();
    const client = createApiClient({
        bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
        onError: () => { },
    });
    const render = (labels) => {
        if (!list)
            return;
        list.innerHTML = '';
        if (labels.length === 0) {
            list.innerHTML = '<p class="projects-empty">暂无项目标签</p>';
        }
        for (const label of labels) {
            const row = document.createElement('div');
            row.className = 'project-label-manager__row';
            row.dataset['labelId'] = label.id;
            row.innerHTML = `<input class="project-label-name" maxlength="40" value="${esc(label.name)}" aria-label="标签名称" />
        <input class="project-label-color" type="color" value="${esc(label.color)}" aria-label="标签颜色" />
        <span class="project-label-scope">${label.teamId ? `团队 ${esc(label.teamId)}` : '工作区'}</span>
        <span class="project-label-count">${label.projectCount} 个项目</span>
        ${label.isActive ? '' : '<span class="project-label-inactive">已停用</span>'}
        <button type="button" data-save>保存</button>
        <button type="button" data-toggle>${label.isActive ? '停用' : '启用'}</button>
        <button type="button" data-delete>删除</button>`;
            row.querySelector('[data-save]')?.addEventListener('click', () => {
                const name = row.querySelector('.project-label-name')?.value.trim() ?? '';
                const color = row.querySelector('.project-label-color')?.value ?? label.color;
                if (!name) {
                    if (errorHost)
                        errorHost.textContent = '请填写标签名称';
                    return;
                }
                if (errorHost)
                    errorHost.textContent = '';
                void api.update(label.id, { version: label.version, name, color }).then(reload).catch(showError);
            });
            row.querySelector('[data-toggle]')?.addEventListener('click', () => {
                void api.update(label.id, { version: label.version, isActive: !label.isActive }).then(reload).catch(showError);
            });
            const renderDeletePreview = (data) => {
                row.querySelector('.project-label-delete-preview')?.remove();
                const preview = document.createElement('p');
                preview.className = 'project-label-delete-preview';
                // 不可见项目只体现为需要确认，不返回其标题或 ID。
                preview.textContent = data.items.length > 0
                    ? `将影响 ${data.items.length} 个项目：${data.items.map((item) => item.name).join('、')}。请确认后删除。`
                    : '该标签仍被项目使用（部分项目当前不可见），删除会解除这些关联，请确认后删除。';
                const confirm = document.createElement('button');
                confirm.type = 'button';
                confirm.textContent = '确认删除';
                confirm.addEventListener('click', () => {
                    void api.remove(label.id, true).then(reload).catch(showError);
                });
                preview.append(confirm);
                row.append(preview);
            };
            row.querySelector('[data-delete]')?.addEventListener('click', () => {
                void api.affected(label.id).then((preview) => {
                    if (errorHost)
                        errorHost.textContent = '';
                    // 只有服务端确认完全没有关联时才可走自动路径，且必须发未确认请求：
                    // 服务端会在写事务中重查关联，预览后新增的关联不能绕过用户确认。
                    if (!preview.requiresConfirm) {
                        void api.remove(label.id).then(reload).catch((cause) => {
                            if (!isLabelConfirmConflict(cause)) {
                                showError(cause);
                                return;
                            }
                            void api.affected(label.id).then((refreshed) => {
                                if (errorHost)
                                    errorHost.textContent = '标签关联在预览后发生变化，请确认后删除';
                                if (!refreshed.requiresConfirm) {
                                    void api.remove(label.id).then(reload).catch(showError);
                                    return;
                                }
                                renderDeletePreview(refreshed);
                            }).catch(showError);
                        });
                        return;
                    }
                    renderDeletePreview(preview);
                }).catch(showError);
            });
            list.append(row);
        }
        if (hint)
            hint.hidden = true;
    };
    const reload = () => {
        void Promise.all([
            api.list({ includeInactive: true }),
            client.get('/api/teams'),
        ]).then(([labels, teams]) => {
            if (scopeSelect) {
                const selected = scopeSelect.value;
                scopeSelect.innerHTML = '<option value="">工作区</option>';
                for (const team of teams.items ?? [])
                    scopeSelect.add(new Option(team.name, team.id));
                scopeSelect.value = selected;
            }
            render(labels);
        }).catch((cause) => {
            if (hint)
                hint.textContent = '标签加载失败，请重试';
            showError(cause);
        });
    };
    overlay.querySelector('.project-label-create-btn')?.addEventListener('click', () => {
        const nameInput = overlay.querySelector('.project-label-new-name');
        const name = nameInput?.value.trim() ?? '';
        const color = overlay.querySelector('.project-label-new-color')?.value;
        const teamId = scopeSelect?.value || null;
        if (!name) {
            if (errorHost)
                errorHost.textContent = '请填写标签名称';
            return;
        }
        if (errorHost)
            errorHost.textContent = '';
        void api.create({ name, ...(color ? { color } : {}), teamId }).then(() => {
            if (nameInput)
                nameInput.value = '';
            reload();
        }).catch(showError);
    });
    reload();
}
function milestoneStateLabel(state) {
    return state === 'done' ? '已完成' : state === 'canceled' ? '已取消' : '进行中';
}
/** Linear 风格项目详情：概览 / 动态 / 问题；复用现有项目与里程碑数据。 */
export function renderProjectDetail(container, project, groups, onChanged) {
    container.innerHTML = '';
    const health = projectHealth(project.health);
    const state = projectStateLabel(project.state);
    const target = project.targetAt ? project.targetAt.slice(0, 10) : '—';
    const counts = project.issueCounts;
    const hero = document.createElement('header');
    hero.className = 'project-detail__hero project-header';
    hero.dataset['progress'] = String(project.progressPercent);
    hero.innerHTML = `
    <div class="project-detail__breadcrumb"><a href="#/projects">项目</a><span>/</span><span>${esc(project.name)}</span></div>
    <div class="project-detail__title-row">
      <span class="project-detail__icon">${linearIcon('projects', 'project-detail__icon-svg')}</span>
      <div class="project-detail__title-main">
        <h1>${esc(project.name)}</h1>
        <p>通过里程碑和问题跟踪项目进展</p>
      </div>
      <div class="project-detail__actions">
        <a class="projects-new project-new-issue" href="#/issues?projectId=${encodeURIComponent(project.id)}" data-project-id="${esc(project.id)}" data-milestone-id="">${linearIcon('plus', 'projects-new__icon')} 新建事项</a>
        <button type="button" class="project-edit-teams">编辑归属</button>
        <button type="button" class="project-edit-labels">编辑标签</button>
        <button type="button" class="project-archive-toggle">${project.archivedAt ? '取消归档' : '归档项目'}</button>
        <button type="button" class="project-edit-members">编辑成员</button>
      </div>
    </div>
    <p class="create-project-error" role="alert"></p>`;
    container.append(hero);
    const layout = document.createElement('div');
    layout.className = 'project-detail__layout';
    const main = document.createElement('div');
    main.className = 'project-detail__main';
    const side = document.createElement('aside');
    side.className = 'project-detail__side';
    const tabs = document.createElement('nav');
    tabs.className = 'project-detail__tabs';
    tabs.innerHTML = '<button type="button" class="is-active" data-tab="overview">概览</button><button type="button" data-tab="updates">动态</button><button type="button" data-tab="issues">问题</button>';
    main.append(tabs);
    const overview = document.createElement('section');
    overview.className = 'project-detail__panel';
    overview.dataset['panel'] = 'overview';
    overview.innerHTML = `
    <div class="project-detail__description">${esc(project.description || `${project.name} 的工作区。`)} 当前完成度 ${project.progressPercent}%，共 ${counts.total} 个问题。</div>
    <h2 class="project-section-title">里程碑</h2>
    <div class="project-milestones">${project.milestones.length === 0 ? '<p class="projects-empty">还没有里程碑</p>' : project.milestones.map((m, index) => {
        const pct = Math.max(0, Math.min(100, m.progressPercent));
        return `<div class="project-milestone milestone${m.overdue ? ' is-overdue' : ''}" data-milestone-id="${esc(m.id)}" data-version="${m.version}">
        <div class="project-milestone__head"><strong>${esc(m.name)}</strong><span>${m.issueCounts.done}/${m.issueCounts.total} · ${pct}%</span></div>
        <div class="project-milestone__bar"><i style="width:${pct}%"></i></div>
        <div class="project-milestone__meta"><span>${m.targetAt ? m.targetAt.slice(0, 10) : '无目标日期'}</span><span>${milestoneStateLabel(m.state)}${m.overdue ? ' · 已延期' : ''}</span></div>
        <div class="project-milestone__actions">
          <button type="button" data-milestone-action="up" ${index === 0 ? 'disabled' : ''} aria-label="上移里程碑" title="上移">↑</button>
          <button type="button" data-milestone-action="down" ${index === project.milestones.length - 1 ? 'disabled' : ''} aria-label="下移里程碑" title="下移">↓</button>
          <button type="button" data-milestone-action="edit">编辑</button>
          <button type="button" data-milestone-action="delete">删除</button>
          <a class="projects-new projects-new--small" href="#/issues?projectId=${encodeURIComponent(project.id)}&milestoneId=${encodeURIComponent(m.id)}" data-project-id="${esc(project.id)}" data-milestone-id="${esc(m.id)}">+ 新建事项</a>
        </div>
      </div>`;
    }).join('')}</div>
    <p class="project-milestone-error" role="alert"></p>
    <h2 class="project-section-title">进度</h2>
    <div class="project-progress-card">
      <div class="project-progress-card__stats"><div><b>${counts.total}</b><span>范围</span></div><div><b>${counts.total - counts.done - (counts.canceled ?? 0)}</b><span>进行中</span></div><div><b>${counts.done}</b><span>已完成</span></div></div>
      <div class="project-progress-card__bar"><i style="width:${project.progressPercent}%"></i></div>
      <p>完成度 ${project.progressPercent}%</p>
    </div>
    <h2 class="project-section-title">依赖关系 <small data-dependency-count></small></h2>
    <div class="project-dependencies" data-project-dependencies>
      <div class="project-dependency-columns">
        <section data-dependency-group="blockedBy"><h3>被阻塞</h3><ul><li class="project-dependency-empty">加载中…</li></ul></section>
        <section data-dependency-group="blocks"><h3>阻塞</h3><ul><li class="project-dependency-empty">加载中…</li></ul></section>
      </div>
      <div class="project-dependency-add">
        <select aria-label="依赖方向" data-dependency-direction>
          <option value="blocked_by">本项目被阻塞于</option>
          <option value="blocks">本项目阻塞</option>
        </select>
        <input type="search" aria-label="搜索依赖项目" placeholder="搜索项目名或 slug…" autocomplete="off" />
        <div class="project-dependency-results" aria-live="polite"></div>
      </div>
      <p class="project-dependency-error" role="alert"></p>
    </div>
    <div class="project-assets-host" data-project-assets></div>`;
    main.append(overview);
    // TAN-11016：可搜索的项目选择器 + 两端方向由服务端派生的增删操作。
    const api = new ProjectsApi();
    const dependencyHost = overview.querySelector('[data-project-dependencies]');
    const dependencyError = overview.querySelector('.project-dependency-error');
    const directionSelect = overview.querySelector('[data-dependency-direction]');
    const searchInput = overview.querySelector('input[aria-label="搜索依赖项目"]');
    const resultsHost = overview.querySelector('.project-dependency-results');
    let currentList = project.dependencies ?? {
        items: [], blockedBy: [], blocks: [],
    };
    if (dependencyHost)
        renderDependencyGroups(dependencyHost, currentList);
    const showDependencyError = (error) => {
        if (dependencyError) {
            dependencyError.textContent = projectDependencyError(error instanceof Error ? error.message : '依赖操作失败');
        }
    };
    const refreshDependencies = async () => {
        try {
            currentList = await api.dependencies(project.id);
            if (dependencyHost)
                renderDependencyGroups(dependencyHost, currentList);
        }
        catch (error) {
            showDependencyError(error);
        }
    };
    if (!project.dependencies)
        void refreshDependencies();
    // TAN-11017：概览清单与资源是可持久化子资源；预置数据用于离线渲染/测试，否则按项目拉取。
    const assetsHost = overview.querySelector('[data-project-assets]');
    if (assetsHost) {
        renderProjectAssets(assetsHost, project.id, api, {
            ...(project.checklist ? { checklist: project.checklist } : {}),
            ...(project.resources ? { resources: project.resources } : {}),
        });
    }
    dependencyHost?.addEventListener('click', (event) => {
        const button = event.target.closest('.project-dependency-remove');
        const relationId = button?.dataset['relationId'];
        if (!button || !relationId)
            return;
        button.disabled = true;
        void api.removeDependency(project.id, relationId)
            .then(() => {
            if (dependencyError)
                dependencyError.textContent = '';
            return refreshDependencies();
        })
            .catch(showDependencyError)
            .finally(() => { button.disabled = false; });
    });
    let searchTimer;
    searchInput?.addEventListener('input', () => {
        if (searchTimer)
            clearTimeout(searchTimer);
        const query = searchInput.value.trim();
        if (!query) {
            if (resultsHost)
                resultsHost.innerHTML = '';
            return;
        }
        searchTimer = setTimeout(() => {
            void api.list(null, query).then((projects) => {
                if (!resultsHost)
                    return;
                const known = new Set(currentList.items.map((item) => item.relatedProjectId));
                const candidates = projects.filter((candidate) => candidate.id !== project.id && !known.has(candidate.id));
                resultsHost.innerHTML = candidates.length === 0
                    ? '<p class="project-dependency-empty">没有匹配的项目</p>'
                    : candidates.map((candidate) => `<button type="button" class="project-dependency-option" data-project-id="${esc(candidate.id)}">${esc(candidate.name)} <small>${esc(candidate.slug)} · ${esc(projectStateLabel(candidate.state))}</small></button>`).join('');
            }).catch(showDependencyError);
        }, 200);
    });
    resultsHost?.addEventListener('click', (event) => {
        const button = event.target.closest('.project-dependency-option');
        const relatedProjectId = button?.dataset['projectId'];
        if (!button || !relatedProjectId)
            return;
        const direction = directionSelect?.value === 'blocks' ? 'blocks' : 'blocked_by';
        button.disabled = true;
        void api.addDependency(project.id, { relatedProjectId, direction })
            .then(() => {
            if (dependencyError)
                dependencyError.textContent = '';
            if (searchInput)
                searchInput.value = '';
            if (resultsHost)
                resultsHost.innerHTML = '';
            return refreshDependencies();
        })
            .catch(showDependencyError)
            .finally(() => { button.disabled = false; });
    });
    const updates = document.createElement('section');
    updates.className = 'project-detail__panel';
    updates.dataset['panel'] = 'updates';
    updates.hidden = true;
    updates.innerHTML = `<form class="project-update-form">
    <textarea placeholder="写下项目更新…" rows="3" aria-label="项目更新内容"></textarea>
    <div class="project-update-form__foot">
      <label class="project-update-health">健康度 <select aria-label="更新健康度">${healthOptions(undefined, '沿用当前健康度')}</select></label>
      <span class="project-update-form__status" aria-live="polite"></span>
      <span class="project-update-form__error" role="alert"></span>
      <button type="submit">发布更新</button>
    </div>
    <p class="project-update-form__hint">健康度表示交付风险，与项目状态（生命周期）分开记录；发布后列表与详情同步。通知对象仅保存在动态记录中，不会发送站内信或邮件。</p>
  </form><div class="project-update-list__error" role="alert"></div><div class="project-update-list"><div class="project-empty-panel">加载项目动态…</div></div>`;
    const updateForm = updates.querySelector('form');
    const updateList = updates.querySelector('.project-update-list');
    const updateError = updates.querySelector('.project-update-form__error');
    const updateStatus = updates.querySelector('.project-update-form__status');
    const listError = updates.querySelector('.project-update-list__error');
    const updatesApi = new ProjectsApi();
    let currentItems = [];
    /** 发布/编辑/撤销成功后才回读项目，确保概览与列表口径一致；失败不显示成功。 */
    const refreshProjectSummary = async () => {
        const fresh = await updatesApi.detail(project.id);
        project.health = fresh.health;
        project.lastUpdateAt = fresh.lastUpdateAt;
        project.healthStale = fresh.healthStale;
        project.dueReminder = fresh.dueReminder;
        project.version = fresh.version;
        const next = projectHealth(project.health);
        const healthNode = side.querySelector('[data-project-health]');
        if (healthNode) {
            healthNode.innerHTML = `<span class="projects-health projects-health--${next.tone}"><i></i>${next.label}</span>`;
        }
        const lastNode = side.querySelector('[data-project-last-update]');
        if (lastNode) {
            const hint = healthHint(project);
            lastNode.textContent = hint;
            lastNode.title = hint;
        }
    };
    const renderUpdates = async () => {
        if (!updateList)
            return;
        try {
            currentItems = await updatesApi.updates(project.id);
            updateList.innerHTML = currentItems.length === 0
                ? '<div class="project-empty-panel">还没有项目动态。写下第一条更新，让团队了解进展。</div>'
                : currentItems.map((item) => {
                    // TAN-11016：依赖变更由后端写入同一时间线；TAN-11020：编辑/撤销是追加事件。
                    const isDependency = item.kind?.startsWith('dependency_') === true;
                    const isEdit = item.kind === 'update_edited';
                    const isRevoke = item.kind === 'update_revoked';
                    const badge = isDependency ? '依赖变更' : isEdit ? '编辑更正' : isRevoke ? '已撤销' : '';
                    const selectedRecipients = item.selectedRecipientIds?.length ?? 0;
                    const meta = [
                        updateTime(item.createdAt),
                        item.authorName ? `作者 ${item.authorName}` : '作者 系统',
                        isDependency ? '' : `健康度 ${projectHealth(item.health).label}`,
                        isEdit || isRevoke ? `对应更新 ${item.supersedesId?.slice(0, 8) ?? '—'}` : '',
                        selectedRecipients > 0 ? `选定通知对象 ${selectedRecipients} 人` : '未选定通知对象',
                    ].filter(Boolean).join(' · ');
                    return `<article class="project-update${isDependency ? ' project-update--dependency' : ''}${isRevoke ? ' project-update--revoked' : ''}" data-update-id="${esc(item.id)}">
            <p>${badge ? `<span class="project-update__badge">${badge}</span>` : ''}${esc(item.body)}</p>
            <small>${esc(meta)}</small>
            ${item.editable ? `<div class="project-update__actions"><button type="button" data-action="edit">编辑</button><button type="button" data-action="revoke">撤销</button></div>` : ''}
          </article>`;
                }).join('');
        }
        catch {
            updateList.innerHTML = '<div class="project-empty-panel">动态加载失败，请重试</div>';
        }
    };
    void renderUpdates();
    updateForm?.addEventListener('submit', (event) => {
        event.preventDefault();
        const textarea = updateForm.querySelector('textarea');
        const select = updateForm.querySelector('select');
        const button = updateForm.querySelector('button[type="submit"]');
        const body = textarea?.value.trim() ?? '';
        if (!body) {
            if (updateError)
                updateError.textContent = '请填写更新内容';
            return;
        }
        if (updateError)
            updateError.textContent = '';
        if (updateStatus)
            updateStatus.textContent = '';
        if (button)
            button.disabled = true;
        const health = select?.value || undefined;
        void updatesApi.createUpdate(project.id, { body, ...(health ? { health } : {}) })
            .then(async () => {
            await refreshProjectSummary();
            await renderUpdates();
            // 只有发布、回读与列表刷新全部成功才清空输入并显示成功。
            if (textarea)
                textarea.value = '';
            if (select)
                select.value = '';
            if (updateStatus)
                updateStatus.textContent = '已发布，项目健康度已同步';
        })
            .catch((error) => {
            if (updateError)
                updateError.textContent = error instanceof Error ? error.message : '发布失败';
        })
            .finally(() => {
            if (button)
                button.disabled = false;
        });
    });
    updateList?.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-action]');
        if (!button)
            return;
        const article = button.closest('[data-update-id]');
        const item = currentItems.find((entry) => entry.id === article?.dataset['updateId']);
        if (!article || !item)
            return;
        listError.textContent = '';
        const action = button.dataset['action'];
        if (item.editable !== true) {
            listError.textContent = '只有作者或拥有项目管理权限的成员可以编辑/撤销';
            return;
        }
        if (action === 'edit') {
            article.innerHTML = `<form class="project-update-inline">
        <textarea aria-label="编辑更新内容" rows="3">${esc(item.body)}</textarea>
        <label>健康度 <select aria-label="编辑健康度">${healthOptions(item.health, '沿用原健康度')}</select></label>
        <div class="project-update-inline__foot"><span role="alert"></span><button type="submit">保存更正</button><button type="button" data-inline="cancel">取消</button></div>
      </form>`;
            const form = article.querySelector('form');
            form?.addEventListener('submit', (submitEvent) => {
                submitEvent.preventDefault();
                const text = form.querySelector('textarea')?.value.trim() ?? '';
                const health = form.querySelector('select')?.value || undefined;
                const errorNode = form.querySelector('[role="alert"]');
                if (!text) {
                    if (errorNode)
                        errorNode.textContent = '请填写更新内容';
                    return;
                }
                if (errorNode)
                    errorNode.textContent = '保存中…';
                void updatesApi.editUpdate(project.id, item.id, { version: item.version, body: text, ...(health ? { health } : {}) })
                    .then(async () => { await refreshProjectSummary(); await renderUpdates(); })
                    .catch((error) => {
                    if (errorNode)
                        errorNode.textContent = error instanceof Error ? error.message : '保存失败';
                });
            });
            article.querySelector('[data-inline="cancel"]')?.addEventListener('click', () => { void renderUpdates(); });
            return;
        }
        if (action === 'revoke') {
            article.innerHTML = `<form class="project-update-inline">
        <p>撤销后会保留原更新与历史记录，健康度回退到最近有效更新。</p>
        <input type="text" aria-label="撤销原因" maxlength="1000" placeholder="撤销原因（可选）">
        <div class="project-update-inline__foot"><span role="alert"></span><button type="submit">确认撤销</button><button type="button" data-inline="cancel">取消</button></div>
      </form>`;
            const form = article.querySelector('form');
            form?.addEventListener('submit', (submitEvent) => {
                submitEvent.preventDefault();
                const reason = form.querySelector('input')?.value.trim() ?? '';
                const errorNode = form.querySelector('[role="alert"]');
                if (errorNode)
                    errorNode.textContent = '撤销中…';
                void updatesApi.revokeUpdate(project.id, item.id, { version: item.version, ...(reason ? { reason } : {}) })
                    .then(async () => { await refreshProjectSummary(); await renderUpdates(); })
                    .catch((error) => {
                    if (errorNode)
                        errorNode.textContent = error instanceof Error ? error.message : '撤销失败';
                });
            });
            article.querySelector('[data-inline="cancel"]')?.addEventListener('click', () => { void renderUpdates(); });
        }
    });
    main.append(updates);
    const issuesPanel = document.createElement('section');
    issuesPanel.className = 'project-detail__panel';
    issuesPanel.dataset['panel'] = 'issues';
    issuesPanel.hidden = true;
    issuesPanel.innerHTML = `<p class="projects-empty"><a href="#/issues?project=${encodeURIComponent(project.id)}">在自定义视图中打开这些项目问题</a></p>` + (groups.length === 0 ? '<p class="projects-empty">还没有问题</p>' : groups.map((group) => {
        const groupMilestoneId = group.id === '__none__' ? '' : group.id;
        return `<div class="project-issue-group${groupMilestoneId ? ' milestone' : ''}" data-group-id="${esc(group.id)}"><h3>${esc(group.name)} <span>${group.issues.length}</span>${groupMilestoneId ? `<button type="button" class="projects-new projects-new--small" data-project-id="${esc(project.id)}" data-milestone-id="${esc(groupMilestoneId)}">+ 新建事项</button>` : ''}</h3><ul>${group.issues.map((issue) => `<li class="project-issue-row" data-issue-id="${esc(issue.id)}" data-issue-version="${issue.version ?? 1}"><a href="#/issue/${encodeURIComponent(issue.id)}"><span class="project-issue-id">${esc(issue.identifier)}</span><span>${esc(issue.title)}</span><em>${esc(issue.state)}</em></a><select class="project-issue-move" aria-label="移动事项到里程碑" data-milestone-move data-previous="${esc(issue.milestone_id ?? '')}"><option value="">未分配</option>${project.milestones.map((m) => `<option value="${esc(m.id)}"${issue.milestone_id === m.id ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}</select></li>`).join('')}</ul></div>`;
    }).join('')) + '<p class="project-issue-move-error" role="alert"></p>';
    main.append(issuesPanel);
    // TAN-11019：里程碑重排/编辑/删除、事项在里程碑间移动。所有写操作成功后
    // 重新拉取项目详情，保证概览、分组与进度三处归属一致。
    const milestoneError = overview.querySelector('.project-milestone-error');
    const moveError = issuesPanel.querySelector('.project-issue-move-error');
    const showError = (message, isMove = false) => {
        const host = isMove ? moveError : milestoneError;
        if (host)
            host.textContent = message;
    };
    const refresh = () => onChanged?.();
    overview.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-milestone-action]');
        if (!button || button.disabled)
            return;
        const card = button.closest('.project-milestone');
        const milestoneId = card?.dataset['milestoneId'];
        const milestone = project.milestones.find((item) => item.id === milestoneId);
        if (!milestone)
            return;
        const action = button.dataset['milestoneAction'];
        if (action === 'edit') {
            card?.querySelector('form.project-milestone-edit')?.remove();
            const form = document.createElement('form');
            form.className = 'project-milestone-edit';
            form.innerHTML = `<input name="name" maxlength="120" aria-label="里程碑名称" value="${esc(milestone.name)}" />
        <input name="targetAt" type="date" aria-label="里程碑目标日期" value="${milestone.targetAt ? esc(milestone.targetAt.slice(0, 10)) : ''}" />
        <select name="state" aria-label="里程碑状态">
          <option value="open"${milestone.state === 'open' ? ' selected' : ''}>进行中</option>
          <option value="done"${milestone.state === 'done' ? ' selected' : ''}>已完成</option>
          <option value="canceled"${milestone.state === 'canceled' ? ' selected' : ''}>已取消</option>
        </select>
        <button type="submit" class="is-primary">保存</button>
        <button type="button" data-cancel>取消</button>`;
            card?.append(form);
            form.querySelector('input[name="name"]')?.focus();
            form.querySelector('[data-cancel]')?.addEventListener('click', () => form.remove());
            form.addEventListener('submit', async (submitEvent) => {
                submitEvent.preventDefault();
                const name = form.querySelector('input[name="name"]')?.value ?? '';
                const targetAt = form.querySelector('input[name="targetAt"]')?.value ?? '';
                const state = form.querySelector('select[name="state"]')?.value ?? 'open';
                const parsed = normalizeMilestoneDrafts([{ name, targetAt, state }]);
                const draft = parsed.milestones[0];
                if (parsed.error || !draft) {
                    showError(parsed.error ?? '请填写里程碑名称');
                    return;
                }
                const submit = form.querySelector('button[type="submit"]');
                if (submit)
                    submit.disabled = true;
                try {
                    await api.updateMilestone(milestone.id, { version: milestone.version, ...draft });
                    refresh();
                }
                catch (cause) {
                    showError(milestoneErrorText(cause, '里程碑保存失败，请重试'));
                    if (submit)
                        submit.disabled = false;
                }
            });
            return;
        }
        if (action === 'delete') {
            const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
                ? window.confirm(`删除里程碑“${milestone.name}”？事项会保留并移到“未分配”。`)
                : true;
            if (!confirmed)
                return;
            button.disabled = true;
            try {
                await api.deleteMilestone(milestone.id);
                refresh();
            }
            catch (cause) {
                showError(milestoneErrorText(cause, '里程碑删除失败，请重试'));
                button.disabled = false;
            }
            return;
        }
        if (action === 'up' || action === 'down') {
            const ids = project.milestones.map((item) => item.id);
            const from = ids.indexOf(milestone.id);
            const to = action === 'up' ? from - 1 : from + 1;
            if (from < 0 || to < 0 || to >= ids.length)
                return;
            const moving = ids[from];
            const swapped = ids[to];
            if (!moving || !swapped)
                return;
            ids[from] = swapped;
            ids[to] = moving;
            button.disabled = true;
            try {
                await api.reorderMilestones(project.id, ids);
                refresh();
            }
            catch (cause) {
                showError(milestoneErrorText(cause, '排序失败，请刷新后重试'));
                button.disabled = false;
            }
        }
    });
    issuesPanel.addEventListener('change', async (event) => {
        const select = event.target.closest('select[data-milestone-move]');
        if (!select)
            return;
        const row = select.closest('.project-issue-row');
        const issueId = row?.dataset['issueId'];
        if (!issueId)
            return;
        const previous = select.dataset['previous'] ?? '';
        const next = select.value;
        if (next === previous)
            return;
        select.disabled = true;
        try {
            await api.moveIssue(issueId, {
                version: Number(row?.dataset['issueVersion'] ?? '1'),
                projectId: project.id,
                milestoneId: next || null,
            });
            select.dataset['previous'] = next;
            refresh();
        }
        catch (cause) {
            select.value = previous;
            select.disabled = false;
            showError(milestoneErrorText(cause, '事项移动失败，请刷新后重试'), true);
        }
    });
    side.innerHTML = `
    <div class="project-properties">
      <h3>属性</h3>
      <dl>
        <div><dt>状态</dt><dd><span class="projects-state"><i></i>${esc(state)}</span></dd></div>
        <div><dt>健康度</dt><dd data-project-health><span class="projects-health projects-health--${health.tone}"><i></i>${health.label}</span></dd></div>
        <div><dt>最近更新</dt><dd data-project-last-update title="${esc(healthHint(project))}">${esc(healthHint(project))}</dd></div>
        <div><dt>优先级</dt><dd>${project.priority && project.priority !== 'none' ? esc(project.priority) : '—'}</dd></div>
        <div><dt>负责人</dt><dd data-lead-id="${project.leadId ?? ''}" title="${project.leadId ?? ''}">${project.leadId ? esc(project.leadId.slice(0, 8)) : '—'}</dd></div>
        <div><dt>成员</dt><dd data-project-members>—</dd></div>
        <div><dt>目标日期</dt><dd>${esc(target)}</dd></div>
        <div><dt>问题</dt><dd>${counts.done}/${counts.total}</dd></div>
        <div><dt>归属团队</dt><dd data-project-team-ids>${esc((project.teamIds ?? (project.teamId ? [project.teamId] : [])).join('、') || '工作区')}</dd></div>
        <div><dt>主团队</dt><dd data-project-primary-team>${esc(project.primaryTeamId ?? project.teamId ?? '工作区')}</dd></div>
        <div><dt>标签</dt><dd data-project-labels>${(project.labels ?? []).length ? (project.labels ?? []).map((label) => `<span class="project-label-chip" data-label-id="${esc(label.id)}" style="--chip-color:${esc(label.color)}">${esc(label.name)}</span>`).join(' ') : '—'}</dd></div>
        <div><dt>归档</dt><dd data-project-archived>${project.archivedAt ? `已归档 · ${esc(project.archivedAt.slice(0, 10))}` : '未归档'}</dd></div>
      </dl>
    </div>
    <div class="project-properties"><h3>里程碑</h3><p class="projects-empty">${project.milestones.length} 个里程碑</p>
      <button type="button" class="project-milestone-add" data-add-milestone>+ 添加里程碑</button>
      <form class="project-milestone-create" hidden>
        <input name="name" maxlength="120" placeholder="里程碑名称" aria-label="里程碑名称" />
        <input name="targetAt" type="date" aria-label="里程碑目标日期" />
        <button type="submit" class="is-primary">创建</button>
        <button type="button" data-cancel>取消</button>
      </form>
    </div>`;
    layout.append(main, side);
    container.append(layout);
    const agentsHost = document.createElement('div');
    agentsHost.id = 'project-agents-root';
    container.append(agentsHost);
    const createForm = side.querySelector('form.project-milestone-create');
    side.querySelector('[data-add-milestone]')?.addEventListener('click', () => {
        if (!createForm)
            return;
        createForm.hidden = !createForm.hidden;
        if (!createForm.hidden)
            createForm.querySelector('input[name="name"]')?.focus();
    });
    createForm?.querySelector('[data-cancel]')?.addEventListener('click', () => {
        if (createForm)
            createForm.hidden = true;
    });
    createForm?.addEventListener('submit', async (submitEvent) => {
        submitEvent.preventDefault();
        const name = createForm.querySelector('input[name="name"]')?.value ?? '';
        const targetAt = createForm.querySelector('input[name="targetAt"]')?.value ?? '';
        const parsed = normalizeMilestoneDrafts([{ name, targetAt }]);
        const draft = parsed.milestones[0];
        if (parsed.error || !draft) {
            showError(parsed.error ?? '请填写里程碑名称');
            createForm.hidden = false;
            return;
        }
        const submit = createForm.querySelector('button[type="submit"]');
        if (submit)
            submit.disabled = true;
        try {
            await api.createMilestone(project.id, draft);
            refresh();
        }
        catch (cause) {
            showError(milestoneErrorText(cause, '里程碑创建失败，请重试'));
            if (submit)
                submit.disabled = false;
        }
    });
    hydrateLeadNames(container);
    void hydrateProjectMembers(container, project);
    // TAN-11014：编辑已保存的项目人类成员与负责人；Agent 成员池由独立面板管理。
    hero.querySelector('.project-edit-members')?.addEventListener('click', () => {
        if (document.querySelector('#project-member-dialog'))
            return;
        const overlay = document.createElement('div');
        overlay.id = 'project-member-dialog';
        overlay.className = 'create-project-overlay';
        overlay.innerHTML = `<form class="create-project-dialog project-member-dialog">
      <header class="create-project-dialog__head"><strong>编辑项目成员</strong><button type="button" data-close aria-label="关闭">×</button></header>
      <p class="project-member-hint">加载成员与候选…</p>
      <div class="project-member-options"></div>
      <label class="project-member-lead">负责人<select name="leadId" aria-label="负责人"><option value="">未指定</option></select></label>
      <div class="project-member-agents"><strong>Agent 成员池</strong><span class="project-member-agents-list">加载中…</span></div>
      <p class="create-project-error" role="alert"></p>
      <footer class="create-project-dialog__foot"><button type="button" data-close>取消</button><button type="submit" class="is-primary">保存成员</button></footer>
    </form>`;
        document.body.append(overlay);
        const close = () => overlay.remove();
        overlay.addEventListener('click', (event) => {
            if (event.target === overlay || event.target.hasAttribute('data-close'))
                close();
        });
        const hint = overlay.querySelector('.project-member-hint');
        const optionsHost = overlay.querySelector('.project-member-options');
        const leadSelect = overlay.querySelector('select[name="leadId"]');
        const agentList = overlay.querySelector('.project-member-agents-list');
        const error = overlay.querySelector('.create-project-error');
        const api = new ProjectsApi();
        let currentLead = project.leadId ?? null;
        void api.members(project.id).then(async (view) => {
            currentLead = view.leadId;
            const saved = new Set(view.items.map((item) => item.userId));
            for (const item of view.items) {
                const label = document.createElement('label');
                label.className = 'project-member-option';
                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.name = 'memberIds';
                checkbox.value = item.userId;
                checkbox.checked = true;
                label.append(checkbox, document.createTextNode(`${item.name}${item.teams.length === 0 ? '（已离队）' : ''}`));
                optionsHost?.append(label);
                leadSelect?.add(new Option(item.name, item.userId, false, item.userId === view.leadId));
            }
            // 候选来自项目参与团队，与新建弹窗共用加载逻辑；已离队成员不在候选中。
            const teamIds = [...new Set([
                    ...(project.teamIds ?? (project.teamId ? [project.teamId] : [])),
                    ...view.candidates.flatMap((candidate) => candidate.teams),
                ])];
            const candidates = await loadProjectMemberCandidates(teamIds);
            for (const candidate of candidates) {
                if (saved.has(candidate.userId))
                    continue;
                const label = document.createElement('label');
                label.className = 'project-member-option';
                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.name = 'memberIds';
                checkbox.value = candidate.userId;
                label.append(checkbox, document.createTextNode(candidate.name));
                optionsHost?.append(label);
                leadSelect?.add(new Option(candidate.name, candidate.userId));
            }
            if (leadSelect && currentLead)
                leadSelect.value = currentLead;
            if (agentList) {
                agentList.textContent = view.agents.length > 0
                    ? view.agents.map((agent) => `${agent.name}（${agent.role === 'lead' ? '负责人' : '成员'}）`).join('、')
                    : '未设置';
            }
            if (hint)
                hint.hidden = true;
        }).catch((cause) => {
            if (hint)
                hint.textContent = '成员加载失败，请重试';
            if (error)
                error.textContent = cause instanceof Error ? cause.message : '加载失败';
        });
        overlay.querySelector('form')?.addEventListener('submit', (event) => {
            event.preventDefault();
            const memberIds = Array.from(overlay.querySelectorAll('input[name="memberIds"]:checked'))
                .map((input) => input.value);
            const leadId = leadSelect?.value || null;
            if (error)
                error.textContent = '保存中…';
            void api.replaceMembers(project.id, { memberIds, leadId })
                .then(() => {
                close();
                window.location.reload();
            })
                .catch((cause) => {
                if (error)
                    error.textContent = cause instanceof Error ? cause.message : '保存失败';
            });
        });
    });
    // TAN-11013：编辑参与团队与主团队，保留失败提示，成功后刷新回读。
    hero.querySelector('.project-edit-teams')?.addEventListener('click', () => {
        if (document.querySelector('#project-team-dialog'))
            return;
        const currentTeams = project.teamIds ?? (project.teamId ? [project.teamId] : []);
        const overlay = document.createElement('div');
        overlay.id = 'project-team-dialog';
        overlay.className = 'create-project-overlay';
        overlay.innerHTML = `<form class="create-project-dialog project-team-dialog">
      <header class="create-project-dialog__head"><strong>编辑项目归属</strong><button type="button" data-close aria-label="关闭">×</button></header>
      <p class="project-team-hint">加载团队列表…</p>
      <div class="project-team-options"></div>
      <label class="project-team-primary">主团队<select name="primaryTeamId" aria-label="主团队"></select></label>
      <label class="project-team-detach"><input type="checkbox" name="detach" /> 确认解绑被移除团队的事项关联</label>
      <p class="create-project-error" role="alert"></p>
      <footer class="create-project-dialog__foot"><button type="button" data-close>取消</button><button type="submit" class="is-primary">保存归属</button></footer>
    </form>`;
        document.body.append(overlay);
        const close = () => overlay.remove();
        overlay.addEventListener('click', (event) => {
            if (event.target === overlay || event.target.hasAttribute('data-close'))
                close();
        });
        const optionsHost = overlay.querySelector('.project-team-options');
        const primarySelect = overlay.querySelector('select[name="primaryTeamId"]');
        const hint = overlay.querySelector('.project-team-hint');
        const error = overlay.querySelector('.create-project-error');
        const client = createApiClient({
            bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
            onError: () => { },
        });
        void client.get('/api/teams')
            .then((body) => {
            for (const team of body.items ?? []) {
                const label = document.createElement('label');
                label.className = 'project-team-option';
                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.name = 'teamIds';
                checkbox.value = team.id;
                checkbox.checked = currentTeams.includes(team.id);
                label.append(checkbox, document.createTextNode(team.name));
                optionsHost?.append(label);
                primarySelect?.add(new Option(team.name, team.id));
            }
            if (primarySelect)
                primarySelect.value = project.primaryTeamId ?? project.teamId ?? currentTeams[0] ?? '';
            if (hint)
                hint.hidden = true;
        })
            .catch((cause) => {
            if (hint)
                hint.textContent = '团队列表加载失败，请重试';
            if (error)
                error.textContent = cause instanceof Error ? cause.message : '加载失败';
        });
        overlay.querySelector('form')?.addEventListener('submit', (event) => {
            event.preventDefault();
            const teamIds = Array.from(overlay.querySelectorAll('input[name="teamIds"]:checked'))
                .map((input) => input.value);
            const teamId = primarySelect?.value || teamIds[0];
            const detach = overlay.querySelector('input[name="detach"]')?.checked === true;
            if (teamIds.length === 0) {
                if (error)
                    error.textContent = '请至少选择一个参与团队';
                return;
            }
            if (error)
                error.textContent = '保存中…';
            void new ProjectsApi().updateProject(project.id, {
                version: project.version,
                teamIds,
                teamId,
                ...(detach ? { detachRemovedTeamIssues: true } : {}),
            }).then(() => {
                close();
                window.location.reload();
            }).catch((cause) => {
                if (error) {
                    error.textContent = cause instanceof Error ? cause.message : '保存失败';
                    if (/解绑|确认/.test(error.textContent ?? '')) {
                        error.textContent += '（如确认移除，请勾选“确认解绑被移除团队的事项关联”）';
                    }
                }
            });
        });
    });
    // TAN-11015：编辑项目标签（PUT 写入），按作用域过滤可选项。
    hero.querySelector('.project-edit-labels')?.addEventListener('click', () => {
        if (document.querySelector('#project-label-edit'))
            return;
        const overlay = document.createElement('div');
        overlay.id = 'project-label-edit';
        overlay.className = 'create-project-overlay';
        overlay.innerHTML = `<form class="create-project-dialog project-label-edit-dialog">
      <header class="create-project-dialog__head"><strong>编辑项目标签</strong><button type="button" data-close aria-label="关闭">×</button></header>
      <p class="project-label-hint">加载标签中…</p>
      <div class="project-label-options"></div>
      <p class="create-project-error" role="alert"></p>
      <footer class="create-project-dialog__foot"><button type="button" data-close>取消</button><button type="submit" class="is-primary">保存标签</button></footer>
    </form>`;
        document.body.append(overlay);
        const close = () => overlay.remove();
        overlay.addEventListener('click', (event) => {
            if (event.target === overlay || event.target.hasAttribute('data-close'))
                close();
        });
        const optionsHost = overlay.querySelector('.project-label-options');
        const hint = overlay.querySelector('.project-label-hint');
        const error = overlay.querySelector('.create-project-error');
        // 可选标签加载失败时禁止保存，避免用空选项覆盖既有标签关联。
        const save = overlay.querySelector('button[type="submit"]');
        if (save)
            save.disabled = true;
        const selected = new Set(project.labelIds ?? project.labels?.map((label) => label.id) ?? []);
        void new ProjectLabelsApi().list().then((labels) => {
            const teams = project.teamIds ?? (project.teamId ? [project.teamId] : []);
            const available = labels.filter((label) => !label.teamId || teams.includes(label.teamId));
            for (const label of available) {
                const option = document.createElement('label');
                option.className = 'project-label-option';
                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.name = 'labelIds';
                checkbox.value = label.id;
                checkbox.checked = selected.has(label.id);
                option.append(checkbox, document.createTextNode(`${label.name}${label.teamId ? ` · 团队 ${label.teamId}` : ' · 工作区'}`));
                optionsHost?.append(option);
            }
            if (hint)
                hint.hidden = true;
            if (save)
                save.disabled = false;
        }).catch((cause) => {
            if (hint)
                hint.textContent = '标签加载失败，请重试';
            if (error)
                error.textContent = cause instanceof Error ? cause.message : '加载失败';
            if (save)
                save.disabled = true;
        });
        overlay.querySelector('form')?.addEventListener('submit', (event) => {
            event.preventDefault();
            if (save?.disabled)
                return;
            const labelIds = Array.from(overlay.querySelectorAll('input[name="labelIds"]:checked'))
                .map((input) => input.value);
            if (error)
                error.textContent = '';
            void new ProjectLabelsApi().setProjectLabels(project.id, labelIds).then(() => {
                close();
                window.location.reload();
            }).catch((cause) => {
                if (error)
                    error.textContent = cause instanceof Error ? cause.message : '保存失败';
                if (save)
                    save.disabled = false;
            });
        });
    });
    hero.querySelector('.project-archive-toggle')?.addEventListener('click', (event) => {
        const button = event.currentTarget;
        const nextArchived = !project.archivedAt;
        button.disabled = true;
        void new ProjectsApi().updateProject(project.id, { version: project.version, archived: nextArchived })
            .then(() => window.location.reload())
            .catch((cause) => {
            button.disabled = false;
            const alert = hero.querySelector('.create-project-error');
            if (alert)
                alert.textContent = cause instanceof Error ? cause.message : '归档状态更新失败';
        });
    });
    tabs.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-tab]');
        if (!button)
            return;
        const name = button.dataset['tab'];
        tabs.querySelectorAll('button').forEach((item) => item.classList.toggle('is-active', item === button));
        main.querySelectorAll('[data-panel]').forEach((panel) => {
            panel.hidden = panel.dataset['panel'] !== name;
        });
    });
}
//# sourceMappingURL=view.js.map