/**
 * 统一 ACL 中间件（TAN-9890 返工）：对所有 /api 资源路由做 team + role 校验。
 *
 * - JWT 用户 + `x-daex-team`：按路由映射 issue/project/agent/kb → policy.authorize；
 * - 带 team 头但无 JWT：401（fail-closed，禁止旧 token 冒充团队）；
 * - 无 JWT 且无 team 头：仅显式本地单租户模式放行（DAEX_ACL_STRICT=1 时非 GET 一律 401）。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { appError } from '../../http/errors.ts';
import type { DbHandle } from '../../db/client.ts';
import { projectTeamIds } from '../projects/teams.ts';
import { resolveRole } from './policy.ts';
import { authorize, type ResourceAction, type ResourceType } from './policy.ts';
import { actorIdFromRequest, type AuthzRoutesDeps } from './routes.ts';

function headerTeam(request: FastifyRequest): string | null {
  const value = request.headers['x-daex-team'];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

interface Target {
  resourceType: ResourceType;
  resourceId: string;
  action: ResourceAction;
}

function isAgentCollectionRead(method: string, path: string | undefined): boolean {
  return (method === 'GET' || method === 'HEAD') &&
    (path === '/api/agents' || path === '/api/agents/status' || path === '/api/agents/presets' || path === '/api/agents/remote-endpoints');
}

/** 路由 → 资源映射；返回 null 表示不归 ACL 管（authz/health 等）。 */
export function classifyRoute(method: string, url: string, matchedRoute = url.split('?')[0]): Target | null {
  const path = url.split('?')[0] ?? '/';
  const action: ResourceAction = method === 'GET' || method === 'HEAD' ? 'read' : method === 'DELETE' ? 'delete' : 'write';
  const issue = /^\/api\/issues\/([^/]+)(\/.*)?$/.exec(path);
  // TAN-10993：整列重排是批量端点，不是 id='order' 的单个事项；逐项鉴权在路由内完成。
  if (issue?.[1] && issue[1] !== 'order') {
    // TAN-11021：分诊动作使用独立的 issue.triage 权限（owner/admin），
    // 不能复用 issue.write，否则普通 member 也能处理分诊队列。
    if (issue[2] === '/triage') {
      return { resourceType: 'issue', resourceId: decodeURIComponent(issue[1]), action: 'triage' };
    }
    // TAN-11009：订阅/关系等子资源的 DELETE 是「修改」,不是删除 issue 本身；
    // 否则普通成员取消订阅会被误判为 issue.delete 而 403。
    const subAction = issue[2] && method === 'DELETE' ? 'write' : action;
    return { resourceType: 'issue', resourceId: decodeURIComponent(issue[1]), action: subAction };
  }
  const cycle = /^\/api\/cycles\/([^/]+)(\/.*)?$/.exec(path);
  // rollover/scheduler 是进程级入口，目标团队由 body/query 的 teamId 决定，不能当成 cycle id 鉴权。
  if (cycle?.[1] && cycle[1] !== 'rollover' && cycle[1] !== 'scheduler') {
    return { resourceType: 'cycle', resourceId: decodeURIComponent(cycle[1]), action };
  }
  const project = /^\/api\/projects\/([^/]+)(\/.*)?$/.exec(path);
  if (project?.[1]) {
    // TAN-11020：状态更新写入属于团队协作动作（member 可发布），不等同于修改项目配置。
    if (project[2] && /^\/updates(?:\/|$)/.test(project[2]) && method !== 'GET' && method !== 'HEAD') {
      return { resourceType: 'projectUpdate', resourceId: decodeURIComponent(project[1]), action };
    }
    // TAN-11016：删除项目子资源（如依赖）是修改项目，不是删除项目本身；
    // 与 issue 子资源一致，避免普通管理员因缺少 team.delete 被误拦。
    const projectAction = project[2] && method === 'DELETE' ? 'write' : action;
    return { resourceType: 'project', resourceId: decodeURIComponent(project[1]), action: projectAction };
  }
  const agent = /^\/api\/agents\/([^/]+)/.exec(path);
  if (agent?.[1] && !isAgentCollectionRead(method, matchedRoute)) {
    return { resourceType: 'agent', resourceId: decodeURIComponent(agent[1]), action };
  }
  if (path.startsWith('/api/kb')) {
    // 工作台通过 POST 提交搜索条件，集合 ACL 由搜索路由继续校验。
    const kbAction = method === 'POST' && path === '/api/kb/search' ? 'read' : action;
    return { resourceType: 'kb', resourceId: 'default', action: kbAction };
  }
  return null;
}

export function installAclHook(
  app: FastifyInstance,
  deps: {
    db: () => DbHandle;
    auth?: AuthzRoutesDeps['auth'];
    isDesktopRequest?: (request: FastifyRequest) => boolean;
  },
): void {
  app.addHook('onRequest', async (request) => {
    const path = (request.url.split('?')[0] ?? '').replace(/\/+$/, '');
    if (!path.startsWith('/api/')) return;
    if (path.startsWith('/api/auth') || path.startsWith('/api/admin') || path.startsWith('/api/authz') || path.startsWith('/api/teams') || path.startsWith('/api/devices') || path.startsWith('/health')) return;
    // AND-7：同步路由自行强制 JWT + membership 范围（支持无团队头的全范围 pull）。
    if (path === '/api/sync' || path.startsWith('/api/sync/')) return;
    // AND-15：云端会话路由自行强制 JWT + membership；线程访问权按创建者/端侧映射校验。
    if (path === '/api/chat/cloud' || path.startsWith('/api/chat/cloud/')) return;
    // TAN-11118：论坛是全局社区数据，不按团队隔离；角色由 forum/access.ts 在路由内校验。
    if (path.startsWith('/api/forum')) return;
    if (path === '/api/feedback') return; // 跨团队产品反馈，路由验证账号
    // 视图按目标视图所属团队/范围自行授权：个人与工作区视图在没有 x-daex-team 时也必须可用。
    // 路由会验证 JWT 会话，不能用「无团队头」绕过身份校验。
    if (path.startsWith('/api/views')) return;
    // AND-20: patrol routes authenticate by route teamId plus JWT/device scope, so a
    // mobile session may send commands without x-daex-team.
    if (path.startsWith('/api/automation/patrol')) return;

    if (path.startsWith('/api/agent-worker/')) return; // 外部 Agent 用独立密钥，路由负责校验。
    if (path.startsWith('/api/memory-relay/')) return; // 远程记忆中转用独立 Bearer 密钥，路由负责校验。
    if (path === '/api/chat/workbuddy-cli') return; // 本机 WorkBuddy CLI 登录由 requireDesktop 保护，不依赖团队头。
    // TAN-11040：模型连接按个人/团队作用域自行鉴权（含团队成员关系），不套 issue/project ACL。
    if (path === '/api/model-connections' || path.startsWith('/api/model-connections/')) return;
    // TAN-11070：C01 连接记录按 Agent 归属团队自行鉴权，路由内强制 JWT/团队隔离。
    if (path === '/api/agent-connections' || path.startsWith('/api/agent-connections/')) return;
    // TAN-11213：账号 Profile / 接力策略按团队自行鉴权（team.read / settings.update），
    // 支持本地单租户与 JWT 团队两种模式，不落入通用 issue/project ACL 映射。
    if (path === '/api/account-profiles' || path.startsWith('/api/account-profiles/')) return;
    if (path === '/api/relay-policies' || path.startsWith('/api/relay-policies/')) return;
    // TAN-11217：接力事件只读投影；按 teamId/可见团队在路由内自行鉴权（team.read），
    // 与账号 Profile 列表一样不要求先选中团队。
    if (path === '/api/account-relay-events') return;
    // TAN-11065 返修：Gateway 会话按 Agent 归属 + 角色写权限 + 已批准凭据自行鉴权，
    // 列表必须支持个人上下文（不带 x-daex-team），不走全局「请先选择团队」拦截。
    if (path === '/api/openclaw/gateway' || path.startsWith('/api/openclaw/gateway/')) return;
    if (request.routeOptions.config.daexUsageScope) return; // 用量路由按请求范围鉴权。
    if (request.routeOptions.config.daexLocalMcp || request.routeOptions.config.daexMcp) {
      return; // MCP 入口在路由中验证身份、作用域和连接。
    }
    const actor = actorIdFromRequest(request, deps.auth);
    const team = headerTeam(request);
    const read = request.method === 'GET' || request.method === 'HEAD';
    const desktop = deps.isDesktopRequest?.(request) ?? false;
    if (request.routeOptions.url?.startsWith('/api/agents/:id')) {
      const { id } = request.params as { id: string };
      const personal = deps.db().sqlite.prepare('SELECT owner_user_id AS owner FROM agents WHERE id = ? AND team_id IS NULL').get(id) as { owner: string } | undefined;
      if (personal && personal.owner !== (actor ?? 'local-user')) throw appError('NOT_FOUND', '智能体不存在');
    }
    // Native chat verifies the desktop session and the selected agent's account/team in its own routes.
    if (desktop && path.startsWith('/api/chat/native/')) return;
    // Each library route checks the requested memory destination. A local common library has no selected team.
    if (desktop && path.startsWith('/api/agent-memory/library/')) return;
    if (desktop && path === '/api/onboarding/workspace') return;
    if (!actor) {
      // 团队请求必须带 JWT：旧静态 token 不能冒充团队成员。
      if (team) throw appError('UNAUTHORIZED', '需要登录');
      if (process.env['DAEX_ACL_STRICT'] === '1' && request.method !== 'GET') {
        throw appError('UNAUTHORIZED', '需要登录');
      }
      return; // 显式本地单租户模式（无 team 头）
    }
    // 这些入口从已验证的用户身份计算范围，各自的路由负责查询授权。
    if (path === '/api/inbox' || path.startsWith('/api/inbox/')) return;
    if (read && path === '/api/issue-subscriptions') return;
    if (path === '/api/initiatives' || path.startsWith('/api/initiatives/')) return;
    if (read && path === '/api/issues') return;
    const matchedRoute = request.routeOptions.url;
    const target = classifyRoute(request.method, request.url, matchedRoute);
    if (desktop) {
      // 桌面个人范围保留本机入口；显式选团队的集合读取继续走下方成员校验。
      if (path.startsWith('/api/kb/')) return;
      if (request.method === 'POST' && (path === '/api/agents/detect' || path === '/api/agents/detect-installed')) return;
      if (path === '/api/agents' && !read) return;
      if (!team && isAgentCollectionRead(request.method, matchedRoute)) return;
      // 注册表详情、编辑等按 Agent 的实际归属授权；其它模块继续使用团队权限。
      const registry = /^\/api\/agents\/[^/]+(?:\/(?:capabilities|sharing|enabled|clone|probe|[^/]+-profile(?:\/verify)?|coze-verify))?$/.test(path);
      if (registry && target?.resourceType === 'agent') {
        const id = target.resourceId;
        const handle = deps.db();
        const agent = handle.sqlite.prepare('SELECT team_id AS teamId FROM agents WHERE id = ?')
          .get(id) as { teamId: string | null } | undefined;
        if (!agent) throw appError('NOT_FOUND', '智能体不存在');
        if (agent.teamId) {
          authorizeTarget(handle, actor, agent.teamId, {
            resourceType: 'agent', resourceId: id, action: read ? 'read' : 'write',
          });
        }
        return;
      }
    }
    // 项目可归属多个团队：详情/子资源按 project_teams + 真实成员关系判断，
    // 不能再用 projects.team_id（主团队）拦截参与团队用户。
    if (target?.resourceType === 'project' || target?.resourceType === 'projectUpdate') {
      authorizeProject(deps.db(), actor, team, target);
      return;
    }
    // 工作区项目列表按登录用户的成员关系过滤，客户端可不指定当前团队。
    if (!team && path === '/api/projects' && read) return;
    if (!team) throw appError('VALIDATION_ERROR', '请先选择一个团队');
    if (!resolveRole(deps.db(), team, actor)) throw appError('FORBIDDEN', '不是该团队成员');
    if (!target) return; // team 级列表/创建由各 handler 自行校验
    authorizeTarget(deps.db(), actor, team, target);
  });
}

export function membershipTeams(db: DbHandle, actor: string): string[] {
  const rows = db.sqlite
    .prepare('SELECT team_id AS teamId FROM memberships WHERE user_id = ?')
    .all(actor) as Array<{ teamId: string }>;
  return rows.map((row) => row.teamId);
}

/**
 * 项目权限：未选团队时用户可访问其任一成员团队参与的项目；选了团队时只按该团队判断。
 * 未归属团队的老项目保留工作区级语义（任何成员团队均可读）。角色要求沿用 policy。
 */
function authorizeProject(db: DbHandle, actor: string, selectedTeam: string | null, target: Target): void {
  const exists = db.sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(target.resourceId);
  if (!exists) throw appError('NOT_FOUND', '资源不存在');
  const ownedTeams = projectTeamIds(db.sqlite, target.resourceId);
  const memberTeams = membershipTeams(db, actor);
  const candidates = selectedTeam
    ? (memberTeams.includes(selectedTeam) ? [selectedTeam] : [])
    : memberTeams;
  if (candidates.length === 0) {
    throw appError(selectedTeam ? 'FORBIDDEN' : 'NOT_FOUND', selectedTeam ? '不是该团队成员' : '资源不存在');
  }
  const visible = ownedTeams.length === 0
    ? candidates
    : candidates.filter((teamId) => ownedTeams.includes(teamId));
  if (visible.length === 0) throw appError('NOT_FOUND', '资源不存在');
  for (const teamId of visible) {
    const result = authorize(db, {
      userId: actor,
      teamId,
      resourceType: target.resourceType,
      resourceId: target.resourceId,
      action: target.action,
    });
    if (result.allowed) return;
  }
  throw appError('FORBIDDEN', '缺少权限');
}

function authorizeTarget(db: DbHandle, actor: string, team: string, target: Target): void {
  if (target.resourceType === 'issue') {
    const row = db.sqlite.prepare('SELECT id, team_id FROM issues WHERE id = ?').get(target.resourceId) as
      | { id: string; team_id?: string }
      | undefined;
    if (!row || row.team_id !== team) throw appError('NOT_FOUND', '资源不存在');
  }
  const result = authorize(db, {
    userId: actor,
    teamId: team,
    resourceType: target.resourceType,
    resourceId: target.resourceId,
    action: target.action,
  });
  if (!result.allowed) {
    throw appError(result.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', result.reason ?? '无权限');
  }
}
