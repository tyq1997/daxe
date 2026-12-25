import { Content, Shell, SidebarTeamSection, type SidebarTeamItem } from './components/layout/shell.ts';
import { createElement, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { loadAccountGuide } from './features/onboarding/account.ts';
import { DEFAULT_STATE, saveOnboardingState } from './features/onboarding/steps.ts';
import { canManage, createTeamsApi, inviteTokenFromHash } from './features/teams/api.ts';
import { showTeamDialog } from './features/teams/team-dialog.ts';
import { createSessionApiClient, createSessionClient, createSharedTokenStorage, ACCESS_TOKEN_KEY, AUTH_CHANGED_EVENT, AUTH_EXPIRED_EVENT } from './features/auth/session.ts';
import { saveTokens } from './lib/session-storage.ts';
import { TeamSwitcher } from './features/teams/TeamSwitcher.ts';
import {
  TEAM_CHANGED_EVENT,
  notifyTeamChanged,
  readCurrentTeam,
  resolveInitialTeam,
  writeCurrentTeam,
} from './features/teams/team-context.ts';
import { AgentRunRail } from './features/agents/AgentRunRail.tsx';
import { AgentSharing } from './features/agents/AgentSharing.ts';
import { createApiClient, defaultToken, toast } from './lib/api.ts';
import { labelTeamHeaders } from './features/labels/team-auth.ts';
import { configureWorkflowStatesApi } from './features/workflow-states/api.ts';
import {
  ADMIN_HOME_HASH,
  ADMIN_LOGIN_HASH,
  canUseAdminRoute,
  isAdminAllowedHash,
  isAdminSite,
  resolveAdminHostRedirect,
} from './lib/admin-host.ts';
import { syncNavSmartIssuesIndicator } from './features/issues/smart-store.ts';
import type { AutomationPanelProps } from './features/automation/AutomationPanel.ts';
import { mountReact, renderReact } from './lib/mount-react.ts';
import { installErrorLogging } from './lib/error-log.ts';
import {
  createRouteAttemptController,
  loadLazyRoute,
  type RouteAttempt,
} from './lib/lazy-route.ts';
import {
  ensureRouteStyle,
  isRouteStyleLoaded,
  type RouteStyleName,
} from './lib/route-style.ts';
import { initLanguage, language, saveLanguage, t } from './lib/language.ts';
import { createVisibilityPoller } from './lib/visibility-poll.ts';
import { loadIssueAgents } from './features/issues/assignee-model.ts';
import { watchAgentRegistry } from './lib/agent-registry-events.ts';
import { createInboxApi } from './features/inbox/api.ts';
import { startInboxLive, stopInboxLive } from './features/inbox/live.ts';
import { createAgentConnectWatcher } from './features/agents/agent-connect-watcher.ts';
import { createAutoSyncApi } from './lib/sync/auto-sync.ts';
import { SidebarUpdateNotice } from './features/settings/updates/sidebar-update-notice.tsx';
import { CommandPaletteMount } from './features/command/CommandPalette.tsx';
import { loadProjectBoard, ProjectsApi, ProjectLabelsApi } from './features/projects/api.ts';
import type { ProjectDetailView } from './features/projects/view.ts';
import { createCandidateRefresher } from './features/projects/member-candidates.ts';
import { milestoneErrorText, normalizeMilestoneDrafts } from './features/projects/milestone-input.ts';
import { mountIssuesRoute } from './routes/issues.tsx';
import { captureIssueReturn } from './features/issues/issue-selection.ts';
import {
  pendingIssueFocus,
  scheduleIssueFocusRestore,
} from './features/navigation/focus-return.ts';
import type {
  IssueTemplateController,
  IssueTemplateProjectContext,
} from './features/issue-templates/create-dialog.ts';
import {
  activeNav,
  breadcrumbHtml,
  breadcrumbs,
  effectiveScope,
  parseRoute,
  teamHref,
  withQueryParam,
  type EffectiveScope,
  type RouteInfo,
} from './features/navigation/routes.ts';
import {
  loadTheme,
  saveTheme,
  toggleTheme,
  type SidebarState,
  type ThemeState,
} from './app/state.ts';

const root = document.querySelector<HTMLElement>('#app');
if (!root) throw new Error('#app container missing');

// 侧栏收起入口已移除：始终以展开态启动，避免旧存档把底部设置入口隐藏。
const sidebar: SidebarState = 'expanded';
let theme: ThemeState = loadTheme(localStorage);

const inAdminSite = (): boolean => isAdminSite(location);

// 首次启动/清除会话后：
// - admin.daxe.online（及本机 ?admin=1 预览）仅保留登录，未登录访问任意路径自动跳转 #/login，已登录默认进入首页 #/admin/users；
// - 主站/桌面端按原规则先进入注册（但直接访问 #/admin/* 时跳转 #/login）。
if (inAdminSite()) {
  const adminRedirect = resolveAdminHostRedirect(
    location.hostname,
    location.hash,
    Boolean(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY)),
    true,
  );
  if (adminRedirect) {
    if (adminRedirect === ADMIN_LOGIN_HASH) {
      try {
        sessionStorage.setItem('daex.adminLogin', '1');
      } catch {
        /* ignore */
      }
    }
    location.hash = adminRedirect;
  }
} else if (
  !createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY) &&
  isAdminAllowedHash(location.hash)
) {
  try {
    sessionStorage.setItem('daex.adminLogin', '1');
  } catch {
    /* ignore */
  }
  location.hash = ADMIN_LOGIN_HASH;
} else if (
  localStorage.getItem('daex.skipAuth') !== '1' &&
  !createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY) &&
  !location.hash.startsWith('#/login') &&
  !location.hash.startsWith('#/register')
) {
  location.hash = '#/register';
}

await initLanguage();
root.innerHTML = Shell(sidebar, theme);

const sidebarUpdateHost = document.querySelector<HTMLElement>('#sidebar-update-root');
if (sidebarUpdateHost && 'daexDesktop' in window) {
  createRoot(sidebarUpdateHost).render(createElement(SidebarUpdateNotice));
}

let mountedIssues: { unmount(): void } | null = null;
let mountedAgentList: ReturnType<typeof mountReact> | null = null;
let mountedChat: { root: ReturnType<typeof mountReact>; team: string | null } | null = null;
let loadedChatPage: ComponentType | null = null;
let mountedStudio: { root: ReturnType<typeof mountReact>; host: HTMLElement; team: string | null } | null = null;
let pendingStudioHost: HTMLElement | null = null;
let mountedWorkflowPage: { unmount(): void } | null = null;
let mountedProjectDetail: ProjectDetailView | null = null;
let mountedProjectAgents: ReturnType<typeof createRoot> | null = null;
const routeAttempts = createRouteAttemptController();

function unmountStudio(): void {
  if (mountedStudio) {
    mountedStudio.root.unmount();
    mountedStudio.host.remove();
    mountedStudio = null;
  }
  if (pendingStudioHost) {
    pendingStudioHost.remove();
    pendingStudioHost = null;
  }
}

function setStudioKeepAliveActive(content: HTMLElement, active: boolean): void {
  if (active) {
    content.hidden = true;
    if (mountedStudio) mountedStudio.host.hidden = false;
    else if (pendingStudioHost) pendingStudioHost.hidden = false;
  } else {
    content.hidden = false;
    if (mountedStudio) mountedStudio.host.hidden = true;
    if (pendingStudioHost) {
      pendingStudioHost.remove();
      pendingStudioHost = null;
    }
  }
}

/** 路由懒加载入口：loading / 失败重试 / 过期 attempt 不落 DOM 都在 loadLazyRoute 内处理。 */
function mountLazyRoute<T>(
  attempt: RouteAttempt,
  host: HTMLElement | null,
  label: string,
  load: () => Promise<T>,
  mount: (loaded: T, host: HTMLElement) => void,
  styles: readonly RouteStyleName[] = [],
): void {
  if (!host) return;
  void loadLazyRoute({
    attempt,
    host,
    label,
    load: async () => {
      const loaded = load();
      // 样式与路由 chunk 并行加载；样式缺失/失败不阻断页面挂载（ensureRouteStyle 不 reject）。
      const styleTasks = styles.map((name) =>
        ensureRouteStyle(name).then((ok) => {
          if (!ok) console.warn(`[route-style] ${name} 加载失败，继续挂载${label}`);
        }),
      );
      const [result] = await Promise.all([loaded, ...styleTasks]);
      return result;
    },
    mount,
    onRetry: () => {
      if (!attempt.isCurrent()) return;
      // 浏览器会缓存失败的动态 import()；刷新页面才能确保重新请求失败的 chunk。
      location.reload();
    },
    onError: (error) => {
      console.error(`[route] ${label} 加载失败`, error);
    },
  });
}

/* ---------- TAN-11069 (D02)：智能体页右侧运行概览 ---------- */
const RUN_RAIL_STORAGE_KEY = 'daex.runRail.open';
let mountedRunRail: ReturnType<typeof mountReact> | null = null;

function selectedRailTeam(): string | null {
  const selected = readCurrentTeam(localStorage);
  return loadedTeams.some((team) => team.id === selected) ? selected : null;
}

function isAgentsPage(): boolean {
  return (location.hash || '#/').split('?')[0] === '#/agents';
}

/** 首次按设计基线：宽屏（≥1560）默认展开，其余按需展开；用户手动折叠后记住选择。 */
function runRailDefaultOpen(): boolean {
  try {
    const saved = localStorage.getItem(RUN_RAIL_STORAGE_KEY);
    if (saved !== null) return saved === '1';
  } catch {
    /* 隐私模式：退回视口默认值 */
  }
  return window.innerWidth >= 1560;
}

function probeOverflow(): void {
  requestAnimationFrame(() => {
    const doc = document.documentElement;
    doc.dataset.overflowX = String(doc.scrollWidth > doc.clientWidth);
  });
}

function setRunRailOpen(
  open: boolean,
  options: { focusToggle?: boolean; persist?: boolean } = {},
): void {
  const host = document.querySelector<HTMLElement>('#run-rail-root');
  const toggle = document.querySelector<HTMLButtonElement>('#run-rail-toggle');
  if (!host || !toggle) return;
  const onAgentsPage = isAgentsPage();
  const team = onAgentsPage ? selectedRailTeam() : null;
  const active = open && onAgentsPage;
  toggle.hidden = !onAgentsPage;
  if (mountedRunRail && host.dataset.teamId !== (team ?? '')) {
    mountedRunRail.unmount();
    mountedRunRail = null;
  }
  if (active) {
    if (!mountedRunRail) {
      host.dataset.teamId = team ?? '';
      host.replaceChildren();
      mountedRunRail = mountReact(
        host,
        createElement(AgentRunRail, {
          needsTeam: !team && authIsLoggedIn(),
          onNavigate: () => {
            if (window.innerWidth <= 1210) setRunRailOpen(false, { persist: true });
          },
        }),
      );
    }
  } else {
    mountedRunRail?.unmount();
    mountedRunRail = null;
    delete host.dataset.teamId;
    host.replaceChildren();
  }
  host.hidden = !active;
  document.body.classList.toggle('run-rail-open', active);
  toggle.setAttribute('aria-expanded', String(active));
  if (options.persist) {
    try {
      localStorage.setItem(RUN_RAIL_STORAGE_KEY, active ? '1' : '0');
    } catch {
      /* ignore */
    }
  }
  if (options.focusToggle) toggle.focus();
  probeOverflow();
}

/** 深链 ?agent=<id>：等 React 卡片落地后定位并高亮，不改动 AgentList 组件本身。 */
function focusDeepLinkedAgent(id: string): void {
  let tries = 0;
  const tick = (): void => {
    const card = document.querySelector<HTMLElement>(
      `#agents-root [data-agent-id=${JSON.stringify(id)}]`,
    );
    if (card) {
      card.classList.add('is-deep-linked');
      card.scrollIntoView({ block: 'center', inline: 'nearest' });
      card.querySelector<HTMLElement>('.agent-card-title')?.focus({ preventScroll: true });
      return;
    }
    if (tries++ < 20) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function clearProjectDetail(): void {
  mountedProjectDetail?.unmount();
  mountedProjectAgents?.unmount();
  mountedProjectDetail = null;
  mountedProjectAgents = null;
}
let loadedTeams: SidebarTeamItem[] = [];
let teamListReady = false;
let sidebarTeamExpanded = false;

/** 侧栏团队区块：无团队时保持空槽，有团队时按真实数据渲染（默认折叠子菜单）。 */
function renderSidebarTeams(teams: SidebarTeamItem[] = loadedTeams): void {
  loadedTeams = teams;
  const slot = document.querySelector<HTMLElement>('[data-sidebar-team-slot]');
  if (!slot) return;
  const stored = readCurrentTeam(localStorage);
  const displayTeam = teams.find((item) => item.id === stored) ?? teams[0] ?? null;
  slot.innerHTML = SidebarTeamSection(teams, displayTeam?.id ?? null, { expanded: sidebarTeamExpanded });
  const toggleRow = slot.querySelector<HTMLElement>('[data-sidebar-team-toggle]');
  toggleRow?.addEventListener('click', (event) => {
    event.preventDefault();
    sidebarTeamExpanded = !sidebarTeamExpanded;
    const root = slot.querySelector<HTMLElement>('[data-sidebar-team-root]');
    if (root) root.dataset.teamCollapsed = sidebarTeamExpanded ? '0' : '1';
    toggleRow.setAttribute('aria-expanded', sidebarTeamExpanded ? 'true' : 'false');
  });
  syncNavActive();
  renderBreadcrumb();
}

/**
 * 当前路由的真实范围（TAN-11007）。
 * 面包屑、侧栏选中态、快捷创建默认团队都走这一个判断，避免三处各算一套。
 */
function currentScope(): { route: RouteInfo; effective: EffectiveScope } {
  const route = parseRoute(location.hash);
  const effective = effectiveScope({
    page: route.page,
    routeTeamId: route.teamId,
    storedTeamId: readCurrentTeam(localStorage),
    teamIds: loadedTeams.map((team) => team.id),
  });
  return { route, effective };
}

/** 面包屑：上级可点击（返回上一层），最后一级为当前页。 */
function renderBreadcrumb(): void {
  const host = document.querySelector<HTMLElement>('[data-breadcrumb-root]');
  if (!host) return;
  const { route, effective } = currentScope();
  const team = effective.scope === 'team'
    ? loadedTeams.find((item) => item.id === effective.teamId) ?? null
    : null;
  const crumbs = breadcrumbs({
    page: route.page,
    teamId: team ? effective.teamId : null,
    teamName: team?.name ?? null,
    teamKey: team?.key ?? null,
  });
  const specificTitles: Record<string, string> = {
    '/initiatives': '计划', '/settings/connection': 'MCP 连接',
    '/settings/providers': '模型与密钥', '/settings/sync': '云端同步',
    '/admin/users': '用户管理', '/chat': '会话',
    '/admin/feedback': '用户反馈', '/feedback': '问题反馈', '/settings/language': '语言',
  };
  const title = specificTitles[route.path] ?? (route.path.startsWith('/initiative/') ? '计划详情'
    : /^\/runs?\//.test(route.path) ? '运行详情'
    : route.page === 'projects' && route.query.get('layout') === 'timeline' ? '路线图'
    : null);
  const current = crumbs.at(-1);
  if (current && title) current.label = title;
  host.innerHTML = breadcrumbHtml(crumbs);
}

const shell = document.querySelector<HTMLElement>('#shell');
const scrim = document.querySelector<HTMLElement>('#scrim');
const sidebarElement = document.querySelector<HTMLElement>('#sidebar');
const sidebarToggle = document.querySelector<HTMLButtonElement>('#sidebar-toggle');
const sidebarClose = document.querySelector<HTMLButtonElement>('#sidebar-close');
const workspace = shell?.querySelector<HTMLElement>('.workspace');
const mobileSidebar = matchMedia('(max-width: 1024px)');

function applyTheme(state: ThemeState): void {
  theme = state;
  document.documentElement.dataset.theme = state;
  shell?.setAttribute('data-theme', state);
  const action = state === 'dark' ? '切换到浅色主题' : '切换到深色主题';
  const toggle = document.querySelector<HTMLButtonElement>('#theme-toggle');
  toggle?.setAttribute('aria-label', action);
  toggle?.setAttribute('title', action);
  saveTheme(localStorage, state);
  const desktop = (globalThis as { daexDesktop?: { setTheme?: (value: ThemeState) => Promise<void> } }).daexDesktop;
  void desktop?.setTheme?.(state)?.catch(() => {});
}

applyTheme(theme);

function setMobileSidebarOpen(open: boolean): void {
  if (!shell || shell.classList.contains('is-mobile-open') === open) return;
  shell.classList.toggle('is-mobile-open', open);
  scrim?.classList.toggle('is-open', open);
  sidebarToggle?.setAttribute('aria-expanded', String(open));
  if (workspace) workspace.inert = open;
  if (open) sidebarClose?.focus();
  else if (mobileSidebar.matches) sidebarToggle?.focus();
}

sidebarToggle?.addEventListener('click', () => setMobileSidebarOpen(true));
sidebarClose?.addEventListener('click', () => setMobileSidebarOpen(false));
scrim?.addEventListener('click', () => setMobileSidebarOpen(false));
sidebarElement?.addEventListener('keydown', (event) => {
  if (!shell?.classList.contains('is-mobile-open')) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    setMobileSidebarOpen(false);
    return;
  }
  if (sidebarElement) keepTabInside(event, sidebarElement);
});
function keepTabInside(event: KeyboardEvent, container: HTMLElement): void {
  if (event.key !== 'Tab') return;
  const items = [...container.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea')]
    .filter((item) => !item.matches(':disabled') && item.tabIndex >= 0)
    .filter((item) => item.getClientRects().length);
  const first = items[0];
  const last = items.at(-1);
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first?.focus();
  }
}
sidebarElement?.addEventListener('click', (event) => {
  if ((event.target as HTMLElement).closest('a[href^="#/"]')) setMobileSidebarOpen(false);
});
window.addEventListener('hashchange', () => setMobileSidebarOpen(false));
mobileSidebar.addEventListener('change', () => setMobileSidebarOpen(false));

const SIDEBAR_MINI_KEY = 'daex.sidebar.mini';
let sidebarManualMini = (() => {
  try { return localStorage.getItem(SIDEBAR_MINI_KEY) === '1'; } catch { return false; }
})();
let autoMiniExpanded = false;
let sidebarHoverTimer: ReturnType<typeof setTimeout> | null = null;
const sidebarCollapseBtn = document.querySelector<HTMLButtonElement>('#sidebar-collapse-btn');

function setSidebarHoverExpanded(expanded: boolean): void {
  if (sidebarHoverTimer) {
    clearTimeout(sidebarHoverTimer);
    sidebarHoverTimer = null;
  }
  shell?.classList.toggle('is-sidebar-hover', expanded && Boolean(shell?.classList.contains('is-sidebar-mini')));
}

function isAutoMiniSidebarHash(hash: string): boolean {
  return (
    hash.startsWith('#/chat') ||
    hash === '#/studio' ||
    hash.startsWith('#/studio?') ||
    hash.startsWith('#/studio/')
  );
}

function syncSidebarMiniMode(): void {
  const autoMini = isAutoMiniSidebarHash(location.hash);
  if (!autoMini) autoMiniExpanded = false;
  const mini = autoMini ? !autoMiniExpanded : sidebarManualMini;
  shell?.classList.toggle('is-sidebar-mini', mini);
  if (!mini) setSidebarHoverExpanded(false);
  sidebarCollapseBtn?.setAttribute('aria-pressed', String(mini));
  sidebarCollapseBtn?.setAttribute('title', mini ? '展开左侧导航' : '折叠左侧导航');
}

sidebarElement?.addEventListener('mouseenter', () => {
  if (!shell?.classList.contains('is-sidebar-mini') || mobileSidebar.matches) return;
  setSidebarHoverExpanded(true);
});

sidebarElement?.addEventListener('mouseleave', () => {
  if (!shell?.classList.contains('is-sidebar-hover')) return;
  if (sidebarHoverTimer) clearTimeout(sidebarHoverTimer);
  sidebarHoverTimer = setTimeout(() => {
    sidebarHoverTimer = null;
    shell?.classList.remove('is-sidebar-hover');
  }, 140);
});

sidebarElement?.addEventListener('click', (event) => {
  if ((event.target as HTMLElement).closest('a[href^="#/"]')) {
    setSidebarHoverExpanded(false);
  }
});

sidebarCollapseBtn?.addEventListener('click', () => {
  const autoMini = isAutoMiniSidebarHash(location.hash);
  if (autoMini) {
    autoMiniExpanded = !autoMiniExpanded;
  } else {
    sidebarManualMini = !sidebarManualMini;
    try { localStorage.setItem(SIDEBAR_MINI_KEY, sidebarManualMini ? '1' : '0'); } catch { /* ignore */ }
  }
  setSidebarHoverExpanded(false);
  syncSidebarMiniMode();
});
window.addEventListener('hashchange', () => {
  setSidebarHoverExpanded(false);
  syncSidebarMiniMode();
});
syncSidebarMiniMode();

document.querySelector('#theme-toggle')?.addEventListener('click', () => {
  applyTheme(toggleTheme(theme));
});

for (const tab of document.querySelectorAll<HTMLElement>('.tab')) {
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
      setTimeout(() => document.querySelector<HTMLElement>('[data-testid="toggle-board"]')?.click(), 30);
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
configureWorkflowStatesApi(
  createApiClient({ bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY) }),
);

interface IssueDefaults {
  projectId?: string | null;
  milestoneId?: string | null;
  teamId?: string | null;
}

/** TAN-11012：项目详情/URL 查询参数带入建单上下文，模板预填时由服务端合并。 */
function currentProjectContext(): IssueTemplateProjectContext {
  const hashQuery = location.hash.includes('?') ? location.hash.slice(location.hash.indexOf('?') + 1) : '';
  const query = new URLSearchParams(
    `${location.search.replace(/^\?/, '')}${hashQuery ? `&${hashQuery}` : ''}`,
  );
  const projectMatch = /^#\/project\/([^/?]+)/.exec(location.hash);
  const projectId = query.get('projectId') ?? (projectMatch?.[1] ? decodeURIComponent(projectMatch[1]) : null);
  const teamId = query.get('teamId');
  return {
    ...(projectId ? { projectId } : {}),
    ...(teamId ? { teamId } : {}),
  };
}

function quickCreateTeam(): string | null {
  const { effective } = currentScope();
  return effective.teamId ?? loadedTeams[0]?.id ?? null;
}

function openCreateIssueDialog(context: IssueTemplateProjectContext & IssueDefaults = {}): void {
  if (document.querySelector('#create-issue-dialog')) return;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let templateController: IssueTemplateController | null = null;
  let unwatchAgents: (() => void) | undefined;
  const overlay = document.createElement('div');
  overlay.id = 'create-issue-dialog';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', '新建事项');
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
          <button type="button" class="create-issue-dialog__expand" title="展开" aria-label="展开" aria-expanded="false">⤢</button>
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
  const close = (): void => {
    unwatchAgents?.();
    overlay.remove();
    if (opener?.isConnected) opener.focus();
  };
  overlay.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else {
      keepTabInside(event, overlay);
    }
  });
  const expand = overlay.querySelector<HTMLButtonElement>('.create-issue-dialog__expand');
  expand?.addEventListener('click', () => {
    const expanded = overlay.classList.toggle('is-expanded');
    expand.setAttribute('aria-expanded', String(expanded));
    expand.title = expanded ? '收起' : '展开';
    expand.setAttribute('aria-label', expand.title);
  });
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay || (event.target as HTMLElement).hasAttribute('data-close')) close();
  });
  overlay.querySelector<HTMLInputElement>('input[name="title"]')?.focus();
  overlay.querySelector('[data-create-team]')?.addEventListener('click', () => openCreateTeamDialog());
  overlay.querySelector('[data-toggle-labels]')?.addEventListener('click', () => {
    const labels = overlay.querySelector<HTMLElement>('.create-issue-dialog__labels');
    if (labels) labels.hidden = !labels.hidden;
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
        .get<{ items: Array<{ id: string; name: string; key: string }> }>('/api/teams')
        .catch(() => ({ items: [] }));
      // 默认团队 = 当前页面范围 > 上次切换 > 第一个团队；只在团队确实存在时采用。
      const preferred = context.teamId ?? readCurrentTeam(localStorage);
      const teamId = preferred && teams.items?.some((item) => item.id === preferred)
        ? preferred
        : teams.items?.[0]?.id ?? null;
      if (teamId && !readCurrentTeam(localStorage)) {
        localStorage.setItem('daex.currentTeamId', teamId);
      }
      if (!teamId) {
        const error = overlay.querySelector<HTMLElement>('.create-issue-error');
        if (error) error.textContent = '还没有团队，请点击“+ 新建团队”创建';
        return;
      }
      const teamSelect = overlay.querySelector<HTMLSelectElement>('select[name="teamId"]');
      const stateSelect = overlay.querySelector<HTMLSelectElement>('select[name="state"]');
      for (const item of teams.items ?? []) teamSelect?.add(new Option(item.name, item.id));
      if (teamSelect) teamSelect.value = teamId;
      const teamKey = teams.items?.find((item) => item.id === teamId)?.key;
      const teamBadge = overlay.querySelector<HTMLElement>('[data-team-key]');
      if (teamBadge && teamKey) teamBadge.textContent = teamKey;
      /** 状态下拉取所选团队的有效配置；失败时退回内置六态，保证离线可用。 */
      const fillStates = async (id: string): Promise<void> => {
        if (!stateSelect) return;
        try {
          const result = await teamsClient.get<{
            items: Array<{ key: string; name: string; isActive: boolean; isDefault: boolean }>;
          }>(`/api/teams/${encodeURIComponent(id)}/workflow-states`);
          const active = result.items.filter((item) => item.isActive);
          const options = active.length
            ? active.map((item) => new Option(item.name, item.key))
            : [new Option('待办', 'todo'), new Option('进行中', 'in_progress'), new Option('已完成', 'done')];
          stateSelect.replaceChildren(...options);
          const initial = active.find((item) => item.isDefault) ?? active[0];
          if (initial) stateSelect.value = initial.key;
          else stateSelect.value = 'todo';
        } catch {
          stateSelect.replaceChildren(
            new Option('待办', 'todo'),
            new Option('进行中', 'in_progress'),
            new Option('已完成', 'done'),
          );
        }
      };
      await fillStates(teamId);
      teamSelect?.addEventListener('change', () => {
        const selected = teams.items?.find((item) => item.id === teamSelect.value);
        if (teamBadge && selected) teamBadge.textContent = selected.key;
        if (teamSelect.value) {
          void fillStates(teamSelect.value);
          void templateController?.setTeam(teamSelect.value);
        }
      });
      (overlay as HTMLElement & { teamId?: string }).teamId = teamId;
      let labelError = '';
      const [projects, labels] = await Promise.all([
        client.get<Array<{ id: string; name: string }>>('/api/projects').catch(() => []),
        // 云端登录态必须带真实团队上下文；桌面静态令牌由客户端注入且无需团队头。
        client
          .get<{ items: Array<{ id: string; name: string; color: string }> }>('/api/labels', {
            headers: labelTeamHeaders(teamId),
          })
          .catch((error: unknown) => {
            labelError = error instanceof Error ? error.message : '标签加载失败';
            return { items: [] };
          }),
      ]);
      const assignee = overlay.querySelector<HTMLSelectElement>('select[name="assignee"]');
      if (assignee && overlay.isConnected) {
        let request: AbortController | undefined;
        const refreshAgents = () => {
          request?.abort();
          const controller = request = new AbortController();
          const targetTeam = teamSelect?.value || teamId;
          void loadIssueAgents(
            createSessionApiClient(targetTeam, { onError: () => {} }), controller.signal, targetTeam,
          ).then((items) => {
            if (controller.signal.aborted || !overlay.isConnected) return;
            const selected = assignee.value;
            assignee.replaceChildren(new Option('未指派', ''), ...items.filter(({ enabled }) => enabled)
              .map(({ id, name }) => new Option(name, id)));
            if (items.some(({ id, enabled }) => id === selected && enabled)) assignee.value = selected;
          }).catch(() => {});
        };
        refreshAgents();
        const unwatch = watchAgentRegistry(refreshAgents);
        unwatchAgents = () => { request?.abort(); unwatch(); };
        teamSelect?.addEventListener('change', refreshAgents);
      }
      const project = overlay.querySelector<HTMLSelectElement>('select[name="project"]');
      for (const item of projects) project?.add(new Option(item.name, item.id));
      if (context.projectId && project && !Array.from(project.options).some((option) => option.value === context.projectId)) {
        project.add(new Option('当前项目', context.projectId));
      }
      // TAN-11019：里程碑选项只来自所选项目，避免跨项目引用。
      const milestoneSelect = overlay.querySelector<HTMLSelectElement>('select[name="milestone"]');
      const loadMilestones = async (projectId: string, preferred?: string): Promise<void> => {
        if (!milestoneSelect) return;
        milestoneSelect.replaceChildren(new Option('无里程碑', ''));
        if (!projectId) return;
        try {
          const detail = await client.get<{ milestones?: Array<{ id: string; name: string }> }>(
            `/api/projects/${encodeURIComponent(projectId)}`,
          );
          for (const milestone of detail.milestones ?? []) {
            milestoneSelect.add(new Option(milestone.name, milestone.id));
          }
          if (preferred) milestoneSelect.value = preferred;
        } catch {
          const error = overlay.querySelector<HTMLElement>('.create-issue-error');
          if (error) error.textContent = '里程碑加载失败，请重新选择项目';
        }
      };
      project?.addEventListener('change', () => { void loadMilestones(project.value); });
      if (context.projectId && project) project.value = context.projectId;
      if (project?.value) void loadMilestones(project.value, context.milestoneId ?? undefined);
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
        const error = overlay.querySelector<HTMLElement>('.create-issue-error');
        if (error) error.textContent = `标签加载失败：${labelError}`;
      }
      // TAN-11012：模板控件在基础字段选项就绪后初始化；加载失败不影响普通建单。
      const form = overlay.querySelector('form');
      if (form) {
        try {
          const { createIssueTemplateController } = await import(
            './features/issue-templates/create-dialog.ts'
          );
          if (!overlay.isConnected) return;
          templateController = createIssueTemplateController({
            overlay,
            form,
            projectContext: { ...context, teamId },
          });
          await templateController.initialize(teamId);
        } catch {
          // 模板 chunk 加载失败不阻塞普通建单流程。
        }
      }
    } catch {
      const error = overlay.querySelector<HTMLElement>('.create-issue-error');
      if (error) error.textContent = '加载团队/项目失败，请稍后重试';
    }
  })();

  overlay.querySelector('form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const title = (form.elements.namedItem('title') as HTMLInputElement).value.trim();
    let description = (form.elements.namedItem('description') as HTMLTextAreaElement).value.trim();
    const state = (form.elements.namedItem('state') as HTMLSelectElement).value;
    const priority = (form.elements.namedItem('priority') as HTMLSelectElement).value;
    const assignee = (form.elements.namedItem('assignee') as HTMLSelectElement).value;
    const projectId = (form.elements.namedItem('project') as HTMLSelectElement).value;
    const milestoneId = (form.elements.namedItem('milestone') as HTMLSelectElement | null)?.value ?? '';
    const labelIds = [...form.querySelectorAll<HTMLInputElement>('input[name="labels"]:checked')].map((item) => item.value);
    const teamId = (form.elements.namedItem('teamId') as HTMLSelectElement).value;
    const error = overlay.querySelector<HTMLElement>('.create-issue-error');
    if (!title) { if (error) error.textContent = '请填写事项标题'; return; }
    if (!teamId) { if (error) error.textContent = '请先选择团队'; return; }
    // 模板校验失败时阻止提交；无模板或模板 API 不可用时沿用普通建单描述。
    const templateSubmission = await templateController?.prepareSubmission();
    if (templateSubmission && !templateSubmission.ok) {
      if (error) error.textContent = templateSubmission.error;
      return;
    }
    if (templateSubmission?.ok) description = templateSubmission.description;
    if (error) error.textContent = '创建中…';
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
      }, {
        // 登录态写路径的统一 ACL 要求显式当前团队，和新建项目对话框保持一致。
        headers: { 'x-daex-team': teamId },
      });
      close();
      route();
    } catch (cause) {
      if (error) {
        error.textContent =
          cause instanceof Error && /401|登录|JWT/i.test(cause.message)
            ? '需要先登录后才能创建事项'
            : cause instanceof Error ? cause.message : '创建事项失败';
      }
    }
  });
}

function openCreateProjectDialog(): void {
  if (document.querySelector('#create-project-dialog')) return;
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
        <label>开始<input type="date" name="startAt" /></label>
        <label>目标<input type="date" name="targetAt" /></label>
        <label>主团队<select name="primaryTeamId" aria-label="主团队"></select></label>
        <button type="button" class="create-project-chip create-project-checklist-add" title="添加项目概览待办项">+ 待办清单</button>
        <span class="create-project-chip is-disabled" title="项目 API 暂无依赖项字段">依赖项 · 暂不支持</span>
      </div>
      <div class="create-project-dialog__selections">
        <label>参与团队<select name="teamIds" multiple size="3" aria-label="参与团队"></select></label>
        <label>项目成员<select name="memberIds" multiple size="3" aria-label="项目成员"></select></label>
        <label>项目标签<select name="labelIds" multiple size="3" aria-label="项目标签"></select></label>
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
  const close = (): void => overlay.remove();
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay || (event.target as HTMLElement).hasAttribute('data-close')) close();
  });
  overlay.querySelector<HTMLInputElement>('input[name="name"]')?.focus();

  const teamId = readCurrentTeam(localStorage);
  const teamSelect = overlay.querySelector<HTMLSelectElement>('select[name="teamIds"]');
  const primarySelect = overlay.querySelector<HTMLSelectElement>('select[name="primaryTeamId"]');
  const leadSelect = overlay.querySelector<HTMLSelectElement>('select[name="leadId"]');
  const memberSelect = overlay.querySelector<HTMLSelectElement>('select[name="memberIds"]');
  const loadError = overlay.querySelector<HTMLElement>('.create-project-error');
  // TAN-11014：负责人与项目成员共用候选逻辑；快速切换团队时丢弃上一轮迟到响应。
  const refreshMemberCandidates = createCandidateRefresher({
    prepare: () => {
      const previous = {
        leadId: leadSelect?.value ?? '',
        memberIds: memberSelect
          ? Array.from(memberSelect.selectedOptions).map((option) => option.value)
          : [],
      };
      if (leadSelect) leadSelect.innerHTML = '<option value="">未指定</option>';
      if (memberSelect) memberSelect.innerHTML = '';
      return previous;
    },
    apply: (candidates, previous) => {
      const previousMembers = new Set(previous.memberIds);
      for (const candidate of candidates) {
        leadSelect?.add(new Option(candidate.name, candidate.userId, false, candidate.userId === previous.leadId));
        memberSelect?.add(
          new Option(candidate.name, candidate.userId, false, previousMembers.has(candidate.userId)),
        );
      }
    },
    fail: () => {
      if (loadError) loadError.textContent = '项目成员候选加载失败，请检查团队权限后重试';
    },
  });
  const refreshForSelectedTeams = (): void => {
    const selectedTeams = teamSelect
      ? Array.from(teamSelect.selectedOptions).map((option) => option.value)
      : teamId ? [teamId] : [];
    refreshMemberCandidates(selectedTeams);
  };
  // TAN-11013：创建时即可配置参与团队与主团队，选项来自真实团队列表。
  void createApiClient({
    bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
    onError: () => {},
  }).get<{ items?: Array<{ id: string; name: string }> }>('/api/teams')
    .then((body) => {
      for (const item of body.items ?? []) {
        teamSelect?.add(new Option(item.name, item.id, false, item.id === teamId));
        primarySelect?.add(new Option(item.name, item.id, false, item.id === teamId));
      }
      refreshForSelectedTeams();
    })
    .catch(() => {
      if (loadError) loadError.textContent = '团队列表加载失败，请刷新后重试';
    });
  // TAN-11015：创建时选择项目标签；团队标签按当前所选参与团队过滤（工作区标签始终可选）。
  const labelSelect = overlay.querySelector<HTMLSelectElement>('select[name="labelIds"]');
  const renderLabelOptions = (labels: Array<{ id: string; name: string; teamId: string | null }>): void => {
    if (!labelSelect) return;
    const selected = new Set(Array.from(labelSelect.selectedOptions).map((option) => option.value));
    const teams = new Set(Array.from(teamSelect?.selectedOptions ?? []).map((option) => option.value));
    labelSelect.innerHTML = '';
    for (const label of labels) {
      if (label.teamId && !teams.has(label.teamId)) continue;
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
    void createApiClient({ onError: () => {} })
      .get<{ items?: Array<{ userId?: string; id?: string; name?: string }> }>(
        '/api/teams/' + encodeURIComponent(teamId) + '/members',
      )
      .then((body) => {
        const select = overlay.querySelector<HTMLSelectElement>('select[name="leadId"]');
        for (const item of body.items ?? []) {
          const id = item.userId ?? item.id;
          if (id && item.name) select?.add(new Option(item.name, id));
        }
      })
      .catch(() => undefined);
  }
  teamSelect?.addEventListener('change', refreshForSelectedTeams);

  const milestoneFields = overlay.querySelector<HTMLElement>('.create-project-milestone-fields');
  overlay.querySelector('.create-project-milestone-add')?.addEventListener('click', () => {
    if (!milestoneFields) return;
    const row = document.createElement('div');
    row.className = 'create-project-milestone-field';
    row.innerHTML = '<input name="milestoneName" maxlength="120" placeholder="里程碑名称" /><input name="milestoneTargetAt" type="date" aria-label="里程碑目标日期" /><button type="button" aria-label="移除里程碑">×</button>';
    row.querySelector('button')?.addEventListener('click', () => row.remove());
    milestoneFields.append(row);
    row.querySelector<HTMLInputElement>('input[name="milestoneName"]')?.focus();
  });

  // TAN-11017：创建弹窗的待办清单真正落库为项目概览清单项（不是正式事项）。
  const checklistFields = overlay.querySelector<HTMLElement>('.create-project-checklist-fields');
  overlay.querySelector('.create-project-checklist-add')?.addEventListener('click', () => {
    if (!checklistFields) return;
    const row = document.createElement('div');
    row.className = 'create-project-checklist-field';
    row.innerHTML = '<input name="checklistTitle" maxlength="300" placeholder="待办项，例如：补齐验收用例" aria-label="待办项内容" /><button type="button" aria-label="移除待办项">×</button>';
    row.querySelector('button')?.addEventListener('click', () => row.remove());
    checklistFields.append(row);
    row.querySelector<HTMLInputElement>('input[name="checklistTitle"]')?.focus();
  });

  let createdProjectId: string | null = null;
  const createdMilestoneRows = new WeakSet<HTMLElement>();
  const createdChecklistRows = new WeakSet<HTMLElement>();
  overlay.querySelector('form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const name = (form.elements.namedItem('name') as HTMLInputElement).value.trim();
    const summary = (form.elements.namedItem('summary') as HTMLInputElement).value.trim();
    const description = (form.elements.namedItem('description') as HTMLTextAreaElement).value.trim();
    const priority = (form.elements.namedItem('priority') as HTMLSelectElement).value;
    const leadId = (form.elements.namedItem('leadId') as HTMLSelectElement).value;
    const memberIds = Array.from(
      (form.elements.namedItem('memberIds') as HTMLSelectElement).selectedOptions,
    ).map((option) => option.value);
    const startAt = (form.elements.namedItem('startAt') as HTMLInputElement).value;
    const targetAt = (form.elements.namedItem('targetAt') as HTMLInputElement).value;
    const selectedTeams = Array.from(
      (form.elements.namedItem('teamIds') as HTMLSelectElement).selectedOptions,
    ).map((option) => option.value);
    const primaryTeamId =
      (form.elements.namedItem('primaryTeamId') as HTMLSelectElement).value ||
      selectedTeams[0] ||
      teamId;
    const selectedLabels = Array.from(
      (form.elements.namedItem('labelIds') as HTMLSelectElement).selectedOptions,
    ).map((option) => option.value);
    const milestoneRows = Array.from(form.querySelectorAll<HTMLElement>('.create-project-milestone-field')).map((row) => ({
      row,
      name: row.querySelector<HTMLInputElement>('input[name="milestoneName"]')?.value.trim() ?? '',
      targetAt: row.querySelector<HTMLInputElement>('input[name="milestoneTargetAt"]')?.value ?? '',
    }));
    const parsedMilestones = normalizeMilestoneDrafts(
      milestoneRows.map((milestone) => ({ name: milestone.name, targetAt: milestone.targetAt })),
    );
    const checklistRows = Array.from(form.querySelectorAll<HTMLElement>('.create-project-checklist-field')).map((row) => ({
      row,
      title: row.querySelector<HTMLInputElement>('input[name="checklistTitle"]')?.value.trim() ?? '',
    }));
    const checklistItems = checklistRows.filter((item) => item.title);
    const error = overlay.querySelector<HTMLElement>('.create-project-error');
    if (!name) { if (error) error.textContent = '请填写项目名称'; return; }
    if (!teamId) { if (error) error.textContent = '请先选择团队'; return; }
    if (parsedMilestones.error) {
      if (error) error.textContent = parsedMilestones.error;
      return;
    }
    if (parsedMilestones.milestones.length !== milestoneRows.length) {
      if (error) error.textContent = '里程碑输入无效，请检查后重试';
      return;
    }
    if (checklistRows.some((item) => !item.title)) {
      if (error) error.textContent = '请填写已添加的待办项，或移除空白行';
      return;
    }
    const milestoneDrafts = milestoneRows.map((entry, index) => ({
      row: entry.row,
      draft: parsedMilestones.milestones[index]!,
    }));
    if (error) error.textContent = '创建中…';
    const submitButton = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submitButton) { submitButton.disabled = true; submitButton.textContent = '创建中…'; }
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const slug = base || 'project-' + Date.now().toString(36);
    try {
      const projectApi = createApiClient({
        bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
        onError: () => {},
      });
      const projectJustCreated = !createdProjectId;
      const project = createdProjectId ? { id: createdProjectId } : await projectApi.post<{ id: string }>('/api/projects', {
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
        if (createdMilestoneRows.has(milestone.row)) continue;
        try {
          await projectApi.post(`/api/projects/${encodeURIComponent(project.id)}/milestones`, milestone.draft, {
            headers: { 'x-daex-team': teamId },
          });
          createdMilestoneRows.add(milestone.row);
          milestone.row.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button').forEach((control) => {
            control.disabled = true;
          });
        } catch (cause) {
          throw new Error(`项目已创建，但里程碑“${milestone.draft.name}”创建失败：${milestoneErrorText(cause, '请重试')}`);
        }
      }
      // TAN-11017：逐条写入概览清单项；已成功的行做标记，重试时不会重复创建。
      for (const item of checklistItems) {
        if (createdChecklistRows.has(item.row)) continue;
        try {
          await projectApi.post(`/api/projects/${encodeURIComponent(project.id)}/checklist`, {
            title: item.title,
          }, {
            headers: { 'x-daex-team': teamId },
          });
          createdChecklistRows.add(item.row);
          item.row.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button').forEach((control) => {
            control.disabled = true;
          });
        } catch (cause) {
          throw new Error(`项目已创建，但待办项“${item.title}”保存失败：${cause instanceof Error ? cause.message : '请重试'}`);
        }
      }
      close();
      location.hash = '#/projects';
      route();
    } catch (cause) {
      if (error) error.textContent = cause instanceof Error ? cause.message : '创建项目失败';
      if (submitButton) { submitButton.disabled = false; submitButton.textContent = createdProjectId ? '重试未完成步骤' : '创建项目'; }
    }
  });
}

function workspaceTeamsApi() {
  const token = defaultToken();
  return createTeamsApi(createSessionClient({
    storage: createSharedTokenStorage(),
    ...(token ? { headers: { 'x-daex-token': token } } : {}),
  }));
}

function openCreateTeamDialog(): void {
  showTeamDialog({
    save: async (input) => {
      const created = await workspaceTeamsApi().createTeam(input);
      writeCurrentTeam(localStorage, created.id);
      teamListReady = true;
      setWorkspaceTeams([...loadedTeams, { ...created, role: 'owner' }]);
      document.querySelector('#create-issue-dialog')?.remove();
      window.dispatchEvent(new CustomEvent(TEAM_CHANGED_EVENT));
    },
  });
}

function showSidebarTeamMenu(trigger: HTMLElement, point?: { x: number; y: number }): void {
  const team = loadedTeams.find((item) => item.id === trigger.dataset['teamMenuId']);
  if (!team) return;
  const canRename = canManage(team.role, 'settings.update');
  const canInvite = canManage(team.role, 'member.invite');
  const canDelete = team.role === 'owner';
  if (!canRename && !canInvite && !canDelete) return;
  document.getElementById('sidebar-team-menu')?.remove();
  const menu = document.createElement('div');
  menu.id = 'sidebar-team-menu';
  menu.className = 'sidebar-team-context-menu';
  menu.popover = 'auto';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', team.name);
  const rename = document.createElement('button');
  rename.type = 'button';
  rename.setAttribute('role', 'menuitem');
  rename.textContent = '改名';
  const restoreFocus = () => trigger.focus({ preventScroll: true });
  rename.addEventListener('click', () => {
    menu.remove();
    restoreFocus();
    showTeamDialog({
      currentName: team.name,
      save: async ({ name }) => {
        const renamed = await workspaceTeamsApi().renameTeam(team.id, name);
        setWorkspaceTeams(loadedTeams.map((item) => item.id === renamed.id ? { ...item, name: renamed.name } : item));
        requestAnimationFrame(() =>
          document.querySelector<HTMLElement>(`[data-team-menu-id="${CSS.escape(team.id)}"]`)
            ?.focus({ preventScroll: true }),
        );
      },
    });
  });
  menu.addEventListener('toggle', (event) => {
    if (event.newState === 'closed') menu.remove();
  });
  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      menu.remove();
      restoreFocus();
      event.preventDefault();
    }
  });
  if (canInvite) {
    const invite = document.createElement('button');
    invite.type = 'button';
    invite.setAttribute('role', 'menuitem');
    invite.textContent = '添加成员';
    invite.addEventListener('click', () => {
      menu.remove();
      location.hash = `#/teams/settings?teamId=${encodeURIComponent(team.id)}&section=invite`;
    });
    menu.append(invite);
  }
  if (canRename) menu.append(rename);
  if (canDelete) {
    const del = document.createElement('button');
    del.type = 'button';
    del.setAttribute('role', 'menuitem');
    del.textContent = '删除团队';
    del.style.color = 'var(--danger, #e5484d)';
    del.addEventListener('click', () => {
      menu.remove();
      restoreFocus();
      if (!window.confirm(`确定要删除团队「${team.name}」吗？该团队下的事项和配置将一并删除，且无法恢复。`)) return;
      void workspaceTeamsApi().deleteTeam(team.id).then(() => {
        const remaining = loadedTeams.filter((item) => item.id !== team.id);
        setWorkspaceTeams(remaining);
        if (readCurrentTeam(localStorage) === team.id || location.hash.includes(encodeURIComponent(team.id)) || location.hash.includes(team.id)) {
          const next = remaining[0];
          if (next) {
            writeCurrentTeam(localStorage, next.id);
            notifyTeamChanged(window, next.id);
            location.hash = `#/teams/${encodeURIComponent(next.id)}/home`;
          } else {
            writeCurrentTeam(localStorage, null);
            notifyTeamChanged(window, null);
            location.hash = '#/my-issues';
          }
        }
      }).catch((err: unknown) => {
        window.alert(err instanceof Error ? err.message : '删除团队失败');
      });
    });
    menu.append(del);
  }
  document.body.append(menu);
  menu.showPopover();
  const rect = trigger.getBoundingClientRect();
  const x = point?.x ?? rect.left;
  const y = point?.y ?? rect.bottom;
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4))}px`;
  menu.querySelector('button')?.focus({ preventScroll: true });
}

document.querySelector('#create-btn')?.addEventListener('click', () => {
  const teamId = quickCreateTeam();
  openCreateIssueDialog({ ...currentProjectContext(), ...(teamId ? { teamId } : {}) });
});
window.addEventListener('daex:new-issue', (event) => {
  const detail = (event as CustomEvent<(IssueTemplateProjectContext & IssueDefaults) | undefined>).detail;
  const teamId = detail?.teamId ?? quickCreateTeam();
  openCreateIssueDialog({
    ...currentProjectContext(),
    ...(detail ?? {}),
    ...(teamId ? { teamId } : {}),
  });
});
document.addEventListener('click', (event) => {
  const target = event.target as HTMLElement | null;
  const button = target?.closest<HTMLElement>('.projects-new');
  if (button) {
    event.preventDefault();
    // 项目列表的按钮是「新建项目」，项目详情的是「新建事项」。
    if ((button.textContent ?? '').includes('新建事项')) {
      openCreateIssueDialog({
        ...currentProjectContext(),
        ...(button.dataset['projectId'] ? { projectId: button.dataset['projectId'] } : {}),
        ...(button.dataset['milestoneId'] ? { milestoneId: button.dataset['milestoneId'] } : {}),
        ...(readCurrentTeam(localStorage) ? { teamId: readCurrentTeam(localStorage)! } : {}),
      });
    } else openCreateProjectDialog();
  }
});

function mountIssues(): void {
  const host = document.querySelector<HTMLElement>('#issue-list');
  if (!host) return;
  mountedIssues?.unmount();
  const hashQuery = location.hash.includes('?') ? location.hash.slice(location.hash.indexOf('?') + 1) : '';
  const query = new URLSearchParams(`${location.search.replace(/^\?/, '')}${hashQuery ? `&${hashQuery}` : ''}`);
  const teamId = query.get('teamId') ?? readCurrentTeam(localStorage);
  mountedIssues = mountIssuesRoute(host, { initialSearch: location.search, teamId });
}

/**
 * 侧栏选中态按「范围 + 入口」判定：工作区「项目」与团队「项目」是两个入口，
 * 同一时刻只有一个高亮；不在范围表里的静态入口（设置/运行等）退回 href 精确匹配。
 */
function syncNavActive(): void {
  const { route, effective } = currentScope();
  const target = activeNav(route.page, effective.scope === 'team' ? effective.teamId : null);
  const hashPath = (location.hash || '#/').split('?')[0] ?? '';
  document.querySelectorAll<HTMLAnchorElement>('.sidebar a.nav-item').forEach((link) => {
    const scope = link.dataset['navScope'];
    const key = link.dataset['navKey'];
    let active: boolean;
    if (scope && key) {
      active = scope === target.scope && key === target.key;
    } else if (scope) {
      // 有范围但没有可判定入口（如「路线图」复用项目列表）：不参与高亮，避免重复选中。
      active = false;
    } else {
      const hrefPath = (link.getAttribute('href') ?? '').split('?')[0] ?? '';
      active = (Boolean(hrefPath) && hrefPath === hashPath && hashPath !== '#/projects' && hashPath !== '#/issues')
        || (hrefPath === '#/studio' && (route.path === '/studio' || route.path.startsWith('/studio/')))
        || (hrefPath === '#/initiatives' && route.path.startsWith('/initiative/'))
        || (hrefPath === '#/runs' && /^\/runs?\//.test(route.path));
    }
    link.classList.toggle('is-active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  syncNavSmartIssuesIndicator();
}

function settingsNavHtml(
  active: 'providers' | 'account-relay' | 'appearance' | 'usage' | 'connection' | 'workspace' | 'updates' | 'devices' | 'sync' | 'language',
): string {
  const tabs: Array<{ key: typeof active; label: string; href: string }> = [
    { key: 'providers', label: '模型与密钥', href: '#/settings/providers' },
    { key: 'account-relay', label: '账号接力', href: '#/settings/account-relay' },
    { key: 'appearance', label: '界面与预览', href: '#/settings/appearance' },
    { key: 'language', label: '语言 / Language', href: '#/settings/language' },
    { key: 'usage', label: '用量与成本', href: '#/settings/usage' },
    { key: 'connection', label: 'MCP 连接', href: '#/settings/connection' },
    { key: 'sync', label: '云端同步', href: '#/settings/sync' },
    { key: 'updates', label: '检查更新', href: '#/settings/updates' },
    { key: 'devices', label: '设备', href: '#/settings/devices' },
  ];
  return `<nav class="settings-subnav" aria-label="设置分类">${tabs
    .map((t) => `<a class="settings-subnav__tab${t.key === active ? ' is-active' : ''}" href="${t.href}">${t.label}</a>`)
    .join('')}</nav>`;
}

/* ---------------- 顶栏登录/头像入口 ----------------
 * 未登录：显示「登录」按钮，点击跳转 #/login。
 * 已登录：显示用户头像，点击展开账户菜单（含退出登录）。
 * 登录态以 ACCESS_TOKEN_KEY 为准（与首启判断、会话客户端一致）。
 */
let authLoadedToken = '';
let authLoadedUser: { name: string; email: string } | null = null;

function authIsLoggedIn(): boolean {
  try {
    return Boolean(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY));
  } catch {
    return false;
  }
}

function authInitial(name: string, email: string): string {
  const source = (name || email || '?').trim();
  return source ? source.slice(0, 1).toUpperCase() : '?';
}

function authEscape(value: string): string {
  return value.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] ?? c),
  );
}

function closeAuthMenu(): void {
  document.querySelector('#auth-menu')?.remove();
}

const agentConnectWatcher = createAgentConnectWatcher({
  getScopeKey: () => `${authLoadedUser?.email ?? 'local'}:${readCurrentTeam(localStorage) ?? ''}`,
});

function renderAuthSlot(): void {
  const slot = document.querySelector<HTMLElement>('#auth-slot');
  if (!slot) return;

  if (!authIsLoggedIn()) {
    authLoadedUser = null;
    authLoadedToken = '';
    stopInboxLive();
    agentConnectWatcher.stop();
    void refreshInboxBadge();
    slot.innerHTML = '<button class="auth-login-btn" id="auth-login-btn" type="button">登录</button>';
    slot.querySelector('#auth-login-btn')?.addEventListener('click', () => {
      location.hash = '#/login';
    });
    return;
  }

  const name = authLoadedUser?.name ?? '';
  const email = authLoadedUser?.email ?? '';
  startInboxLive();
  if (!inAdminSite()) {
    agentConnectWatcher.start();
  }
  void refreshInboxBadge();
  slot.innerHTML = `
    <div class="auth-user">
      <button class="auth-avatar-btn" id="auth-avatar-btn" type="button" aria-label="账户菜单" aria-haspopup="true" aria-expanded="false" title="${authEscape(name || email || '账户')}">
        <span class="auth-avatar">${authEscape(authInitial(name, email))}</span>
      </button>
    </div>`;
  const avatarBtn = slot.querySelector<HTMLButtonElement>('#auth-avatar-btn');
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
      <button class="auth-menu__logout" id="auth-guide-btn" type="button">新手引导</button>
      <button class="auth-menu__logout" id="auth-logout-btn" type="button">退出登录</button>`;
    avatarBtn.parentElement?.appendChild(menu);
    avatarBtn.setAttribute('aria-expanded', 'true');
    menu.querySelector('#auth-guide-btn')?.addEventListener('click', () => {
      closeAuthMenu();
      location.hash = '#/onboarding';
    });
    menu.querySelector('#auth-logout-btn')?.addEventListener('click', () => {
      void (async () => {
        const staticToken = defaultToken();
        const session = createSessionClient({
          storage: createSharedTokenStorage(),
          headers: {
            ...(staticToken ? { 'x-daex-token': staticToken } : {}),
          },
        });
        try { await session.logout(); } catch { /* 网络失败也要清本地会话 */ }
        authLoadedUser = null;
        authLoadedToken = '';
        workspaceLoad++;
        workspaceLoading = false;
        teamListReady = false;
        guideAccount = null;
        setWorkspaceTeams([]);
        writeCurrentTeam(localStorage, null);
        closeAuthMenu();
        location.hash = '#/login';
      })();
    });
  });

  // 异步拉取用户信息，拿到后只更新一次头像与菜单内容。
  const token = createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY) ?? '';
  if (token && token !== authLoadedToken) {
    authLoadedToken = token;
    const staticToken = defaultToken();
    const session = createSessionClient({
      storage: createSharedTokenStorage(),
      headers: {
        ...(staticToken ? { 'x-daex-token': staticToken } : {}),
      },
    });
    void session
      .get<{ user: { name: string; email: string } }>('/api/auth/me')
      .then(({ user }) => {
        if (authLoadedToken !== token) return;
        authLoadedUser = user;
        renderAuthSlot();
      })
      .catch(() => {
        if (authLoadedToken === token) authLoadedToken = '';
      });
  }
}

document.addEventListener('click', (event) => {
  if (!(event.target as HTMLElement)?.closest('.auth-user')) closeAuthMenu();
});

/**
 * 深链接带 teamId 时（分享、历史记录、返回上一层）把它落成当前团队，
 * 否则侧栏团队区块、快捷创建默认团队会与页面数据范围不一致。
 */
function adoptRouteTeam(): void {
  const route = parseRoute(location.hash);
  if (!route.teamId) return;
  if (!loadedTeams.some((team) => team.id === route.teamId)) return;
  if (readCurrentTeam(localStorage) === route.teamId) return;
  writeCurrentTeam(localStorage, route.teamId);
  renderSidebarTeams();
}

/** 上一次路由的 hash：只用于记录应用自己产生的项目返回地址。 */
let lastRouteHash = location.hash || '';

/**
 * 极简 hash 路由：
 * - 其它 → 首页 issue 列表（TAN-9828，React + 虚拟滚动）
 */
let guideAccount: Awaited<ReturnType<typeof loadAccountGuide>> | null = null;
let onboarding: { unmount(): void } | null = null;
let workspaceLoading = false;
let workspaceLoad = 0;

let sessionRefreshedOnLaunch = false;

async function initializeWorkspace(destination?: string, registered = false): Promise<void> {
  const load = ++workspaceLoad;
  workspaceLoading = true;
  const initialHash = location.hash;
  if (!sessionRefreshedOnLaunch && authIsLoggedIn()) {
    sessionRefreshedOnLaunch = true;
    const storage = createSharedTokenStorage();
    const refreshToken = storage.getItem('daex.refreshToken');
    if (refreshToken) {
      const staticToken = defaultToken();
      await fetch('/api/auth/refresh', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(staticToken ? { 'x-daex-token': staticToken } : {}),
        },
        body: JSON.stringify({ refreshToken }),
      })
        .then(async (res) => {
          if (!res.ok) return;
          const data = (await res.json()) as { tokens?: { accessToken?: string; refreshToken?: string } };
          if (data.tokens?.accessToken && data.tokens?.refreshToken) {
            saveTokens(storage, { accessToken: data.tokens.accessToken, refreshToken: data.tokens.refreshToken }, false);
          }
        })
        .catch(() => null);
      if (load !== workspaceLoad) return;
    }
  }
  if (inAdminSite()) {
    workspaceLoading = false;
    teamListReady = false;
    const next = authIsLoggedIn()
      ? (destination ?? (isAdminAllowedHash(location.hash) ? location.hash : ADMIN_HOME_HASH))
      : ADMIN_LOGIN_HASH;
    if (next !== location.hash) location.hash = next;
    else route();
    return;
  }
  const teams = authIsLoggedIn() || Boolean(defaultToken())
    ? await workspaceTeamsApi().listTeams().catch(() => null)
    : null;
  if (load !== workspaceLoad) return;
  let account: typeof guideAccount = null;
  if (authIsLoggedIn() && !inAdminSite()) {
    try { account = await loadAccountGuide(createApiClient({ onError: () => {} }), localStorage); }
    catch { /* The guide route provides a retry if the service is unavailable. */ }
  }
  if (load !== workspaceLoad) return;
  workspaceLoading = false;
  guideAccount = account;
  teamListReady = teams !== null;
  const selected = readCurrentTeam(localStorage);
  const resolvedTeam = teams ? resolveInitialTeam(teams, selected) : selected;
  if (teams && resolvedTeam !== selected) {
    writeCurrentTeam(localStorage, resolvedTeam);
  }
  setWorkspaceTeams(teams ?? []);
  if (location.hash !== initialHash) { route(); return; }
  const state = guideAccount?.state;
  const landing = destination === '#/issues' || ['', '#', '#/', '#/issues'].includes(initialHash);
  const offer = landing && authIsLoggedIn() && !inAdminSite()
    && !state?.completed && !state?.skipped
    && (registered || Boolean(state) || (teamListReady && loadedTeams.length === 0));
  const next = offer ? '#/onboarding' : destination;
  if (next && next !== location.hash) location.hash = next;
  else route();
}

function renderAccountGuide(content: HTMLElement, attempt: RouteAttempt): void {
  if (!authIsLoggedIn()) { location.hash = '#/login'; return; }
  if (onboarding) return;
  mountedIssues?.unmount();
  mountedIssues = null;
  content.replaceChildren();
  if (!guideAccount || !teamListReady) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = teamListReady ? '重新加载新手引导' : '团队列表加载失败，点击重试';
    retry.onclick = () => { retry.disabled = true; void initializeWorkspace(); };
    content.append(retry);
    return;
  }
  const account = guideAccount;
  const host = document.querySelector<HTMLElement>('#onboarding-root-host');
  if (!host) return;
  const progress = account.state;
  if (!progress || progress.completed || progress.skipped || (!loadedTeams.length && progress.step > 0)) {
    saveOnboardingState(account.storage, { ...DEFAULT_STATE, updatedAt: new Date().toISOString() });
  }
  mountLazyRoute(
    attempt,
    host,
    '引导向导',
    () => import('./features/onboarding/mount.ts'),
    ({ mountOnboarding }, target) => {
      onboarding = mountOnboarding(target, {
        force: true,
        storage: account.storage,
        team: () => loadedTeams.find((item) => item.id === readCurrentTeam(localStorage)) ?? loadedTeams[0],
        teams: () => loadedTeams,
        createTeam: openCreateTeamDialog,
        onClose: () => { location.hash = '#/issues'; },
      });
    },
    ['onboarding', 'agents', 'workflow'],
  );
}

function route(): void {
  const attempt = routeAttempts.begin();
  const content = document.querySelector<HTMLElement>('#content');
  if (!content) return;

  const path = location.hash.split('?')[0];
  const invite = path === '#/teams/invite' && inviteTokenFromHash(location.hash);
  if (authIsLoggedIn() && !inAdminSite() && !invite &&
      path !== '#/login' && path !== '#/register' && path !== '#/feedback' && path !== '#/settings/language' && !path?.startsWith('#/admin/')) {
    if (workspaceLoading) return;
    if (teamListReady && !loadedTeams.length && path !== '#/onboarding') {
      location.replace('#/onboarding');
      return;
    }
  }

  // 详情里子事项/关联、桌面 daex://issue/X 会生成旧式 `#/issue/<编号>`；
  // 统一改写为真实存在的 `#/issues?issue=<编号>`，不依赖调用方各自修正。
  const leafMatch = /^#\/issue\/([^/?]+)(?:\?(.*))?$/.exec(location.hash);
  if (leafMatch?.[1]) {
    const params = new URLSearchParams(leafMatch[2] ?? '');
    params.set('issue', decodeURIComponent(leafMatch[1]));
    const next = `#/issues?${params.toString()}`;
    history.replaceState(captureIssueReturn(lastRouteHash, next, history.state), '', location.href);
    lastRouteHash = next;
    location.hash = next;
    return;
  }

  // 项目卡片 → 事项详情时记住原项目范围；返回地址只写 history.state，不从 URL 读取。
  const previousRouteHash = lastRouteHash;
  const nextHash = location.hash || '';
  const nextState = captureIssueReturn(previousRouteHash, nextHash, history.state);
  if (nextState !== history.state) history.replaceState(nextState, '', location.href);
  lastRouteHash = nextHash;
  if (mountedProjectDetail?.syncIssueLayoutFromHistory(previousRouteHash, nextHash)) return;
  // 浏览器后退/关闭详情回到项目时，DOM 会被卸载再挂载；等项目真的渲染出原卡片后恢复焦点。
  if (
    nextHash.startsWith('#/project/')
    && /[?&]issue=/.test(previousRouteHash)
    && pendingIssueFocus()?.sourceHash === nextHash
  ) {
    scheduleIssueFocusRestore(document, nextHash);
  }
  mountedAgentList?.unmount();
  mountedAgentList = null;
  mountedWorkflowPage?.unmount();
  mountedWorkflowPage = null;
  clearProjectDetail();
  adoptRouteTeam();
  // Query-only navigation should not tear down the chat workspace or refetch /api/agents.
  if (mountedChat && (path !== '#/chat' || previousRouteHash === nextHash ||
      mountedChat.team !== readCurrentTeam(localStorage) || !content.querySelector('#chat-page-root'))) {
    mountedChat.root.unmount();
    mountedChat = null;
  }
  renderAuthSlot();
  syncNavActive();
  renderBreadcrumb();
  const adminHost = inAdminSite();
  document.body.classList.toggle('admin-host', adminHost);
  const authPage = location.hash.startsWith('#/login') || location.hash.startsWith('#/register');
  document.body.classList.toggle('auth-mode', authPage);
  const onboardingVisible =
    location.hash === '' ||
    location.hash === '#/' ||
    location.hash.startsWith('#/issues') ||
    location.hash.startsWith('#/onboarding');
  document.body.classList.toggle('onboarding-visible', onboardingVisible);
  // 管理后台主机：#/admin/users 作为首页，禁止注册画面，未登录自动跳转登录页，已登录非后台路径回到首页。
  const adminRedirect = resolveAdminHostRedirect(
    location.hostname,
    location.hash,
    Boolean(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY)),
    adminHost,
  );
  if (adminRedirect) {
    if (adminRedirect === ADMIN_LOGIN_HASH) {
      try {
        sessionStorage.setItem('daex.adminLogin', '1');
      } catch {
        /* ignore */
      }
    }
    location.hash = adminRedirect;
    return;
  }
  const chatPage = location.hash.startsWith('#/chat');
  document.body.classList.toggle('chat-page-active', chatPage);
  const workbenchPage = location.hash.startsWith('#/workbench');
  document.body.classList.toggle('workbench-page-active', workbenchPage);
  const studioPage = location.hash === '#/studio' || location.hash.startsWith('#/studio?') || location.hash.startsWith('#/studio/');
  document.body.classList.toggle('studio-page-active', studioPage);
  // 退出登录、切换团队或宿主节点脱轨时清理开发工作台 Keep-Alive 实例，其余页面切换保留工作台现场。
  const currentTeamForStudio = readCurrentTeam(localStorage);
  if (
    mountedStudio &&
    (!authIsLoggedIn() || mountedStudio.team !== currentTeamForStudio || !mountedStudio.host.isConnected)
  ) {
    unmountStudio();
  }
  if (!studioPage) {
    setStudioKeepAliveActive(content, false);
  }
  const accountsPage = location.hash.startsWith('#/account-usage');
  document.body.classList.toggle('accounts-page-active', accountsPage);
  // D02：运行概览只在智能体页出现，离开页面立即卸载，避免遮挡详情抽屉与系统弹窗。
  const agentsPage = isAgentsPage();
  document.body.classList.toggle('agents-page-active', agentsPage);
  const railOpen = agentsPage && Boolean(selectedRailTeam()) && runRailDefaultOpen();
  if (!agentsPage) {
    setRunRailOpen(false);
  } else if (isRouteStyleLoaded('agents')) {
    setRunRailOpen(railOpen);
  } else {
    // 首次进入智能体页先等 agents.css 就绪，避免运行概览（run-rail）无样式闪烁。
    setRunRailOpen(false);
    void ensureRouteStyle('agents').then(() => {
      if (attempt.isCurrent() && isAgentsPage()) setRunRailOpen(railOpen);
    });
  }
  const projectPage = location.hash.startsWith('#/projects') || location.hash.startsWith('#/project/');
  document.body.classList.toggle('project-page-active', projectPage);
  // 三个工作区入口共用「全宽内容区」布局：隐藏旧版固定详情抽屉，
  // 否则 app-shell 会保留三列，新页面被压到 400px 宽。
  const issuesPage =
    location.hash === '' ||
    location.hash === '#/' ||
    location.hash.startsWith('#/issues') ||
    location.hash.startsWith('#/smart-issues') ||
    location.hash.startsWith('#/my-issues') ||
    location.hash.startsWith('#/team/home') ||
    location.hash.startsWith('#/teams') ||
    location.hash.startsWith('#/initiatives') ||
    location.hash.startsWith('#/initiative/') ||
    location.hash.startsWith('#/team/triage') ||
    location.hash === '#/team';
  document.body.classList.toggle('issues-page-active', issuesPage);
  if (location.hash.startsWith('#/onboarding')) {
    renderAccountGuide(content, attempt);
    return;
  }
  onboarding?.unmount();
  onboarding = null;
  if (chatPage) {
    mountedIssues?.unmount();
    mountedIssues = null;
    const mountChatLazily = (): void => {
      if (mountedChat) {
        mountedChat.root.unmount();
        mountedChat = null;
      }
      const host = document.createElement('div');
      host.id = 'chat-page-root';
      content.replaceChildren(host);
      mountLazyRoute(
        attempt,
        host,
        '会话',
        () => import('./features/chat/ChatPage.tsx'),
        ({ ChatPage }, target) => {
          loadedChatPage = ChatPage;
          mountedChat = {
            root: mountReact(target, createElement(ChatPage)),
            team: readCurrentTeam(localStorage),
          };
        },
        ['chat'],
      );
    };
    if (isRouteStyleLoaded('chat') || mountedChat) {
      if (mountedChat && loadedChatPage) {
        content.removeAttribute('aria-busy');
        renderReact(mountedChat.root, createElement(loadedChatPage));
        // 首次样式加载失败时保留已挂载会话，后台重试下一次导航可用。
        if (!isRouteStyleLoaded('chat')) void ensureRouteStyle('chat');
      } else {
        // 样式已加载但会话页模块尚未加载：仍走动态 import，不在 main.ts 静态引入 ChatPage。
        mountChatLazily();
      }
    } else {
      // 首次进入会话页：mountLazyRoute 会与动态 import 并行等待 chat.css，避免分屏/Worktree 控件闪烁。
      mountChatLazily();
    }
    return;
  }

  if (workbenchPage) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="workbench-root" style="display:flex;flex:1;min-height:0;"></div>';
    const host = document.querySelector<HTMLElement>('#workbench-root');
    const resolvedTeam = resolveInitialTeam(loadedTeams, readCurrentTeam(localStorage));
    mountLazyRoute(
      attempt,
      host,
      '统一工作台',
      () => import('./features/workbench/UnifiedWorkbench.tsx'),
      ({ UnifiedWorkbench }, target) => {
        mountedWorkflowPage = mountReact(
          target,
          createElement(UnifiedWorkbench, { teams: loadedTeams, currentTeamId: resolvedTeam }),
        );
      },
      ['workbench'],
    );
    return;
  }

  if (studioPage) {
    mountedIssues?.unmount();
    mountedIssues = null;
    if (mountedStudio) {
      setStudioKeepAliveActive(content, true);
      if (!isRouteStyleLoaded('studio')) void ensureRouteStyle('studio');
      if (!isRouteStyleLoaded('chat')) void ensureRouteStyle('chat');
      window.dispatchEvent(
        new CustomEvent('daex:studio-route-activated', { detail: { hash: location.hash } }),
      );
      return;
    }
    if (pendingStudioHost) {
      pendingStudioHost.remove();
      pendingStudioHost = null;
    }
    const host = document.createElement('section');
    host.id = 'studio-keepalive-host';
    host.className = 'content content--studio-host';
    host.style.cssText = 'display:flex;flex:1;min-height:0;';
    content.insertAdjacentElement('afterend', host);
    pendingStudioHost = host;
    setStudioKeepAliveActive(content, true);
    mountLazyRoute(
      attempt,
      host,
      '开发工作台',
      () => import('./features/studio/StudioPage.tsx'),
      ({ StudioPage }, target) => {
        pendingStudioHost = null;
        mountedStudio = {
          root: mountReact(target, createElement(StudioPage)),
          host: target,
          team: readCurrentTeam(localStorage),
        };
      },
      ['studio', 'chat'],
    );
    return;
  }

  const runMatch = /^#\/runs?\/([^/?]+)/.exec(location.hash);
  if (runMatch?.[1]) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="run-root" class="runs-page"></div>';
    const host = document.querySelector<HTMLElement>('#run-root');
    mountLazyRoute(
      attempt,
      host,
      '运行详情',
      () => import('./features/runs/runsConsole.tsx'),
      ({ mountRunsConsole }, target) => {
        mountedWorkflowPage = mountRunsConsole(target, decodeURIComponent(runMatch[1]!));
      },
      ['runs'],
    );
    return;
  }

  if (location.hash.startsWith('#/runs')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="runs-root" class="runs-page"></div>';
    const host = document.querySelector<HTMLElement>('#runs-root');
    const selectedRun = new URLSearchParams(location.hash.split('?')[1] ?? '').get('run');
    mountLazyRoute(
      attempt,
      host,
      '运行控制台',
      () => import('./features/runs/runsConsole.tsx'),
      ({ mountRunsConsole }, target) => {
        mountedWorkflowPage = mountRunsConsole(target, selectedRun || undefined);
      },
      ['runs'],
    );
    return;
  }

  const initiativeMatch = /^#\/initiative\/([^/?]+)/.exec(location.hash);
  if (initiativeMatch?.[1]) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="initiative-detail-root" class="initiatives-page">loading…</div>';
    const host = document.querySelector<HTMLElement>('#initiative-detail-root');
    mountLazyRoute(
      attempt,
      host,
      '计划详情',
      () => import('./features/initiatives/view.ts'),
      ({ mountInitiativeDetail }, target) => {
        void mountInitiativeDetail(target, decodeURIComponent(initiativeMatch[1]!));
      },
      ['initiatives'],
    );
    return;
  }

  if (location.hash.startsWith('#/initiatives')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="initiatives-root" class="initiatives-page">loading…</div>';
    const host = document.querySelector<HTMLElement>('#initiatives-root');
    mountLazyRoute(
      attempt,
      host,
      '计划列表',
      () => import('./features/initiatives/view.ts'),
      ({ mountInitiatives }, target) => {
        void mountInitiatives(target);
      },
      ['initiatives'],
    );
    return;
  }

  const projectMatch = /^#\/project\/([^/?]+)/.exec(location.hash);
  if (projectMatch?.[1]) {
    const projectId = decodeURIComponent(projectMatch[1]);
    content.innerHTML = '<div id="project-root" class="projects-page">loading…</div>';
    const host = document.querySelector<HTMLElement>('#project-root');
    mountLazyRoute(
      attempt,
      host,
      '项目详情',
      () => Promise.all([
        import('./features/projects/view.ts'),
        import('./features/projects/ProjectAgents.tsx'),
      ]),
      ([view, { ProjectAgents }], target) => {
        const reload = (): void => {
          void loadProjectBoard(new ProjectsApi(), projectId)
            .then(({ project, groups }) => {
              if (target.isConnected) {
                clearProjectDetail();
                mountedProjectDetail = view.renderProjectDetail(target, project, groups, reload, (hash) => {
                  lastRouteHash = hash;
                });
                const agentsHost = target.querySelector<HTMLElement>('#project-agents-root');
                if (agentsHost) {
                  mountedProjectAgents = createRoot(agentsHost);
                  mountedProjectAgents.render(createElement(ProjectAgents, { projectId }));
                }
              }
            })
            .catch(() => {
              if (target.isConnected) target.textContent = '项目加载失败（请确认服务端已启动）';
            });
        };
        reload();
      },
      ['projects'],
    );
    return;
  }

  if (location.hash.startsWith('#/projects')) {
    content.innerHTML = '<div id="projects-root" class="projects-page">loading…</div>';
    const host = document.querySelector<HTMLElement>('#projects-root');
    const api = new ProjectsApi();
    mountLazyRoute(
      attempt,
      host,
      '项目列表',
      () => import('./features/projects/view.ts'),
      ({ renderProjectsList }, target) => {
        // TAN-11007：团队入口 `#/projects?teamId=` 走服务端真实团队过滤，并显示团队范围文案。
        const { effective } = currentScope();
        const scopeTeamId = effective.scope === 'team' ? effective.teamId : null;
        const scopeTeam = scopeTeamId ? loadedTeams.find((team) => team.id === scopeTeamId) ?? null : null;
        const scopeOptions = {
          api,
          onLayoutChange: (layout: 'list' | 'timeline') => {
            const hash = withQueryParam(location.hash, 'layout', layout === 'timeline' ? layout : null);
            history.replaceState(history.state, '', hash);
            renderBreadcrumb();
            syncNavActive();
          },
          ...(scopeTeam ? { scopeLabel: scopeTeam.name } : {}),
        };
        // TAN-11018 返修：列表与时间线复用同一客户端；TAN-11015 归档切换走同一加载入口。
        let latestRequest = 0;
        const reload = (archived: boolean): void => {
          const request = ++latestRequest;
          void api.list(scopeTeamId, { archived })
            .then((projects) => {
              if (target.isConnected && request === latestRequest) renderProjectsList(target, projects, {
                ...scopeOptions, onArchivedChange: reload, archived,
                initialLayout: parseRoute(location.hash).query.get('layout') === 'timeline' ? 'timeline' : 'list',
              });
            })
            .catch(() => {
              if (target.isConnected && request === latestRequest) target.textContent = '项目列表加载失败（请确认服务端已启动）';
            });
        };
        reload(false);
      },
      ['projects'],
    );
    return;
  }

  if (path === '#/feedback' || path === '#/admin/feedback') {
    const admin = path === '#/admin/feedback';
    if (admin && !canUseAdminRoute(location.hostname)) { location.hash = '#/issues'; return; }
    if (admin && !createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY)) { location.hash = '#/login'; return; }
    mountedIssues?.unmount();
    mountedIssues = null;
    const host = document.createElement('div');
    content.replaceChildren(host);
    mountLazyRoute(
      attempt,
      host,
      admin ? '反馈收件箱' : '反馈表单',
      () => import('./features/admin/Feedback.tsx'),
      ({ FeedbackForm, FeedbackInbox }) => {
        mountedWorkflowPage = mountReact(host, createElement(admin ? FeedbackInbox : FeedbackForm));
      },
      ['admin'],
    );
    return;
  }
  if (path === '#/settings/language') {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = settingsNavHtml('language') + `<section class="settings-page feedback-page">
      <h1>${t('语言')}</h1>
      <label>${t('界面语言')}<select id="daxe-language" translate="no">
        <option value="zh-CN">简体中文</option><option value="en">English</option>
      </select></label><p>${t('切换后将重新加载界面，不会翻译你的会话和项目内容。')}</p>
      <a href="https://github.com/tyq1997/daxe" target="_blank" rel="noopener noreferrer">Daxe · AGPL-3.0 · ${t('源代码')}</a>
    </section>`;
    const select = content.querySelector<HTMLSelectElement>('#daxe-language')!;
    select.value = language();
    select.onchange = () => { saveLanguage(select.value); location.reload(); };
    return;
  }
  if (location.hash.startsWith('#/admin/home')) {
    if (!canUseAdminRoute(location.hostname)) {
      location.hash = '#/issues';
      return;
    }
    if (!createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY)) {
      try {
        sessionStorage.setItem('daex.adminLogin', '1');
      } catch {
        /* ignore */
      }
      location.hash = '#/login';
      return;
    }
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="admin-home-root"></div>';
    const host = document.querySelector<HTMLElement>('#admin-home-root');
    mountLazyRoute(
      attempt,
      host,
      '后台首页',
      () => import('./features/admin/AdminHome.ts'),
      ({ mountAdminHome }, target) => {
        mountAdminHome(target);
      },
      ['admin'],
    );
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
      } catch {
        /* ignore */
      }
      location.hash = '#/login';
      return;
    }
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="admin-users-root"></div>';
    const host = document.querySelector<HTMLElement>('#admin-users-root');
    mountLazyRoute(
      attempt,
      host,
      '用户管理',
      () => import('./features/admin/AdminUsers.ts'),
      ({ mountAdminUsers }, target) => {
        mountAdminUsers(target);
      },
      ['admin'],
    );
    return;
  }

  if (location.hash.startsWith('#/admin/messages')) {
    if (!canUseAdminRoute(location.hostname)) {
      location.hash = '#/issues';
      return;
    }
    if (!createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY)) {
      try {
        sessionStorage.setItem('daex.adminLogin', '1');
      } catch {
        /* ignore */
      }
      location.hash = '#/login';
      return;
    }
    mountedIssues?.unmount();
    mountedIssues = null;
    const userId = new URLSearchParams(location.hash.split('?')[1] ?? '').get('userId') ?? '';
    content.innerHTML = '<div id="admin-messages-root"></div>';
    const host = document.querySelector<HTMLElement>('#admin-messages-root');
    mountLazyRoute(
      attempt,
      host,
      '消息管理',
      () => import('./features/admin/AdminMessages.ts'),
      ({ mountAdminMessages }, target) => {
        mountAdminMessages(target, userId);
      },
      ['admin'],
    );
    return;
  }

  if (location.hash.startsWith('#/settings/devices')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = `${settingsNavHtml('devices')}<div id="devices-root"></div>`;
    const host = document.querySelector<HTMLElement>('#devices-root');
    mountLazyRoute(
      attempt,
      host,
      '设备设置',
      () => import('./features/devices/DevicesPanel.tsx'),
      ({ DevicesPanel }, target) => {
        mountedWorkflowPage = mountReact(target, createElement(DevicesPanel));
      },
      ['settings'],
    );
    return;
  }

  if (location.hash.startsWith('#/settings/sync')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = `${settingsNavHtml('sync')}<div id="sync-root"></div>`;
    const host = document.querySelector<HTMLElement>('#sync-root');
    mountLazyRoute(
      attempt,
      host,
      '同步设置',
      () => import('./features/settings/sync/index.ts'),
      ({ mountSyncSettings }, target) => {
        mountSyncSettings(target);
      },
      ['settings'],
    );
    return;
  }

  if (location.hash.startsWith('#/settings/routing')) {
    location.hash = '#/settings/providers';
    return;
  }

  if (location.hash.startsWith('#/settings/usage')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = `${settingsNavHtml('usage')}<div id="settings-root"></div>`;
    const host = document.querySelector<HTMLElement>('#settings-root');
    const teamId = readCurrentTeam(localStorage);
    mountLazyRoute(
      attempt,
      host,
      '用量统计',
      () => import('./features/settings/usage/dashboard.ts'),
      ({ mountUsageDashboard }, target) => {
        void mountUsageDashboard(target, {
          ...(teamId ? { teamId } : {}),
        });
      },
      ['settings'],
    );
    return;
  }

  if (location.hash.startsWith('#/settings/providers')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = `${settingsNavHtml('providers')}<div id="settings-root"></div>`;
    const host = document.querySelector<HTMLElement>('#settings-root');
    mountLazyRoute(
      attempt,
      host,
      '模型与密钥设置',
      () => import('./features/settings/providers/index.ts'),
      ({ mountProviderSettings }, target) => {
        mountProviderSettings(target);
      },
      ['settings'],
    );
    return;
  }

  if (location.hash.startsWith('#/login') || location.hash.startsWith('#/register')) {
    const allowRegister = !inAdminSite();
    if (!allowRegister && location.hash.startsWith('#/register')) {
      location.hash = authIsLoggedIn() ? ADMIN_HOME_HASH : ADMIN_LOGIN_HASH;
      return;
    }
    mountedIssues?.unmount();
    mountedIssues = null;
    const initialMode = allowRegister && location.hash.startsWith('#/register') ? 'register' : 'login';
    content.innerHTML = '<div id="auth-root"></div>';
    const host = document.querySelector<HTMLElement>('#auth-root');
    const render = (mode: 'login' | 'register'): void => {
      if (!host) return;
      const effectiveMode: 'login' | 'register' = allowRegister ? mode : 'login';
      mountLazyRoute(
        attempt,
        host,
        effectiveMode === 'register' ? '注册' : '登录',
        () => import('./features/auth/AuthPage.tsx'),
        ({ AuthPage }) => {
          mountReact(
            host,
            createElement(AuthPage, {
              mode: effectiveMode,
              allowRegister,
              onSuccess: () => {
                try {
                  localStorage.removeItem('daex.skipAuth');
                } catch {
                  /* ignore */
                }
                let nextAdmin = false;
                try {
                  nextAdmin = sessionStorage.getItem('daex.adminLogin') === '1';
                  sessionStorage.removeItem('daex.adminLogin');
                } catch {
                  nextAdmin = false;
                }
                writeCurrentTeam(localStorage, null);
                const destination = nextAdmin || inAdminSite() ? ADMIN_HOME_HASH : '#/issues';
                void initializeWorkspace(destination, effectiveMode === 'register');
              },
              onSwitchMode: allowRegister
                ? (next) => {
                    location.hash = next === 'register' ? '#/register' : '#/login';
                    render(next);
                  }
                : undefined,
              onSkip: inAdminSite()
                ? undefined
                : () => {
                    try {
                      localStorage.setItem('daex.skipAuth', '1');
                    } catch {
                      /* ignore */
                    }
                    location.hash = '#/issues';
                    location.reload();
                  },
            }),
          );
        },
      );
    };
    render(initialMode);
    return;
  }
  if (location.hash.startsWith('#/agents')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="agents-root"></div><div id="agent-sharing-root"></div>';
    const host = document.querySelector<HTMLElement>('#agents-root');
    // TAN-11070 (D03)：#/agents 挂载统一工作台（内部仍复用真实 AgentList 卡片墙）。
    const deepLinkedAgent = new URLSearchParams(location.hash.split('?')[1] ?? '').get('agent');
    mountLazyRoute(
      attempt,
      host,
      '智能体工作台',
      () => import('./features/agents/AgentWorkbench.tsx'),
      ({ AgentWorkbench }, target) => {
        mountedAgentList = mountReact(target, createElement(AgentWorkbench, {
          teams: loadedTeams, onCreateTeam: openCreateTeamDialog,
        }));
        // D02：右栏/外部深链 ?agent=<id> 落到真实卡片；找不到时保持页面可用。
        if (deepLinkedAgent) focusDeepLinkedAgent(deepLinkedAgent);
      },
      ['agents', 'workflow'],
    );
    // TAN-9891：个人/团队 Agent 共享（真实接口 + 当前团队）
    const sharingHost = document.querySelector<HTMLElement>('#agent-sharing-root');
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
      const showSharingSignIn = (): void => {
        const message = document.createElement('p');
        message.className = 'workbench-sharing-status';
        const link = document.createElement('a');
        link.href = '#/login';
        link.textContent = '前往登录';
        message.append('登录后可管理团队共享。', link);
        sharingHost.replaceChildren(message);
      };
      if (!session.hasSession()) {
        showSharingSignIn();
        return;
      }
      void session
        .get<{ items: Array<{ id: string; name: string; key: string; role: string }> }>('/api/teams')
        .then((body) => {
          if (!sharingHost.isConnected) return;
          mountedWorkflowPage = mountReact(
            sharingHost,
            createElement(AgentSharing, {
              teams: (body.items ?? []).map((team) => ({ id: team.id, name: team.name, key: team.key })),
              currentTeamId: currentTeam,
              api: {
                list: async (teamId: string | null) => {
                  const query = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
                  const body = await session.get<{ items?: unknown[] }>(`/api/agents${query}`);
                  return (body.items ?? []) as never;
                },
                share: async (agentId: string, teamId: string | null) =>
                  (await session.patch(`/api/agents/${encodeURIComponent(agentId)}/sharing`, {
                    teamId,
                  })) as never,
              },
            }),
          );
        })
        .catch((cause: unknown) => {
          if (!sharingHost.isConnected) return;
          if (cause instanceof Error && 'status' in cause && cause.status === 401) {
            showSharingSignIn();
            return;
          }
          const message = document.createElement('p');
          message.className = 'workbench-sharing-status';
          message.setAttribute('role', 'alert');
          message.textContent = cause instanceof Error ? cause.message : '团队共享暂时无法加载。';
          sharingHost.replaceChildren(message);
        });
    }
    return;
  }
  // 「我的事项」：分配 / 创建 / 订阅 / 动态，独立页面，不再与团队问题共用列表。
  if (location.hash.startsWith('#/my-issues')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="my-issues-root"></div>';
    const host = content.querySelector<HTMLElement>('#my-issues-root');
    mountLazyRoute(
      attempt,
      host,
      '我的事项',
      () => import('./features/workspace/LinearPages.tsx'),
      ({ MyIssuesPage }, target) => {
        mountedWorkflowPage = mountReact(target, createElement(MyIssuesPage));
      },
    );
    return;
  }

  // TAN-11021：团队 Triage 分诊队列。
  if (location.hash.startsWith('#/team/triage')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="team-triage-root"></div>';
    const host = content.querySelector<HTMLElement>('#team-triage-root');
    mountLazyRoute(
      attempt,
      host,
      '团队分诊',
      () => import('./features/workspace/LinearPages.tsx'),
      ({ TeamTriagePage }, target) => {
        mountedWorkflowPage = mountReact(target, createElement(TeamTriagePage));
      },
    );
    return;
  }

  // 团队「主页」：概览 / 文档 / 循环 / 成员，独立于团队问题列表。
  if (location.hash.startsWith('#/team/home') || location.hash === '#/team') {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="team-home-root"></div>';
    const host = content.querySelector<HTMLElement>('#team-home-root');
    mountLazyRoute(
      attempt,
      host,
      '团队主页',
      () => import('./features/workspace/LinearPages.tsx'),
      ({ TeamHomePage }, target) => {
        mountedWorkflowPage = mountReact(target, createElement(TeamHomePage));
      },
    );
    return;
  }

  if (location.hash.startsWith('#/inbox')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="inbox-root"></div>';
    const host = document.querySelector<HTMLElement>('#inbox-root');
    mountLazyRoute(
      attempt,
      host,
      '收件箱',
      () => import('./features/inbox/InboxList.tsx'),
      ({ InboxList }, target) => {
        mountedWorkflowPage = mountReact(target, createElement(InboxList));
      },
      ['workflow'],
    );
    return;
  }
  if (location.hash.startsWith('#/smart-issues')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="smart-issues-root"></div>';
    const host = content.querySelector<HTMLElement>('#smart-issues-root');
    const currentTeam = resolveInitialTeam(loadedTeams, readCurrentTeam(localStorage)) ?? '';
    mountLazyRoute(
      attempt,
      host,
      '智能建单',
      () => import('./features/issues/SmartIssues.tsx'),
      ({ SmartIssues }, target) => {
        mountedWorkflowPage = mountReact(target, createElement(SmartIssues, {
          teams: loadedTeams, current: currentTeam,
        }));
      },
      ['smart-issues'],
    );
    return;
  }

  if (location.hash.startsWith('#/automation')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    const resolvedId = resolveInitialTeam(loadedTeams, readCurrentTeam(localStorage));
    const team = loadedTeams.find(({ id }) => id === resolvedId);
    if (!team) {
      content.innerHTML = `<section class="lw-empty">
        <h2 class="lw-empty__title">自动化</h2>
        <p class="lw-empty__hint">${loadedTeams.length ? '请从侧栏选择团队，再管理事项调度。' : '创建或加入团队后，就可以配置事项调度。'}</p>
        ${loadedTeams.length ? '' : '<button type="button" class="lw-primary" data-open-team-form>新建团队</button>'}
      </section>`;
      content.querySelector('[data-open-team-form]')?.addEventListener('click', openCreateTeamDialog);
      return;
    }
    content.innerHTML = '<div id="automation-root"></div>';
    const host = document.querySelector<HTMLElement>('#automation-root');
    mountLazyRoute(
      attempt,
      host,
      '自动化轮巡',
      () => import('./features/automation/AutomationPanel.ts'),
      ({ AutomationPanel }, target) => {
        mountedWorkflowPage = mountReact(
          target,
          createElement<AutomationPanelProps>(AutomationPanel, { teamId: team.id }),
        );
      },
      ['patrol'],
    );
    return;
  }

  if (location.hash.startsWith('#/teams/settings')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="teams-settings-root"></div>';
    const host = document.querySelector<HTMLElement>('#teams-settings-root');
    const api = workspaceTeamsApi();
    const focusInvite = parseRoute(location.hash).query.get('section') === 'invite';
    mountLazyRoute(
      attempt,
      host,
      '团队设置',
      () => Promise.all([
        import('./features/teams/TeamSettings.ts'),
        import('./features/teams/TeamInvitePanel.tsx'),
      ]),
      ([{ TeamSettings }, { TeamInvitePanel }], target) => {
        void api
          .listTeams()
          .then((teams) => {
            if (!target.isConnected) return;
            const team = teams.find(({ id }) => id === readCurrentTeam(localStorage));
            mountedWorkflowPage = focusInvite && team
              ? mountReact(target, createElement(TeamInvitePanel, {
                  api, team, signedIn: Boolean(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY)),
                }))
              : mountReact(target, createElement(TeamSettings, { api, teams, storage: localStorage }));
          })
          .catch(() => {
            if (target.isConnected) target.textContent = '团队加载失败（请确认已登录）';
          });
      },
      ['teams'],
    );
    return;
  }

  if (location.hash.startsWith('#/teams')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="teams-root" class="teams-page"></div>';
    const host = document.querySelector<HTMLElement>('#teams-root');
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
      mountLazyRoute(
        attempt,
        host,
        '团队列表',
        () => import('./features/teams/TeamsPage.ts'),
        ({ TeamsPage }, target) => {
          mountReact(
            target,
            createElement(TeamsPage, {
              onJoined: (teams, teamId) => {
                writeCurrentTeam(localStorage, teamId);
                teamListReady = true;
                setWorkspaceTeams(teams);
              },
              api: createTeamsApi({
                get: (path) => session.get(path),
                post: (path, body) => session.post(path, body),
                patch: (path, body) => session.patch(path, body),
                put: (path, body) => session.put(path, body),
                del: async (path) => {
                  await session.del(path);
                },
              }),
            }),
          );
        },
        ['teams'],
      );
    }
    return;
  }

  if (location.hash.startsWith('#/account-usage')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="account-usage-root"></div>';
    const host = document.querySelector<HTMLElement>('#account-usage-root');
    mountLazyRoute(
      attempt,
      host,
      '账户用量',
      () => import('./features/accounts/AccountUsagePage.tsx'),
      ({ AccountUsagePage }, target) => {
        mountedWorkflowPage = mountReact(target, createElement(AccountUsagePage));
      },
      ['accounts'],
    );
    return;
  }

  if (location.hash.startsWith('#/kb')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="kb-root"></div>';
    const host = document.querySelector<HTMLElement>('#kb-root');
    const query = parseRoute(location.hash).query;
    const view = query.get('view');
    if (query.has('doc') || view === 'documents') {
      mountLazyRoute(
        attempt,
        host,
        '知识库',
        () => import('./features/kb/index.ts'),
        ({ mountKb }, target) => {
          mountedWorkflowPage = mountKb(target, { teams: loadedTeams, onCreateTeam: openCreateTeamDialog });
        },
        ['knowledge'],
      );
    } else {
      mountLazyRoute(
        attempt,
        host,
        '知识库',
        () => import('./features/kb/MemoryLibrary.tsx'),
        ({ MemoryLibrary }, target) => {
          mountedWorkflowPage = mountReact(target, createElement(MemoryLibrary, {
            teams: loadedTeams, view: view === 'team' || view === 'project' ? view : 'personal',
          }));
        },
        ['knowledge'],
      );
    }
    return;
  }

  if (location.hash.startsWith('#/settings/connection')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = `${settingsNavHtml('connection')}<div id="settings-root"></div>`;
    const host = document.querySelector<HTMLElement>('#settings-root');
    mountLazyRoute(
      attempt,
      host,
      '连接设置',
      () => import('./features/settings/connection/index.ts'),
      ({ mountConnectionSettings }, target) => {
        mountedWorkflowPage = mountConnectionSettings(target);
      },
      ['settings'],
    );
    return;
  }

  if (location.hash.startsWith('#/settings/workspace')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = `${settingsNavHtml('workspace')}<section class="settings-page"><h1>工作目录</h1><p>选填。在指定项目目录执行本地智能体任务时使用。</p><div id="workspace-setting-root"></div></section>`;
    const host = content.querySelector<HTMLElement>('#workspace-setting-root');
    mountLazyRoute(
      attempt,
      host,
      '工作目录设置',
      () => import('./features/onboarding/WizardStepForms.ts'),
      ({ WorkspaceStep, WORKSPACE_STORAGE_KEY }, target) => {
        const client = createApiClient({ onError: () => {} });
        const mountWorkspace = (initial: string) => {
          if (target.isConnected) mountReact(target, createElement(WorkspaceStep, { client, initial }));
        };
        void client.get<{ path: string | null }>('/api/onboarding/workspace')
          .then(({ path }) => mountWorkspace(path ?? ''))
          .catch(() => mountWorkspace(localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? ''));
      },
      ['onboarding'],
    );
    return;
  }

  if (location.hash.startsWith('#/settings/appearance')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    const currentMode = (() => {
      try { return localStorage.getItem('daex.chat.filePreviewMode') || 'auto'; } catch { return 'auto'; }
    })();
    content.innerHTML = `${settingsNavHtml('appearance')}<section class="lw-card" style="padding:20px;max-width:680px">
      <h2 style="margin:0 0 6px;font-size:16px">会话文件预览样式</h2>
      <p class="lw-muted" style="margin:0 0 16px;font-size:13px">控制点击会话内文件链接时的展开方式。默认单屏下在右侧分栏预览，多屏下弹窗预览。</p>
      <div style="display:flex;flex-direction:column;gap:10px" id="file-preview-mode-group">
        <label style="display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:1px solid var(--border,#e2e8f0);border-radius:8px;cursor:pointer">
          <input type="radio" name="filePreviewMode" value="auto" ${currentMode === 'auto' ? 'checked' : ''} />
          <span><strong>智能适配（推荐）</strong><br/><small class="lw-muted">单屏会话时在右侧分栏展开预览，双屏/四宫格时弹窗预览。</small></span>
        </label>
        <label style="display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:1px solid var(--border,#e2e8f0);border-radius:8px;cursor:pointer">
          <input type="radio" name="filePreviewMode" value="side" ${currentMode === 'side' ? 'checked' : ''} />
          <span><strong>始终右侧分栏展开</strong><br/><small class="lw-muted">类似 Codex / Antigravity，在当前会话右侧并排展示文件内容。</small></span>
        </label>
        <label style="display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:1px solid var(--border,#e2e8f0);border-radius:8px;cursor:pointer">
          <input type="radio" name="filePreviewMode" value="modal" ${currentMode === 'modal' ? 'checked' : ''} />
          <span><strong>始终居中弹窗预览</strong><br/><small class="lw-muted">以独立浮层弹窗展示文件内容，不压缩聊天宽度。</small></span>
        </label>
      </div>
      <p id="file-preview-mode-saved" class="lw-muted" style="margin:12px 0 0;font-size:12px"></p>
    </section>`;
    content.querySelectorAll<HTMLInputElement>('input[name="filePreviewMode"]').forEach((input) => {
      input.addEventListener('change', () => {
        try { localStorage.setItem('daex.chat.filePreviewMode', input.value); } catch { /* ignore */ }
        const tip = content.querySelector('#file-preview-mode-saved');
        if (tip) tip.textContent = '已保存文件预览样式，点击会话文件链接立即生效。';
      });
    });
    return;
  }

  if (location.hash.startsWith('#/settings/account-relay')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = `${settingsNavHtml('account-relay')}<div id="account-relay-setting-root"></div>`;
    const host = content.querySelector<HTMLElement>('#account-relay-setting-root');
    mountLazyRoute(
      attempt,
      host,
      '账号接力与风控设置',
      () => import('./features/accounts/AccountUsagePage.tsx'),
      ({ AccountUsagePage }, target) => {
        mountReact(target, createElement(AccountUsagePage as (props: { view?: 'usage' | 'settings' }) => ReturnType<typeof AccountUsagePage>, { view: 'settings' }));
      },
      ['accounts', 'settings'],
    );
    return;
  }

  if (location.hash.startsWith('#/settings/updates')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = `${settingsNavHtml('updates')}<div id="updates-setting-root"></div>`;
    const host = content.querySelector<HTMLElement>('#updates-setting-root');
    mountLazyRoute(
      attempt,
      host,
      '应用更新',
      () => import('./features/settings/updates/UpdatesPage.tsx'),
      ({ UpdatesPage }, target) => {
        mountReact(target, createElement(UpdatesPage));
      },
      ['settings'],
    );
    return;
  }

  // 审批页（TAN-9848）：拉 pending 审批单，批准/拒绝/本次会话允许。
  if (location.hash.startsWith('#/search')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    const query = new URLSearchParams(location.hash.split('?')[1] ?? '').get('q') ?? '';
    content.innerHTML = '<div id="search-root"></div>';
    const host = document.querySelector<HTMLElement>('#search-root');
    mountLazyRoute(
      attempt,
      host,
      '全局搜索',
      () => import('./features/search/SearchPage.ts'),
      ({ mountSearchPage }, target) => {
        mountSearchPage(target, { ...(query ? { initialQuery: query } : {}) });
        target.querySelector<HTMLInputElement>('.search-input')?.focus();
      },
    );
    return;
  }

  if (location.hash.startsWith('#/approvals')) {
    mountedIssues?.unmount();
    mountedIssues = null;
    content.innerHTML = '<div id="approvals-root"></div>';
    const host = document.querySelector<HTMLElement>('#approvals-root');
    mountLazyRoute(
      attempt,
      host,
      '审批',
      () => import('./features/approvals/ApprovalsPage.ts'),
      ({ ApprovalsPage }, target) => {
        mountedWorkflowPage = mountReact(target, createElement(ApprovalsPage, {
          teams: loadedTeams, onCreateTeam: openCreateTeamDialog,
        }));
      },
      ['workflow'],
    );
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
  const showTeamGuide = teamListReady && loadedTeams.length === 0 && parseRoute(location.hash).page === 'issues';
  content.innerHTML = `
    ${showTeamGuide ? `
    <section class="team-first-run" aria-labelledby="team-first-run-title">
      <div>
        <h2 id="team-first-run-title">创建你的第一个团队</h2>
        <p>创建团队后，即可新建团队事项、项目和共享智能体。</p>
      </div>
      <button type="button" class="lw-primary" data-team-first-create>新建团队</button>
    </section>` : ''}
    <div id="team-issues-root"></div>`;
  content.querySelector('[data-team-first-create]')?.addEventListener('click', openCreateTeamDialog);
  const issuesHost = content.querySelector<HTMLElement>('#team-issues-root');
  mountLazyRoute(
    attempt,
    issuesHost,
    '团队事项',
    () => import('./features/workspace/LinearPages.tsx'),
    ({ TeamIssuesPage }, target) => {
      mountedWorkflowPage = mountReact(target, createElement(TeamIssuesPage));
    },
  );
}

window.addEventListener('hashchange', route);

// D02：顶栏「运行概览」开合、栏内收起与 Escape；关闭后焦点归还触发按钮。
document.querySelector('#run-rail-toggle')?.addEventListener('click', () => {
  const host = document.querySelector<HTMLElement>('#run-rail-root');
  if (host) setRunRailOpen(host.hidden, { persist: true });
});
document.querySelector('#run-rail-root')?.addEventListener('click', (event) => {
  if ((event.target as HTMLElement | null)?.closest('[data-run-rail-close]')) {
    setRunRailOpen(false, { focusToggle: true, persist: true });
  }
});
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && document.body.classList.contains('run-rail-open')) {
    setRunRailOpen(false, { focusToggle: true, persist: true });
  }
});
window.addEventListener('resize', probeOverflow);

// 全局错误落本地日志（window.onerror / unhandledrejection）。
try {
  installErrorLogging(window, localStorage);
} catch {
  // 隐私模式/无 localStorage：降级为不记录，页面仍可运行。
}

const commandHost = document.querySelector<HTMLElement>('#command-root');
if (commandHost && !inAdminSite()) {
  mountReact(commandHost, createElement(CommandPaletteMount));
}

// TAN-9891：顶部团队切换；切换后重新路由（issue/知识库列表随事件重取）。
const teamSwitcherHost = document.querySelector<HTMLElement>('#team-switcher-root');
let teamSwitcherRoot: ReturnType<typeof mountReact> | null = null;
function setWorkspaceTeams(teams: SidebarTeamItem[]): void {
  document.getElementById('sidebar-team-menu')?.remove();
  renderSidebarTeams(teams);
  teamSwitcherRoot?.unmount();
  teamSwitcherRoot = null;
  if (teamSwitcherHost && teams.length) {
    teamSwitcherRoot = mountReact(
        teamSwitcherHost,
        createElement(TeamSwitcher, {
          teams: teams as never,
          storage: localStorage,
        }),
    );
  }
}
window.addEventListener(AUTH_CHANGED_EVENT, renderAuthSlot);
// TAN-11220：收件箱已有 SSE（daex:inbox-updated）；轮询降为 30s 兜底，隐藏时暂停，
// 事件/焦点/回前台统一交给 poller 管理（单飞 + 冷却抖动）。
const inboxBadgePoller = createVisibilityPoller(refreshInboxBadge, {
  intervalMs: 30_000,
  runOnStart: false,
});
inboxBadgePoller.start();
window.addEventListener('daex:inbox-updated', () => { inboxBadgePoller.refresh(); });
window.addEventListener('hashchange', () => { inboxBadgePoller.refresh(); });
window.addEventListener('focus', () => { inboxBadgePoller.request(); });

async function refreshInboxBadge(): Promise<void> {
  const badge = document.querySelector<HTMLElement>('#topbar-inbox-badge');
  if (!badge) return;
  if (!authIsLoggedIn()) {
    badge.hidden = true;
    badge.textContent = '';
    return;
  }
  try {
    const api = createInboxApi();
    const count = api.unreadCount
      ? await api.unreadCount()
      : (await api.list({ unreadOnly: true })).reduce((sum, item) => sum + (item.unread ? 1 : 0), 0);
    if (count > 0) {
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.hidden = false;
    } else {
      badge.textContent = '';
      badge.hidden = true;
    }
  } catch {
    // 忽略轮询失败，保留当前角标状态
  }
}
window.addEventListener('storage', (event) => {
  if (event.key === ACCESS_TOKEN_KEY && (!event.oldValue || !event.newValue)) {
    closeAuthMenu();
    renderAuthSlot();
  }
});
window.addEventListener(AUTH_EXPIRED_EVENT, () => {
  closeAuthMenu();
  workspaceLoad++;
  workspaceLoading = false;
  guideAccount = null;
  teamListReady = false;
  setWorkspaceTeams([]);
  writeCurrentTeam(localStorage, null);
  toast('登录已失效，请重新登录');
  location.hash = '#/login';
});
/**
 * TAN-11178：后台同步在服务端完成，前端只轮询本机状态并广播事件。
 * 这样即使没打开设置页，列表也能在手机端变更落库后立即刷新。
 */
function startAutoSyncStatusWatcher(): void {
  const api = createAutoSyncApi(createSessionApiClient(undefined, { onError: () => {} }));
  let lastPulled = -1;
  const tick = async (): Promise<void> => {
    if (!authIsLoggedIn()) return;
    try {
      const status = await api.status();
      window.dispatchEvent(new CustomEvent('daex:sync-status', { detail: status }));
      if (status.pulled !== lastPulled) {
        lastPulled = status.pulled;
        window.dispatchEvent(new CustomEvent('daex:sync-changes', { detail: status }));
      }
    } catch {
      // 未登录/服务未就绪时不打扰用户；下一轮再试。
    }
  };
  const poller = createVisibilityPoller(tick, { intervalMs: 5_000 });
  poller.start();
}

if (!inAdminSite()) {
  startAutoSyncStatusWatcher();
}
if (location.hash.startsWith('#/login') || location.hash.startsWith('#/register')) route();
else void initializeWorkspace();
window.addEventListener(TEAM_CHANGED_EVENT, () => {
  const nextTeam = readCurrentTeam(localStorage);
  const current = parseRoute(location.hash);
  renderSidebarTeams();
  if (current.teamId && current.teamId !== nextTeam) {
    if (current.page === 'project') {
      location.hash = teamHref(nextTeam, 'projects');
    } else if (!nextTeam && (current.page === 'team-home' || current.page === 'triage')) {
      location.hash = '#/issues?view=all';
    } else {
      location.hash = withQueryParam(location.hash, 'teamId', nextTeam);
    }
    return;
  }
  route();
});
document.addEventListener('click', (event) => {
  const target = event.target as Element | null;
  if (target?.closest('#team-add')) openCreateTeamDialog();
});

document.addEventListener('contextmenu', (event) => {
  const trigger = (event.target as Element | null)?.closest<HTMLElement>('[data-team-menu-id]');
  if (!trigger) return;
  event.preventDefault();
  showSidebarTeamMenu(trigger, { x: event.clientX, y: event.clientY });
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
  const trigger = (event.target as Element | null)?.closest<HTMLElement>('[data-team-menu-id]');
  if (!trigger) return;
  event.preventDefault();
  showSidebarTeamMenu(trigger);
});

// 自检探针：记录是否出现横向滚动，供无头浏览器断言/验收。
// 路由、运行栏开合与窗口尺寸变化后都会重新采样。
probeOverflow();
