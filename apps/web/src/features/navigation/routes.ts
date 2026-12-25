/**
 * 导航范围（TAN-11007）：工作区级 / 团队级入口、面包屑、选中态与返回路径的唯一来源。
 *
 * 设计约束：
 * - 只映射真实存在的路由与查询参数。`#/issues?teamId=` 与 `#/projects?teamId=`
 *   分别由事项列表（mountIssuesRoute）与 `/api/projects?teamId=` 真实消费，
 *   这里不发明后端没有的范围参数。
 * - 纯函数、无 DOM 依赖，供 main.ts / shell.ts / LinearPages / 命令面板共用，也便于 node:test 断言。
 */

export type NavScope = 'workspace' | 'team';

export type RoutePage =
  | 'issues'
  | 'inbox'
  | 'smart-issues'
  | 'my-issues'
  | 'workbench'
  | 'studio'
  | 'projects'
  | 'project'
  | 'team-home'
  | 'triage'
  | 'search'
  | 'teams'
  | 'agents'
  | 'automation'
  | 'account-usage'
  | 'kb'
  | 'runs'
  | 'approvals'
  | 'settings'
  | 'chat'
  | 'unknown';

export type WorkspaceNavKey = 'inbox' | 'smart-issues' | 'my-issues' | 'workbench' | 'projects' | 'views' | 'search' | 'chat';

export type TeamNavKey = 'home' | 'triage' | 'issues' | 'projects' | 'views';

export interface RouteInfo {
  /** hash 去掉 `#` 与查询串后的路径，例如 `/issues`。 */
  path: string;
  page: RoutePage;
  /** URL 显式声明的团队；没有则为 null（由存储顺序兜底，不在这里猜）。 */
  teamId: string | null;
  /** 深链接里的 `?issue=` 标识（TAN-11007 返回路径）。 */
  issue: string | null;
  query: URLSearchParams;
}

export interface TeamScope {
  teamId: string | null;
  /** url：深链接指定；stored：上次显式切换；team-list：仅剩一个可选团队；none：无团队。 */
  source: 'url' | 'stored' | 'team-list' | 'none';
}

export interface Crumb {
  label: string;
  /** 可点击的上级；最后一级（当前页）没有 href。 */
  href?: string;
}

const WORKSPACE_HREF: Record<WorkspaceNavKey, string> = {
  inbox: '#/inbox',
  'smart-issues': '#/smart-issues',
  'my-issues': '#/my-issues',
  workbench: '#/workbench',
  projects: '#/projects',
  views: '#/issues?view=all',
  search: '#/search',
  chat: '#/chat',
};

/** 统一执行工作台深链接：保留团队、轮巡、项目、事项与右侧标签上下文。 */
export function workbenchHref(params?: {
  teamId?: string | null;
  patrolId?: string | null;
  projectId?: string | null;
  issue?: string | null;
  tab?: 'diff' | 'terminal' | 'deliverables';
  filter?: string | null;
}): string {
  if (!params) return '#/workbench';
  const query = new URLSearchParams();
  if (params.teamId?.trim()) query.set('teamId', params.teamId.trim());
  if (params.patrolId?.trim()) query.set('patrolId', params.patrolId.trim());
  if (params.projectId?.trim()) query.set('projectId', params.projectId.trim());
  if (params.issue?.trim()) query.set('issue', params.issue.trim());
  if (params.tab) query.set('tab', params.tab);
  if (params.filter?.trim()) query.set('filter', params.filter.trim());
  const qs = query.toString();
  return qs ? `#/workbench?${qs}` : '#/workbench';
}

/** 工作区级入口：不带团队，全部工作区范围。 */
export function workspaceHref(key: WorkspaceNavKey): string {
  return WORKSPACE_HREF[key];
}

/**
 * 团队级入口：带上团队 ID，保证刷新、分享、返回上一层时范围不漂移。
 * `#/team/home` 与 `#/team/triage` 也带 teamId，避免只靠本地存储决定团队。
 */
export function teamHref(teamId: string | null, key: TeamNavKey): string {
  const id = teamId?.trim() ? teamId.trim() : null;
  const suffix = id ? `teamId=${encodeURIComponent(id)}` : '';
  switch (key) {
    case 'home':
      return suffix ? `#/team/home?${suffix}` : '#/team/home';
    case 'triage':
      return suffix ? `#/team/triage?${suffix}` : '#/team/triage';
    case 'issues':
      return suffix ? `#/issues?${suffix}` : '#/issues';
    case 'projects':
      return suffix ? `#/projects?${suffix}` : '#/projects';
    case 'views':
      return suffix ? `#/issues?view=all&${suffix}` : '#/issues?view=all';
  }
}

function matchPage(path: string): RoutePage {
  if (path === '' || path === '/') return 'issues';
  if (path === '/inbox') return 'inbox';
  if (path === '/smart-issues') return 'smart-issues';
  if (path === '/my-issues') return 'my-issues';
  if (path === '/workbench' || path.startsWith('/workbench/')) return 'workbench';
  if (path === '/studio' || path.startsWith('/studio/')) return 'studio';
  // 精确匹配 '/projects'，其余 '/project/:id' 归详情页。
  if (path === '/projects') return 'projects';
  if (path.startsWith('/project/')) return 'project';
  if (path.startsWith('/project')) return 'project';
  // '/teams' 必须先判：否则 '/teams/settings' 会被 '/team' 前缀吃掉。
  if (path === '/teams' || path.startsWith('/teams/')) return 'teams';
  if (path === '/team' || path === '/team/home') return 'team-home';
  if (path === '/team/triage') return 'triage';
  if (path.startsWith('/team')) return 'team-home';
  if (path.startsWith('/issues/legacy')) return 'issues';
  if (path.startsWith('/issues')) return 'issues';
  if (path.startsWith('/search')) return 'search';
  if (path.startsWith('/agents')) return 'agents';
  if (path.startsWith('/automation')) return 'automation';
  if (path === '/account-usage') return 'account-usage';
  if (path.startsWith('/kb')) return 'kb';
  if (path.startsWith('/runs')) return 'runs';
  if (path.startsWith('/approvals')) return 'approvals';
  if (path.startsWith('/settings')) return 'settings';
  if (path.startsWith('/chat')) return 'chat';
  // 旧版把未知 hash 落到事项列表；保持同一兜底，避免白屏。
  return 'unknown';
}

/** 解析 hash：分离路径与查询串，统一读出团队与深链接事项标识。 */
export function parseRoute(hash: string): RouteInfo {
  const raw = (hash || '').replace(/^#/, '');
  const queryIndex = raw.indexOf('?');
  const path = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
  const query = new URLSearchParams(queryIndex >= 0 ? raw.slice(queryIndex + 1) : '');
  const teamId = query.get('teamId')?.trim() || null;
  const issue = query.get('issue')?.trim() || null;
  return { path, page: matchPage(path), teamId, issue, query };
}

/** 页面自身的范围：团队页永远是团队范围；事项/项目只有带 teamId 时才是团队范围。 */
export function routeScope(page: RoutePage, teamId: string | null): NavScope {
  if (page === 'team-home' || page === 'triage') return 'team';
  if ((page === 'issues' || page === 'projects' || page === 'project') && teamId) return 'team';
  return 'workspace';
}

/** 团队页必须在团队上下文里展示；没有团队时给空态而不是借用第一个团队的数据。 */
export function requiresTeam(page: RoutePage): boolean {
  return page === 'team-home' || page === 'triage';
}

/**
 * 解析当前生效的团队：URL 显式声明 > 上次显式切换 > 唯一可用的团队。
 * 深浅链接共用同一顺序，刷新与返回上一层因此得到相同结果。
 */
export function resolveTeamScope(input: {
  routeTeamId?: string | null;
  storedTeamId?: string | null;
  teamIds?: readonly string[];
}): TeamScope {
  const ids = input.teamIds ?? [];
  const known = (id: string | null | undefined): id is string =>
    Boolean(id) && (ids.length === 0 || ids.includes(id as string));
  if (known(input.routeTeamId)) return { teamId: input.routeTeamId, source: 'url' };
  if (known(input.storedTeamId)) return { teamId: input.storedTeamId, source: 'stored' };
  const first = ids[0];
  if (first) return { teamId: first, source: 'team-list' };
  return { teamId: null, source: 'none' };
}

export interface EffectiveScope {
  teamId: string | null;
  scope: NavScope;
  /**
   * 范围的来源，决定面包屑与快捷创建的默认值：
   * - url / stored：页面确实按该团队取数；
   * - team-list：只有团队页在未选择团队时兜底到第一个团队；
   * - none：工作区范围。
   */
  source: 'url' | 'stored' | 'team-list' | 'none';
}

/**
 * 当前页面的真实数据范围。
 *
 * 与各页面的取数逻辑保持一致，而不是「想当然地」统一：
 * - 团队主页/分诊：URL > 上次切换 > 第一个团队（页面必须落在某个团队）；
 * - 事项列表：URL > 上次切换（mountIssuesRoute 的真实回退顺序）；
 * - 项目列表/详情：只看 URL（`#/projects` 就是全部工作区，不隐式按团队过滤）。
 */
export function effectiveScope(input: {
  page: RoutePage;
  routeTeamId?: string | null;
  storedTeamId?: string | null;
  teamIds?: readonly string[];
}): EffectiveScope {
  const routeTeamId = input.routeTeamId?.trim() || null;
  const storedTeamId = input.storedTeamId?.trim() || null;
  switch (input.page) {
    case 'team-home':
    case 'triage': {
      const resolved = resolveTeamScope(input);
      return {
        teamId: resolved.teamId,
        scope: resolved.teamId ? 'team' : 'workspace',
        source: resolved.source,
      };
    }
    case 'issues': {
      const teamId = routeTeamId ?? storedTeamId;
      return {
        teamId,
        scope: teamId ? 'team' : 'workspace',
        source: routeTeamId ? 'url' : teamId ? 'stored' : 'none',
      };
    }
    case 'projects':
    case 'project': {
      return {
        teamId: routeTeamId,
        scope: routeTeamId ? 'team' : 'workspace',
        source: routeTeamId ? 'url' : 'none',
      };
    }
    default:
      return { teamId: null, scope: 'workspace', source: 'none' };
  }
}

export interface ActiveNav {
  scope: NavScope;
  key: string | null;
}

/**
 * 侧栏选中态：同一时刻只有一个入口高亮。
 * 工作区「项目」与团队「项目」是两个入口，按范围区分，而不是按 href 前缀。
 */
export function activeNav(page: RoutePage, teamId: string | null): ActiveNav {
  const team = routeScope(page, teamId) === 'team';
  switch (page) {
    case 'issues':
      return team ? { scope: 'team', key: 'issues' } : { scope: 'workspace', key: 'views' };
    case 'projects':
      return team ? { scope: 'team', key: 'projects' } : { scope: 'workspace', key: 'projects' };
    case 'project':
      return team ? { scope: 'team', key: 'projects' } : { scope: 'workspace', key: 'projects' };
    case 'team-home':
      return { scope: 'team', key: 'home' };
    case 'triage':
      return { scope: 'team', key: 'triage' };
    case 'inbox':
      return { scope: 'workspace', key: 'inbox' };
    case 'smart-issues':
      return { scope: 'workspace', key: 'smart-issues' };
    case 'my-issues':
      return { scope: 'workspace', key: 'my-issues' };
    case 'workbench':
      return { scope: 'workspace', key: 'workbench' };
    case 'search':
      return { scope: 'workspace', key: 'search' };
    case 'chat':
      return { scope: 'workspace', key: 'chat' };
    default:
      return { scope: 'workspace', key: null };
  }
}

const PAGE_LABEL: Partial<Record<RoutePage, string>> = {
  issues: '事项',
  inbox: '收件箱',
  'smart-issues': '智能新建事项',
  'my-issues': '我的事项',
  workbench: '执行工作台',
  studio: '开发工作台',
  projects: '项目',
  project: '项目详情',
  'team-home': '主页',
  triage: '分诊',
  search: '搜索',
  teams: '团队',
  agents: '智能体',
  automation: '自动化',
  'account-usage': '账号管理',
  kb: '记忆库',
  runs: '任务运行',
  approvals: '审批',
  settings: '设置',
  chat: '会话',
};

export function pageLabel(page: RoutePage): string {
  return PAGE_LABEL[page] ?? '事项';
}

/**
 * 面包屑：`工作区 › 页面` 或 `团队 › 页面`，上级可点击 = 「返回上一层」。
 * 团队名缺失时退回团队标识 key，再退回「团队」，不编造名称。
 */
export function breadcrumbs(input: {
  page: RoutePage;
  teamId: string | null;
  teamName?: string | null;
  teamKey?: string | null;
}): Crumb[] {
  // 根面包屑指向工作区入口（`#/` 即事项列表，与旧版顶栏一致）。
  const root: Crumb = { label: 'daxe', href: '#/' };
  const label = pageLabel(input.page);
  const team = input.teamId
    ? (input.teamName?.trim() || input.teamKey?.trim() || '团队')
    : null;
  const teamCrumb: Crumb | null = team
    ? { label: team, href: teamHref(input.teamId, 'home') }
    : null;

  if (input.page === 'team-home') {
    // 团队主页本身就是团队的第一层：团队名即当前页，不再挂「主页」重复一级。
    return [root, ...(team ? [{ label: team }] : [{ label }])];
  }
  if (input.page === 'project') {
    const parent: Crumb = team
      ? { label: team, href: teamHref(input.teamId, 'projects') }
      : { label: '项目', href: workspaceHref('projects') };
    return [root, parent, { label }];
  }
  if (teamCrumb) return [root, teamCrumb, { label }];
  // 工作区级页面：「工作区」是分组而不是可跳转页面，只做层级提示。
  return [root, { label: '工作区' }, { label }];
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return map[char] ?? char;
  });
}

/**
 * 面包屑 HTML：上级渲染成链接（键盘可达），当前页渲染成 `.crumb-current`
 * 并带 `aria-current="page"`，供顶栏直接注入。
 */
export function breadcrumbHtml(crumbs: readonly Crumb[]): string {
  return crumbs
    .map((crumb, index) => {
      const last = index === crumbs.length - 1;
      const label = escapeHtml(crumb.label);
      const node = crumb.href && !last
        ? `<a class="crumb-link" href="${escapeHtml(crumb.href)}">${label}</a>`
        : `<span class="${last ? 'crumb-current' : 'crumb-mid'}"${last ? ' aria-current="page"' : ''}>${label}</span>`;
      return `${index > 0 ? '<span class="crumb-sep" aria-hidden="true">/</span>' : ''}${node}`;
    })
    .join('');
}

/** 读取/写入 hash 查询参数，供深链接与返回路径复用（不触发 hashchange）。 */
export function withQueryParam(hash: string, key: string, value: string | null): string {
  const raw = (hash || '').replace(/^#/, '');
  const queryIndex = raw.indexOf('?');
  const path = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
  const query = new URLSearchParams(queryIndex >= 0 ? raw.slice(queryIndex + 1) : '');
  if (value === null || value === '') query.delete(key);
  else query.set(key, value);
  const search = query.toString();
  return `#${path || '/'}${search ? `?${search}` : ''}`;
}

/** 事项详情深链接：保留当前范围（teamId / view），只补 issue。 */
export function issueDeepLink(hash: string, identifier: string): string {
  return withQueryParam(hash, 'issue', identifier);
}

/** 关闭抽屉后的返回路径：去掉 issue，其余范围保持不变。 */
export function issueReturnLink(hash: string): string {
  return withQueryParam(hash, 'issue', null);
}

/** 命令面板搜索结果的跳转目标：事项详情 + 当前团队范围。 */
export function searchHitHref(identifier: string, teamId: string | null): string {
  const base = teamHref(teamId, 'issues');
  return withQueryParam(base, 'issue', identifier);
}
