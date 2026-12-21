import { Content, Shell, SidebarTeamSection } from "./components/layout/shell.js";
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { mountOnboarding } from "./features/onboarding/mount.js";
import { TeamsPage } from "./features/teams/TeamsPage.js";
import { TeamSettings } from "./features/teams/TeamSettings.js";
import { createTeamsApi } from "./features/teams/api.js";
import { createSessionClient, createSharedTokenStorage, ACCESS_TOKEN_KEY } from "./features/auth/session.js";
import { TeamSwitcher } from "./features/teams/TeamSwitcher.js";
import { TEAM_CHANGED_EVENT, readCurrentTeam, writeCurrentTeam, notifyTeamChanged, } from "./features/teams/team-context.js";
import { AgentRail } from "./features/agents/AgentRail.js";
import { AgentSharing } from "./features/agents/AgentSharing.js";
import { createApiClient } from "./lib/api.js";
import { labelTeamHeaders } from "./features/labels/team-auth.js";
import { configureWorkflowStatesApi } from "./features/workflow-states/api.js";
import { canUseAdminRoute, isAdminHost } from "./lib/admin-host.js";
import { ChatPage } from "./features/chat/ChatPage.js";
import { ApprovalsPage } from "./features/approvals/ApprovalsPage.js";
import { mountSearchPage } from "./features/search/SearchPage.js";
import { AutomationPanel } from "./features/automation/AutomationPanel.js";
import { mountReact } from "./lib/mount-react.js";
import { installErrorLogging } from "./lib/error-log.js";
import { mountAdminUsers } from "./features/admin/AdminUsers.js";
import { mountProviderSettings } from "./features/settings/providers/index.js";
import { mountConnectionSettings } from "./features/settings/connection/index.js";
import { mountUsageDashboard } from "./features/settings/usage/dashboard.js";
import { mountKb } from "./features/kb/index.js";
import { AgentList } from "./features/agents/AgentList.js";
import { AuthPage } from "./features/auth/AuthPage.js";
import { InboxList } from "./features/inbox/InboxList.js";
import { mountRoutingSettings } from "./features/settings/routing.js";
import { DevicesPanel } from "./features/devices/DevicesPanel.js";
import { CommandPaletteMount } from "./features/command/CommandPalette.js";
import { loadProjectBoard, ProjectsApi, ProjectLabelsApi } from "./features/projects/api.js";
import { ProjectAgents } from "./features/projects/ProjectAgents.js";
import { renderProjectDetail, renderProjectsList } from "./features/projects/view.js";
import { mountInitiatives, mountInitiativeDetail } from "./features/initiatives/view.js";
import { createCandidateRefresher } from "./features/projects/member-candidates.js";
import { milestoneErrorText, normalizeMilestoneDrafts } from "./features/projects/milestone-input.js";
import { mountIssuesRoute } from "./routes/issues.js";
import { createIssueTemplateController, } from "./features/issue-templates/create-dialog.js";
import { MyIssuesPage, TeamHomePage, TeamIssuesPage, TeamTriagePage } from "./features/workspace/LinearPages.js";
import { mountRunsConsole } from "./features/runs/runsConsole.js";
import { loadTheme, saveTheme, toggleTheme, } from "./app/state.js";
const root = document.querySelector('#app');
if (!root)
    throw new Error('#app container missing');
// 侧栏收起入口已移除：始终以展开态启动，避免旧存档把底部设置入口隐藏。
const sidebar = 'expanded';
let theme = loadTheme(localStorage);
// 首次启动/清除会话后先进入注册；admin 子域有自己的登录入口。
if (!isAdminHost(location.hostname) &&
    localStorage.getItem('daex.skipAuth') !== '1' &&
    !createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY) &&
    !location.hash.startsWith('#/login') &&
    !location.hash.startsWith('#/register') &&
    !location.hash.startsWith('#/verify-email')) {
    location.hash = '#/register';
}
root.innerHTML = Shell(sidebar, theme);
let mountedIssues = null;
let loadedTeams = [];
/** 侧栏团队区块：无团队时保持空槽，有团队时按真实数据渲染。 */
function renderSidebarTeams(teams = loadedTeams) {
    loadedTeams = teams;
    const slot = document.querySelector('[data-sidebar-team-slot]');
    if (!slot)
        return;
    const stored = readCurrentTeam(localStorage);
    const displayTeam = teams.find((item) => item.id === stored) ?? teams[0] ?? null;
    slot.innerHTML = SidebarTeamSection(teams, displayTeam?.id ?? null);
    if (!teams.length)
        closeSidebarTeamMenu();
}
const shell = document.querySelector('#shell');
const scrim = document.querySelector('#scrim');
function applyTheme(state) {
    theme = state;
    shell?.setAttribute('data-theme', state);
    saveTheme(localStorage, state);
}
applyTheme(theme);
document.querySelector('#sidebar-toggle')?.addEventListener('click', () => {
    shell?.classList.toggle('is-mobile-open');
    scrim?.classList.toggle('is-open');
});
scrim?.addEventListener('click', () => {
    shell?.classList.remove('is-mobile-open');
    scrim.classList.remove('is-open');
});
document.querySelector('#theme-toggle')?.addEventListener('click', () => {
    applyTheme(toggleTheme(theme));
});
for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((el) => {
            el.classList.remove('is-active');
            el.setAttribute('aria-selected', 'false');
        });
        tab.classList.add('is-active');
        tab.setAttribute('aria-selected', 'true');
        const label = tab.textContent?.trim() ?? '';
        if (label.startsWith('看板')) {
            const url = new URL(location.href);
            url.search = '';
            url.hash = '#/issues';
            history.replaceState(null, '', url);
            route();
            setTimeout(() => document.querySelector('[data-testid="toggle-board"]')?.click(), 30);
            return;
        }
        const url = new URL(location.href);
        url.search = label.startsWith('待办') ? '?state=todo' : '';
        url.hash = '#/issues';
        history.replaceState(null, '', url);
        route();
    });
}
// 状态配置 API 与团队权限共用登录身份；未登录时仍由服务端回退本地模式。
configureWorkflowStatesApi(createApiClient({ bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY) }));
/** TAN-11012：项目详情/URL 查询参数带入建单上下文，模板预填时由服务端合并。 */
function currentProjectContext() {
    const hashQuery = location.hash.includes('?') ? location.hash.slice(location.hash.indexOf('?') + 1) : '';
    const query = new URLSearchParams(`${location.search.replace(/^\?/, '')}${hashQuery ? `&${hashQuery}` : ''}`);
    const projectMatch = /^#\/project\/([^/?]+)/.exec(location.hash);
    const projectId = query.get('projectId') ?? (projectMatch?.[1] ? decodeURIComponent(projectMatch[1]) : null);
    const teamId = query.get('teamId');
    return {
        ...(projectId ? { projectId } : {}),
        ...(teamId ? { teamId } : {}),
    };
}
function openCreateIssueDialog(context = {}) {
    if (document.querySelector('#create-issue-dialog'))
        return;
    let templateController = null;
    const overlay = document.createElement('div');
    overlay.id = 'create-issue-dialog';
    overlay.className = 'create-issue-overlay';
    overlay.innerHTML = `
    <form class="create-issue-dialog">
      <header class="create-issue-dialog__head">
        <div class="create-issue-dialog__teamline">
          <span class="create-issue-dialog__team" data-team-key>团队</span>
          <span class="create-issue-dialog__sep">›</span>
          <span>新建事项</span>
        </div>
        <div class="create-issue-dialog__head-actions">
          <button type="button" class="create-issue-dialog__expand" title="展开" aria-label="展开">⤢</button>
          <button type="button" class="create-issue-dialog__close" data-close aria-label="关闭">×</button>
        </div>
      </header>
      <span class="create-issue-dialog__icon">◈</span>
      <input class="create-issue-dialog__title" name="title" maxlength="500" placeholder="事项标题" autofocus />
      <textarea class="create-issue-dialog__description" name="description" rows="5" placeholder="添加描述…"></textarea>
      <div class="create-issue-dialog__meta">
        <label class="create-issue-pill"><span>团队</span><select name="teamId"><option value="">选择团队</option></select></label>
        <label class="create-issue-pill"><span>状态</span><select name="state"><option value="">加载中…</option></select></label>
        <label class="create-issue-pill"><span>优先级</span><select name="priority"><option value="none">无优先级</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option><option value="urgent">紧急</option></select></label>
        <label class="create-issue-pill"><span>负责人</span><select name="assignee"><option value="">未指派</option></select></label>
        <label class="create-issue-pill"><span>项目</span><select name="project"><option value="">无项目</option></select></label>
        <label class="create-issue-pill"><span>里程碑</span><select name="milestone"><option value="">无里程碑</option></select></label>
        <button type="button" class="create-issue-pill create-issue-pill--static" data-toggle-labels>标签</button>
        <button type="button" class="create-issue-pill create-issue-pill--action" data-create-team>+ 新建团队</button>
      </div>
      <div class="create-issue-dialog__labels" hidden></div>
      <p class="create-issue-error" role="alert"></p>
      <footer class="create-issue-dialog__foot">
        <label class="create-issue-dialog__more"><input type="checkbox" name="createMore" /> 创建更多</label>
        <button type="submit" class="is-primary">创建事项</button>
      </footer>
    </form>`;
    document.body.append(overlay);
    const close = () => overlay.remove();
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay || event.target.hasAttribute('data-close'))
            close();
    });
    overlay.querySelector('input[name="title"]')?.focus();
    overlay.querySelector('[data-create-team]')?.addEventListener('click', () => openCreateTeamDialog());
    overlay.querySelector('[data-toggle-labels]')?.addEventListener('click', () => {
        const labels = overlay.querySelector('.create-issue-dialog__labels');
        if (labels)
            labels.hidden = !labels.hidden;
    });
    // 登录态客户端需在异步块内注入 Bearer；提交时复用同一客户端。
    let teamsClient = createApiClient();
    void (async () => {
        try {
            const client = createApiClient();
            const authToken = createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY);
            // 统一走 API 客户端：注入 x-daex-token（桌面门禁）+ 已登录时的 Bearer，
            // 未登录时服务端回退 local-user，因此这里不再依赖登录态即可加载团队列表。
            teamsClient = createApiClient({ bearerToken: () => authToken });
            const teams = await teamsClient
                .get('/api/teams')
                .catch(() => ({ items: [] }));
            const teamId = context.teamId ?? readCurrentTeam(localStorage) ?? teams.items?.[0]?.id ?? null;
            if (teamId && !readCurrentTeam(localStorage)) {
                localStorage.setItem('daex.currentTeamId', teamId);
            }
            if (!teamId) {
                const error = overlay.querySelector('.create-issue-error');
                if (error)
                    error.textContent = '还没有团队，请点击“+ 新建团队”创建';
                return;
            }
            const teamSelect = overlay.querySelector('select[name="teamId"]');
            const stateSelect = overlay.querySelector('select[name="state"]');
            for (const item of teams.items ?? [])
                teamSelect?.add(new Option(item.name, item.id));
            if (teamSelect)
                teamSelect.value = teamId;
            const teamKey = teams.items?.find((item) => item.id === teamId)?.key;
            const teamBadge = overlay.querySelector('[data-team-key]');
            if (teamBadge && teamKey)
                teamBadge.textContent = teamKey;
            /** 状态下拉取所选团队的有效配置；失败时退回内置六态，保证离线可用。 */
            const fillStates = async (id) => {
                if (!stateSelect)
                    return;
                try {
                    const result = await teamsClient.get(`/api/teams/${encodeURIComponent(id)}/workflow-states`);
                    const active = result.items.filter((item) => item.isActive);
                    const options = active.length
                        ? active.map((item) => new Option(item.name, item.key))
                        : [new Option('待办', 'todo'), new Option('进行中', 'in_progress'), new Option('已完成', 'done')];
                    stateSelect.replaceChildren(...options);
                    const initial = active.find((item) => item.isDefault) ?? active[0];
                    if (initial)
                        stateSelect.value = initial.key;
                    else
                        stateSelect.value = 'todo';
                }
                catch {
                    stateSelect.replaceChildren(new Option('待办', 'todo'), new Option('进行中', 'in_progress'), new Option('已完成', 'done'));
                }
            };
            await fillStates(teamId);
            teamSelect?.addEventListener('change', () => {
                const selected = teams.items?.find((item) => item.id === teamSelect.value);
                if (teamBadge && selected)
                    teamBadge.textContent = selected.key;
                if (teamSelect.value) {
                    void fillStates(teamSelect.value);
                    void templateController?.setTeam(teamSelect.value);
                }
            });
            overlay.teamId = teamId;
            let labelError = '';
            const [agents, projects, labels] = await Promise.all([
                client.get('/api/agents').catch(() => ({ items: [] })),
                client.get('/api/projects').catch(() => []),
                // 云端登录态必须带真实团队上下文；桌面静态令牌由客户端注入且无需团队头。
                client
                    .get('/api/labels', {
                    headers: labelTeamHeaders(teamId),
                })
                    .catch((error) => {
                    labelError = error instanceof Error ? error.message : '标签加载失败';
                    return { items: [] };
                }),
            ]);
            const assignee = overlay.querySelector('select[name="assignee"]');
            for (const agent of agents.items ?? [])
                assignee?.add(new Option(agent.name, agent.id));
            const project = overlay.querySelector('select[name="project"]');
            for (const item of projects)
                project?.add(new Option(item.name, item.id));
            if (context.projectId && project && !Array.from(project.options).some((option) => option.value === context.projectId)) {
                project.add(new Option('当前项目', context.projectId));
            }
            // TAN-11019：里程碑选项只来自所选项目，避免跨项目引用。
            const milestoneSelect = overlay.querySelector('select[name="milestone"]');
            const loadMilestones = async (projectId, preferred) => {
                if (!milestoneSelect)
                    return;
                milestoneSelect.replaceChildren(new Option('无里程碑', ''));
                if (!projectId)
                    return;
                try {
                    const detail = await client.get(`/api/projects/${encodeURIComponent(projectId)}`);
                    for (const milestone of detail.milestones ?? []) {
                        milestoneSelect.add(new Option(milestone.name, milestone.id));
                    }
                    if (preferred)
                        milestoneSelect.value = preferred;
                }
                catch {
                    const error = overlay.querySelector('.create-issue-error');
                    if (error)
                        error.textContent = '里程碑加载失败，请重新选择项目';
                }
            };
            project?.addEventListener('change', () => { void loadMilestones(project.value); });
            if (context.projectId && project)
                project.value = context.projectId;
            if (project?.value)
                void loadMilestones(project.value, context.milestoneId ?? undefined);
            const labelRow = document.createElement('div');
            labelRow.className = 'create-issue-dialog__labels';
            for (const label of labels.items ?? []) {
                const chip = document.createElement('label');
                chip.className = 'create-issue-label';
                chip.style.borderColor = label.color;
                chip.innerHTML = `<input type="checkbox" name="labels" value="${label.id}" /> ${label.name}`;
                labelRow.append(chip);
            }
            overlay.querySelector('.create-issue-dialog__labels')?.append(labelRow);
            if (labelError) {
                const error = overlay.querySelector('.create-issue-error');
                if (error)
                    error.textContent = `标签加载失败：${labelError}`;
            }
            // TAN-11012：模板控件在基础字段选项就绪后初始化；加载失败不影响普通建单。
            const form = overlay.querySelector('form');
            if (form) {
                templateController = createIssueTemplateController({
                    overlay,
                    form,
                    projectContext: { ...context, teamId },
                });
                await templateController.initialize(teamId);
            }
        }
        catch {
            const error = overlay.querySelector('.create-issue-error');
            if (error)
                error.textContent = '加载团队/项目失败，请稍后重试';
        }
    })();
    overlay.querySelector('form')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const title = form.elements.namedItem('title').value.trim();
        let description = form.elements.namedItem('description').value.trim();
        const state = form.elements.namedItem('state').value;
        const priority = form.elements.namedItem('priority').value;
        const assignee = form.elements.namedItem('assignee').value;
        const projectId = form.elements.namedItem('project').value;
        const milestoneId = form.elements.namedItem('milestone')?.value ?? '';
        const labelIds = [...form.querySelectorAll('input[name="labels"]:checked')].map((item) => item.value);
        const teamId = form.elements.namedItem('teamId').value;
        const error = overlay.querySelector('.create-issue-error');
        if (!title) {
            if (error)
                error.textContent = '请填写事项标题';
            return;
        }
        if (!teamId) {
            if (error)
                error.textContent = '请先选择团队';
            return;
        }
        // 模板校验失败时阻止提交；无模板或模板 API 不可用时沿用普通建单描述。
        const templateSubmission = await templateController?.prepareSubmission();
        if (templateSubmission && !templateSubmission.ok) {
            if (error)
                error.textContent = templateSubmission.error;
            return;
        }
        if (templateSubmission?.ok)
            description = templateSubmission.description;
        if (error)
            error.textContent = '创建中…';
        try {
            await teamsClient.post('/api/issues', {
                teamId,
                title,
                ...(description ? { description } : {}),
                state,
                priority,
                ...(assignee ? { assigneeType: 'agent', assigneeId: assignee } : {}),
                ...(projectId ? { projectId } : {}),
                ...(projectId && milestoneId ? { milestoneId } : {}),
                ...(labelIds.length ? { labelIds } : {}),
            });
            close();
            route();
        }
        catch (cause) {
            if (error) {
                error.textContent =
                    cause instanceof Error && /401|登录|JWT/i.test(cause.message)
                        ? '需要先登录后才能创建事项'
                        : cause instanceof Error ? cause.message : '创建事项失败';
            }
        }
    });
}
function openCreateProjectDialog() {
    if (document.querySelector('#create-project-dialog'))
        return;
    const overlay = document.createElement('div');
    overlay.id = 'create-project-dialog';
    overlay.className = 'create-project-overlay';
    overlay.innerHTML = `
    <form class="create-project-dialog">
      <header class="create-project-dialog__head">
        <strong>新建项目</strong>
        <div class="create-project-dialog__head-actions">
          <button type="button" class="create-project-dialog__agent" disabled title="智能体创建即将开放">使用智能体创建</button>
          <button type="button" class="create-project-dialog__close" data-close aria-label="关闭">×</button>
        </div>
      </header>
      <span class="create-project-dialog__icon">◈</span>
      <input class="create-project-dialog__name" name="name" maxlength="120" placeholder="项目名称" autofocus />
      <input class="create-project-dialog__summary" name="summary" maxlength="200" placeholder="添加简短说明…" />
      <div class="create-project-dialog__meta">
        <label>优先级<select name="priority"><option value="none">无优先级</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option><option value="urgent">紧急</option></select></label>
        <label>负责人<select name="leadId"><option value="">未指定</option></select></label>
        <label>项目成员<select name="memberIds" multiple size="3" aria-label="项目成员"></select></label>
        <label>开始<input type="date" name="startAt" /></label>
        <label>目标<input type="date" name="targetAt" /></label>
        <label>参与团队<select name="teamIds" multiple size="3" aria-label="参与团队"></select></label>
        <label>主团队<select name="primaryTeamId" aria-label="主团队"></select></label>
        <button type="button" class="create-project-chip create-project-checklist-add" title="添加项目概览待办项">+ 待办清单</button>
        <label>标签<select name="labelIds" multiple size="3" aria-label="项目标签"></select></label>
        <span class="create-project-chip is-disabled" title="项目 API 暂无依赖项字段">依赖项 · 暂不支持</span>
      </div>
      <textarea class="create-project-dialog__description" name="description" rows="5" placeholder="写描述、项目简介或收集想法…"></textarea>
      <div class="create-project-dialog__milestones"><span>里程碑</span><button type="button" class="create-project-milestone-add">+ 添加</button></div>
      <div class="create-project-milestone-fields"></div>
      <div class="create-project-checklist-fields" aria-label="项目概览待办清单"></div>
      <p class="create-project-error" role="alert"></p>
      <footer class="create-project-dialog__foot">
        <button type="button" data-close>取消</button>
        <button type="submit" class="is-primary">创建项目</button>
      </footer>
    </form>`;
    document.body.append(overlay);
    const close = () => overlay.remove();
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay || event.target.hasAttribute('data-close'))
            close();
    });
    overlay.querySelector('input[name="name"]')?.focus();
    const teamId = readCurrentTeam(localStorage);
    const teamSelect = overlay.querySelector('select[name="teamIds"]');
    const primarySelect = overlay.querySelector('select[name="primaryTeamId"]');
    const leadSelect = overlay.querySelector('select[name="leadId"]');
    const memberSelect = overlay.querySelector('select[name="memberIds"]');
    const loadError = overlay.querySelector('.create-project-error');
    // TAN-11014：负责人与项目成员共用候选逻辑；快速切换团队时丢弃上一轮迟到响应。
    const refreshMemberCandidates = createCandidateRefresher({
        prepare: () => {
            const previous = {
                leadId: leadSelect?.value ?? '',
                memberIds: memberSelect
                    ? Array.from(memberSelect.selectedOptions).map((option) => option.value)
                    : [],
            };
            if (leadSelect)
                leadSelect.innerHTML = '<option value="">未指定</option>';
            if (memberSelect)
                memberSelect.innerHTML = '';
            return previous;
        },
        apply: (candidates, previous) => {
            const previousMembers = new Set(previous.memberIds);
            for (const candidate of candidates) {
                leadSelect?.add(new Option(candidate.name, candidate.userId, false, candidate.userId === previous.leadId));
                memberSelect?.add(new Option(candidate.name, candidate.userId, false, previousMembers.has(candidate.userId)));
            }
        },
        fail: () => {
            if (loadError)
                loadError.textContent = '项目成员候选加载失败，请检查团队权限后重试';
        },
    });
    const refreshForSelectedTeams = () => {
        const selectedTeams = teamSelect
            ? Array.from(teamSelect.selectedOptions).map((option) => option.value)
            : teamId ? [teamId] : [];
        refreshMemberCandidates(selectedTeams);
    };
    // TAN-11013：创建时即可配置参与团队与主团队，选项来自真实团队列表。
    void createApiClient({
        bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
        onError: () => { },
    }).get('/api/teams')
        .then((body) => {
        for (const item of body.items ?? []) {
            teamSelect?.add(new Option(item.name, item.id, false, item.id === teamId));
            primarySelect?.add(new Option(item.name, item.id, false, item.id === teamId));
        }
        refreshForSelectedTeams();
    })
        .catch(() => {
        if (loadError)
            loadError.textContent = '团队列表加载失败，请刷新后重试';
    });
    // TAN-11015：创建时选择项目标签；团队标签按当前所选参与团队过滤（工作区标签始终可选）。
    const labelSelect = overlay.querySelector('select[name="labelIds"]');
    const renderLabelOptions = (labels) => {
        if (!labelSelect)
            return;
        const selected = new Set(Array.from(labelSelect.selectedOptions).map((option) => option.value));
        const teams = new Set(Array.from(teamSelect?.selectedOptions ?? []).map((option) => option.value));
        labelSelect.innerHTML = '';
        for (const label of labels) {
            if (label.teamId && !teams.has(label.teamId))
                continue;
            const option = new Option(`${label.name}${label.teamId ? ` · 团队 ${label.teamId}` : ' · 工作区'}`, label.id);
            option.selected = selected.has(label.id);
            labelSelect.add(option);
        }
    };
    void new ProjectLabelsApi().list().then((labels) => {
        renderLabelOptions(labels);
        teamSelect?.addEventListener('change', () => renderLabelOptions(labels));
    }).catch(() => undefined);
    if (teamId) {
        void fetch('/api/teams/' + encodeURIComponent(teamId) + '/members', {
            headers: {
                'x-daex-token': localStorage.getItem('daex.token') ?? '',
                ...(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY)
                    ? { authorization: `Bearer ${createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY)}` }
                    : {}),
            },
        })
            .then((response) => response.json())
            .then((body) => {
            const select = overlay.querySelector('select[name="leadId"]');
            for (const item of body.items ?? []) {
                const id = item.userId ?? item.id;
                if (id && item.name)
                    select?.add(new Option(item.name, id));
            }
        })
            .catch(() => undefined);
    }
    teamSelect?.addEventListener('change', refreshForSelectedTeams);
    const milestoneFields = overlay.querySelector('.create-project-milestone-fields');
    overlay.querySelector('.create-project-milestone-add')?.addEventListener('click', () => {
        if (!milestoneFields)
            return;
        const row = document.createElement('div');
        row.className = 'create-project-milestone-field';
        row.innerHTML = '<input name="milestoneName" maxlength="120" placeholder="里程碑名称" /><input name="milestoneTargetAt" type="date" aria-label="里程碑目标日期" /><button type="button" aria-label="移除里程碑">×</button>';
        row.querySelector('button')?.addEventListener('click', () => row.remove());
        milestoneFields.append(row);
        row.querySelector('input[name="milestoneName"]')?.focus();
    });
    // TAN-11017：创建弹窗的待办清单真正落库为项目概览清单项（不是正式事项）。
    const checklistFields = overlay.querySelector('.create-project-checklist-fields');
    overlay.querySelector('.create-project-checklist-add')?.addEventListener('click', () => {
        if (!checklistFields)
            return;
        const row = document.createElement('div');
        row.className = 'create-project-checklist-field';
        row.innerHTML = '<input name="checklistTitle" maxlength="300" placeholder="待办项，例如：补齐验收用例" aria-label="待办项内容" /><button type="button" aria-label="移除待办项">×</button>';
        row.querySelector('button')?.addEventListener('click', () => row.remove());
        checklistFields.append(row);
        row.querySelector('input[name="checklistTitle"]')?.focus();
    });
    let createdProjectId = null;
    const createdMilestoneRows = new WeakSet();
    const createdChecklistRows = new WeakSet();
    overlay.querySelector('form')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const name = form.elements.namedItem('name').value.trim();
        const summary = form.elements.namedItem('summary').value.trim();
        const description = form.elements.namedItem('description').value.trim();
        const priority = form.elements.namedItem('priority').value;
        const leadId = form.elements.namedItem('leadId').value;
        const memberIds = Array.from(form.elements.namedItem('memberIds').selectedOptions).map((option) => option.value);
        const startAt = form.elements.namedItem('startAt').value;
        const targetAt = form.elements.namedItem('targetAt').value;
        const selectedTeams = Array.from(form.elements.namedItem('teamIds').selectedOptions).map((option) => option.value);
        const primaryTeamId = form.elements.namedItem('primaryTeamId').value ||
            selectedTeams[0] ||
            teamId;
        const selectedLabels = Array.from(form.elements.namedItem('labelIds').selectedOptions).map((option) => option.value);
        const milestoneRows = Array.from(form.querySelectorAll('.create-project-milestone-field')).map((row) => ({
            row,
            name: row.querySelector('input[name="milestoneName"]')?.value.trim() ?? '',
            targetAt: row.querySelector('input[name="milestoneTargetAt"]')?.value ?? '',
        }));
        const parsedMilestones = normalizeMilestoneDrafts(milestoneRows.map((milestone) => ({ name: milestone.name, targetAt: milestone.targetAt })));
        const checklistRows = Array.from(form.querySelectorAll('.create-project-checklist-field')).map((row) => ({
            row,
            title: row.querySelector('input[name="checklistTitle"]')?.value.trim() ?? '',
        }));
        const checklistItems = checklistRows.filter((item) => item.title);
        const error = overlay.querySelector('.create-project-error');
        if (!name) {
            if (error)
                error.textContent = '请填写项目名称';
            return;
        }
        if (!teamId) {
            if (error)
                error.textContent = '请先选择团队';
            return;
        }
        if (parsedMilestones.error) {
            if (error)
                error.textContent = parsedMilestones.error;
            return;
        }
        if (parsedMilestones.milestones.length !== milestoneRows.length) {
            if (error)
                error.textContent = '里程碑输入无效，请检查后重试';
            return;
        }
        if (checklistRows.some((item) => !item.title)) {
            if (error)
                error.textContent = '请填写已添加的待办项，或移除空白行';
            return;
        }
        const milestoneDrafts = milestoneRows.map((entry, index) => ({
            row: entry.row,
            draft: parsedMilestones.milestones[index],
        }));
        if (error)
            error.textContent = '创建中…';
        const submitButton = form.querySelector('button[type="submit"]');
        if (submitButton) {
            submitButton.disabled = true;
            submitButton.textContent = '创建中…';
        }
        const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        const slug = base || 'project-' + Date.now().toString(36);
        try {
            const projectApi = createApiClient({
                bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
                onError: () => { },
            });
            const projectJustCreated = !createdProjectId;
            const project = createdProjectId ? { id: createdProjectId } : await projectApi.post('/api/projects', {
                name,
                slug,
                ...(summary ? { description: summary + (description ? '\n\n' + description : '') } : description ? { description } : {}),
                priority,
                ...(leadId ? { leadId } : {}),
                memberIds: [...new Set([...memberIds, ...(leadId ? [leadId] : [])])],
                ...(startAt ? { startAt: new Date(startAt).toISOString() } : {}),
                ...(targetAt ? { targetAt: new Date(targetAt).toISOString() } : {}),
                teamIds: selectedTeams.length > 0 ? selectedTeams : [teamId],
                teamId: primaryTeamId,
                ...(selectedLabels.length ? { labelIds: selectedLabels } : {}),
            }, {
                headers: { 'x-daex-team': teamId },
            });
            createdProjectId = project.id;
            if (projectJustCreated) {
                for (const field of ['name', 'summary', 'description', 'priority', 'leadId', 'memberIds', 'startAt', 'targetAt', 'teamIds', 'primaryTeamId', 'labelIds']) {
                    const control = form.elements.namedItem(field);
                    if (control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement || control instanceof HTMLSelectElement) {
                        control.disabled = true;
                    }
                }
            }
            for (const milestone of milestoneDrafts) {
                if (createdMilestoneRows.has(milestone.row))
                    continue;
                try {
                    await projectApi.post(`/api/projects/${encodeURIComponent(project.id)}/milestones`, milestone.draft, {
                        headers: { 'x-daex-team': teamId },
                    });
                    createdMilestoneRows.add(milestone.row);
                    milestone.row.querySelectorAll('input, button').forEach((control) => {
                        control.disabled = true;
                    });
                }
                catch (cause) {
                    throw new Error(`项目已创建，但里程碑“${milestone.draft.name}”创建失败：${milestoneErrorText(cause, '请重试')}`);
                }
            }
            // TAN-11017：逐条写入概览清单项；已成功的行做标记，重试时不会重复创建。
            for (const item of checklistItems) {
                if (createdChecklistRows.has(item.row))
                    continue;
                try {
                    await projectApi.post(`/api/projects/${encodeURIComponent(project.id)}/checklist`, {
                        title: item.title,
                    }, {
                        headers: { 'x-daex-team': teamId },
                    });
                    createdChecklistRows.add(item.row);
                    item.row.querySelectorAll('input, button').forEach((control) => {
                        control.disabled = true;
                    });
                }
                catch (cause) {
                    throw new Error(`项目已创建，但待办项“${item.title}”保存失败：${cause instanceof Error ? cause.message : '请重试'}`);
                }
            }
            close();
            location.hash = '#/projects';
            route();
        }
        catch (cause) {
            if (error)
                error.textContent = cause instanceof Error ? cause.message : '创建项目失败';
            if (submitButton) {
                submitButton.disabled = false;
                submitButton.textContent = createdProjectId ? '重试未完成步骤' : '创建项目';
            }
        }
    });
}
function openCreateTeamDialog() {
    if (document.querySelector('#create-team-dialog'))
        return;
    const overlay = document.createElement('div');
    overlay.id = 'create-team-dialog';
    overlay.className = 'create-team-overlay';
    overlay.innerHTML = `
    <form class="create-team-dialog">
      <header><strong>新建团队</strong><button type="button" data-close aria-label="关闭">×</button></header>
      <p>还没有团队。创建一个团队后即可创建事项和项目。</p>
      <label>团队名称<input name="name" maxlength="120" placeholder="例如：我的团队" autofocus /></label>
      <label>团队标识<input name="key" maxlength="10" placeholder="例如：TAN" /></label>
      <p class="create-team-error" role="alert"></p>
      <footer><button type="button" data-close>取消</button><button type="submit" class="is-primary">创建团队</button></footer>
    </form>`;
    document.body.append(overlay);
    const close = () => overlay.remove();
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay || event.target.hasAttribute('data-close'))
            close();
    });
    overlay.querySelector('form')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const name = form.elements.namedItem('name').value.trim();
        const key = form.elements.namedItem('key').value.trim().toUpperCase();
        const error = overlay.querySelector('.create-team-error');
        if (!name || !key) {
            if (error)
                error.textContent = '请填写团队名称和标识';
            return;
        }
        const token = createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY);
        if (error)
            error.textContent = '创建中…';
        try {
            // 走统一 API 客户端：自动注入 x-daex-token（桌面静态门禁）；
            // 已登录时附带 Bearer，未登录时不带（服务端回退到 local-user，支持免登录创建）。
            const client = createApiClient({ bearerToken: () => token });
            const body = await client.post('/api/teams', { name, key });
            localStorage.setItem('daex.currentTeamId', body.id);
            window.dispatchEvent(new CustomEvent(TEAM_CHANGED_EVENT));
            document.querySelector('#create-issue-dialog')?.remove();
            close();
            route();
        }
        catch (cause) {
            if (error)
                error.textContent = cause instanceof Error ? cause.message : '创建团队失败';
        }
    });
}
document.querySelector('#create-btn')?.addEventListener('click', () => openCreateIssueDialog(currentProjectContext()));
window.addEventListener('daex:new-issue', (event) => {
    const detail = event.detail;
    openCreateIssueDialog(detail ?? currentProjectContext());
});
document.addEventListener('click', (event) => {
    const target = event.target;
    const button = target?.closest('.projects-new');
    if (button) {
        event.preventDefault();
        // 项目列表的按钮是「新建项目」，项目详情的是「新建事项」。
        if ((button.textContent ?? '').includes('新建事项')) {
            openCreateIssueDialog({
                ...currentProjectContext(),
                ...(button.dataset['projectId'] ? { projectId: button.dataset['projectId'] } : {}),
                ...(button.dataset['milestoneId'] ? { milestoneId: button.dataset['milestoneId'] } : {}),
                ...(readCurrentTeam(localStorage) ? { teamId: readCurrentTeam(localStorage) } : {}),
            });
        }
        else
            openCreateProjectDialog();
    }
});
function mountIssues() {
    const host = document.querySelector('#issue-list');
    if (!host)
        return;
    mountedIssues?.unmount();
    const hashQuery = location.hash.includes('?') ? location.hash.slice(location.hash.indexOf('?') + 1) : '';
    const query = new URLSearchParams(`${location.search.replace(/^\?/, '')}${hashQuery ? `&${hashQuery}` : ''}`);
    const teamId = query.get('teamId') ?? readCurrentTeam(localStorage);
    mountedIssues = mountIssuesRoute(host, { initialSearch: location.search, teamId });
}
/** 侧栏高亮随 hash 走：三个工作区入口现在是三条独立路由。 */
function syncNavActive() {
    const hash = location.hash || '#/';
    const target = hash.startsWith('#/my-issues') ? '#/my-issues'
        : hash.startsWith('#/team/triage') ? '#/team/home'
            : hash.startsWith('#/team/home') || hash === '#/team' ? '#/team/home'
                : hash.startsWith('#/initiative/') || hash.startsWith('#/initiatives') ? '#/initiatives'
                    : hash.startsWith('#/project/') ? '#/projects'
                        : hash.startsWith('#/issues') || hash === '#/' ? '#/issues'
                            : hash.split('?')[0];
    document.querySelectorAll('.sidebar a.nav-item').forEach((link) => {
        link.classList.toggle('is-active', link.getAttribute('href') === target);
    });
}
/* ---------------- 顶栏登录/头像入口 ----------------
 * 未登录：显示「登录」按钮，点击跳转 #/login。
 * 已登录：显示用户头像，点击展开账户菜单（含退出登录）。
 * 登录态以 ACCESS_TOKEN_KEY 为准（与首启判断、会话客户端一致）。
 */
let authLoadedToken = '';
let authLoadedUser = null;
function authIsLoggedIn() {
    try {
        return Boolean(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY));
    }
    catch {
        return false;
    }
}
function authInitial(name, email) {
    const source = (name || email || '?').trim();
    return source ? source.slice(0, 1).toUpperCase() : '?';
}
function authEscape(value) {
    return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] ?? c));
}
function closeAuthMenu() {
    document.querySelector('#auth-menu')?.remove();
}
function renderAuthSlot() {
    const slot = document.querySelector('#auth-slot');
    if (!slot)
        return;
    if (!authIsLoggedIn()) {
        authLoadedUser = null;
        authLoadedToken = '';
        slot.innerHTML = '<button class="auth-login-btn" id="auth-login-btn" type="button">登录</button>';
        slot.querySelector('#auth-login-btn')?.addEventListener('click', () => {
            location.hash = '#/login';
        });
        return;
    }
    const name = authLoadedUser?.name ?? '';
    const email = authLoadedUser?.email ?? '';
    slot.innerHTML = `
    <div class="auth-user">
      <button class="auth-avatar-btn" id="auth-avatar-btn" type="button" aria-label="账户菜单" aria-haspopup="true" aria-expanded="false" title="${authEscape(name || email || '账户')}">
        <span class="auth-avatar">${authEscape(authInitial(name, email))}</span>
      </button>
    </div>`;
    const avatarBtn = slot.querySelector('#auth-avatar-btn');
    avatarBtn?.addEventListener('click', (event) => {
        event.stopPropagation();
        const existing = document.querySelector('#auth-menu');
        if (existing) {
            closeAuthMenu();
            avatarBtn.setAttribute('aria-expanded', 'false');
            return;
        }
        const menu = document.createElement('div');
        menu.className = 'auth-menu';
        menu.id = 'auth-menu';
        menu.innerHTML = `
      <div class="auth-menu__head">
        <span class="auth-menu__name">${authEscape(name || '已登录用户')}</span>
        <span class="auth-menu__email">${authEscape(email || '')}</span>
      </div>
      <button class="auth-menu__logout" id="auth-logout-btn" type="button">退出登录</button>`;
        avatarBtn.parentElement?.appendChild(menu);
        avatarBtn.setAttribute('aria-expanded', 'true');
        menu.querySelector('#auth-logout-btn')?.addEventListener('click', () => {
            void (async () => {
                const token = createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY);
                const staticToken = localStorage.getItem('daex.token') ?? '';
                const session = createSessionClient({
                    storage: createSharedTokenStorage(),
                    headers: {
                        ...(staticToken ? { 'x-daex-token': staticToken } : {}),
                        ...(token ? { authorization: `Bearer ${token}` } : {}),
                    },
                });
                try {
                    await session.logout();
                }
                catch { /* 网络失败也要清本地会话 */ }
                authLoadedUser = null;
                authLoadedToken = '';
                closeAuthMenu();
                location.hash = '#/login';
            })();
        });
    });
    // 异步拉取用户信息，拿到后只更新一次头像与菜单内容。
    const token = createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY) ?? '';
    if (token && token !== authLoadedToken) {
        authLoadedToken = token;
        const staticToken = localStorage.getItem('daex.token') ?? '';
        const session = createSessionClient({
            storage: createSharedTokenStorage(),
            headers: {
                ...(staticToken ? { 'x-daex-token': staticToken } : {}),
                ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
        });
        void session
            .get('/api/auth/me')
            .then((me) => {
            authLoadedUser = { name: me.name ?? '', email: me.email ?? '' };
            renderAuthSlot();
        })
            .catch(() => { });
    }
}
document.addEventListener('click', (event) => {
    if (!event.target?.closest('.auth-user'))
        closeAuthMenu();
});
/* ---------------- 侧栏「你的团队」行：点击展开团队切换菜单 ---------------- */
function closeSidebarTeamMenu() {
    document.querySelector('#sidebar-team-menu')?.remove();
}
function attachSidebarTeamMenu(teams) {
    const row = document.querySelector('.sidebar-team__row');
    if (!row)
        return;
    // 避免重复绑定
    if (row.dataset.teamMenuBound === '1')
        return;
    row.dataset.teamMenuBound = '1';
    row.setAttribute('role', 'button');
    row.setAttribute('tabindex', '0');
    row.setAttribute('aria-haspopup', 'listbox');
    row.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const existing = document.querySelector('#sidebar-team-menu');
        if (existing) {
            closeSidebarTeamMenu();
            return;
        }
        const current = readCurrentTeam(localStorage);
        const menu = document.createElement('div');
        menu.className = 'sidebar-team-menu';
        menu.id = 'sidebar-team-menu';
        const option = (id, name, key, active) => `
      <button class="sidebar-team-menu__item${active ? ' is-active' : ''}" data-team-id="${authEscape(id ?? '')}" type="button" role="option" aria-selected="${active}">
        <span class="sidebar-team-menu__key">${authEscape(key)}</span>
        <span class="sidebar-team-menu__name">${authEscape(name)}</span>
      </button>`;
        menu.innerHTML =
            option(null, '全部（个人视图）', '◎', !current) +
                teams.map((t) => option(t.id, t.name, t.key, t.id === current)).join('');
        menu.querySelectorAll('.sidebar-team-menu__item').forEach((item) => {
            item.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const id = item.dataset.teamId || null;
                writeCurrentTeam(localStorage, id);
                closeSidebarTeamMenu();
                // TEAM_CHANGED_EVENT 会重渲染侧栏团队区块并重新路由。
                notifyTeamChanged(typeof window === 'undefined' ? null : window, id);
                route();
            });
        });
        row.parentElement?.appendChild(menu);
    });
}
document.addEventListener('click', (event) => {
    if (!event.target?.closest('.sidebar-team__row'))
        closeSidebarTeamMenu();
});
/**
 * 极简 hash 路由：
 * - `#/settings/providers` → API Key 设置页（TAN-9862）
 * - 其它 → 首页 issue 列表（TAN-9828，React + 虚拟滚动）
 */
function route() {
    const content = document.querySelector('#content');
    if (!content)
        return;
    renderAuthSlot();
    syncNavActive();
    const adminHost = isAdminHost(location.hostname);
    document.body.classList.toggle('admin-host', adminHost);
    const authPage = location.hash.startsWith('#/login') || location.hash.startsWith('#/register') || location.hash.startsWith('#/verify-email');
    document.body.classList.toggle('auth-mode', authPage);
    const onboardingVisible = location.hash === '' ||
        location.hash === '#/' ||
        location.hash.startsWith('#/issues') ||
        location.hash.startsWith('#/onboarding');
    document.body.classList.toggle('onboarding-visible', onboardingVisible);
    // 管理后台主机：根路径直接进入用户管理；主站不自动跳转。
    if (isAdminHost(location.hostname) && (location.hash === '' || location.hash === '#/' || location.hash === '#')) {
        location.hash = '#/admin/users';
        return;
    }
    const chatPage = location.hash.startsWith('#/chat');
    document.body.classList.toggle('chat-page-active', chatPage);
    const projectPage = location.hash.startsWith('#/projects') || location.hash.startsWith('#/project/');
    document.body.classList.toggle('project-page-active', projectPage);
    // 三个工作区入口共用「全宽内容区」布局：隐藏旧版固定详情抽屉与智能体栏，
    // 否则 app-shell 会保留三列，新页面被压到 400px 宽。
    const issuesPage = location.hash === '' ||
        location.hash === '#/' ||
        location.hash.startsWith('#/issues') ||
        location.hash.startsWith('#/my-issues') ||
        location.hash.startsWith('#/team/home') ||
        location.hash.startsWith('#/initiatives') ||
        location.hash.startsWith('#/initiative/') ||
        location.hash === '#/team';
    document.body.classList.toggle('issues-page-active', issuesPage);
    const crumbCurrent = document.querySelector('.crumb-current');
    if (crumbCurrent) {
        const routeHash = location.hash || '#/';
        const titles = [
            ['#/inbox', '收件箱'],
            ['#/my-issues', '我的事项'],
            ['#/team/home', '主页'],
            ['#/teams', '团队'],
            ['#/initiatives', '计划'],
            ['#/initiative/', '计划'],
            ['#/projects', '项目'],
            ['#/project/', '项目'],
            ['#/issues', '问题'],
            ['#/runs', '运行'],
            ['#/agents', '智能体'],
            ['#/automation', '自动化'],
            ['#/kb', '知识库'],
            ['#/search', '搜索'],
            ['#/approvals', '审批'],
            ['#/settings', '设置'],
            ['#/admin', '管理'],
            ['#/chat', '对话'],
        ];
        const match = titles.find(([prefix]) => routeHash.startsWith(prefix));
        crumbCurrent.textContent = match?.[1] ?? (projectPage ? '项目' : issuesPage ? '问题' : '问题');
    }
    if (chatPage) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="chat-page-root"></div>';
        const host = document.querySelector('#chat-page-root');
        if (host)
            mountReact(host, createElement(ChatPage));
        return;
    }
    if (location.hash.startsWith('#/verify-email')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<section class="auth-page" data-testid="auth-email-verification"><h1>正在验证邮箱…</h1></section>';
        const token = new URLSearchParams(location.hash.split('?')[1] ?? '').get('token') ?? '';
        const host = content.querySelector('[data-testid="auth-email-verification"]');
        if (!token) {
            if (host)
                host.innerHTML = '<h1>验证链接无效</h1><p>请从验证邮件中打开完整链接。</p>';
        }
        else {
            void createSessionClient({ storage: createSharedTokenStorage() }).verifyEmail(token)
                .then(() => {
                if (host)
                    host.innerHTML = '<h1>邮箱验证成功</h1><p>现在可以登录了。</p><a href="#/login">前往登录</a>';
            })
                .catch((error) => {
                if (host)
                    host.innerHTML = '<h1>验证失败</h1><p>' +
                        (error instanceof Error ? authEscape(error.message) : '链接无效或已过期') +
                        '</p><a href="#/register">返回注册</a>';
            });
        }
        return;
    }
    const runMatch = /^#\/run\/([^/?]+)/.exec(location.hash);
    if (runMatch?.[1]) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="run-root" class="runs-page"></div>';
        const host = document.querySelector('#run-root');
        if (host)
            mountRunsConsole(host, decodeURIComponent(runMatch[1]));
        return;
    }
    if (location.hash.startsWith('#/runs')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="runs-root" class="runs-page"></div>';
        const host = document.querySelector('#runs-root');
        if (host)
            mountRunsConsole(host);
        return;
    }
    const initiativeMatch = /^#\/initiative\/([^/?]+)/.exec(location.hash);
    if (initiativeMatch?.[1]) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="initiative-detail-root" class="initiatives-page">loading…</div>';
        const host = document.querySelector('#initiative-detail-root');
        if (host)
            void mountInitiativeDetail(host, decodeURIComponent(initiativeMatch[1]));
        return;
    }
    if (location.hash.startsWith('#/initiatives')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="initiatives-root" class="initiatives-page">loading…</div>';
        const host = document.querySelector('#initiatives-root');
        if (host)
            void mountInitiatives(host);
        return;
    }
    const projectMatch = /^#\/project\/([^/?]+)/.exec(location.hash);
    if (projectMatch?.[1]) {
        const projectId = decodeURIComponent(projectMatch[1]);
        content.innerHTML = '<div id="project-root" class="projects-page">loading…</div>';
        const host = document.querySelector('#project-root');
        const reload = () => {
            void loadProjectBoard(new ProjectsApi(), projectId)
                .then(({ project, groups }) => {
                if (host) {
                    renderProjectDetail(host, project, groups, reload);
                    const agentsHost = host.querySelector('#project-agents-root');
                    if (agentsHost)
                        createRoot(agentsHost).render(createElement(ProjectAgents, { projectId }));
                }
            })
                .catch(() => {
                if (host)
                    host.textContent = '项目加载失败（请确认服务端已启动）';
            });
        };
        reload();
        return;
    }
    if (location.hash.startsWith('#/projects')) {
        content.innerHTML = '<div id="projects-root" class="projects-page">loading…</div>';
        const host = document.querySelector('#projects-root');
        const api = new ProjectsApi();
        // TAN-11018 返修：列表与时间线复用同一客户端；TAN-11015 归档切换走同一加载入口。
        const reload = (archived) => {
            void api.list(undefined, { archived })
                .then((projects) => {
                if (host)
                    renderProjectsList(host, projects, { api, onArchivedChange: reload, archived });
            })
                .catch(() => {
                if (host)
                    host.textContent = '项目列表加载失败（请确认服务端已启动）';
            });
        };
        reload(false);
        return;
    }
    if (location.hash.startsWith('#/admin/users')) {
        // 主机入口隔离：只有 admin.daxe.online（及本机开发）允许挂载管理页；
        // 主站即使手工拼 hash 也不加载管理组件，服务端还有 role=admin 二次校验。
        if (!canUseAdminRoute(location.hostname)) {
            location.hash = '#/issues';
            return;
        }
        if (!createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY)) {
            try {
                sessionStorage.setItem('daex.adminLogin', '1');
            }
            catch {
                /* ignore */
            }
            location.hash = '#/login';
            return;
        }
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="admin-users-root"></div>';
        const host = document.querySelector('#admin-users-root');
        if (host)
            mountAdminUsers(host);
        return;
    }
    if (location.hash.startsWith('#/settings/devices')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="devices-root"></div>';
        const host = document.querySelector('#devices-root');
        if (host)
            mountReact(host, createElement(DevicesPanel));
        return;
    }
    if (location.hash.startsWith('#/settings/routing')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="routing-root"></div>';
        const host = document.querySelector('#routing-root');
        if (host)
            mountRoutingSettings(host);
        return;
    }
    if (location.hash.startsWith('#/settings/usage')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="settings-root"></div>';
        const host = document.querySelector('#settings-root');
        if (host)
            void mountUsageDashboard(host);
        return;
    }
    if (location.hash.startsWith('#/login') || location.hash.startsWith('#/register')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        const initialMode = location.hash.startsWith('#/register') ? 'register' : 'login';
        content.innerHTML = '<div id="auth-root"></div>';
        const host = document.querySelector('#auth-root');
        const render = (mode) => {
            if (!host)
                return;
            mountReact(host, createElement(AuthPage, {
                mode,
                onSuccess: () => {
                    try {
                        localStorage.removeItem('daex.skipAuth');
                    }
                    catch {
                        /* ignore */
                    }
                    let nextAdmin = false;
                    try {
                        nextAdmin = sessionStorage.getItem('daex.adminLogin') === '1';
                        sessionStorage.removeItem('daex.adminLogin');
                    }
                    catch {
                        nextAdmin = false;
                    }
                    location.hash = nextAdmin || isAdminHost(location.hostname) ? '#/admin/users' : '#/issues';
                },
                onSwitchMode: (next) => {
                    location.hash = next === 'register' ? '#/register' : '#/login';
                    render(next);
                },
                onSkip: isAdminHost(location.hostname)
                    ? undefined
                    : () => {
                        try {
                            localStorage.setItem('daex.skipAuth', '1');
                            localStorage.setItem('daex.onboarding.v1', JSON.stringify({ completed: true, skipped: true, step: 0, updatedAt: new Date().toISOString() }));
                        }
                        catch {
                            /* ignore */
                        }
                        location.hash = '#/issues';
                        location.reload();
                    },
            }));
        };
        render(initialMode);
        return;
    }
    if (location.hash.startsWith('#/agents')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="agents-root"></div><div id="agent-sharing-root"></div>';
        const host = document.querySelector('#agents-root');
        if (host)
            mountReact(host, createElement(AgentList));
        // TAN-9891：个人/团队 Agent 共享（真实接口 + 当前团队）
        const sharingHost = document.querySelector('#agent-sharing-root');
        if (sharingHost) {
            const staticToken = localStorage.getItem('daex.token') ?? '';
            const currentTeam = readCurrentTeam(localStorage);
            const session = createSessionClient({
                storage: createSharedTokenStorage(),
                headers: {
                    ...(staticToken ? { 'x-daex-token': staticToken } : {}),
                    ...(currentTeam ? { 'x-daex-team': currentTeam } : {}),
                },
            });
            void session
                .get('/api/teams')
                .then((body) => {
                mountReact(sharingHost, createElement(AgentSharing, {
                    teams: (body.items ?? []).map((team) => ({ id: team.id, name: team.name, key: team.key })),
                    currentTeamId: currentTeam,
                    api: {
                        list: async (teamId) => {
                            const query = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
                            const body = await session.get(`/api/agents${query}`);
                            return (body.items ?? []);
                        },
                        share: async (agentId, teamId) => (await session.patch(`/api/agents/${encodeURIComponent(agentId)}/sharing`, {
                            teamId,
                        })),
                    },
                }));
            })
                .catch(() => {
                sharingHost.textContent = 'Agent 共享需要登录后使用';
            });
        }
        return;
    }
    // 「我的事项」：分配 / 创建 / 订阅 / 动态，独立页面，不再与团队问题共用列表。
    if (location.hash.startsWith('#/my-issues')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="my-issues-root"></div>';
        const host = content.querySelector('#my-issues-root');
        if (host)
            mountReact(host, createElement(MyIssuesPage));
        return;
    }
    // TAN-11021：团队 Triage 分诊队列。
    if (location.hash.startsWith('#/team/triage')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="team-triage-root"></div>';
        const host = content.querySelector('#team-triage-root');
        if (host)
            mountReact(host, createElement(TeamTriagePage));
        return;
    }
    // 团队「主页」：概览 / 文档 / 循环 / 成员，独立于团队问题列表。
    if (location.hash.startsWith('#/team/home') || location.hash === '#/team') {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="team-home-root"></div>';
        const host = content.querySelector('#team-home-root');
        if (host)
            mountReact(host, createElement(TeamHomePage));
        return;
    }
    if (location.hash.startsWith('#/inbox')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="inbox-root"></div>';
        const host = document.querySelector('#inbox-root');
        if (host)
            mountReact(host, createElement(InboxList));
        return;
    }
    if (location.hash.startsWith('#/automation')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="automation-root"></div>';
        const host = document.querySelector('#automation-root');
        if (host)
            mountReact(host, createElement(AutomationPanel));
        return;
    }
    if (location.hash.startsWith('#/teams/settings')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="teams-settings-root" class="teams-page"></div>';
        const host = document.querySelector('#teams-settings-root');
        if (host) {
            const client = createApiClient({
                bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
            });
            const api = createTeamsApi({
                get: (path) => client.get(path),
                post: (path, body) => client.post(path, body),
                patch: (path, body) => client.patch(path, body),
                put: (path, body) => client.put(path, body),
                del: (path) => client.delete(path),
            });
            void api
                .listTeams()
                .then((teams) => {
                mountReact(host, createElement(TeamSettings, { api, teams }));
            })
                .catch(() => {
                host.textContent = '团队加载失败（请确认已登录）';
            });
        }
        return;
    }
    if (location.hash.startsWith('#/teams')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="teams-root" class="teams-page"></div>';
        const host = document.querySelector('#teams-root');
        if (host) {
            const staticToken = localStorage.getItem('daex.token') ?? '';
            const currentTeam = readCurrentTeam(localStorage);
            const session = createSessionClient({
                storage: createSharedTokenStorage(),
                headers: {
                    ...(staticToken ? { 'x-daex-token': staticToken } : {}),
                    ...(currentTeam ? { 'x-daex-team': currentTeam } : {}),
                },
            });
            mountReact(host, createElement(TeamsPage, {
                api: createTeamsApi({
                    get: (path) => session.get(path),
                    post: (path, body) => session.post(path, body),
                    patch: (path, body) => session.patch(path, body),
                    put: (path, body) => session.put(path, body),
                    del: async (path) => {
                        await session.del(path);
                    },
                }),
            }));
        }
        return;
    }
    if (location.hash.startsWith('#/kb')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="kb-root"></div>';
        const host = document.querySelector('#kb-root');
        if (host)
            mountKb(host);
        return;
    }
    if (location.hash.startsWith('#/settings/connection')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="settings-root"></div>';
        const host = document.querySelector('#settings-root');
        if (host)
            mountConnectionSettings(host);
        return;
    }
    if (location.hash.startsWith('#/settings/providers')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="settings-root"></div>';
        const host = document.querySelector('#settings-root');
        if (host)
            mountProviderSettings(host);
        return;
    }
    // 审批页（TAN-9848）：拉 pending 审批单，批准/拒绝/本次会话允许。
    if (location.hash.startsWith('#/search')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        const query = new URLSearchParams(location.hash.split('?')[1] ?? '').get('q') ?? '';
        content.innerHTML = '<div id="search-root"></div>';
        const host = document.querySelector('#search-root');
        if (host)
            mountSearchPage(host, { ...(query ? { initialQuery: query } : {}) });
        return;
    }
    if (location.hash.startsWith('#/approvals')) {
        mountedIssues?.unmount();
        mountedIssues = null;
        content.innerHTML = '<div id="approvals-root"></div>';
        const host = document.querySelector('#approvals-root');
        if (host)
            mountReact(host, createElement(ApprovalsPage));
        return;
    }
    // 团队「问题」：默认与 #/issues 都走 Linear 风格列表；旧视图保留在 #/issues/legacy 便于回退。
    if (location.hash.startsWith('#/issues/legacy')) {
        content.innerHTML = Content();
        mountIssues();
        return;
    }
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="team-issues-root"></div>';
    const issuesHost = content.querySelector('#team-issues-root');
    if (issuesHost)
        mountReact(issuesHost, createElement(TeamIssuesPage));
}
route();
window.addEventListener('hashchange', route);
// 右侧常驻对话坞：独立 React 根，不影响现有原生页面。
// 默认接 /v1/chat/completions 的 SSE 流；没有网关时发送会给出可读错误，而不是静默禁用。
const agentRailHost = document.querySelector('#agent-rail-root');
if (agentRailHost) {
    mountReact(agentRailHost, createElement(AgentRail));
}
// 全局错误落本地日志（window.onerror / unhandledrejection）。
try {
    installErrorLogging(window, localStorage);
}
catch {
    // 隐私模式/无 localStorage：降级为不记录，页面仍可运行。
}
const commandHost = document.querySelector('#command-root');
if (commandHost) {
    mountReact(commandHost, createElement(CommandPaletteMount));
}
// TAN-9891：顶部团队切换；切换后重新路由（issue/知识库列表随事件重取）。
const teamSwitcherHost = document.querySelector('#team-switcher-root');
if (teamSwitcherHost) {
    const staticToken = localStorage.getItem('daex.token') ?? '';
    const currentTeam = readCurrentTeam(localStorage);
    const session = createSessionClient({
        storage: createSharedTokenStorage(),
        headers: {
            ...(staticToken ? { 'x-daex-token': staticToken } : {}),
            ...(currentTeam ? { 'x-daex-team': currentTeam } : {}),
        },
    });
    void session
        .get('/api/teams')
        .then((body) => {
        const teams = body.items ?? [];
        renderSidebarTeams(teams);
        if (!teams.length) {
            teamSwitcherHost.innerHTML = '';
            return;
        }
        mountReact(teamSwitcherHost, createElement(TeamSwitcher, {
            teams: teams,
            storage: createSharedTokenStorage(),
            onChange: () => {
                attachSidebarTeamMenu(loadedTeams);
                route();
            },
        }));
        attachSidebarTeamMenu(teams);
    })
        .catch(() => {
        // 请求失败/未登录：不显示任何团队占位。
        renderSidebarTeams([]);
        teamSwitcherHost.innerHTML = '';
    });
}
window.addEventListener(TEAM_CHANGED_EVENT, () => {
    renderSidebarTeams();
    route();
});
document.addEventListener('click', (event) => {
    if (event.target?.closest('#team-add')) {
        event.preventDefault();
        openCreateTeamDialog();
    }
});
// TAN-11005：侧栏团队层级树 —— 点击某一行切换当前团队（含子团队）。
document.addEventListener('click', (event) => {
    const row = event.target?.closest('.sidebar-team-tree__row');
    if (!row)
        return;
    event.preventDefault();
    const teamId = row.dataset['teamId'] || null;
    if (!teamId)
        return;
    writeCurrentTeam(localStorage, teamId);
    notifyTeamChanged(typeof window === 'undefined' ? null : window, teamId);
    route();
});
// 首次启动引导（TAN-9868）：全新数据目录（无项目）时自动打开；#/onboarding 可手动触发。
const onboardingHost = document.querySelector('#onboarding-root-host');
let onboarding = null;
if (onboardingHost) {
    onboarding = mountOnboarding(onboardingHost, { force: location.hash.startsWith('#/onboarding') });
}
window.addEventListener('hashchange', () => {
    if (location.hash.startsWith('#/onboarding'))
        onboarding?.open();
});
// 自检探针：记录是否出现横向滚动，供无头浏览器断言/验收。
requestAnimationFrame(() => {
    const doc = document.documentElement;
    doc.dataset.overflowX = String(doc.scrollWidth > doc.clientWidth);
});
//# sourceMappingURL=main.js.map