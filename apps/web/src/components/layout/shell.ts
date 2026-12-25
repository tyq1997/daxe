import type { SidebarState, ThemeState } from '../../app/state.ts';
import { shellIcon as icon, type ShellIcon } from '../icons/shell-icons.ts';
import { teamHref, workspaceHref } from '../../features/navigation/routes.ts';
import { canManage, type TeamRole } from '../../features/teams/api.ts';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return map[char] ?? char;
  });
}

export interface SidebarTeamItem {
  id: string;
  name: string;
  key: string;
  role?: TeamRole;
  /** TAN-11005：父团队 id；null/缺省表示根团队。 */
  parentTeamId?: string | null;
}

export interface TeamTreeNode {
  team: SidebarTeamItem;
  /** 0 = 根团队；每下一层 +1。 */
  depth: number;
}

/**
 * 把团队列表拍平成带层级的顺序（父在前，子紧随其后）。
 *
 * - 父团队不在列表里（无权限/已删除）时按根团队处理，不会丢团队；
 * - 数据异常成环时用 visited 兜底，保证每个团队只出现一次。
 */
export function flattenTeamTree(teams: SidebarTeamItem[]): TeamTreeNode[] {
  const byId = new Map(teams.map((team) => [team.id, team]));
  const childrenOf = new Map<string, SidebarTeamItem[]>();
  const roots: SidebarTeamItem[] = [];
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
  const visited = new Set<string>();
  const result: TeamTreeNode[] = [];
  const walk = (team: SidebarTeamItem, depth: number): void => {
    if (visited.has(team.id)) return;
    visited.add(team.id);
    result.push({ team, depth });
    for (const child of childrenOf.get(team.id) ?? []) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  // 兜底：只存在于环里的团队（没有可达根）也要展示出来。
  for (const team of teams) if (!visited.has(team.id)) walk(team, 0);
  return result;
}

/** 团队层级树：侧栏显示父子关系，点击切换当前团队。 */
export function SidebarTeamTree(teams: SidebarTeamItem[], currentTeamId: string | null, expandedTeam?: string): string {
  if (teams.length === 0) return '';
  const rows = flattenTeamTree(teams);
  const hasHierarchy = rows.some((row) => row.depth > 0);
  // 只有一个团队且没有层级时不重复渲染一遍列表。
  if (rows.length < 2 && !hasHierarchy) return expandedTeam ?? '';
  return `
      <nav class="sidebar-team-tree" data-testid="sidebar-team-tree" aria-label="团队层级">
        ${rows
          .map(({ team, depth }) => {
            const current = team.id === currentTeamId;
            if (current && expandedTeam) {
              return `<div class="shell-team-branch" style="--team-depth:${depth}">${expandedTeam}</div>`;
            }
            return `<a class="sidebar-team-tree__row${current ? ' is-current' : ''}" href="${teamHref(team.id, 'home')}" data-team-id="${escapeHtml(team.id)}" ${teamMenuAttributes(team)} data-depth="${depth}" title="${escapeHtml(team.name)}">
          <span class="sidebar-team-tree__avatar">${escapeHtml(team.key.slice(0, 2))}</span>
          <span class="sidebar-team-tree__name">${escapeHtml(team.name)}</span>
        </a>`;
          })
          .join('')}
      </nav>`;
}

function teamMenuAttributes(team: SidebarTeamItem): string {
  return canManage(team.role, 'settings.update') || canManage(team.role, 'member.invite')
    ? `aria-keyshortcuts="Shift+F10" data-team-menu-id="${escapeHtml(team.id)}"` : '';
}

/** 无团队时只显示新建入口，不显示占位团队；默认折叠团队子菜单，点击团队行展开/收起。 */
export function SidebarTeamSection(
  teams: SidebarTeamItem[],
  currentTeamId: string | null,
  options: { expanded?: boolean } = {},
): string {
  const expanded = options.expanded === true;
  const team = teams.find((item) => item.id === currentTeamId) ?? teams[0];
  if (!team) return `
    <div class="sidebar-team" data-sidebar-team-root>
      <div class="sidebar-section-label sidebar-team__label">
        <span>你的团队</span>
        <button id="team-add" type="button" class="sidebar-team__add" title="新建团队" aria-label="新建团队">${icon('plus')}</button>
      </div>
    </div>`;
  const name = escapeHtml(team.name);
  const key = escapeHtml(team.key);
  // TAN-11007：团队入口全部带 teamId，切换团队/刷新/分享后范围一致。
  const nav = (navKey: 'home' | 'triage' | 'issues' | 'projects', label: string, iconName: ShellIcon): string => `
        <a class="nav-item" href="${teamHref(team.id, navKey)}" data-nav="${label}" data-nav-scope="team" data-nav-key="${navKey}" title="${label}">${icon(iconName, 'h-3.5 w-3.5')}<span class="nav-label">${label}</span></a>`;
  const expandedTeam = `
      <a class="sidebar-team__row" href="${teamHref(team.id, 'home')}" data-sidebar-team-toggle aria-expanded="${expanded ? 'true' : 'false'}" ${teamMenuAttributes(team)}>
        <span class="sidebar-team__avatar" data-sidebar-team-key>${key}</span>
        <span class="sidebar-team__name" data-sidebar-team-name>${name}</span>
        <span class="sidebar-team__caret" aria-hidden="true">▸</span>
      </a>
      <nav class="sidebar-team__nav" aria-label="${name} 团队导航">
        ${nav('home', '主页', 'home')}
        ${nav('triage', '分诊', 'triage')}
        ${nav('issues', '事项', 'issues')}
        ${nav('projects', '项目', 'projects')}
      </nav>`;
  return `
    <div class="sidebar-team" data-sidebar-team-root data-team-collapsed="${expanded ? '0' : '1'}">
      <div class="sidebar-section-label sidebar-team__label">
        <span>你的团队</span>
        <button id="team-add" type="button" class="sidebar-team__add" title="新建团队" aria-label="新建团队">${icon('plus')}</button>
      </div>
      ${SidebarTeamTree(teams, team.id, expandedTeam)}
    </div>`;
}

interface WorkspaceNavItem {
  icon: ShellIcon;
  label: string;
  count: number | null;
  key: 'smart-issues' | 'my-issues' | 'workbench' | 'projects' | 'chat';
}

const workspaceNav: WorkspaceNavItem[] = [
  // 计数来自服务端时再展示；不要用静态数字伪装未读/待办数量。
  { icon: 'myIssues', label: '我的事项', count: null, key: 'my-issues' },
  { icon: 'workbench', label: '执行工作台', count: null, key: 'workbench' },
  { icon: 'smartIssues', label: '智能新建事项', count: null, key: 'smart-issues' },
  { icon: 'projects', label: '项目', count: null, key: 'projects' },
  { icon: 'chat', label: '会话', count: null, key: 'chat' },
];

function navItem(
  iconName: ShellIcon,
  label: string,
  count: number | null,
  href = '#',
  scope?: { scope: string; key: string },
): string {
  return `
    <a class="nav-item" href="${href}" data-nav="${label}"${scope ? ` data-nav-scope="${scope.scope}" data-nav-key="${scope.key}"` : ''} title="${label}">
      ${icon(iconName, 'h-4 w-4 shrink-0')}
      <span class="nav-label truncate">${label}</span>
      ${count === null ? '' : `<span class="nav-count">${count}</span>`}
    </a>`;
}

export function Sidebar(state: SidebarState): string {
  const collapsed = state === 'collapsed';
  return `
  <aside id="sidebar" class="sidebar ${collapsed ? 'is-collapsed' : ''}" aria-label="主导航">
    <div class="sidebar-head">
      <a class="shell-brand" href="#/" aria-label="Daxe 工作区首页" title="Daxe 工作区">
        <img src="./assets/brand/daxe.svg" width="30" height="30" alt="" />
        <span>Daxe <span class="shell-brand__scope">工作区</span></span>
      </a>
      <button id="sidebar-collapse-btn" class="icon-btn sidebar-collapse-btn" type="button" title="折叠 / 展开左侧导航" aria-label="折叠或展开左侧导航">${icon('panel')}</button>
      <button id="sidebar-close" class="sidebar-close" type="button" aria-label="关闭导航">${icon('close')}</button>
    </div>
    <div class="shell-nav-scroll">
      <div class="sidebar-section-label">常用</div>
      <nav class="sidebar-nav" aria-label="常用导航">
        ${workspaceNav
          .map((n) => navItem(n.icon, n.label, n.count, workspaceHref(n.key), { scope: 'workspace', key: n.key }))
          .join('')}
      </nav>

      <div data-sidebar-team-slot></div>

      <div class="sidebar-section-label">工作区</div>
      <nav class="sidebar-nav" aria-label="工作区导航">
        ${navItem('studio', '开发工作台', null, '#/studio')}
        ${navItem('automation', '自动化', null, '#/automation')}
        ${navItem('agents', '智能体', null, '#/agents')}
        ${navItem('kb', '记忆库', null, '#/kb')}
        ${navItem('usage', '账号管理', null, '#/account-usage')}
      </nav>

      <div class="sidebar-section-label">工作台</div>
      <nav class="sidebar-nav" aria-label="工作台导航">
        ${navItem('approval', '审批', null, '#/approvals')}
        ${navItem('feedback', '问题反馈', null, '#/feedback')}
        ${navItem('settings', '设置', null, '#/settings/providers')}
      </nav>

    </div>
    <div id="sidebar-update-root" aria-live="polite"></div>
  </aside>`;
}

export function Topbar(): string {
  return `
  <header class="topbar" aria-label="顶部栏">
    <button id="sidebar-toggle" class="icon-btn sidebar-mobile-btn" type="button" aria-label="打开导航" aria-controls="sidebar" aria-expanded="false">
      ${icon('panel')}
    </button>
    <nav class="breadcrumb" aria-label="面包屑" data-breadcrumb-root></nav>

    <div class="topbar-actions">
      <div id="team-switcher-root" class="team-switcher-host"></div>
      <button hidden class="icon-btn run-rail-toggle" id="run-rail-toggle" type="button" title="运行概览" aria-label="运行概览" aria-controls="run-rail-root" aria-expanded="false">${icon('activity')}</button>
      <button class="create-btn" id="create-btn" type="button" title="新建事项" aria-label="新建事项">${icon('plus')}<span class="shell-create-label">新建事项</span></button>
      <a class="icon-btn topbar-inbox-btn" id="topbar-inbox-link" href="#/inbox" title="消息通知" aria-label="消息通知">${icon('bell')}<span class="topbar-inbox-badge" id="topbar-inbox-badge" hidden></span></a>
      <div id="auth-slot" class="auth-slot" aria-live="polite"></div>
      <button class="icon-btn theme-btn" id="theme-toggle" type="button" title="切换主题">
        <span class="theme-icon theme-icon-moon">${icon('moon')}</span>
        <span class="theme-icon theme-icon-sun">${icon('sun')}</span>
      </button>
    </div>
  </header>`;
}

/** 主内容区（首页）：设置页切换回来时复用它，避免复制一份模板。 */
export function Content(): string {
  return `
        <div class="content-head">
          <div>
            <h1>全部事项</h1>
            <p class="text-[12px] text-[var(--muted)]">跟踪、筛选并推进团队工作</p>
          </div>
        </div>
        <div class="issue-list" id="issue-list"></div>`;
}

export function Shell(state: SidebarState, theme: ThemeState): string {
  return `
  <div id="shell" class="app-shell" data-sidebar="${state}" data-theme="${theme}">
    ${Sidebar(state)}
    <div class="workspace">
      ${Topbar()}
      <main class="content" id="content">${Content()}</main>
    </div>
    <div id="run-rail-root" hidden></div>
    <div class="scrim" id="scrim"></div>
    <div id="command-root"></div>
    <!-- 首次启动引导 / 空态（TAN-9868） -->
    <div id="onboarding-root-host"></div>
  </div>`;
}
