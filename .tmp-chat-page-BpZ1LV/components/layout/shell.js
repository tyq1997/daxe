import { LINEAR_ICONS } from "../icons/linear-icons.js";
const icons = {
    inbox: '<path d="M4 5h16v10l-4 4H8l-4-4V5Z"/><path d="M4 11h4l2 3h4l2-3h4"/>',
    issues: '<circle cx="12" cy="12" r="8"/><path d="M12 8v5m0 3h.01"/>',
    projects: '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 9h8M8 13h5"/>',
    agents: '<circle cx="9" cy="9" r="3"/><circle cx="17" cy="10" r="2.5"/><path d="M3 19c0-3 3-5 6-5s6 2 6 5"/><path d="M15 19c0-2 1.5-3.5 3-3.5"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 3v2m0 14v2M3 12h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/>',
    filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
    approval: '<path d="M12 3 5 6v5c0 4.6 3 8.4 7 10 4-1.6 7-5.4 7-10V6l-7-3Z"/><path d="m9 12 2 2 4-4"/>',
    usage: '<path d="M4 20V10m6 10V4m6 16v-7M3 20h18"/>',
    route: '<circle cx="6" cy="6" r="2"/><circle cx="18" cy="18" r="2"/><path d="M8 6h5a3 3 0 0 1 0 6h-2a3 3 0 0 0 0 6h5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M19.1 4.9 17.7 6.3M6.3 17.7l-1.4 1.4"/>',
    moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a7 7 0 1 0 10.5 10.5Z"/>',
    chat: '<path d="M21 12a8 8 0 0 1-11.7 7.1L4 21l1.9-5.3A8 8 0 1 1 21 12Z"/>',
};
function icon(name, cls = 'h-4 w-4') {
    const linear = LINEAR_ICONS[name];
    if (linear)
        return linear.replace('<svg ', `<svg class="${cls} linear-icon" `);
    return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] ?? ''}</svg>`;
}
function escapeHtml(value) {
    return value.replace(/[&<>"']/g, (char) => {
        const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
        return map[char] ?? char;
    });
}
/**
 * 把团队列表拍平成带层级的顺序（父在前，子紧随其后）。
 *
 * - 父团队不在列表里（无权限/已删除）时按根团队处理，不会丢团队；
 * - 数据异常成环时用 visited 兜底，保证每个团队只出现一次。
 */
export function flattenTeamTree(teams) {
    const byId = new Map(teams.map((team) => [team.id, team]));
    const childrenOf = new Map();
    const roots = [];
    for (const team of teams) {
        const parentId = team.parentTeamId ?? null;
        if (!parentId || !byId.has(parentId) || parentId === team.id) {
            roots.push(team);
            continue;
        }
        const bucket = childrenOf.get(parentId) ?? [];
        bucket.push(team);
        childrenOf.set(parentId, bucket);
    }
    const visited = new Set();
    const result = [];
    const walk = (team, depth) => {
        if (visited.has(team.id))
            return;
        visited.add(team.id);
        result.push({ team, depth });
        for (const child of childrenOf.get(team.id) ?? [])
            walk(child, depth + 1);
    };
    for (const root of roots)
        walk(root, 0);
    // 兜底：只存在于环里的团队（没有可达根）也要展示出来。
    for (const team of teams)
        if (!visited.has(team.id))
            walk(team, 0);
    return result;
}
/** 团队层级树：侧栏显示父子关系，点击切换当前团队。 */
export function SidebarTeamTree(teams, currentTeamId) {
    if (teams.length === 0)
        return '';
    const rows = flattenTeamTree(teams);
    const hasHierarchy = rows.some((row) => row.depth > 0);
    // 只有一个团队且没有层级时不重复渲染一遍列表。
    if (rows.length < 2 && !hasHierarchy)
        return '';
    return `
      <nav class="sidebar-team-tree" data-testid="sidebar-team-tree" aria-label="团队层级">
        ${rows
        .map(({ team, depth }) => {
        const current = team.id === currentTeamId;
        return `<a class="sidebar-team-tree__row${current ? ' is-current' : ''}" href="#/team/home" data-team-id="${escapeHtml(team.id)}" data-depth="${depth}" title="${escapeHtml(team.name)}">
          <span class="sidebar-team-tree__avatar">${escapeHtml(team.key.slice(0, 2))}</span>
          <span class="sidebar-team-tree__name">${escapeHtml(team.name)}</span>
        </a>`;
    })
        .join('')}
      </nav>`;
}
/** 仅在真实团队存在时渲染；无团队返回空串，不显示任何占位团队名/key。 */
export function SidebarTeamSection(teams, currentTeamId) {
    const team = teams.find((item) => item.id === currentTeamId) ?? teams[0];
    if (!team)
        return '';
    const name = escapeHtml(team.name);
    const key = escapeHtml(team.key);
    return `
    <div class="sidebar-team" data-sidebar-team-root>
      <div class="sidebar-section-label sidebar-team__label">
        <span>你的团队</span>
        <button id="team-add" type="button" class="sidebar-team__add" title="新建团队" aria-label="新建团队">+</button>
      </div>
      <a class="sidebar-team__row" href="#/team/home" data-nav="团队主页" title="团队主页">
        <span class="sidebar-team__avatar" data-sidebar-team-key>${key}</span>
        <span class="sidebar-team__name" data-sidebar-team-name>${name}</span>
        <span class="sidebar-team__caret">⌄</span>
      </a>
      <nav class="sidebar-team__nav">
        <a class="nav-item" href="#/team/home" data-nav="主页" title="主页">${icon('inbox', 'h-3.5 w-3.5')}<span class="nav-label">主页</span></a>
        <a class="nav-item" href="#/team/triage" data-nav="分诊" title="分诊队列">${icon('inbox', 'h-3.5 w-3.5')}<span class="nav-label">分诊</span></a>
        <a class="nav-item" href="#/issues" data-nav="事项" title="事项">${icon('issues', 'h-3.5 w-3.5')}<span class="nav-label">事项</span></a>
        <a class="nav-item" href="#/projects" data-nav="项目" title="项目">${icon('projects', 'h-3.5 w-3.5')}<span class="nav-label">项目</span></a>
        <a class="nav-item" href="#/issues?view=all" data-nav="视图" title="视图">${icon('filter', 'h-3.5 w-3.5')}<span class="nav-label">视图</span></a>
      </nav>
      ${SidebarTeamTree(teams, team.id)}
    </div>`;
}
const navItems = [
    // 计数来自服务端时再展示；不要用静态数字伪装未读/待办数量。
    { icon: 'inbox', label: '收件箱', count: null, href: '#/inbox' },
    { icon: 'issues', label: '我的事项', count: null, href: '#/my-issues' },
    { icon: 'projects', label: '项目', count: null, href: '#/projects' },
];
function navItem(iconName, label, count, href = '#') {
    return `
    <a class="nav-item" href="${href}" data-nav="${label}" title="${label}">
      ${icon(iconName, 'h-4 w-4 shrink-0')}
      <span class="nav-label truncate">${label}</span>
      ${count === null ? '' : `<span class="nav-count">${count}</span>`}
    </a>`;
}
export function Sidebar(state) {
    const collapsed = state === 'collapsed';
    return `
  <aside id="sidebar" class="sidebar ${collapsed ? 'is-collapsed' : ''}" aria-label="主导航">
    <div class="sidebar-head">
      <button id="team-switcher" class="team-switcher" type="button" title="切换团队">
        <span class="team-avatar">D</span>
        <span class="team-meta">
          <span class="team-name">daxe 工作区</span>
          <span class="team-sub">多智能体协同工作区</span>
        </span>
        <span class="team-caret">⌄</span>
      </button>
    </div>

    <nav class="sidebar-nav">
      ${navItems.map((n) => navItem(n.icon, n.label, n.count, n.href)).join('')}
    </nav>

    <div data-sidebar-team-slot></div>

    <div class="sidebar-section-label">工作区</div>
    <nav class="sidebar-nav">
      ${navItem('projects', '计划', null, '#/initiatives')}
      ${navItem('projects', '路线图', null, '#/projects')}
      ${navItem('agents', '自动化', null, '#/automation')}
      ${navItem('agents', '智能体', null, '#/agents')}
      ${navItem('kb', '知识库', null, '#/kb')}
    </nav>

    <div class="sidebar-section-label">工作台</div>
    <nav class="sidebar-nav">
      ${navItem('cycles', '运行', null, '#/runs')}
      ${navItem('search', '搜索', null, '#/search')}
      ${navItem('approval', '审批', null, '#/approvals')}
    </nav>

    <div class="sidebar-foot">
      <a class="nav-item" href="#/settings/connection" data-nav="MCP 连接" title="MCP 连接">${icon('settings', 'h-4 w-4 shrink-0')}<span class="nav-label truncate">MCP 连接</span></a>
      <a class="nav-item" href="#/settings/providers" data-nav="设置" title="设置">${icon('settings', 'h-4 w-4 shrink-0')}<span class="nav-label truncate">设置</span></a>
      <a class="nav-item" href="#/settings/usage" data-nav="用量" title="用量与成本">${icon('usage', 'h-4 w-4 shrink-0')}<span class="nav-label truncate">用量</span></a>
      <a class="nav-item" href="#/settings/routing" data-nav="模型路由" title="模型路由">${icon('route', 'h-4 w-4 shrink-0')}<span class="nav-label truncate">模型路由</span></a>
    </div>
  </aside>`;
}
export function Topbar() {
    return `
  <header class="topbar" aria-label="顶部栏">
    <button id="sidebar-toggle" class="icon-btn sidebar-mobile-btn" type="button" aria-label="打开导航">
      ${icon('panel')}
    </button>
    <nav class="breadcrumb" aria-label="面包屑">
      <span>daxe</span><span class="crumb-sep">/</span>
      <span class="crumb-mid">工作区</span><span class="crumb-sep crumb-mid">/</span>
      <span class="crumb-current">全部事项</span>
    </nav>

    <div class="topbar-actions">
      <div id="team-switcher-root" class="team-switcher-host"></div>
      <button class="icon-btn" id="filter-btn" type="button" title="筛选">${icon('filter')}</button>
      <label class="search-box">
        ${icon('search', 'h-3.5 w-3.5')}
        <input id="search-input" type="search" placeholder="搜索事项" aria-label="搜索" />
        <kbd>⌘K</kbd>
      </label>
      <button class="create-btn create-btn--compact" id="create-btn" type="button" title="新建事项" aria-label="新建事项">${icon('plus', 'h-3.5 w-3.5')}</button>
      <div id="auth-slot" class="auth-slot" aria-live="polite"></div>
      <button class="icon-btn theme-btn" id="theme-toggle" type="button" title="切换主题">
        <span class="theme-icon theme-icon-moon">${icon('moon')}</span>
        <span class="theme-icon theme-icon-sun">${icon('sun')}</span>
      </button>
    </div>
  </header>`;
}
export function DetailDrawer() {
    return `
  <aside id="detail" class="detail-drawer" aria-label="事项详情">
    <div class="detail-head">
      <span class="mono text-[11px] text-[var(--muted)]">DAE-128</span>
      <button class="icon-btn" id="detail-close" type="button" aria-label="关闭详情">✕</button>
    </div>
    <h2 class="detail-title">多智能体工作区 &middot; 设计系统</h2>
    <div class="detail-meta">
      <span class="badge badge-accent">进行中</span>
      <span class="badge">M0</span>
      <span class="badge">设计</span>
    </div>
    <div class="detail-body">
      <p>详情抽屉（480px）：事项详情、活动流与评论将展示在这里。</p>
      <div class="skeleton-row"></div>
      <div class="skeleton-row w-3/4"></div>
      <div class="skeleton-row w-1/2"></div>
    </div>
    <div class="detail-foot mono text-[11px] text-[var(--muted)]">已选中 &middot; 共 28 项</div>
  </aside>`;
}
/** 主内容区（首页）：设置页切换回来时复用它，避免复制一份模板。 */
export function Content() {
    return `
        <div class="content-head">
          <div>
            <h1>全部事项</h1>
            <p class="text-[12px] text-[var(--muted)]">跟踪、筛选并推进团队工作</p>
          </div>
        </div>
        <div class="issue-list" id="issue-list"></div>`;
}
export function Shell(state, theme) {
    return `
  <div id="shell" class="app-shell" data-sidebar="${state}" data-theme="${theme}">
    ${Sidebar(state)}
    <div class="workspace">
      ${Topbar()}
      <main class="content" id="content">${Content()}</main>
    </div>
    <div id="agent-rail-root"></div>
    ${DetailDrawer()}
    <div class="scrim" id="scrim"></div>
    <div id="command-root"></div>
    <!-- 首次启动引导 / 空态（TAN-9868） -->
    <div id="onboarding-root-host"></div>
  </div>`;
}
//# sourceMappingURL=shell.js.map